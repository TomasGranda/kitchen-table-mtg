// Computer player. It never makes up a move: every decision is one of the
// engine's legalActions for the seat it plays, with its inputs (targets,
// costs, X, answers, attackers, blockers) taken from that action's own
// options. It decides by simulating candidates on a copy of the game and
// scoring the result (one move ahead, then everyone passes until the stack is
// empty or combat ends), with simple rules where a search isn't needed
// (mulligans, land drops, the commander's zone).
//
// Fair play: before simulating, hidden information is redrawn. Every library
// is shuffled, and each opponent's hand is swapped with random cards from
// their hand plus library, so the AI never uses the real order of a library
// or the real cards in an opponent's hand. The score reads only public
// information plus the AI's own hand.

import {
  aiHasKeyword, aiPowerToughness, applyAction, legalActions, livePlayers, playersOf,
} from './engine.js';

const COMBAT_STEPS = new Set(['beginCombat', 'declareAttackers', 'declareBlockers', 'assignDamage', 'combatDamageFirst', 'combatDamage', 'endCombat']);
const GATES = new Set(['declareAttackers', 'declareBlockers', 'assignDamage']);
/** A plan must beat doing nothing by this much (avoids moves that change nothing). */
const MARGIN = 0.25;
const SETTLE_STEPS = 80;

// ---------------------------------------------------------------- small helpers

function tryApply(state, action) {
  if (!state || !action) return null;
  const result = applyAction(state, action);
  return result.error ? null : result.state;
}

function quiet(state) {
  return !state.stack.length && !state.game.pendingChoice && !(state.game.pendingTriggers?.length)
    && !state.game.freeCast && !state.game.pendingWard && !(state.game.commanderChoices?.length);
}

/** The player the engine is waiting on (every legal action names it). */
export function actorOf(state) {
  if (state.game.result) return null;
  return legalActions(state)[0]?.player ?? null;
}

function rng(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6D2B79F5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(list, random) {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

const objectById = (state, id) => state.objects.find((object) => object.id === Number(id));
const cardOf = (state, id) => state.game.cards?.[id] ?? null;
const isType = (object, type) => (object?.types ?? []).includes(type);
const battlefield = (state, player) => state.objects.filter((object) => object.zone === 'battlefield' && object.controller === player);
const handOf = (state, player) => state.objects.filter((object) => object.zone === 'hand' && object.controller === player);
const opponents = (state, player) => livePlayers(state).filter((entry) => entry !== player);

// ---------------------------------------------------------------- hidden information

/**
 * A copy of the game as `player` may know it: libraries in a random order and
 * each opponent's hand redrawn from their hand plus library. While a
 * resolution question is open the hands stay (it may be about one of them).
 */
function determinize(state, player, random) {
  const copy = structuredClone(state);
  const keepHands = Boolean(copy.game.pendingChoice);
  for (const seat of playersOf(copy)) {
    const hidden = seat === player || keepHands ? ['library'] : ['library', 'hand'];
    const slots = [];
    copy.objects.forEach((object, index) => {
      if (object.controller === seat && hidden.includes(object.zone)) slots.push(index);
    });
    // Sorted first, so the result can't depend on the real order or the real hand.
    const objects = slots.map((index) => copy.objects[index]).sort((a, b) => a.id - b.id);
    const handCount = objects.filter((object) => object.zone === 'hand').length;
    const order = shuffled(objects, random);
    order.forEach((object, index) => {
      if (hidden.includes('hand')) object.zone = index < handCount ? 'hand' : 'library';
      copy.objects[slots[index]] = object;
    });
  }
  return copy;
}

// ---------------------------------------------------------------- evaluation

function lifeValue(life) {
  if (life <= 0) return -60;
  return life <= 10 ? life * 1.6 : 16 + (life - 10) * 0.7;
}

const KEYWORD_VALUE = {
  flying: 1.5, trample: 0.8, lifelink: 1, deathtouch: 1.5, 'first strike': 1, 'double strike': 2.5,
  vigilance: 0.6, menace: 0.8, hexproof: 1, indestructible: 2.5, haste: 0.3, reach: 0.4,
};

function powerToughness(state, object) {
  const pt = aiPowerToughness(state, object.id);
  return { power: Math.max(0, Number(pt.power) || 0), toughness: Math.max(0, Number(pt.toughness) || 0) };
}

function permanentValue(state, object) {
  const card = cardOf(state, object.id);
  const cmc = Number(card?.cmc) || 0;
  if (isType(object, 'land')) return 1.4;
  if (isType(object, 'creature')) {
    const { power, toughness } = powerToughness(state, object);
    if (toughness - (object.damage ?? 0) <= 0) return 0;
    let value = 1 + power * 1.3 + toughness * 0.7 + cmc * 0.3;
    for (const [keyword, bonus] of Object.entries(KEYWORD_VALUE)) {
      if (aiHasKeyword(state, object.id, keyword)) value += bonus * (keyword === 'haste' ? 1 : Math.max(1, power) / 2);
    }
    if (aiHasKeyword(state, object.id, 'defender')) value -= power * 0.8;
    return value;
  }
  if (isType(object, 'planeswalker')) return 3 + (object.counters?.loyalty ?? 0) * 1.1;
  return 1 + cmc * 0.7;
}

/** Damage `player` could take from each opponent's next attack, after one blocker per attacker. */
function exposure(state, player) {
  const blockers = battlefield(state, player).filter((object) => isType(object, 'creature') && !object.status?.tapped).length;
  let worst = 0;
  let total = 0;
  for (const opponent of opponents(state, player)) {
    const powers = battlefield(state, opponent)
      .filter((object) => isType(object, 'creature') && !aiHasKeyword(state, object.id, 'defender'))
      .map((object) => powerToughness(state, object).power)
      .filter((power) => power > 0)
      .sort((a, b) => b - a);
    const unblocked = powers.slice(blockers).reduce((sum, power) => sum + power, 0);
    worst = Math.max(worst, unblocked);
    total += unblocked;
  }
  const life = state.life[player];
  if (worst >= life) return 30;
  return worst * 0.35 + (total - worst) * 0.1;
}

function sideValue(state, player) {
  return battlefield(state, player).reduce((sum, object) => sum + permanentValue(state, object), 0);
}

/** How good the game looks for `player`, from public information and their own hand. */
export function evaluate(state, player) {
  const result = state.game.result;
  if ((state.game.eliminated ?? []).includes(player)) return -10000;
  if (result) return result.winner === player ? 10000 : -10000;
  const others = opponents(state, player);
  const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
  const knockedOut = playersOf(state).filter((seat) => seat !== player && (state.game.eliminated ?? []).includes(seat)).length;
  let value = lifeValue(state.life[player]);
  value -= mean(others.map((seat) => lifeValue(state.life[seat])));
  value += knockedOut * 40;
  value += sideValue(state, player) - mean(others.map((seat) => sideValue(state, seat)));
  value += handOf(state, player).length * 1.1 - mean(others.map((seat) => handOf(state, seat).length)) * 0.6;
  value -= exposure(state, player);
  return value;
}

// ---------------------------------------------------------------- quick choices
// Used inside simulations (for every player) and as the starting point of a search.

const HOSTILE = /damage|destroy|exile|sacrifice|gets? -|loses?|tap target|counter target|owner's hand|fights?|goad|gain control|can't block|can't attack|discard|mill/;
const FRIENDLY = /gets? \+|gains?|untap|hexproof|indestructible|counters? on|draws?|copy|from your graveyard/;

function fieldHostile(state, action, field) {
  const text = String(field.text ?? '').toLowerCase();
  if (/\bopponent|you don't control/.test(text)) return true;
  if (/\byou control\b|\byour\b|\bcopy\b/.test(text)) return false;
  const oracle = String(cardOf(state, action.objectId)?.oracle_text ?? '').toLowerCase();
  const sentence = oracle.split(/[.\n]/).find((line) => text && line.includes(text)) ?? oracle;
  if (HOSTILE.test(sentence)) return true;
  if (FRIENDLY.test(sentence)) return false;
  return true;
}

/** How much `player` likes `value` (a player, an object id or a stack item) as a target. */
function targetScore(state, player, value, hostile) {
  if (typeof value === 'string' && livePlayers(state).includes(value)) {
    if (value === player) return hostile ? -50 : 5;
    return hostile ? 8 + Math.max(0, 40 - state.life[value]) / 4 : -5;
  }
  const item = state.stack.find((entry) => entry.id === value);
  if (item) return (item.controller === player) === !hostile ? 6 : -6;
  const object = objectById(state, value);
  if (!object) return 0;
  const worth = object.zone === 'battlefield' ? permanentValue(state, object) : 1;
  return (object.controller === player) === !hostile ? worth : -worth;
}

function rankedOptions(state, player, action, field) {
  const hostile = fieldHostile(state, action, field);
  return [...(field.options ?? [])]
    .map((option) => ({ value: option.value, score: targetScore(state, player, option.value, hostile) }))
    .sort((a, b) => b.score - a.score);
}

function quickTargets(state, player, action) {
  const targets = {};
  for (const field of action.fields ?? []) {
    const ranked = rankedOptions(state, player, action, field);
    if (field.multiple) {
      const good = ranked.filter((entry) => entry.score > 0).map((entry) => entry.value);
      const picks = good.slice(0, field.max);
      for (const entry of ranked) {
        if (picks.length >= (field.min ?? 0)) break;
        if (!picks.includes(entry.value)) picks.push(entry.value);
      }
      targets[field.opId] = picks;
    } else if (ranked.length) targets[field.opId] = ranked[0].value;
  }
  return targets;
}

/** What `player` loses by giving up an object to pay a cost (discard, sacrifice, tap, exile). */
function costWorth(state, player, id) {
  const object = objectById(state, id);
  if (!object) return 0;
  if (object.zone === 'battlefield') return permanentValue(state, object);
  if (object.zone === 'hand') {
    if (isType(object, 'land')) return battlefield(state, player).filter((entry) => isType(entry, 'land')).length >= 5 ? 0.8 : 3;
    return 2 + (Number(cardOf(state, id)?.cmc) || 0) * 0.3;
  }
  return 0.2;
}

function quickCosts(state, player, action) {
  const costs = {};
  for (const choice of action.costChoices ?? []) {
    if (choice.kind === 'x') {
      costs[choice.key] = choice.min ?? 0;
      continue;
    }
    const cheapest = [...(choice.options ?? [])].sort((a, b) => costWorth(state, player, a.value) - costWorth(state, player, b.value));
    costs[choice.key] = cheapest.slice(0, choice.min ?? 0).map((option) => option.value);
  }
  return costs;
}

/** The action with its inputs filled from its own options. */
function complete(state, player, action, overrides = {}) {
  const payload = { ...action };
  if ((action.fields ?? []).length) payload.targets = { ...quickTargets(state, player, action), ...(overrides.targets ?? {}) };
  if ((action.costChoices ?? []).length) payload.costs = { ...quickCosts(state, player, action), ...(overrides.costs ?? {}) };
  if (overrides.xPaid != null) payload.xPaid = overrides.xPaid;
  return payload;
}

/** Blocks that kill an attacker and survive, walls that survive, and chumps when the damage would be lethal. */
function quickBlocks(state, action) {
  const player = action.player;
  const blocks = Object.fromEntries((action.attackers ?? []).map((attacker) => [String(attacker.id), []]));
  const used = new Set();
  const attackers = [...(action.attackers ?? [])]
    .map((attacker) => ({ ...attacker, pt: powerToughness(state, objectById(state, attacker.id) ?? { id: attacker.id }) }))
    .sort((a, b) => b.pt.power - a.pt.power);
  let incoming = attackers.reduce((sum, attacker) => sum + attacker.pt.power, 0);
  const life = state.life[player];
  for (const attacker of attackers) {
    if (attacker.menace) continue;
    const deathtouch = aiHasKeyword(state, attacker.id, 'deathtouch');
    const options = (attacker.candidates ?? [])
      .map((entry) => (typeof entry === 'object' ? entry.id : entry))
      .filter((id) => !used.has(id))
      .map((id) => ({ id, pt: powerToughness(state, objectById(state, id) ?? { id }), worth: permanentValue(state, objectById(state, id) ?? { id }) }));
    const survives = (blocker) => !deathtouch && blocker.pt.toughness > attacker.pt.power;
    const kills = (blocker) => blocker.pt.power >= attacker.pt.toughness || aiHasKeyword(state, blocker.id, 'deathtouch');
    let pick = options.filter((blocker) => survives(blocker) && kills(blocker)).sort((a, b) => a.worth - b.worth)[0]
      ?? options.filter((blocker) => kills(blocker) && blocker.worth < permanentValue(state, objectById(state, attacker.id) ?? { id: attacker.id })).sort((a, b) => a.worth - b.worth)[0]
      ?? options.filter(survives).sort((a, b) => a.worth - b.worth)[0];
    if (!pick && incoming >= life) pick = options.sort((a, b) => a.worth - b.worth)[0];
    if (!pick) continue;
    used.add(pick.id);
    blocks[String(attacker.id)] = [pick.id];
    incoming -= attacker.pt.power;
  }
  return blocks;
}

function quickAnswer(state, action) {
  const player = action.player;
  if (action.kind === 'yesNo') {
    // One step ahead without settling: cheap and never recursive.
    const yes = tryApply(state, { ...action, value: true });
    const no = tryApply(state, { ...action, value: false });
    if (!yes) return { ...action, value: false };
    if (!no) return { ...action, value: true };
    return { ...action, value: evaluate(yes, player) >= evaluate(no, player) };
  }
  if (action.kind === 'number') return { ...action, value: 0 };
  if (['objects', 'options', 'multiple'].includes(action.kind)) {
    const ranked = [...(action.options ?? [])].sort((a, b) => costWorth(state, player, a.value) - costWorth(state, player, b.value));
    return { ...action, value: ranked.slice(0, action.min).map((option) => option.value) };
  }
  const options = action.options ?? [];
  if (options.length <= 6) {
    let best = null;
    for (const option of options) {
      const next = tryApply(state, { ...action, value: option.value });
      const score = next ? evaluate(next, player) : -Infinity;
      if (!best || score > best.score) best = { value: option.value, score };
    }
    if (best) return { ...action, value: best.value };
  }
  return { ...action, value: options[0]?.value };
}

function bottomChoice(state, action) {
  const hand = (action.options ?? []).map((option) => objectById(state, option.value)).filter(Boolean);
  const keep = [...hand];
  const bottom = [];
  while (bottom.length < action.count && keep.length) {
    const lands = keep.filter((object) => isType(object, 'land'));
    const target = Math.round((keep.length - 1) * 0.42);
    const pool = lands.length > target ? lands : keep.filter((object) => !isType(object, 'land'));
    const pick = [...(pool.length ? pool : keep)].sort((a, b) => (Number(cardOf(state, b.id)?.cmc) || 0) - (Number(cardOf(state, a.id)?.cmc) || 0))[0];
    bottom.push(pick.id);
    keep.splice(keep.indexOf(pick), 1);
  }
  return { ...action, cards: bottom };
}

function keepOrMulligan(state, actions) {
  const keep = actions.find((action) => action.type === 'keepHand');
  const mulligan = actions.find((action) => action.type === 'mulligan');
  const hand = handOf(state, keep.player);
  const lands = hand.filter((object) => isType(object, 'land')).length;
  const taken = state.game.setup?.mulligans?.[keep.player] ?? 0;
  const fine = lands >= 2 && lands <= 5;
  return !fine && mulligan && taken < 2 ? mulligan : keep;
}

/** A sensible move without searching: used for every player inside simulations. */
function quickAction(state, actions) {
  const first = actions[0];
  if (!first) return null;
  if (first.type === 'keepHand' || first.type === 'mulligan') return keepOrMulligan(state, actions);
  if (first.type === 'bottomCards') return bottomChoice(state, first);
  if (first.type === 'commanderToCommand') return first;
  if (first.type === 'answerChoice') return quickAnswer(state, first);
  if (first.type === 'putTrigger') return complete(state, first.player, first);
  const gate = actions.find((action) => GATES.has(action.type));
  if (gate?.type === 'declareAttackers') {
    return { ...gate, attackers: gate.candidates.filter((entry) => entry.mustAttack).map((entry) => entry.id) };
  }
  if (gate?.type === 'declareBlockers') return { ...gate, blocks: quickBlocks(state, gate) };
  if (gate?.type === 'assignDamage') return defaultOrder(gate);
  if (state.game.freeCast) {
    for (const action of actions.filter((entry) => entry.type === 'cast')) {
      const payload = complete(state, action.player, action);
      if (tryApply(state, payload)) return payload;
    }
    return actions.find((action) => action.type === 'declineFreeCast');
  }
  if (state.game.pendingWard) return actions.find((action) => action.type === 'declineWard') ?? first;
  return actions.find((action) => action.type === 'pass') ?? first;
}

function defaultOrder(action) {
  return {
    ...action,
    order: Object.fromEntries((action.attackers ?? []).map((attacker) => [String(attacker.id), (attacker.blockers ?? []).map((blocker) => blocker.id ?? blocker)])),
  };
}

/** Everyone plays quick moves until `done(state)` (or a step limit). */
function settle(state, done) {
  let current = state;
  for (let step = 0; step < SETTLE_STEPS && current && !current.game.result && !done(current); step += 1) {
    const actions = legalActions(current);
    if (!actions.length) break;
    const next = tryApply(current, quickAction(current, actions))
      ?? tryApply(current, actions.find((action) => action.type === 'pass'));
    if (!next) break;
    current = next;
  }
  return current;
}

const settleStack = (state) => settle(state, quiet);
function settleCombat(state) {
  const turn = state.game.turn;
  return settle(state, (current) => current.game.turn !== turn || (!COMBAT_STEPS.has(current.game.step) && quiet(current)));
}

// ---------------------------------------------------------------- mana

const COLORS = ['W', 'U', 'B', 'R', 'G'];
const symbolsIn = (text) => String(text ?? '').match(/\{[^}]+\}/g) ?? [];

/** Mana symbols a pool gained between two states. */
function produced(before, after, player) {
  const left = [...(before.game.pools[player] ?? [])];
  const gained = [];
  for (const symbol of after.game.pools[player] ?? []) {
    const index = left.indexOf(symbol);
    if (index >= 0) left.splice(index, 1);
    else gained.push(symbol);
  }
  return gained;
}

/** The colored symbols a cost still needs from the pool. */
function missingColors(symbols, pool) {
  const left = [...pool];
  const missing = [];
  for (const symbol of symbols) {
    const colors = symbol.replace(/[{}]/g, '').split('/').filter((part) => COLORS.includes(part) || part === 'C');
    if (!colors.length || /^\{\d+\}$|^\{X\}$/.test(symbol)) continue;
    const index = left.findIndex((entry) => colors.some((color) => entry.startsWith(`{${color}`)));
    if (index >= 0) left.splice(index, 1);
    else missing.push(colors);
  }
  return missing;
}

/** How much mana a list of symbols asks for ({3} is three, {X} none). */
function manaCount(symbols) {
  return symbols.reduce((sum, symbol) => {
    if (/^\{X\}$/.test(symbol)) return sum;
    const generic = /^\{(\d+)\}$/.exec(symbol);
    return sum + (generic ? Number(generic[1]) : 1);
  }, 0);
}

/** The mana symbols an action costs, read from its card or label (to pick colors). */
function costSymbols(state, action) {
  if (action.type === 'answerChoice') return symbolsIn(state.game.pendingChoice?.request?.payment);
  if (action.type === 'cast') {
    if (action.free) return [];
    const card = cardOf(state, action.objectId);
    const face = action.face != null && card?.faces ? card.faces[action.face] : card;
    const symbols = symbolsIn(face?.mana_cost ?? card?.mana_cost);
    // 903.8: commander tax.
    return action.tax ? [...symbols, `{${action.tax}}`] : symbols;
  }
  const label = String(action.label ?? '');
  const cost = label.includes(': ') ? label.slice(label.indexOf(': ') + 2).split(':')[0] : label;
  return symbolsIn(cost).filter((symbol) => symbol !== '{T}' && symbol !== '{Q}');
}

function manaActions(state, player) {
  return legalActions(state).filter((action) => action.mana && action.player === player);
}

/**
 * Tap mana sources one at a time until `test(state)` succeeds; returns the
 * mana actions used and the state `test` produced, or null. Needed colors
 * first, sources that sacrifice themselves last.
 */
const manaKey = (action) => `${action.objectId}|${action.abilityIndex}|${action.manaColor ?? ''}`;

/** What a mana action gives, measured once per search: symbols, whether the source is used up, life paid. */
function sourceInfo(cache, state, player, action) {
  const key = manaKey(action);
  if (!cache.has(key)) {
    const next = tryApply(state, action);
    cache.set(key, next ? {
      gained: produced(state, next, player),
      consumed: objectById(next, action.objectId)?.zone !== 'battlefield',
      lifePaid: Math.max(0, (state.life[player] ?? 0) - (next.life[player] ?? 0)),
    } : null);
  }
  return cache.get(key);
}

function findTaps(root, player, symbols, test, cache = new Map()) {
  let state = root;
  const taps = [];
  let result = test(state);
  if (result) return { taps, state: result };
  const used = new Set();
  for (let step = 0; step < 24; step += 1) {
    const options = manaActions(state, player).filter((action) => !used.has(action.objectId));
    if (!options.length) return null;
    const missing = missingColors(symbols, state.game.pools[player] ?? []);
    const stillNeeded = Math.max(1, manaCount(symbols) - (state.game.pools[player]?.length ?? 0));
    let best = null;
    for (const action of options) {
      const info = sourceInfo(cache, state, player, action);
      if (!info?.gained.length) continue;
      const { gained } = info;
      const variants = options.filter((entry) => entry.objectId === action.objectId).length;
      let score = 1;
      if (missing.some((colors) => gained.some((symbol) => colors.some((color) => symbol.startsWith(`{${color}`))))) score += 10;
      // A needed color can't come from this: tapping it now would waste the
      // source (measured: Tarnished Citadel tapped for {C}, painless, when
      // Lightning Bolt needed its painful {R}, so the Bolt couldn't be paid).
      else if (missing.length) score -= 20;
      // Mana that would be left over is lost (106.4); a source that hurts (Ancient Tomb) only when needed.
      if (symbols.length) score -= Math.max(0, gained.length - stillNeeded) * 3;
      else score += gained.length - 1;
      score -= info.lifePaid * 4;
      if (variants > 1) score -= 2;
      if (info.consumed) score -= 6;
      if (!best || score > best.score) best = { action, score };
    }
    if (!best) return null;
    used.add(best.action.objectId);
    const next = tryApply(state, best.action);
    if (!next) continue;
    taps.push(best.action);
    state = next;
    result = test(state);
    if (result) return { taps, state: result };
  }
  return null;
}

/** Every mana symbol `player` could add now, and how much mana in all. */
function manaPotential(state, player, cache = new Map()) {
  const symbols = new Set();
  const perSource = new Map();
  for (const action of manaActions(state, player)) {
    const gained = sourceInfo(cache, state, player, action)?.gained ?? [];
    for (const symbol of gained) symbols.add(symbol);
    perSource.set(action.objectId, Math.max(perSource.get(action.objectId) ?? 0, gained.length));
  }
  return { symbols: [...symbols], total: [...perSource.values()].reduce((a, b) => a + b, 0) };
}

const actionKey = (action) => JSON.stringify([
  action.type, action.objectId, action.abilityIndex, action.face, action.modes, action.costOption,
  action.overload, action.free, action.faceDown, action.kaboomTargets, action.fromCommand,
]);

// ---------------------------------------------------------------- search

class Search {
  constructor(state, player, budgetMs) {
    this.player = player;
    this.deadline = Date.now() + budgetMs;
    const seed = (state.game.log?.length ?? 0) * 7919 + state.game.turn * 104729 + playersOf(state).indexOf(player);
    this.root = determinize(state, player, rng(seed));
    /** What each mana ability adds, measured once on the root. */
    this.mana = new Map();
  }

  get late() { return Date.now() > this.deadline; }

  score(state) { return state ? evaluate(state, this.player) : -Infinity; }

  /** Run a plan on the simulated game and let the stack resolve (or combat finish). */
  run(plan, settleWith = settleStack) {
    let state = this.root;
    for (const action of plan) {
      state = tryApply(state, action);
      if (!state) return null;
    }
    return settleWith(state);
  }
}

/** Taps (if needed) plus the action with its inputs; null when it can't be paid. */
function planFor(search, action, overrides = {}) {
  const { root, player } = search;
  const payload = complete(root, player, action, overrides);
  const symbols = costSymbols(root, action);
  const taps = (test) => findTaps(root, player, symbols, test, search.mana);
  if (payload.xPaid != null && overrides.xPaid == null) {
    // X as large as the mana allows (binary search: if X can be paid, so can less).
    let low = 0;
    let high = manaPotential(root, player, search.mana).total + (root.game.pools[player]?.length ?? 0);
    let plan = null;
    while (low <= high) {
      const x = Math.floor((low + high) / 2);
      const found = taps((state) => tryApply(state, { ...payload, xPaid: x }));
      if (found) {
        plan = [...found.taps, { ...payload, xPaid: x }];
        low = x + 1;
      } else high = x - 1;
    }
    return plan;
  }
  let found = taps((state) => tryApply(state, payload));
  // Convoke: tap more creatures when the mana alone can't pay.
  const convoke = (action.costChoices ?? []).find((choice) => choice.kind === 'convoke');
  for (let count = (payload.costs?.convoke?.length ?? 0) + 1; !found && convoke && count <= convoke.max; count += 1) {
    const creatures = [...convoke.options].sort((a, b) => costWorth(root, player, a.value) - costWorth(root, player, b.value))
      .slice(0, count).map((option) => option.value);
    const tried = { ...payload, costs: { ...payload.costs, convoke: creatures } };
    found = taps((state) => tryApply(state, tried));
    if (found) return [...found.taps, tried];
  }
  return found ? [...found.taps, payload] : null;
}

/** Better targets for one plan: each field in turn, every option (best first). */
function refineTargets(search, action, plan, value) {
  let best = { plan, value };
  const fields = action.fields ?? [];
  const last = () => best.plan.at(-1);
  for (const field of fields) {
    if (search.late) break;
    const ranked = rankedOptions(search.root, search.player, action, field).slice(0, 12);
    if (field.multiple) {
      // "Up to N": grow the pick one option at a time while it helps.
      let picks = [...(last().targets?.[field.opId] ?? [])];
      for (const option of ranked) {
        if (search.late || picks.length >= field.max) break;
        const tryPicks = picks.includes(option.value) ? picks.filter((entry) => entry !== option.value) : [...picks, option.value];
        if (tryPicks.length < (field.min ?? 0)) continue;
        const candidate = planFor(search, action, { targets: { ...last().targets, [field.opId]: tryPicks }, costs: last().costs, xPaid: last().xPaid });
        const score = candidate ? search.score(search.run(candidate)) : -Infinity;
        if (score > best.value + 0.01) {
          best = { plan: candidate, value: score };
          picks = tryPicks;
        }
      }
      continue;
    }
    for (const option of ranked) {
      if (search.late) break;
      if (last().targets?.[field.opId] === option.value) continue;
      const candidate = planFor(search, action, { targets: { ...last().targets, [field.opId]: option.value }, costs: last().costs, xPaid: last().xPaid });
      const score = candidate ? search.score(search.run(candidate)) : -Infinity;
      if (score > best.value + 0.01) best = { plan: candidate, value: score };
    }
  }
  // A cost paid in cards or permanents: try the alternatives too.
  for (const choice of action.costChoices ?? []) {
    if (search.late || choice.kind === 'x' || choice.kind === 'convoke' || (choice.options?.length ?? 0) <= (choice.min ?? 0)) continue;
    for (const option of choice.options.slice(0, 8)) {
      if (search.late) break;
      const picked = last().costs?.[choice.key] ?? [];
      if (picked.includes(option.value) || !picked.length) continue;
      const swapped = [option.value, ...picked.slice(1)];
      const candidate = planFor(search, action, { targets: last().targets, costs: { ...last().costs, [choice.key]: swapped }, xPaid: last().xPaid });
      const score = candidate ? search.score(search.run(candidate)) : -Infinity;
      if (score > best.value + 0.01) best = { plan: candidate, value: score };
    }
  }
  return best;
}

/** Actions that become legal once `player` taps their mana (found with a pool of everything they could add). */
function actionsWithMana(state, player, known, cache) {
  const potential = manaPotential(state, player, cache);
  if (!potential.total) return [];
  const rich = structuredClone(state);
  const extra = [];
  for (const symbol of potential.symbols.length ? potential.symbols : ['{C}']) {
    for (let count = 0; count < potential.total; count += 1) extra.push(symbol);
  }
  rich.game.pools[player] = [...(rich.game.pools[player] ?? []), ...extra];
  return legalActions(rich).filter((action) => action.player === player && !action.mana
    && !['pass', 'playLand'].includes(action.type) && !known.has(actionKey(action)));
}

/**
 * With an empty stack, when it's worth looking for a play: in its own main
 * phases, or during combat; on another player's turn also at their end step
 * (instants then leave the mana for its own turn). Anything on the stack can
 * always be answered.
 */
function goodMoment(state, player) {
  if (!quiet(state)) return true;
  const { step, active, combat } = state.game;
  if (active === player) return ['main1', 'main2', 'declareBlockers'].includes(step);
  if (step === 'end') return true;
  if (step === 'declareAttackers') return Boolean(combat?.attackersDeclared);
  return step === 'declareBlockers';
}

/** Choose between doing nothing (pass, or declining) and every other move, by simulation. */
function choosePlay(state, player, actions, budgetMs) {
  const pass = actions.find((action) => action.type === 'pass');
  if (pass && !state.game.freeCast && !state.game.pendingWard && !goodMoment(state, player)) return [pass];
  const search = new Search(state, player, budgetMs);
  const { root } = search;
  const baselineAction = actions.find((action) => ['pass', 'declineFreeCast', 'declineWard'].includes(action.type));
  const baselineValue = !baselineAction ? -Infinity
    : baselineAction.type === 'pass' && quiet(root) ? search.score(root)
      : search.score(search.run([baselineAction]));
  const direct = actions.filter((action) => !action.mana && action !== baselineAction
    && !GATES.has(action.type) && action.type !== 'playLand');
  const known = new Set(direct.map(actionKey));
  const candidates = [...direct];
  if (!state.game.freeCast && !state.game.pendingWard) candidates.push(...actionsWithMana(root, player, known, search.mana));
  const scored = [];
  for (const action of candidates) {
    if (search.late) break;
    const plan = planFor(search, action);
    if (!plan) continue;
    scored.push({ action, plan, value: search.score(search.run(plan)) });
  }
  scored.sort((a, b) => b.value - a.value);
  // Targets and costs matter most for the moves that already look best.
  for (let index = 0; index < Math.min(4, scored.length) && !search.late; index += 1) {
    const entry = scored[index];
    if (!(entry.action.fields ?? []).length && !(entry.action.costChoices ?? []).length) continue;
    Object.assign(entry, refineTargets(search, entry.action, entry.plan, entry.value));
  }
  scored.sort((a, b) => b.value - a.value);
  const best = scored[0];
  if (best && (!baselineAction || best.value > baselineValue + MARGIN)) return best.plan;
  return baselineAction ? [baselineAction] : best ? best.plan : [];
}

/** Play a land: one from exile first (that permission runs out), real lands before an MDFC's land face, the colors the hand needs. */
function chooseLand(state, player, lands) {
  const need = new Map();
  for (const object of handOf(state, player)) {
    if (isType(object, 'land')) continue;
    for (const symbol of symbolsIn(cardOf(state, object.id)?.mana_cost)) {
      for (const color of COLORS) if (symbol.includes(color)) need.set(color, (need.get(color) ?? 0) + 1);
    }
  }
  const scoreOf = (action) => {
    const object = objectById(state, action.objectId);
    const card = cardOf(state, action.objectId);
    const face = action.face != null && card?.faces ? card.faces[action.face] : card;
    const text = `${face?.oracle_text ?? ''} ${face?.type_line ?? ''}`;
    let score = 0;
    if (object?.zone === 'exile') score += 20;
    if (action.face === 1) score -= 8;
    if (/enters (?:the battlefield )?tapped/i.test(text)) score -= 1;
    const basic = { Plains: 'W', Island: 'U', Swamp: 'B', Mountain: 'R', Forest: 'G' };
    for (const [type, color] of Object.entries(basic)) if (text.includes(type)) score += need.get(color) ?? 0;
    for (const color of COLORS) if (text.includes(`{${color}}`)) score += need.get(color) ?? 0;
    return score;
  };
  return [...lands].sort((a, b) => scoreOf(b) - scoreOf(a))[0];
}

// ---------------------------------------------------------------- combat

function chooseAttack(state, player, action, budgetMs) {
  const search = new Search(state, player, budgetMs);
  const { root } = search;
  const candidates = action.candidates ?? [];
  // One opponent to press (lowest life), plus any planeswalker that can be attacked.
  const players = (action.defenders ?? []).filter((entry) => typeof entry === 'string');
  const focus = [...players].sort((a, b) => root.life[a] - root.life[b])[0];
  const defenders = [focus, ...(action.defenders ?? []).filter((entry) => typeof entry === 'number')].filter((entry) => entry != null);
  const payload = (assign) => ({
    ...action,
    attackers: Object.keys(assign).map(Number),
    attackTargets: Object.fromEntries(Object.entries(assign).map(([id, target]) => [Number(id), target])),
  });
  const value = (assign) => search.score(search.run([payload(assign)], settleCombat));
  const must = Object.fromEntries(candidates.filter((entry) => entry.mustAttack).map((entry) => [entry.id, focus]));
  let best = { assign: must, value: value(must) };
  // Everyone at the focus player, then take back whoever does better at home.
  const all = { ...must, ...Object.fromEntries(candidates.map((entry) => [entry.id, focus])) };
  let allIn = { assign: all, value: value(all) };
  for (const entry of candidates) {
    if (search.late || entry.mustAttack || !(entry.id in allIn.assign)) continue;
    const without = { ...allIn.assign };
    delete without[entry.id];
    const score = value(without);
    if (score > allIn.value) allIn = { assign: without, value: score };
  }
  // Or start from no one and add attackers while it helps.
  for (let round = 0; round < candidates.length && !search.late; round += 1) {
    let step = null;
    for (const entry of candidates) {
      if (entry.id in best.assign) continue;
      for (const target of defenders) {
        if (search.late) break;
        const assign = { ...best.assign, [entry.id]: target };
        const score = value(assign);
        if (!step || score > step.value) step = { assign, value: score };
      }
    }
    if (!step || step.value <= best.value + 0.3) break;
    best = step;
  }
  const pick = allIn.value > best.value ? allIn : best;
  return payload(pick.assign);
}

function chooseBlocks(state, player, action, budgetMs) {
  const search = new Search(state, player, budgetMs);
  const value = (blocks) => search.score(search.run([{ ...action, blocks }], settleCombat));
  const none = Object.fromEntries((action.attackers ?? []).map((attacker) => [String(attacker.id), []]));
  const quick = quickBlocks(search.root, action);
  let best = { blocks: none, value: value(none) };
  const quickValue = value(quick);
  if (quickValue > best.value) best = { blocks: quick, value: quickValue };
  const attackers = [...(action.attackers ?? [])].sort((a, b) => (
    powerToughness(search.root, objectById(search.root, b.id) ?? { id: b.id }).power
    - powerToughness(search.root, objectById(search.root, a.id) ?? { id: a.id }).power
  ));
  for (const attacker of attackers) {
    if (search.late) break;
    const used = new Set(Object.entries(best.blocks).filter(([id]) => id !== String(attacker.id)).flatMap(([, ids]) => ids));
    const options = (attacker.candidates ?? []).map((entry) => (typeof entry === 'object' ? entry.id : entry)).filter((id) => !used.has(id));
    const tries = attacker.menace
      ? options.flatMap((first, index) => options.slice(index + 1, index + 4).map((second) => [first, second])).slice(0, 10)
      : options.map((id) => [id]);
    for (const ids of [[], ...tries]) {
      if (search.late) break;
      const blocks = { ...best.blocks, [String(attacker.id)]: ids };
      const score = value(blocks);
      if (score > best.value + 0.01) best = { blocks, value: score };
    }
  }
  return { ...action, blocks: best.blocks };
}

// ---------------------------------------------------------------- answers

function* combinations(list, size, start = 0, prefix = []) {
  if (prefix.length === size) {
    yield prefix;
    return;
  }
  for (let index = start; index < list.length; index += 1) yield* combinations(list, size, index + 1, [...prefix, list[index]]);
}

function choose(n, k) {
  let result = 1;
  for (let index = 1; index <= k; index += 1) result = (result * (n - k + index)) / index;
  return result;
}

function chooseAnswer(state, player, actions, budgetMs) {
  const action = actions[0];
  const search = new Search(state, player, budgetMs);
  const { root } = search;
  const values = [];
  if (action.kind === 'yesNo') values.push(true, false);
  else if (action.kind === 'number') values.push(0, 1, 2, 3, 4, 5);
  else if (['objects', 'options', 'multiple'].includes(action.kind)) {
    const options = (action.options ?? []).map((option) => option.value);
    for (let size = action.min; size <= action.max; size += 1) {
      if (choose(options.length, size) > 40) continue;
      for (const combo of combinations(options, size)) values.push(combo);
    }
    if (!values.length) values.push(quickAnswer(root, action).value);
  } else values.push(...(action.options ?? []).map((option) => option.value));
  let best = null;
  for (const value of values) {
    if (search.late && best) break;
    const answer = { ...action, value };
    // "You may pay ...": tap mana for it first (605.3a).
    const plan = action.kind === 'yesNo' && value === true && state.game.pendingChoice?.request?.payment
      ? (() => {
        const found = findTaps(root, player, costSymbols(root, action), (current) => tryApply(current, answer), search.mana);
        return found ? [...found.taps, answer] : null;
      })()
      : [answer];
    if (!plan) continue;
    const score = search.score(search.run(plan));
    if (!best || score > best.value) best = { plan, value: score };
  }
  return best?.plan ?? [quickAnswer(root, action)];
}

// ---------------------------------------------------------------- entry point

/**
 * The AI's next move for `player`: a list of legal actions to apply in order
 * (mana abilities first, then the play), or null when it isn't their move.
 */
export function decide(state, player, { budgetMs = 1500 } = {}) {
  const actions = legalActions(state);
  if (!actions.length || actions[0].player !== player) return null;
  const first = actions[0];
  if (['keepHand', 'mulligan', 'bottomCards', 'commanderToCommand'].includes(first.type)) return [quickAction(state, actions)];
  if (first.type === 'answerChoice') return chooseAnswer(state, player, actions, budgetMs);
  if (first.type === 'putTrigger') {
    const search = new Search(state, player, budgetMs);
    const plan = [complete(search.root, player, first)];
    const value = search.score(search.run(plan));
    return refineTargets(search, first, plan, value).plan;
  }
  const gate = actions.find((action) => GATES.has(action.type));
  if (gate?.type === 'declareAttackers') return [chooseAttack(state, player, gate, budgetMs)];
  if (gate?.type === 'declareBlockers') return [chooseBlocks(state, player, gate, budgetMs)];
  if (gate?.type === 'assignDamage') return [defaultOrder(gate)];
  const lands = actions.filter((action) => action.type === 'playLand');
  if (lands.length) return [chooseLand(state, player, lands)];
  return choosePlay(state, player, actions, budgetMs);
}

/**
 * Plays `player` could make once their mana is tapped, each confirmed by
 * finding the taps that pay for it (the engine only lists a spell once its
 * mana is in the pool). Marked `autoPay`: the session taps for them when one
 * is played (see autoPayTaps). Only at plain priority.
 */
export function payableActions(state, player) {
  const legal = legalActions(state).filter((action) => action.player === player);
  if (!legal.some((action) => action.type === 'pass') || !legal.some((action) => action.mana)) return [];
  const cache = new Map();
  const known = new Set(legal.map(actionKey));
  return actionsWithMana(state, player, known, cache)
    .filter((action) => {
      const payload = complete(state, player, action);
      return Boolean(findTaps(state, player, costSymbols(state, action), (current) => tryApply(current, payload), cache));
    })
    .map((action) => ({ ...action, autoPay: true }));
}

/**
 * What `player`'s untapped mana sources can make right now, for the page's
 * mana line: per source, each way of tapping it and the symbols it gives
 * (measured by applying the ability, as the auto-payer does). Only when the
 * player may act (mana abilities are listed then); empty otherwise.
 */
export function untappedMana(state, player) {
  const sources = new Map();
  for (const action of manaActions(state, player)) {
    const next = tryApply(state, action);
    const gives = next ? produced(state, next, player) : [];
    if (!gives.length) continue;
    const entry = sources.get(action.objectId) ?? { objectId: action.objectId, options: [] };
    entry.options.push(gives);
    sources.set(action.objectId, entry);
  }
  return [...sources.values()];
}

/**
 * The mana abilities that pay for `action` (filled in: targets, costs, X),
 * colors the cost needs first, sources that hurt or sacrifice themselves
 * last; null when the untapped sources can't pay for it.
 */
export function autoPayTaps(state, player, action) {
  return findTaps(state, player, costSymbols(state, action), (current) => tryApply(current, action))?.taps ?? null;
}

/**
 * Whether `player` (to act now) has anything to do besides passing: a play,
 * an ability, or a spell that becomes castable once they tap their mana.
 * Used by the page to pass priority for a person who has nothing to do.
 */
export function hasPlay(state, player) {
  const actions = legalActions(state).filter((action) => action.player === player);
  if (actions.some((action) => !action.mana && action.type !== 'pass')) return true;
  return payableActions(state, player).length > 0;
}

/** A move that is always legal for the player to act: the quick choice, else passing. */
export function fallback(state) {
  const actions = legalActions(state);
  return quickAction(state, actions) ?? actions.find((action) => action.type === 'pass') ?? null;
}
