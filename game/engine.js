// Minimal game loop around the read-only resolution engine.
//
// Scope: turn structure, priority, stack, mana payment, state-based actions and
// a simple combat phase. Every effect is still applied by applyPlan(); this
// module only decides *when* it applies. Combat wordings that are not measured
// as plain keyword lines stay unsupported instead of being guessed.
import { analyzeCard } from '../src/vocabulary.js';
import { buildActivationPlans } from '../src/activation-plans.js';
import { buildResolutionPlan } from '../src/resolution.js';
import {
  applyPlan, bindTarget, candidateObjectIds, createState, deterministicChoose, effectivePT,
  recordDeckOutAttempt, takeDeckOutAttempts,
} from '../src/apply-resolution.js';
import { canTargetObject, canTargetPlayer, playerKeywordsInState } from '../src/target-legality.js';
import { targetKeywordsFrom, targetSource } from '../src/target-legality.js';
import { wardCostsFrom } from '../src/ward.js';
import {
  decksFor, OPENING_HAND, PLAYERS, STARTING_LIFE,
} from './cards.js';

export const STEPS = [
  'untap', 'upkeep', 'draw', 'main1', 'beginCombat', 'declareAttackers',
  'declareBlockers', 'assignDamage', 'combatDamageFirst', 'combatDamage',
  'endCombat', 'main2', 'end', 'cleanup',
];

const COMBAT_KEYWORDS = [
  'flying', 'first strike', 'double strike', 'deathtouch', 'defender',
  'haste', 'indestructible', 'lifelink', 'menace', 'reach', 'trample',
  'vigilance',
];
// Card-specific attack/block instructions are not modelled in this slice.
// Plain keyword lines above are stripped before this check.
const UNSUPPORTED_COMBAT = /\b(?:attacks?|blocks?|attacking|blocking|combat damage|exert)\b/i;
const UNSUPPORTED_KEYWORDS = ['shadow', 'skulk'];
// Exact attack-trigger families measured line by line. Each one has numeric
// values, no cost, no choice and no unresolved reference. Combined
// "loses ... and you gain ..." wordings are excluded: the resolver parses them
// as a single GAIN_LIFE operation and would silently drop the loss.
const SUPPORTED_ATTACK_TRIGGERS = [
  { kind: 'selfPump', re: /^whenever this creature attacks, it gets [+-]?\d+\/[+-]?\d+ until end of turn$/i },
  { kind: 'opponentsLose', re: /^whenever this creature attacks, each opponent loses \d+ life$/i },
  { kind: 'defendingLoses', re: /^whenever this creature attacks, defending player loses \d+ life$/i },
  { kind: 'controllerGains', re: /^whenever this creature attacks, you gain \d+ life$/i },
];
// Watcher pump conditions are accepted only when the condition is derived from
// the real attacker and watcher source: controller, id, subtype, modelled
// keyword, printed P/T or the card's actual type line. "Saddled", "toxic" and
// "this creature or equipped creature" stay unsupported.
const WATCHER_CONDITIONS = {
  'a creature you control': { type: 'any' },
  'another creature you control': { type: 'another' },
  'a minotaur you control': { type: 'subtype', subtype: 'minotaur' },
  'a creature you control with trample': { type: 'keyword', keyword: 'trample' },
  'a historic creature you control': { type: 'historic' },
};
const BASE_PT_SUBJECT = /^a creature you control with base power and toughness (\d+)\/(\d+)$/;
const WATCHER_LINE = /^(?:whenever|when)\s+(.+?)\s+attacks,\s*it gets [+-]?\d+\/[+-]?\d+ until end of turn$/i;
const PUMP_TAIL = /^,\s*it gets [+-]?\d+\/[+-]?\d+ until end of turn$/i;

function conditionFromSubject(subject) {
  const key = String(subject ?? '').toLowerCase().trim();
  if (WATCHER_CONDITIONS[key]) return { ...WATCHER_CONDITIONS[key] };
  const match = BASE_PT_SUBJECT.exec(key);
  if (!match) return null;
  return { type: 'basePT', power: Number(match[1]), toughness: Number(match[2]) };
}

const isSupportedAttackTrigger = (text) => {
  const normalized = String(text ?? '').replace(/\.$/, '').trim();
  if (SUPPORTED_ATTACK_TRIGGERS.some((entry) => entry.re.test(normalized))) return true;
  const watcher = WATCHER_LINE.exec(normalized);
  return watcher ? conditionFromSubject(watcher[1]) != null : false;
};

const PERMANENT_TYPES = [
  'creature', 'land', 'artifact', 'enchantment', 'planeswalker', 'battle',
];
const KNOWN_SUPERTYPES = ['basic', 'legendary', 'ongoing', 'snow', 'world'];
const MANA_COLORS = ['W', 'U', 'B', 'R', 'G', 'C'];
const TARGET_TYPES = new Set([
  'DAMAGE', 'DESTROY', 'EXILE', 'SACRIFICE', 'UNTAP', 'TAP', 'PUMP',
  'PROPERTY', 'PUT_COUNTER', 'REMOVE', 'REMOVE_COUNTER', 'DOUBLE_COUNTERS',
  'ATTACH', 'FIGHT', 'BOUNCE', 'REGENERATE',
]);
const SIMPLE_SYMBOL = /^\{\d+\}$|^\{[WUBRGC]\}$|^\{[WUBRG]\/[WUBRG]\}$/;
const SELF_TYPE = /\bthis (permanent|creature|land|artifact|enchantment|planeswalker)\b/i;

const cloneGame = (state) => structuredClone(state);

// ---------------------------------------------------------------- shuffling
// 103.3: "each player shuffles their deck so that the cards are in a random
// order." The generator is seeded and its state lives in state.game.rng, so a
// game can be replayed from its seed and undo restores the exact library order.

function hashSeed(seed) {
  let hash = 2166136261;
  for (const char of String(seed)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** mulberry32 over state.game.rng. */
function nextRandom(state) {
  state.game.rng = (state.game.rng + 0x6D2B79F5) >>> 0;
  let value = state.game.rng;
  value = Math.imul(value ^ (value >>> 15), value | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
}

/** Library order is the order of a player's library objects in state.objects (first = top). */
function shuffleLibrary(state, player) {
  const slots = [];
  state.objects.forEach((object, index) => {
    if (object.zone === 'library' && object.controller === player) slots.push(index);
  });
  const cards = slots.map((index) => state.objects[index]);
  for (let index = cards.length - 1; index > 0; index -= 1) {
    const other = Math.floor(nextRandom(state) * (index + 1));
    [cards[index], cards[other]] = [cards[other], cards[index]];
  }
  slots.forEach((slot, index) => { state.objects[slot] = cards[index]; });
}

function putOnBottom(state, ids) {
  for (const id of ids) {
    const index = state.objects.findIndex((object) => object.id === id);
    if (index < 0) continue;
    const [object] = state.objects.splice(index, 1);
    object.zone = 'library';
    state.objects.push(object);
  }
}

// ---------------------------------------------------------------- players
// Seats are kept in turn order in state.game.players. A player who loses
// leaves the game (800.4a) and is skipped for turns and priority (800.4j/k).

export function playersOf(state) {
  return state?.game?.players ?? PLAYERS;
}

function isEliminated(state, player) {
  return (state.game?.eliminated ?? []).includes(player);
}

export function livePlayers(state) {
  return playersOf(state).filter((player) => !isEliminated(state, player));
}

/** The next player in turn order who is still in the game. */
function nextLivePlayer(state, player) {
  const order = playersOf(state);
  const start = order.indexOf(player);
  for (let step = 1; step <= order.length; step += 1) {
    const candidate = order[(start + step) % order.length];
    if (!isEliminated(state, candidate)) return candidate;
  }
  return null;
}

function opponentsOf(state, player) {
  return livePlayers(state).filter((entry) => entry !== player);
}

/** 800.4j: when the active player has left, the next player in turn order receives priority. */
function firstPriority(state) {
  const { active } = state.game;
  return isEliminated(state, active) ? nextLivePlayer(state, active) : active;
}

// applyPlan reads its explicit inputs (amounts, damageTargetRefs, playerRefs,
// target bindings, resolved ids, ...) from the state it receives and keeps any
// that already exist. In the game loop that state persists between
// resolutions, so every resolution starts from a fresh set; otherwise a combat
// damage amount for operation 1 would become the amount of the next spell's
// operation 1. Board, life, mana, flags and the game stack are kept.
const PERSISTENT_STATE_KEYS = new Set(['objects', 'attachments', 'life', 'mana', 'flags', 'lifeGained', 'stack']);
const RESOLUTION_KEYS = Object.keys(createState()).filter((key) => !PERSISTENT_STATE_KEYS.has(key));

function resolutionDraft(state) {
  const draft = cloneGame(state);
  const fresh = createState();
  for (const key of RESOLUTION_KEYS) draft[key] = fresh[key];
  return draft;
}

function log(state, message) {
  // A running count of messages: the log keeps only the last 300, so the view
  // tells which entries are new by this number, not by the log's length.
  state.game.logSeq = (state.game.logSeq ?? state.game.log.length) + 1;
  state.game.log.push(message);
  if (state.game.log.length > 300) state.game.log.shift();
}

function numeric(value) {
  const parsed = Number(value);
  return value != null && value !== '' && Number.isFinite(parsed) ? parsed : null;
}

function typesFrom(line) {
  const prefix = String(line ?? '').split('—')[0].trim();
  return PERMANENT_TYPES.filter((type) => new RegExp(`\\b${type}s?\\b`, 'i').test(prefix));
}

function subtypesFrom(line) {
  if (!String(line ?? '').includes('—')) return [];
  return String(line).split('—')[1].trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function supertypesFrom(line) {
  const prefix = String(line ?? '').split('—')[0].toLowerCase();
  return KNOWN_SUPERTYPES.filter((type) => new RegExp(`\\b${type}\\b`, 'i').test(prefix));
}

function withoutReminders(text) {
  return String(text ?? '').replace(/\([^)]*\)/g, ' ');
}

// One keyword phrase on a keyword line: a few words, maybe with a cost or a
// number ("ward {2}", "toxic 1", "protection from black").
const KEYWORD_PHRASE = /^[a-z][a-z'-]*(?: [a-z][a-z'-]*){0,4}(?: (?:\{[^}]+\})+| \d+)?$/;

/**
 * Modelled combat keywords from keyword lines only: a line that is a keyword
 * ("Flying") or a comma-separated list of them, as printed ("Flying, haste",
 * "Flying, ward {2}"). A line with any part that isn't a keyword phrase (a
 * sentence, a level or station line like "9+ | Flying, first strike") gives
 * none; of a list, only the modelled keywords are taken.
 */
export function keywordsFrom(text) {
  const found = new Set();
  for (const raw of withoutReminders(text).split(/\r?\n/)) {
    const parts = raw.replace(/[.]/g, '').trim().toLowerCase().split(/\s*,\s*/);
    if (!parts.every((part) => KEYWORD_PHRASE.test(part))) continue;
    for (const part of parts) if (COMBAT_KEYWORDS.includes(part)) found.add(part);
  }
  return COMBAT_KEYWORDS.filter((keyword) => found.has(keyword));
}

const MUST_ATTACK = /^(?:this creature|[^,]+) attacks each combat if able$/;

/** "This creature attacks each combat if able." or goaded (701.15b). */
function mustAttack(state, object) {
  if (goadedBy(state, object).length) return true;
  return withoutReminders(cardFor(state, object.id)?.oracle_text ?? '').split(/\r?\n/)
    .some((line) => MUST_ATTACK.test(line.replace(/[.]/g, '').trim().toLowerCase()));
}

/**
 * 701.15a/b: a goaded creature, "until [the goading player's] next turn",
 * attacks each combat if able and attacks a player other than the goading
 * player if able. Returns the players goading it.
 */
function goadedBy(state, object) {
  return [...new Set((state.game.goads ?? []).filter((entry) => entry.id === object?.id).map((entry) => entry.by))];
}

function goad(state, object, player) {
  if (!object || object.zone !== 'battlefield') return;
  (state.game.goads ??= []).push({ id: object.id, by: player, turn: state.game.turn });
  log(state, `${player} goads ${object.name}`);
}

/** Goad effects end as the goading player's next turn begins. */
function expireGoads(state) {
  const active = state.game.active;
  state.game.goads = (state.game.goads ?? []).filter((entry) => !(entry.by === active && state.game.turn > entry.turn));
}

const CANT_BLOCK = "this creature can't block";
const cantBlock = (state, object) => withoutReminders(cardFor(state, object.id)?.oracle_text ?? '').split(/\r?\n/)
  .some((line) => line.replace(/[.]/g, '').trim().toLowerCase() === CANT_BLOCK);

export function unsupportedCombatFrom(text) {
  const lines = withoutReminders(text).split(/\r?\n/);
  const supported = new Set(COMBAT_KEYWORDS);
  const normalized = lines.map((line) => line.replace(/[.]/g, '').trim().toLowerCase());
  const rare = normalized.find((line) => UNSUPPORTED_KEYWORDS.includes(line));
  if (rare) return rare;
  const rest = lines.filter((_line, index) => (
    !supported.has(normalized[index])
    && !isSupportedAttackTrigger(normalized[index])
    // 508.1d requirement, enforced when attackers are declared.
    && !MUST_ATTACK.test(normalized[index])
    // "This creature can't block.": enforced when blockers are declared (509.1a).
    && normalized[index] !== CANT_BLOCK
  ));
  const match = rest.join(' ').match(UNSUPPORTED_COMBAT);
  return match ? match[0].toLowerCase() : null;
}

function hasKeyword(state, object, keyword) {
  if (!object) return false;
  // "lose [keyword] until end of turn" (Shadowspear) overrides every source of it.
  if (lostKeyword(state, object, keyword)) return false;
  // 702.62a: cast with suspend, it "gains haste until you lose control of ... the permanent".
  if (keyword === 'haste' && object.suspendHaste && object.suspendHaste === object.controller) return true;
  if ((object.abilities ?? []).includes(keyword)) return true;
  const card = cardFor(state, object.id);
  if (card?.keywords?.includes(keyword)) return true;
  // 122.1b: "A keyword counter on a permanent ... causes that object to gain that keyword."
  if ((object.counters?.[keyword] ?? 0) > 0) return true;
  // Keywords granted by attached Equipment ("Equipped creature has lifelink").
  return equipmentBonus(state, object).keywords.includes(keyword);
}

/**
 * 605.1a: "An activated ability is a mana ability if it meets all of the
 * following criteria: it doesn't require a target ..., it could add mana to a
 * player's mana pool when it resolves, it's not a loyalty ability ..., and its
 * cost and effect don't move any card to or from a library." 605.3b: it
 * "doesn't go on the stack". Ancient Tomb's "{T}: Add {C}{C}. This land deals
 * 2 damage to you." is one: the damage is part of the same ability.
 */
function isManaAbility(ability) {
  if (!ability) return false;
  const operations = planOperations(ability.plan);
  if (!operations.some((operation) => operation.type === 'ADD_MANA')) return false;
  if (/^[+−-]?\d+$/.test(String(ability.key ?? '').trim())) return false;
  const texts = [ability.key, ...operations.flatMap((operation) => [
    operation.actionText, ...Object.values(operation.params ?? {}),
  ])].filter((value) => typeof value === 'string');
  if (texts.some((text) => /\btarget\b/i.test(text))) return false;
  if (texts.some((text) => /\blibrary\b/i.test(text))) return false;
  return !operations.some((operation) => ['DRAW', 'MILL'].includes(operation.type));
}

/**
 * The resolution core records added mana as written ("{C}{C}"). A pool holds
 * one symbol per mana, so a pure run of symbols is split; any other wording
 * ("{G} or {U}", "X mana of any one color") stays whole and unusable until the
 * choice it needs is modelled.
 */
function poolSymbols(entries) {
  return (entries ?? []).flatMap((entry) => {
    const text = String(entry);
    const symbols = text.match(/\{[^}]+\}/g);
    return symbols && symbols.join('') === text.replace(/\s+/g, '') ? symbols : [text];
  });
}

function planOperations(plan) {
  return [
    ...(plan?.immediate ?? []),
    ...(plan?.layers ?? []).flatMap((layer) => layer.operations ?? []),
  ];
}

function emptyCombat() {
  return {
    attackers: [],
    // 802.3: each attacking creature attacks one chosen defending player.
    attackTargets: {},
    blocks: {},
    assignment: {},
    attackersDeclared: false,
    // 802.4: each defending player declares blockers, in APNAP order.
    blockersDeclaredBy: [],
    blockersDeclared: false,
    assigned: false,
    deathtouchDamage: [],
  };
}

/** Parse only the cost shapes measured in the corpus; everything else stays uncastable. */
export function parseCost(text) {
  const symbols = String(text ?? '').match(/\{[^}]+\}/g) ?? [];
  const mana = symbols.filter((symbol) => symbol !== '{T}' && symbol !== '{X}');
  return {
    symbols,
    mana,
    tap: symbols.includes('{T}'),
    hasX: symbols.includes('{X}'),
    unsupported: symbols.filter((symbol) => (
      symbol !== '{T}' && symbol !== '{X}' && !SIMPLE_SYMBOL.test(symbol)
    )),
  };
}

function manaCounts(pool) {
  const counts = Object.fromEntries(MANA_COLORS.map((color) => [color, 0]));
  for (const symbol of pool ?? []) {
    const match = /^\{([WUBRGC])\}$/.exec(String(symbol));
    if (match) counts[match[1]] += 1;
  }
  return counts;
}

function poolFromCounts(counts) {
  return MANA_COLORS.flatMap((color) => Array(counts[color]).fill(`{${color}}`));
}

// 106.6: mana with a spending restriction. Powerstone: "This mana can't be
// spent to cast a nonartifact spell." Such mana sits in the pool as
// "{C:artifact}" and pays only where the restriction allows (an artifact
// spell, any ability, any other payment); it's spent before unrestricted mana.
const RESTRICTED_MANA = /^\{([WUBRGC]):artifact\}$/;
const RESTRICTED_WORDING = /^this mana can't be spent to cast a nonartifact spell\.?$/i;

function restrictedCounts(pool) {
  const counts = Object.fromEntries(MANA_COLORS.map((color) => [color, 0]));
  for (const symbol of pool ?? []) {
    const match = RESTRICTED_MANA.exec(String(symbol));
    if (match) counts[match[1]] += 1;
  }
  return counts;
}

/** Whether restricted ("artifact only") mana may pay for casting this card. */
const restrictedManaPays = (card) => typesFrom(card?.type_line ?? '').includes('artifact');

/**
 * Deterministic payment: colored symbols first, then generic, in color order.
 * `allowRestricted: false` when casting a nonartifact spell.
 */
export function paymentPlan(cost, pool, xPaid = null, { allowRestricted = true } = {}) {
  const counts = manaCounts(pool);
  const restricted = restrictedCounts(pool);
  const take = (color) => {
    if (allowRestricted && restricted[color] > 0) { restricted[color] -= 1; return true; }
    if (counts[color] > 0) { counts[color] -= 1; return true; }
    return false;
  };
  const colored = [];
  const generic = [];
  for (const symbol of cost.mana) {
    if (/^\{\d+\}$/.test(symbol)) {
      for (let index = 0; index < Number(symbol.slice(1, -1)); index += 1) generic.push(symbol);
      continue;
    }
    const single = /^\{([WUBRGC])\}$/.exec(symbol);
    if (single) {
      colored.push(single[1]);
      continue;
    }
    const hybrid = /^\{([WUBRG])\/([WUBRG])\}$/.exec(symbol);
    if (hybrid) {
      colored.push([hybrid[1], hybrid[2]]);
      continue;
    }
    return null;
  }
  if (cost.hasX) {
    if (!Number.isInteger(xPaid) || xPaid < 0) return null;
    for (let index = 0; index < xPaid; index += 1) generic.push('{X}');
  }
  const available = (color) => counts[color] > 0 || (allowRestricted && restricted[color] > 0);
  for (const need of colored) {
    if (Array.isArray(need)) {
      const choice = need.find(available);
      if (!choice) return null;
      take(choice);
    } else if (!take(need)) {
      return null;
    }
  }
  for (let index = 0; index < generic.length; index += 1) {
    // Restricted mana first, so the unrestricted mana stays for other spells.
    const choice = (allowRestricted ? MANA_COLORS.find((color) => restricted[color] > 0) : null)
      ?? MANA_COLORS.find((color) => counts[color] > 0);
    if (!choice) return null;
    take(choice);
  }
  return [
    ...poolFromCounts(counts),
    ...MANA_COLORS.flatMap((color) => Array(restricted[color]).fill(`{${color}:artifact}`)),
  ];
}

/**
 * Game events since the last trigger check (damage dealt, permanents entering
 * or leaving, steps beginning, spells cast, lands tapped for mana). Triggered
 * abilities are matched against them; see the trigger section.
 */
function recordEvent(state, event) {
  (state.game.events ??= []).push({ ...event, turn: state.game.turn });
  // Noncombat damage, for the view's missiles (from the source to whatever took
  // the damage, targeted or not). Numbered so the view can tell what's new.
  if (event.type === 'damage' && !event.combat && event.amount > 0) {
    state.game.damageSeq = (state.game.damageSeq ?? 0) + 1;
    const feed = (state.game.damageFeed ??= []);
    feed.push({ seq: state.game.damageSeq, sourceId: event.sourceId ?? null, target: event.target, amount: event.amount });
    if (feed.length > 40) feed.splice(0, feed.length - 40);
  }
}

// ---------------------------------------------------------------- triggered abilities
// 603.2: "Whenever a game event or game state matches a triggered ability's
// trigger event, that ability automatically triggers." 603.3: its controller
// "puts it on the stack ... the next time a player would receive priority."
// 603.3b: several at once go on "in APNAP order". Only the trigger events
// listed in TRIGGER_EVENTS are recognized; any other trigger never fires, and
// the deck check says so. Within one player's triggers the order is the order
// they triggered (603.3b lets the player choose; that choice isn't offered).

const selfNames = (object) => {
  const name = String(object?.name ?? '').toLowerCase();
  return [name, name.split(',')[0]];
};
const SELF_WORDS = /^this (?:creature|artifact|enchantment|equipment|land|permanent|vehicle)$/;
const isSelfPhrase = (phrase, object) => SELF_WORDS.test(phrase) || selfNames(object).includes(phrase);

/** Returns bindings ({} or { amount, player }) when `event` fires the trigger `key` of `object`. */
function matchTrigger(state, key, object, event) {
  const text = key.toLowerCase().replace(/[.,]$/, '').trim();
  const controller = object.controller;
  let match;
  if (text === 'whenever a source you control deals damage to you') {
    return event.type === 'damage' && event.target === controller && event.sourceController === controller
      ? { amount: event.amount } : null;
  }
  if (text === 'whenever a source you control deals noncombat damage to an opponent') {
    return event.type === 'damage' && !event.combat && event.sourceController === controller
      && typeof event.target === 'string' && event.target !== controller
      ? { amount: event.amount, player: event.target } : null;
  }
  if (text === "whenever you're dealt damage" || text === 'whenever you are dealt damage') {
    return event.type === 'damage' && event.target === controller ? { amount: event.amount } : null;
  }
  if ((match = /^when(?:ever)? (.+) enters$/.exec(text)) && isSelfPhrase(match[1], object)) {
    return event.type === 'enters' && event.objectId === object.id ? {} : null;
  }
  if (text === 'whenever a nonbasic land an opponent controls enters') {
    if (event.type !== 'enters') return null;
    const entered = findObject(state, event.objectId);
    return entered && entered.types.includes('land') && !(entered.supertypes ?? []).includes('basic')
      && entered.controller !== controller ? {} : null;
  }
  if ((match = /^at the beginning of your (upkeep|draw step|end step)$/.exec(text))) {
    const step = { upkeep: 'upkeep', 'draw step': 'draw', 'end step': 'end' }[match[1]];
    return event.type === 'step' && event.step === step && event.active === controller ? {} : null;
  }
  if ((match = /^at the beginning of (?:the|each) (upkeep|end step)$/.exec(text))) {
    const step = { upkeep: 'upkeep', 'end step': 'end' }[match[1]];
    return event.type === 'step' && event.step === step ? { player: event.active } : null;
  }
  if (text === 'whenever a player casts a spell') {
    return event.type === 'cast' ? { player: event.controller } : null;
  }
  if (text === 'whenever you cast a spell') {
    return event.type === 'cast' && event.controller === controller ? {} : null;
  }
  if (text === 'whenever you cast an instant or sorcery spell') {
    return event.type === 'cast' && event.controller === controller
      && (event.types.includes('instant') || event.types.includes('sorcery')) ? {} : null;
  }
  if (text === 'whenever a player taps a land for mana') {
    return event.type === 'tapForMana' ? { player: event.controller } : null;
  }
  if ((match = /^whenever (.+) becomes tapped$/.exec(text)) && isSelfPhrase(match[1], object)) {
    return event.type === 'tapped' && event.objectId === object.id ? {} : null;
  }
  return null;
}

/** Whether a trigger wording is one of the events above (for deck reports). */
export function triggerEventModelled(key, name = '') {
  const object = { name, controller: 'you', id: -1 };
  const text = key.toLowerCase().replace(/[.,]$/, '').trim();
  const probes = [
    { type: 'damage', target: 'you', sourceController: 'you', amount: 1 },
    { type: 'enters', objectId: -1 },
    ...['upkeep', 'draw', 'end'].map((step) => ({ type: 'step', step, active: 'you' })),
    { type: 'cast', controller: 'you', types: ['instant'] },
    { type: 'tapForMana', controller: 'you' },
    { type: 'tapped', objectId: -1 },
  ];
  if (text === 'whenever a nonbasic land an opponent controls enters') return true;
  if (text === 'whenever a source you control deals noncombat damage to an opponent') return true;
  const fake = { objects: [], game: {} };
  return probes.some((event) => matchTrigger(fake, text, object, event) != null);
}

/**
 * 603.4: "When/Whenever/At [trigger event], if [condition], [effect]" checks
 * the condition when the event happens and again on resolution. Returns
 * { condition } (possibly null) or { unsupported } for a condition this
 * engine can't evaluate; such a trigger never fires.
 */
function interveningCondition(line, key) {
  const start = line.toLowerCase().indexOf(key.toLowerCase());
  const rest = start < 0 ? '' : line.slice(start + key.length).replace(/^,\s*/, '');
  const match = /^if ([^,]+),/i.exec(rest);
  if (!match) return { condition: null };
  const text = match[1].toLowerCase().trim();
  if (/^this (?:artifact|creature|land|permanent) is tapped$/.test(text)) return { condition: 'selfTapped' };
  if (text === "it's not their turn") return { condition: 'notTheirTurn' };
  if (text === 'no creatures are on the battlefield') return { condition: 'noCreatures' };
  if (text === "you didn't play a card from exile this turn") return { condition: 'notPlayedFromExile' };
  return { unsupported: match[1] };
}

// Triggered abilities resolved by their exact text (see resolveScript):
//   The Rollercrusher Ride: "When The Rollercrusher Ride enters, it deals X
//    damage to each of up to X target creatures." 107.3m: X is the X paid for
//    the spell that became this permanent (0 if it wasn't cast).
//   Volcano Hellion: "When this creature enters, it deals an amount of damage
//    of your choice to you and target creature. The damage can't be prevented."
//   Enchanter's Bane: "At the beginning of your end step, target enchantment
//    deals damage equal to its mana value to its controller unless that player
//    sacrifices it."
const TRIGGER_SCRIPTS = [
  { kind: 'xDamageUpToX', re: /^when .+? enters, it deals x damage to each of up to x target creatures\.?$/i },
  { kind: 'chosenDamageYouAndTarget', re: /^when this creature enters, it deals an amount of damage of your choice to you and target creature\. the damage can't be prevented\.?$/i },
  { kind: 'enchantmentPunisher', re: /^at the beginning of your end step, target enchantment deals damage equal to its mana value to its controller unless that player sacrifices it\.?$/i },
  // Way of the Pyromancer: "When Way of the Pyromancer enters, empower Jace 2."
  { kind: 'empowerJace', re: /^when .+? enters, empower jace (\d+)\.?$/i },
  // Dissection Tools: "When this Equipment enters, manifest dread, then attach this Equipment to that creature."
  { kind: 'manifestDreadAttach', re: /^when this equipment enters, manifest dread, then attach this equipment to that creature\.?$/i },
];

/** The top `count` cards of a player's library (first = top). */
const libraryTop = (state, player, count) => state.objects
  .filter((object) => object.zone === 'library' && object.controller === player).slice(0, count);

function triggerScript(group) {
  const text = String(group?.text ?? '').replace(/\s*\([^)]*\)/g, '').trim();
  const found = TRIGGER_SCRIPTS.find((entry) => entry.re.test(text));
  if (!found) return null;
  const count = found.re.exec(text)?.[1];
  return { kind: found.kind, ...(count != null ? { count: Number(count) } : {}) };
}

// ---------------------------------------------------------------- planeswalkers
// 306.5b: a planeswalker has loyalty counters. 606.3: a loyalty ability may be
// activated "only during their main phase, when the stack is empty" and only
// if no loyalty ability of that permanent was activated this turn. 606.4: its
// cost is adding or removing loyalty counters; 606.6: a negative cost can't be
// paid with fewer counters. 704.5i: 0 loyalty → graveyard. 120.3c: damage to
// a planeswalker removes that many loyalty counters. 506.3/508.1b: it can be
// attacked. Effects recognized by exact wording: "Surveil N", "Draw a card",
// "Draw N cards", "Add {R}" (mana symbols).
const LOYALTY_LINE = /^\[([+−-]?)(\d+)\]: (.+?)\.?$/;
const GRANTED_LOYALTY = /^planeswalkers you control have "\[([+−-]?)(\d+)\]: (.+?)\.?"\.?$/im;

function loyaltyEffect(text) {
  const clean = text.trim().replace(/\.$/, '');
  let match = /^surveil (\d+)$/i.exec(clean);
  if (match) return { kind: 'surveil', count: Number(match[1]) };
  if (/^draw a card$/i.test(clean)) return { kind: 'draw', count: 1 };
  match = /^draw (two|three|\d+) cards$/i.exec(clean);
  if (match) return { kind: 'draw', count: countOf(match[1]) };
  match = /^add ((?:\{[WUBRGC]\})+)$/i.exec(clean);
  if (match) return { kind: 'mana', symbols: match[1].match(/\{[^}]+\}/g) };
  return null;
}

const isPlaneswalker = (object) => (object?.types ?? []).includes('planeswalker');
const loyaltyOf = (object) => object?.counters?.loyalty ?? 0;

/** The loyalty abilities a planeswalker has: its own lines and ones granted by permanents its controller controls. */
function loyaltyAbilities(state, object) {
  if (!isPlaneswalker(object)) return [];
  const lines = String(cardFor(state, object.id)?.oracle_text ?? '').split('\n').map((line) => line.trim());
  for (const other of state.objects) {
    if (other.zone !== 'battlefield' || other.controller !== object.controller) continue;
    const granted = GRANTED_LOYALTY.exec(String(cardFor(state, other.id)?.oracle_text ?? ''));
    if (granted) lines.push(`[${granted[1]}${granted[2]}]: ${granted[3]}`);
  }
  return lines.map((line) => LOYALTY_LINE.exec(line)).filter(Boolean).map((match, index) => ({
    index,
    change: (match[1] === '+' ? 1 : match[1] ? -1 : 0) * Number(match[2]),
    text: match[3],
    label: `[${match[1] === '-' ? '−' : match[1]}${match[2]}]: ${match[3]}`,
    effect: loyaltyEffect(match[3]),
  }));
}

/**
 * A triggered ability this game would only half apply: an X it can't compute
 * ("where X is the number of descent counters"), a punisher "unless" choice,
 * or a payment whose cost isn't plain mana symbols. Such triggers don't fire.
 */
function triggerUnsupported(group) {
  if (triggerScript(group)) return null;
  const all = planOperations(group.plan).map((operation) => `${operation.actionText ?? ''} ${operation.raw ?? ''} ${JSON.stringify(operation.params ?? {})}`).join(' ');
  // X counted from counters on the source is computed (bindCounterX).
  const counterX = COUNTER_X.test(all);
  for (const operation of planOperations(group.plan)) {
    const words = `${operation.actionText ?? ''} ${operation.raw ?? ''}`;
    if ((operation.params?.amount === 'X' || /\bwhere x is\b/i.test(words)) && !counterX) return 'its X is not modelled';
    const cost = String(operation.params?.cost ?? '');
    if (['PAY_MANA', 'OPTIONAL_PAY_COST'].includes(operation.type)
      && !/^(?:\{[WUBRGCE\d]\})+$/.test(cost) && !(counterX && /^\{X\}/i.test(cost))) return 'its payment is not modelled';
  }
  if (/\bunless\b/i.test(group.text)) return 'its "unless" choice is not modelled';
  const unsafe = planOperations(group.plan).length ? unsafePlan(group.plan, group.text) : null;
  if (unsafe) return unsafe;
  return null;
}

/**
 * Visions of Phyrexia: "if you didn't play a card from exile this turn".
 * 305.1/601: playing a card is playing a land or casting it; a copy isn't a card.
 */
function markPlayedFromExile(state, player, object, permit = null) {
  if (object.isCopy) return;
  (state.game.playedFromExile ??= {})[player] = state.game.turn;
  // Voltaic Visionary: "When you play a card exiled with this creature, transform this creature."
  const source = permit?.sourceId != null ? findObject(state, permit.sourceId) : null;
  if (source?.zone === 'battlefield' && source.controller === player
    && TRANSFORM_ON_PLAY.test(String(cardFor(state, source.id)?.oracle_text ?? ''))) {
    // 603.3: it goes on the stack the next time a player would receive priority,
    // so above the spell that was cast (see flushDeferredTriggers).
    (state.game.deferredTriggers ??= []).push({
      id: `item-${state.game.nextStackId++}`, name: `${source.name} (transform)`, controller: player, kind: 'trigger',
      sourceId: source.id, plan: { immediate: [], layers: [] }, targets: {}, cost: '', script: { kind: 'transformSelf' },
    });
    log(state, `${source.name}'s ability triggers: ${object.name} was played from exile`);
  }
}

function flushDeferredTriggers(state) {
  for (const item of state.game.deferredTriggers ?? []) state.stack.push(item);
  if (state.game.deferredTriggers?.length) state.game.passed = [];
  state.game.deferredTriggers = [];
}

const TRANSFORM_ON_PLAY = /^when you play a card exiled with this creature, transform this creature\.?$/im;

function conditionHolds(state, condition, sourceId, bindings) {
  if (!condition) return true;
  if (condition === 'notPlayedFromExile') {
    const controller = findObject(state, sourceId)?.controller;
    return state.game.playedFromExile?.[controller] !== state.game.turn;
  }
  if (condition === 'selfTapped') return Boolean(findObject(state, sourceId)?.status?.tapped);
  if (condition === 'notTheirTurn') return bindings.player != null && bindings.player !== state.game.active;
  if (condition === 'noCreatures') {
    return !state.objects.some((object) => object.zone === 'battlefield' && object.types.includes('creature'));
  }
  return false;
}

function apnapRank(state, player) {
  const order = playersOf(state);
  const start = order.indexOf(state.game.active);
  return (order.indexOf(player) - start + order.length) % order.length;
}

function collectTriggers(state) {
  const events = state.game.events ?? [];
  state.game.events = [];
  if (!events.length) return;
  const found = [];
  for (const event of events) {
    for (const object of state.objects) {
      if (object.zone !== 'battlefield') continue;
      const card = cardFor(state, object.id);
      if (!card) continue;
      plansFor(card).triggerGroups.forEach((group, index) => {
        const bindings = matchTrigger(state, group.key, object, event);
        if (!bindings) return;
        const intervening = interveningCondition(group.text, group.key);
        if (intervening.unsupported) {
          log(state, `${object.name}: trigger condition "${intervening.unsupported}" is not modelled; it does nothing`);
          return;
        }
        const half = triggerUnsupported(group);
        if (half) {
          log(state, `${object.name}'s triggered ability is not modelled (${half}); it does nothing`);
          return;
        }
        if (!conditionHolds(state, intervening.condition, object.id, bindings)) return;
        // "This ability triggers only once each turn."
        if (/this ability triggers only once each turn/i.test(group.text)) {
          const tag = `${object.id}:${index}`;
          const fired = (state.game.triggeredThisTurn ??= {});
          if (fired[tag] === state.game.turn) return;
          fired[tag] = state.game.turn;
        }
        found.push({
          sourceId: object.id, controller: object.controller, index, bindings,
          condition: intervening.condition, name: object.name,
        });
      });
    }
  }
  // 702.192a Paradigm: "at the beginning of each of your precombat main phases
  // for the rest of the game, create a copy of this object in exile. You may
  // cast the copy without paying its mana cost" (a delayed triggered ability).
  for (const event of events) {
    if (event.type !== 'step' || event.step !== 'main1') continue;
    for (const paradigm of state.game.paradigms ?? []) {
      if (paradigm.player !== event.active || isEliminated(state, paradigm.player)) continue;
      found.push({
        sourceId: paradigm.objectId, controller: paradigm.player, index: -1, bindings: {},
        condition: null, name: `${paradigm.name} (paradigm)`, paradigm,
      });
    }
  }
  // 702.62a: "At the beginning of your upkeep, if this card is suspended,
  // remove a time counter from it." (It triggers from exile.)
  for (const event of events) {
    if (event.type !== 'step' || event.step !== 'upkeep') continue;
    for (const object of state.objects) {
      if (object.controller !== event.active || !isSuspended(state, object)) continue;
      found.push({ sourceId: object.id, controller: object.controller, index: -1, bindings: {}, condition: null, name: `${object.name} (suspend)`, suspend: true });
    }
  }
  if (!found.length) return;
  // APNAP: the active player's triggers go on the stack first (resolve last).
  found.sort((a, b) => apnapRank(state, a.controller) - apnapRank(state, b.controller));
  (state.game.pendingTriggers ??= []).push(...found);
  for (const entry of found) log(state, `${entry.name}'s ability triggers`);
}

/** Item for the stack, with "that many" / "that player" bound from the event. */
function triggerItem(state, entry, targets) {
  if (entry.suspend) {
    return {
      id: `item-${state.game.nextStackId++}`, name: entry.name, controller: entry.controller, kind: 'trigger',
      sourceId: entry.sourceId, plan: { immediate: [], layers: [] }, targets: {}, amounts: {}, cost: '',
      script: { kind: 'suspendTick' },
    };
  }
  if (entry.paradigm) {
    return {
      id: `item-${state.game.nextStackId++}`, name: entry.name, controller: entry.controller, kind: 'trigger',
      sourceId: entry.sourceId, plan: { immediate: [], layers: [] }, targets: {}, amounts: {}, cost: '',
      script: { kind: 'paradigm', card: entry.paradigm.card },
    };
  }
  const card = cardFor(state, entry.sourceId);
  const group = plansFor(card).triggerGroups[entry.index];
  const item = {
    id: `item-${state.game.nextStackId++}`,
    name: entry.name,
    controller: entry.controller,
    kind: 'trigger',
    sourceId: entry.sourceId,
    plan: group.plan,
    targets: { ...targets },
    amounts: {},
    condition: entry.condition,
    bindings: entry.bindings,
    cost: '',
    label: group.label,
    text: group.text,
  };
  const script = triggerScript(group);
  if (script) {
    item.script = script;
    if (script.kind === 'xDamageUpToX') item.x = state.game.enteredX?.[entry.sourceId] ?? 0;
    return item;
  }
  // "..., you may put that many charge counters ...": the core applies it
  // without asking unless the operation itself is an optional payment, so the
  // game asks first (see resolveTop).
  const start = group.text.toLowerCase().indexOf(group.key.toLowerCase());
  const effect = (start < 0 ? '' : group.text.slice(start + group.key.length))
    .replace(/^,\s*/, '').replace(/^if [^,]+,\s*/i, '');
  const asksItself = planOperations(group.plan).some((operation) => (
    ['OPTIONAL_PAY_COST', 'PAY_MANA'].includes(operation.type) || operation.params?.optional === true));
  if (/^you may\b/i.test(effect) && !asksItself) {
    item.optional = effect.split(/(?<=\.)\s/)[0].trim();
  }
  for (const operation of planOperations(group.plan)) {
    const words = `${operation.actionText ?? ''} ${JSON.stringify(operation.params ?? {})}`;
    if (entry.bindings.amount != null && /\bthat (?:many|much)\b|\bthat amount\b/i.test(words)) {
      item.amounts[operation.id] = entry.bindings.amount;
    }
    if (entry.bindings.player != null && /\bthat player\b|\bthem\b|\bthey\b/i.test(words)
      && item.targets[operation.id] == null) {
      item.targets[operation.id] = entry.bindings.player;
    }
  }
  return item;
}

function triggerFields(state, entry) {
  if (entry.paradigm || entry.suspend) return [];
  const card = cardFor(state, entry.sourceId);
  const group = plansFor(card).triggerGroups[entry.index];
  const source = findObject(state, entry.sourceId);
  const script = triggerScript(group);
  if (script) return scriptedTriggerFields(state, script, source, entry);
  return describePlanTargets(state, group.plan, source, entry.controller);
}

/** Target fields of the scripted triggers; "up to X" is one field with several distinct picks (115.3). */
function scriptedTriggerFields(state, script, source, entry) {
  const sourceRef = targetSource(source, entry.controller);
  const objectOptions = (text, damaged = true) => candidateObjectIds(state, text, null, damaged, sourceRef)
    .map((id) => findObject(state, id))
    .filter(Boolean)
    .map((object) => ({ value: object.id, label: `${object.name} (#${object.id}, ${object.zone})` }));
  if (script.kind === 'xDamageUpToX') {
    const x = state.game.enteredX?.[entry.sourceId] ?? 0;
    if (!x) return [];
    return [{
      opId: 'targets', text: `each of up to ${x} target creature${x === 1 ? '' : 's'}`,
      options: objectOptions('target creature'), required: false, multiple: true, min: 0, max: x,
    }];
  }
  if (script.kind === 'chosenDamageYouAndTarget') {
    return [{ opId: 'creature', text: 'target creature', options: objectOptions('target creature'), required: true }];
  }
  if (script.kind === 'enchantmentPunisher') {
    return [{ opId: 'enchantment', text: 'target enchantment', options: objectOptions('target enchantment', false), required: true }];
  }
  return [];
}

/** Put waiting triggers on the stack; stop at one whose controller must pick targets. */
function placeTriggers(state) {
  const queue = state.game.pendingTriggers ?? [];
  while (queue.length) {
    if (state.game.result || state.game.pendingChoice || state.game.commanderChoices?.length) return;
    const entry = queue[0];
    const fields = triggerFields(state, entry);
    // 603.3d: "If a choice is required when the triggered ability goes on the
    // stack but no legal choices can be made for it ... the ability is removed."
    if (fields.some((field) => field.required && !field.options.length && !/\bup to\b/i.test(field.text))) {
      log(state, `${entry.name}'s ability has no legal target and is removed`);
      queue.shift();
      continue;
    }
    const targets = {};
    for (const field of fields) {
      // "up to N": with no candidates the only choice is none.
      if (field.multiple) {
        if (!field.options.length) targets[field.opId] = [];
      } else if (field.options.length === 1) {
        targets[field.opId] = field.options[0].value;
      }
    }
    if (fields.some((field) => targets[field.opId] == null)) return;
    queue.shift();
    const item = triggerItem(state, entry, targets);
    state.stack.push(item);
    state.game.passed = [];
    log(state, `${entry.name}'s ability goes on the stack`);
  }
}

export function processTriggers(state) {
  if (state.game.step === 'mulligan') return state;
  collectTriggers(state);
  placeTriggers(state);
  return state;
}

function triggerTargetActions(state) {
  const entry = state.game.pendingTriggers?.[0];
  if (!entry) return [];
  const fields = triggerFields(state, entry);
  return [{
    type: 'putTrigger', player: entry.controller, objectId: entry.sourceId,
    label: `${entry.name}: choose targets for its triggered ability`, fields,
  }];
}

function takeTriggerTargets(draft, action) {
  const entry = draft.game.pendingTriggers[0];
  if (action.type !== 'putTrigger') return `${entry.controller} must choose targets for ${entry.name}'s ability`;
  if (action.player !== entry.controller) return `${entry.controller} chooses these targets`;
  const targets = {};
  for (const field of triggerFields(draft, entry)) {
    const value = action.targets?.[field.opId];
    if (field.multiple) {
      // 115.3: the same object can't be chosen more than once for one "target".
      const list = Array.isArray(value) ? value : value == null ? [] : [value];
      const picked = list.map((entry) => field.options.find((option) => String(option.value) === String(entry))?.value);
      if (picked.some((entry) => entry == null) || new Set(picked).size !== picked.length
        || picked.length < field.min || picked.length > field.max) {
        return `Choose ${field.min}-${field.max} different targets for "${field.text}"`;
      }
      targets[field.opId] = picked;
      continue;
    }
    if (value == null || !field.options.some((option) => String(option.value) === String(value))) {
      return `Choose a legal target for "${field.text}"`;
    }
    targets[field.opId] = field.options.find((option) => String(option.value) === String(value)).value;
  }
  draft.game.pendingTriggers.shift();
  draft.stack.push(triggerItem(draft, entry, targets));
  draft.game.passed = [];
  log(draft, `${entry.name}'s ability goes on the stack`);
  return null;
}

// ---------------------------------------------------------------- non-mana costs
// Activation costs ("{2}{R}, {T}, Discard a card") and additional spell costs
// ("As an additional cost to cast this spell, discard a card") beyond mana and
// {T}. 601.2h: "Partial payments are not allowed. Unpayable costs can't be
// paid." 118.3: "A player can't pay a cost without having the necessary
// resources to pay it fully." A wording not listed here makes the ability or
// spell unavailable instead of being half paid.

const COUNT_WORDS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const countOf = (word) => COUNT_WORDS[String(word).toLowerCase()] ?? (Number.isInteger(Number(word)) ? Number(word) : null);

function parseCostPart(part, card) {
  const text = part.trim().replace(/\.$/, '');
  const name = String(card?.name ?? '').split(' // ')[0];
  const isSelf = (words) => /^this \w+$/i.test(words) || words === name || (name && name.startsWith(`${words},`));
  let match = /^discard (a|an|one|two|three|\d+) cards?$/i.exec(text);
  if (match) return { kind: 'discard', count: countOf(match[1]), text };
  match = /^sacrifice (.+)$/i.exec(text);
  if (match && isSelf(match[1])) return { kind: 'sacrificeSelf', text };
  match = /^sacrifice (a|an|another) (.+)$/i.exec(text);
  if (match) {
    const types = match[2].split(/,\s*(?:or\s+)?|\s+or\s+/).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    if (types.length && types.every((type) => PERMANENT_TYPES.includes(type))) {
      return { kind: 'sacrifice', types, another: match[1].toLowerCase() === 'another', text };
    }
    return null;
  }
  match = /^remove (x|a|an|one|two|three|four|five|\d+) (.+?) counters? from (.+)$/i.exec(text);
  if (match && isSelf(match[3])) {
    const count = match[1].toLowerCase() === 'x' ? 'X' : countOf(match[1]);
    return { kind: 'removeCounters', count, counter: match[2].toLowerCase(), text };
  }
  match = /^pay (\d+) life$/i.exec(text);
  if (match) return { kind: 'life', amount: Number(match[1]), text };
  if (/^pay life equal to the number of colors in your commanders?'? color identity$/i.test(text)) {
    return { kind: 'life', amount: 'identity', text };
  }
  return null;
}

/** Non-mana parts of an activation cost (the text before the colon). */
function parseExtraCosts(key, card) {
  const pieces = [];
  for (const raw of String(key ?? '').split(/,\s*/)) {
    // "Sacrifice an artifact, creature, or land" is one part split by commas.
    if (pieces.length && /^(?:or\s+)?[a-z]/.test(raw) && !/^\{/.test(raw)) {
      pieces[pieces.length - 1] += `, ${raw}`;
    } else {
      pieces.push(raw);
    }
  }
  const parts = [];
  const unsupported = [];
  for (const piece of pieces) {
    const trimmed = piece.trim();
    if (!trimmed || /^(?:\{[^}]+\})+$/.test(trimmed)) continue;
    // Keyword-style prefixes such as "Threshold — {R}" keep only the cost.
    const clean = trimmed.replace(/^[A-Z][\w' ]+ — /, '');
    if (/^(?:\{[^}]+\})+$/.test(clean)) continue;
    const parsed = parseCostPart(clean, card);
    if (parsed) parts.push(parsed);
    else unsupported.push(clean);
  }
  return { parts, unsupported };
}

/**
 * "As an additional cost to cast this spell, discard a card." Alternatives
 * joined by "or" ("sacrifice an artifact or discard a card") become separate
 * ways to cast the spell.
 */
function additionalCostsFrom(effects) {
  const effectIds = new Set();
  const alternatives = [];
  const unsupported = [];
  for (const effect of effects) {
    const match = /^as an additional cost to cast this spell,\s*(.+?)\.?$/i.exec(String(effect.raw ?? '').trim());
    if (!match) continue;
    effectIds.add(effect.id);
    const options = match[1].split(/\s+or\s+(?=discard|sacrifice|pay|exile|tap|reveal)/i);
    for (const option of options) {
      const parsed = parseCostPart(option, null);
      if (parsed && parsed.kind !== 'sacrificeSelf' && parsed.kind !== 'removeCounters') alternatives.push([parsed]);
      else unsupported.push(option.trim());
    }
  }
  return { effectIds, alternatives: alternatives.length ? alternatives : [[]], unsupported };
}

function lifeCost(state, part, actor) {
  if (part.amount !== 'identity') return part.amount;
  // 903.4f: without a commander the number of colors is undefined; "Costs that
  // refer to that quality are unpayable."
  const ids = Object.entries(state.game.commanders ?? {}).filter(([, owner]) => owner === actor).map(([id]) => id);
  if (!ids.length) return null;
  const colors = new Set(ids.flatMap((id) => state.game.cards[id]?.color_identity ?? []));
  return colors.size;
}

function sacrificeCandidates(state, part, actor, sourceId) {
  return state.objects.filter((object) => object.zone === 'battlefield' && object.controller === actor
    && (!part.another || object.id !== sourceId)
    && part.types.some((type) => (object.types ?? []).includes(type)));
}

/**
 * What the player must choose to pay `parts`, or why they can't. Returns
 * { error } or { choices: [{ key, kind, count, min, max, options }] }.
 */
function extraCostChoices(state, parts, actor, sourceId, { excludeIds = [] } = {}) {
  const choices = [];
  const source = sourceId == null ? null : findObject(state, sourceId);
  for (const [index, part] of parts.entries()) {
    const key = `${part.kind}${index}`;
    if (part.kind === 'discard') {
      const hand = state.objects.filter((object) => object.zone === 'hand' && object.controller === actor
        && !excludeIds.includes(object.id));
      if (hand.length < part.count) return { error: `Needs ${part.count} card${part.count === 1 ? '' : 's'} to discard` };
      choices.push({ key, kind: 'discard', min: part.count, max: part.count, label: part.text,
        options: hand.map((object) => ({ value: object.id, label: object.name })) });
    } else if (part.kind === 'sacrifice') {
      const options = sacrificeCandidates(state, part, actor, sourceId);
      if (!options.length) return { error: `Nothing to ${part.text.toLowerCase()}` };
      choices.push({ key, kind: 'sacrifice', min: 1, max: 1, label: part.text,
        options: options.map((object) => ({ value: object.id, label: object.name })) });
    } else if (part.kind === 'sacrificeSelf') {
      if (!source || source.zone !== 'battlefield') return { error: 'The source must be on the battlefield' };
    } else if (part.kind === 'removeCounters') {
      const have = source?.counters?.[part.counter] ?? 0;
      if (part.count === 'X') {
        choices.push({ key, kind: 'x', min: 0, max: have, label: `X (${part.counter} counters to remove, ${have} available)` });
      } else if (have < part.count) {
        return { error: `Needs ${part.count} ${part.counter} counter${part.count === 1 ? '' : 's'}` };
      }
    } else if (part.kind === 'life') {
      const amount = lifeCost(state, part, actor);
      if (amount == null) return { error: 'Without a commander this cost is unpayable (903.4f)' };
      // 119.4: only "if their life total is greater than or equal to the amount of the payment".
      if (amount > 0 && (state.life[actor] ?? 0) < amount) return { error: `Needs ${amount} life to pay` };
    }
  }
  return { choices };
}

/** Pays the parts with the player's picks (`given` keyed like the choices). Returns { error } or { x }. */
function payExtraCosts(draft, parts, actor, sourceId, given = {}) {
  const check = extraCostChoices(draft, parts, actor, sourceId);
  if (check.error) return { error: check.error };
  const picks = {};
  for (const choice of check.choices) {
    const raw = given[choice.key];
    if (choice.kind === 'x') {
      const x = Number(raw);
      if (!Number.isInteger(x) || x < choice.min || x > choice.max) return { error: `Choose X from ${choice.min} to ${choice.max}` };
      picks[choice.key] = x;
      continue;
    }
    const ids = [...new Set((Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map(Number))];
    if (ids.length < choice.min || ids.length > choice.max
      || ids.some((id) => !choice.options.some((option) => option.value === id))) {
      return { error: `${choice.label}: choose ${choice.min === choice.max ? choice.min : `${choice.min}-${choice.max}`}` };
    }
    picks[choice.key] = ids;
  }
  let x = null;
  const owners = draft.game.owners ?? {};
  const toGraveyard = (object) => {
    object.zone = 'graveyard';
    object.controller = owners[object.id] ?? object.controller;
    object.status = { tapped: false, attacking: false, blocking: false };
    object.damage = 0;
  };
  for (const [index, part] of parts.entries()) {
    const key = `${part.kind}${index}`;
    if (part.kind === 'discard') {
      for (const id of picks[key]) {
        const card = findObject(draft, id);
        toGraveyard(card);
        log(draft, `${actor} discards ${card.name}`);
      }
    } else if (part.kind === 'sacrifice' || part.kind === 'sacrificeSelf') {
      const ids = part.kind === 'sacrificeSelf' ? [Number(sourceId)] : picks[key];
      for (const id of ids) {
        const object = findObject(draft, id);
        toGraveyard(object);
        recordEvent(draft, { type: 'leaves', objectId: object.id, to: 'graveyard', sacrificed: true });
        log(draft, `${actor} sacrifices ${object.name}`);
      }
    } else if (part.kind === 'removeCounters') {
      const source = findObject(draft, sourceId);
      const count = part.count === 'X' ? picks[key] : part.count;
      if (part.count === 'X') x = count;
      source.counters[part.counter] = (source.counters[part.counter] ?? 0) - count;
      if (source.counters[part.counter] <= 0) delete source.counters[part.counter];
      log(draft, `${actor} removes ${count} ${part.counter} counter${count === 1 ? '' : 's'} from ${source.name}`);
    } else if (part.kind === 'life') {
      const amount = lifeCost(draft, part, actor);
      draft.life[actor] -= amount;
      log(draft, `${actor} pays ${amount} life`);
    }
  }
  return { x };
}

/**
 * "Activate only ..." restrictions. 602.5d: "Activate only as a sorcery" means
 * sorcery timing. Unknown restrictions keep the ability unavailable.
 */
function restrictionProblem(state, ability, object, actor) {
  for (const text of ability.restrictions ?? []) {
    const line = text.replace(/\.$/, '').toLowerCase();
    // A scripted ability's own sentence the parser listed as a restriction
    // ("You may choose new targets for the copy.") is part of its effect.
    if (!line.startsWith('activate only') && abilityScript(ability)) continue;
    // A spending restriction on the mana it adds, not on activating it (106.6).
    if (RESTRICTED_WORDING.test(text.trim())) continue;
    if (SUSPENDED_ONLY.test(text.trim())) {
      if (!isSuspended(state, object)) return 'Only while this card is suspended';
      continue;
    }
    if (line === 'activate only during your turn') {
      if (state.game.active !== actor) return 'Only during your turn';
    } else if (line === 'activate only as a sorcery') {
      if (state.game.active !== actor || !MAIN_STEPS.has(state.game.step) || state.stack.length) return 'Only as a sorcery';
    } else if (line === 'activate only if there are seven or more cards in your graveyard') {
      const count = state.objects.filter((entry) => entry.zone === 'graveyard' && entry.controller === actor).length;
      if (count < 7) return 'Needs seven or more cards in your graveyard';
    } else if (line === 'activate only once each turn') {
      const key = `${object.id}:${ability.index}`;
      if (state.game.activatedThisTurn?.[key] === state.game.turn) return 'Already activated this turn';
    } else {
      return `Restriction not modelled: ${text}`;
    }
  }
  return null;
}

/**
 * "it deals 2 damage to any target and 1 damage to you" is parsed as one
 * DAMAGE operation whose target text still contains the second part, and the
 * core applies only the first. The game splits it into two DAMAGE operations
 * with the same wording, so both parts are dealt (and both are recorded as
 * damage events). The plan objects themselves come from the analyzer; only
 * this copy changes.
 */
function splitCompoundDamage(plan) {
  if (!plan) return plan;
  let changed = false;
  const split = (operations) => operations.flatMap((operation) => {
    const target = String(operation.params?.target ?? '');
    const match = operation.type === 'DAMAGE' && /^(.+?) and (\d+) damage to (.+)$/i.exec(target);
    if (!match) return [operation];
    changed = true;
    const source = String(operation.actionText ?? '').replace(/\s+deals?\s+\d+\s+damage\b.*$/i, '');
    const first = {
      ...operation,
      params: { ...operation.params, target: match[1] },
      actionText: `${source} deals ${operation.params.amount} damage to ${match[1]}`,
    };
    const second = {
      ...operation,
      id: 1000 + Number(operation.id),
      params: { ...operation.params, amount: Number(match[2]), target: match[3] },
      actionText: `${source} deals ${match[2]} damage to ${match[3]}`,
    };
    return [first, second];
  });
  const next = {
    ...plan,
    immediate: split(plan.immediate ?? []),
    layers: (plan.layers ?? []).map((layer) => ({ ...layer, operations: split(layer.operations ?? []) })),
  };
  return changed ? next : plan;
}

/**
 * "Draw two cards and create two Treasure tokens." reaches the game as a DRAW
 * operation only (measured on Big Score and Unexpected Windfall). The game
 * splits off the token creation as its own CREATE_TOKEN operation, which the
 * core then applies.
 */
function splitDrawAndCreate(plan) {
  if (!plan) return plan;
  let changed = false;
  const split = (operations) => operations.flatMap((operation) => {
    // "Draw two cards, then discard two cards." (Faithless Looting) is also one DRAW.
    const loot = operation.type === 'DRAW'
      && /^(draw .+?),? then discard (a|an|one|two|three|four|\d+) cards?\.?$/i.exec(String(operation.actionText ?? ''));
    if (loot) {
      changed = true;
      return [
        { ...operation, actionText: loot[1] },
        {
          id: 3000 + Number(operation.id),
          type: 'DISCARD',
          actionText: `discard ${loot[2]} card${countOf(loot[2]) === 1 ? '' : 's'}`,
          params: { count: countOf(loot[2]) },
        },
      ];
    }
    const match = operation.type === 'DRAW'
      && /^(draw .+?) and create (a|an|one|two|three|four|\d+) (.+?) tokens?$/i.exec(String(operation.actionText ?? ''));
    if (!match) return [operation];
    changed = true;
    return [
      { ...operation, actionText: match[1] },
      {
        id: 2000 + Number(operation.id),
        type: 'CREATE_TOKEN',
        actionText: `create ${match[2]} ${match[3]} token${countOf(match[2]) === 1 ? '' : 's'}`,
        params: { count: countOf(match[2]), token: match[3] },
      },
    ];
  });
  if (!plan.immediate?.some((operation) => operation.type === 'DRAW')) return plan;
  const next = { ...plan, immediate: split(plan.immediate ?? []) };
  return changed ? next : plan;
}

// 111.10: predefined tokens and their abilities. Powerstone's mana goes into
// the pool as restricted mana (see RESTRICTED_MANA).
const PREDEFINED_TOKENS = {
  treasure: { type_line: 'Token Artifact — Treasure', oracle_text: '{T}, Sacrifice this token: Add one mana of any color.' },
  food: { type_line: 'Token Artifact — Food', oracle_text: '{2}, {T}, Sacrifice this token: You gain 3 life.' },
  clue: { type_line: 'Token Artifact — Clue', oracle_text: '{2}, Sacrifice this token: Draw a card.' },
  powerstone: { type_line: 'Token Artifact — Powerstone', oracle_text: "{T}: Add {C}. This mana can't be spent to cast a nonartifact spell." },
  // 701.66a (empower Jace): "a blue Jace planeswalker token with "[−1]: Surveil 1" and "[−3]: Draw a card.""
  jace: { type_line: 'Token Legendary Planeswalker — Jace', oracle_text: '[−1]: Surveil 1.\n[−3]: Draw a card.', colors: ['U'], types: ['planeswalker'] },
};

/** New objects a resolution created are tokens (111.2: their creator owns them). */
function registerTokens(before, after, item = null) {
  const known = new Set(before.objects.map((object) => object.id));
  // "create a tapped Powerstone token": the core drops "tapped" (measured).
  const tappedKinds = planOperations(item?.plan ?? {})
    .filter((operation) => operation.type === 'CREATE_TOKEN')
    .map((operation) => /^tapped\s+(.+)$/i.exec(String(operation.params?.token ?? ''))?.[1]?.toLowerCase())
    .filter(Boolean);
  for (const object of after.objects) {
    if (known.has(object.id) || after.game.cards[object.id]) continue;
    object.isToken = true;
    after.game.owners[object.id] = object.controller;
    const kind = Object.keys(PREDEFINED_TOKENS).find((key) => new RegExp(`\\b${key}\\b`, 'i').test(object.name));
    const preset = kind ? PREDEFINED_TOKENS[kind] : null;
    const name = preset ? kind[0].toUpperCase() + kind.slice(1) : object.name;
    if (/^tapped\s/i.test(object.name) || tappedKinds.some((entry) => entry.includes(name.replace(/^tapped\s+/i, '').toLowerCase()))) {
      object.status = { ...object.status, tapped: true };
    }
    object.name = name.replace(/^tapped\s+/i, '');
    after.game.cards[object.id] = {
      name: object.name,
      mana_cost: '',
      cmc: 0,
      oracle_text: preset?.oracle_text ?? '',
      type_line: preset?.type_line ?? `Token ${(object.types ?? []).map((type) => type[0].toUpperCase() + type.slice(1)).join(' ')}`,
      image: null,
      printedPower: object.power ?? null,
      printedToughness: object.toughness ?? null,
      keywords: [],
      unsupportedCombat: null,
      token: true,
    };
    log(after, `${object.controller} creates a ${object.name} token`);
  }
}

// "commander's" (Command Tower, Arcane Signet) as well as "commanders'".
const ANY_COLOR = /^(?:add )?one mana of any color( in your commander(?:'s|s'?) color identity)?$/i;
// Gilded Lotus: "Add three mana of any one color."
const ANY_ONE_COLOR = /^(?:add )?(one|two|three|four|five|\d+) mana of any one color$/i;
// Dual and tri lands: "Add {R} or {G}", "Add {R}, {G}, or {W}".
const COLOR_LIST = /^(?:add )?\{([WUBRGC])\}((?:,? (?:or )?\{[WUBRGC]\})+)$/i;
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5 };

/**
 * The choice a mana ability's "Add ..." leaves to the player as the mana is
 * added (106.1a, 605.3b: no stack, so the choice is made right then): the
 * colors it may add and how many of the chosen one. Null when there is none.
 */
function manaChoice(state, ability, actor) {
  const add = planOperations(ability.plan).find((operation) => operation.type === 'ADD_MANA');
  const text = String(add?.params?.mana ?? add?.actionText ?? '').replace(/\.$/, '').trim();
  const list = COLOR_LIST.exec(text);
  if (list) {
    const colors = [list[1], ...[...list[2].matchAll(/\{([WUBRGC])\}/gi)].map((found) => found[1])].map((color) => color.toUpperCase());
    return { colors: [...new Set(colors)], count: 1 };
  }
  const oneColor = ANY_ONE_COLOR.exec(text);
  if (oneColor) {
    const word = oneColor[1].toLowerCase();
    return { colors: ['W', 'U', 'B', 'R', 'G'], count: NUMBER_WORDS[word] ?? Number(word) };
  }
  const match = ANY_COLOR.exec(text);
  if (!match) return null;
  if (!match[1]) return { colors: ['W', 'U', 'B', 'R', 'G'], count: 1 };
  // 903.4f: without a commander "That part of the ability won't do anything."
  const ids = Object.entries(state.game.commanders ?? {}).filter(([, owner]) => owner === actor).map(([id]) => id);
  return { colors: [...new Set(ids.flatMap((id) => state.game.cards[id]?.color_identity ?? []))], count: 1 };
}

// ---------------------------------------------------------------- equipment
// 702.6a: "Equip [cost]" means "[Cost]: Attach this permanent to target
// creature you control. Activate only as a sorcery." 702.6c: "Equip
// [quality] creature" restricts the target. The Equipment's own static text
// "Equipped creature gets +N/+M and has K" applies to the creature it's
// attached to. Parts of that text not listed below are reported, not guessed.

const EQUIP_KEYWORDS = ['first strike', 'double strike', 'deathtouch', 'lifelink', 'trample', 'menace',
  'flying', 'vigilance', 'haste', 'reach', 'indestructible'];

function equipStaticsFrom(text) {
  const result = { power: 0, toughness: 0, keywords: [], unblockable: false, noUntap: false, ward: [], subtypes: [], unsupported: [] };
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\s*\([^)]*\)/g, '').trim();
    const match = /^equipped creature (.+?)\.?$/i.exec(line);
    if (!match) continue;
    let rest = match[1];
    // Brotherhood Regalia: "has ward {2}" (702.21a) and "is an Assassin in addition to its other types" (205.1b).
    const ward = /has ward ((?:\{[^}]+\})+)/i.exec(rest);
    if (ward) {
      result.ward.push(ward[1]);
      rest = rest.replace(ward[0], '');
    }
    const type = /,?\s*(?:and )?is an? ([A-Z][a-z]+) in addition to its other types/.exec(rest);
    if (type) {
      result.subtypes.push(type[1].toLowerCase());
      rest = rest.replace(type[0], '');
    }
    const gets = /gets ([+-]\d+)\/([+-]\d+)/i.exec(rest);
    if (gets) {
      result.power += Number(gets[1]);
      result.toughness += Number(gets[2]);
      rest = rest.replace(gets[0], '');
    }
    const has = new RegExp(`has ((?:(?:${EQUIP_KEYWORDS.join('|')})(?:,? and |, )?)+)`, 'i').exec(rest);
    if (has) {
      result.keywords.push(...has[1].split(/,? and |, /).map((entry) => entry.trim().toLowerCase()).filter(Boolean));
      rest = rest.replace(has[0], '');
    }
    if (/can't be blocked/i.test(rest)) {
      result.unblockable = true;
      rest = rest.replace(/,?\s*(?:and )?can't be blocked/i, '');
    }
    if (/doesn't untap during its controller's untap step/i.test(rest)) {
      result.noUntap = true;
      rest = rest.replace(/,?\s*(?:and )?doesn't untap during its controller's untap step/i, '');
    }
    const left = rest.replace(/^[\s,]*(?:and\s*)?/i, '').replace(/[\s,]*(?:and)?\s*$/i, '').trim();
    if (left) result.unsupported.push(left);
  }
  return result;
}

/** Equip abilities: "Equip {2}", "Equip legendary creature {1}", "Equip—Sacrifice a creature". */
function equipAbilitiesFrom(card, firstIndex) {
  const abilities = [];
  for (const raw of String(card.oracle_text ?? '').split('\n')) {
    const line = raw.replace(/\s*\([^)]*\)/g, '').trim();
    const match = /^equip(?: (legendary) creature)?\s*(?:—\s*(.+)|((?:\{[^}]+\})+))$/i.exec(line);
    if (!match) continue;
    const mana = match[3] ?? '';
    const extra = match[2] ? parseExtraCosts(match[2], card) : { parts: [], unsupported: [] };
    abilities.push({
      index: firstIndex + abilities.length,
      key: match[2] ?? mana,
      label: line,
      cost: parseCost(mana),
      extra,
      restrictions: ['Activate only as a sorcery.'],
      equip: { legendary: Boolean(match[1]) },
      plan: { immediate: [], layers: [] },
    });
  }
  return abilities;
}

function equipmentOn(state, creature) {
  return state.objects.filter((object) => object.zone === 'battlefield' && object.attachedTo === creature.id
    && (object.subtypes ?? []).includes('equipment'));
}

function equipmentBonus(state, creature) {
  const total = { power: 0, toughness: 0, keywords: [], unblockable: false, noUntap: false, ward: [], subtypes: [] };
  if (!creature || creature.zone !== 'battlefield') return total;
  for (const equipment of equipmentOn(state, creature)) {
    const statics = equipStaticsFrom(cardFor(state, equipment.id)?.oracle_text);
    total.power += statics.power;
    total.toughness += statics.toughness;
    total.keywords.push(...statics.keywords);
    total.ward.push(...statics.ward);
    total.subtypes.push(...statics.subtypes);
    total.unblockable ||= statics.unblockable;
    total.noUntap ||= statics.noUntap;
  }
  return total;
}

/** The core's P/T plus Equipment bonuses; used everywhere the game reads P/T. */
function gamePT(state, object) {
  const base = effectivePT(state, object);
  if (!object || !(object.types ?? []).includes('creature')) return base;
  const bonus = equipmentBonus(state, object);
  if (!bonus.power && !bonus.toughness) return base;
  return {
    ...base,
    power: base.power == null ? base.power : base.power + bonus.power,
    toughness: base.toughness == null ? base.toughness : base.toughness + bonus.toughness,
  };
}

function equipFields(state, equipment, controller, legendary) {
  const options = state.objects.filter((object) => object.zone === 'battlefield'
    && object.controller === controller && object.types.includes('creature') && object.id !== equipment.id
    && (!legendary || (object.supertypes ?? []).includes('legendary'))
    // 702.16d / 115: a target with protection from the Equipment can't be chosen.
    && !protectedFrom(state, object, equipment))
    .map((object) => ({ value: object.id, label: `${object.name} (#${object.id}, battlefield)` }));
  return [{ opId: 'equip', text: legendary ? 'target legendary creature you control' : 'target creature you control', options, required: true }];
}

/**
 * 205.1b: "is an Assassin in addition to its other types" from Equipment. The
 * granted subtypes are kept on the object (where targeting and the UI read
 * them) while the Equipment stays attached, and removed when it doesn't.
 */
function syncGrantedSubtypes(state) {
  for (const object of state.objects) {
    const granted = object.zone === 'battlefield' ? equipmentBonus(state, object).subtypes : [];
    const previous = object.grantedSubtypes ?? [];
    if (!granted.length && !previous.length) continue;
    const base = (object.subtypes ?? []).filter((type) => !previous.includes(type) || (object.baseSubtypes ?? []).includes(type));
    object.subtypes = [...new Set([...base, ...granted])];
    if (granted.length) {
      object.baseSubtypes = base;
      object.grantedSubtypes = granted.filter((type) => !base.includes(type));
    } else {
      delete object.baseSubtypes;
      delete object.grantedSubtypes;
    }
  }
}

/** 704.5n: Equipment attached to something illegal becomes unattached. */
function unattachIllegalEquipment(state) {
  for (const object of state.objects) {
    if (object.attachedTo == null || !(object.subtypes ?? []).includes('equipment')) continue;
    const host = findObject(state, object.attachedTo);
    // 704.5n also covers a creature with protection from that Equipment (702.16d).
    if (object.zone !== 'battlefield' || !host || host.zone !== 'battlefield' || !host.types.includes('creature')
      || protectedFrom(state, host, object)) {
      if (object.zone === 'battlefield') log(state, `${object.name} becomes unattached`);
      object.attachedTo = null;
    }
  }
}

// ---------------------------------------------------------------- damage replacement
// 614.1a: "Effects that use the word 'instead' are replacement effects." The
// core has already dealt the unmodified damage when the game sees it, so the
// game applies these on top, by exact wording:
//   City on Fire: "If a source you control would deal damage to a permanent or
//     player, it deals triple that damage instead."
//   Goldnight Castigator: "If a source would deal damage to you, it deals
//     double that damage to you instead." and the same for itself.
//   The Rollercrusher Ride: "Delirium — If a source you control would deal
//     noncombat damage to a permanent or player while there are four or more
//     card types among cards in your graveyard, it deals double that damage
//     instead."
//   Fortune Thief: "Damage that would reduce your life total to less than 1
//     reduces it to 1 instead."
// 616.1: the affected player or controller chooses the order; multiplying
// first and applying Fortune Thief last is the order that keeps the most life,
// and the only one offered.

const REPLACEMENT_TEXT = {
  triple: /if a source you control would deal damage to a permanent or player, it deals triple that damage instead/i,
  doubleToYou: /if a source would deal damage to you, it deals double that damage to you instead/i,
  doubleToSelf: /if a source would deal damage to this creature, it deals double that damage to this creature instead/i,
  delirium: /if a source you control would deal noncombat damage to a permanent or player while there are four or more card types among cards in your graveyard, it deals double that damage instead/i,
  floorOne: /damage that would reduce your life total to less than 1 reduces it to 1 instead/i,
};

function replacementSources(state, key) {
  return state.objects.filter((object) => object.zone === 'battlefield'
    && REPLACEMENT_TEXT[key].test(cardFor(state, object.id)?.oracle_text ?? ''));
}

/**
 * 702.16a/b: does `object` have protection from `source`? "Protection from
 * [quality]" (multicolored, a color, everything, ...) is read from its
 * keyword phrases and matched against the source's characteristics.
 */
function protectedFrom(state, object, source) {
  if (!object || !source) return false;
  const phrases = (object.abilities ?? []).map((entry) => String(entry).toLowerCase()).filter((entry) => entry.startsWith('protection from'));
  if (!phrases.length) return false;
  // canTargetObject applies exactly this quality check (702.16b).
  return !canTargetObject({ abilities: phrases, controller: object.controller }, targetSource(source));
}

function graveyardCardTypes(state, player) {
  const types = new Set();
  for (const object of state.objects) {
    if (object.zone !== 'graveyard' || object.controller !== player) continue;
    for (const type of cardTypesOf(state, object)) types.add(type);
  }
  return types.size;
}

/**
 * Applies the replacement effects above to damage the core has already dealt
 * (`amount`) and returns the damage finally dealt. Mutates life/damage.
 */
function replaceDamage(state, { sourceController, target, amount, combat, sourceId = null }) {
  if (!(amount > 0)) return amount;
  // 702.16e: "Any damage that would be dealt by sources that have the quality
  // of the protection to the permanent that has protection is prevented."
  if (typeof target !== 'string' && sourceId != null && protectedFrom(state, findObject(state, target), findObject(state, sourceId))) {
    const object = findObject(state, target);
    object.damage = Math.max(0, object.damage - amount);
    log(state, `${amount} damage to ${object.name} is prevented (protection)`);
    return 0;
  }
  let multiplier = 1;
  const notes = [];
  for (const object of replacementSources(state, 'triple')) {
    if (object.controller === sourceController) {
      multiplier *= 3;
      notes.push(`${object.name} triples it`);
    }
  }
  if (!combat) {
    for (const object of replacementSources(state, 'delirium')) {
      if (object.controller === sourceController && graveyardCardTypes(state, sourceController) >= 4) {
        multiplier *= 2;
        notes.push(`${object.name} doubles it`);
      }
    }
  }
  const isPlayer = typeof target === 'string';
  for (const object of replacementSources(state, isPlayer ? 'doubleToYou' : 'doubleToSelf')) {
    if (isPlayer ? object.controller === target : object.id === target) {
      multiplier *= 2;
      notes.push(`${object.name} doubles it`);
    }
  }
  const total = amount * multiplier;
  const extra = total - amount;
  if (isPlayer) {
    state.life[target] -= extra;
    if (state.life[target] < 1 && replacementSources(state, 'floorOne').some((object) => object.controller === target)) {
      const before = state.life[target] + total;
      if (before >= 1) {
        state.life[target] = 1;
        notes.push('Fortune Thief keeps it at 1');
      }
    }
  } else {
    const object = findObject(state, target);
    if (object) object.damage += extra;
  }
  if (notes.length) log(state, `Damage ${amount} → ${total}: ${notes.join(', ')}`);
  return total;
}

// Alhammarret's Archive: "If you would gain life, you gain twice that much life
// instead." and "If you would draw a card except the first one you draw in
// each of your draw steps, draw two cards instead." Applied on top of what the
// core did, like the damage replacements; each Archive doubles again.
const ARCHIVE_LIFE = /if you would gain life, you gain twice that much life instead/i;
const ARCHIVE_DRAW = /if you would draw a card except the first one you draw in each of your draw steps, draw two cards instead/i;

function archiveCount(state, player, pattern) {
  return state.objects.filter((object) => object.zone === 'battlefield' && object.controller === player
    && pattern.test(cardFor(state, object.id)?.oracle_text ?? '')).length;
}

function replaceLifeGain(state, player, amount) {
  const count = archiveCount(state, player, ARCHIVE_LIFE);
  if (!count || !(amount > 0)) return;
  const extra = amount * (2 ** count - 1);
  state.life[player] += extra;
  log(state, `${player} gains ${extra} more life (Alhammarret's Archive)`);
}

function replaceDraws(state, player, drawn) {
  const count = archiveCount(state, player, ARCHIVE_DRAW);
  if (!count || !(drawn > 0)) return;
  const extra = drawn * (2 ** count - 1);
  for (let index = 0; index < extra; index += 1) drawCard(state, player);
  log(state, `${player} draws ${extra} more (Alhammarret's Archive)`);
}

// ---------------------------------------------------------------- modal spells
// 700.2a: "The controller of a modal spell or activated ability chooses the
// mode(s) as part of casting that spell ... If one of the modes would be
// illegal (due to an inability to choose legal targets, for example), that
// mode can't be chosen." Each "•" line is a mode; the analyzer's effects are
// assigned to the line they came from. A mode is offered only when every one
// of its operations is a type this game resolves (MODE_SAFE_TYPES); the
// others are listed as not modelled.

const MODE_SAFE_TYPES = new Set(['DAMAGE', 'DESTROY', 'DRAW', 'GAIN_LIFE', 'LOSE_LIFE', 'PUMP', 'CREATE_TOKEN', 'EXILE', 'PLAY_CARD', 'DISCARD']);

// 702.172a Spree: "+ [cost] — [effect]" modes; choose one or more, paying each
// chosen mode's additional cost. The analyzer recognized none of Return the
// Favor's modes (measured), so each mode's plan is built from its exact text;
// a mode with another wording is not offered.
const SPREE_MODE_OPS = [
  { re: /^copy target instant spell, sorcery spell, activated ability, or triggered ability\. you may choose new targets for the copy\.?$/i,
    type: 'COPY_STACK', actionText: 'Copy target instant spell, sorcery spell, activated ability, or triggered ability' },
  { re: /^change the target of target spell or ability with a single target\.?$/i,
    type: 'CHANGE_TARGET', actionText: 'Change the target of target spell or ability with a single target' },
];

function spreeFrom(card) {
  const text = String(card.oracle_text ?? '');
  if (!/^spree\b/im.test(text)) return null;
  const lines = text.split('\n').map((line) => /^\+\s*((?:\{[^}]+\})+)\s*—\s*(.+)$/.exec(line.trim())).filter(Boolean);
  if (!lines.length) return null;
  return {
    min: 1,
    max: lines.length,
    spree: true,
    bothWithCommander: false,
    modes: lines.map(([, cost, effect], index) => {
      const script = SPREE_MODE_OPS.find((entry) => entry.re.test(effect.trim()));
      const operation = script && { id: 1001 + index, type: script.type, actionText: script.actionText, raw: effect, params: {}, depth: 0 };
      return {
        text: effect.trim(),
        cost,
        plan: { immediate: operation ? [operation] : [], layers: [] },
        unsupported: !operation,
      };
    }),
  };
}

function modalFrom(card, analysis) {
  const text = String(card.oracle_text ?? '');
  const spree = spreeFrom(card);
  if (spree) return spree;
  const header = /^choose (one|two|one or both|one or more|any number)(?: —|\.)?/im.exec(text);
  if (!header) return null;
  const bullets = text.split('\n').filter((line) => line.trim().startsWith('•')).map((line) => line.replace(/^•\s*/, '').trim());
  if (!bullets.length) return null;
  const effects = analysis.effects ?? [];
  const modes = bullets.map((line) => ({ text: line, effects: [] }));
  for (const effect of effects) {
    const raw = String(effect.raw ?? '').trim().replace(/^•\s*/, '');
    const index = bullets.findIndex((line) => line.includes(raw.slice(0, 30)));
    if (index >= 0) modes[index].effects.push(effect);
  }
  const word = header[1].toLowerCase();
  const range = { one: [1, 1], two: [2, 2], 'one or both': [1, 2], 'one or more': [1, bullets.length], 'any number': [0, bullets.length] }[word];
  // "If you control a commander as you cast this spell, you may choose both instead."
  const bothWithCommander = /if you control a commander as you cast this spell, you may choose both instead/i.test(text);
  return {
    min: range[0],
    max: range[1],
    bothWithCommander,
    modes: modes.map((mode) => {
      const plan = splitCompoundDamage(buildResolutionPlan({ card: null, effects: mode.effects }));
      const operations = planOperations(plan);
      // Stack effects ("Change the target of target spell ...") are carried out by the game.
      const unsupported = !operations.length
        || operations.some((operation) => !MODE_SAFE_TYPES.has(operation.type) && !stackOpKind(operation));
      return { text: mode.text, plan, unsupported };
    }),
  };
}

/** Mode index combinations a player may choose now. */
function modeChoices(state, modal, actor) {
  const usable = modal.modes.map((mode, index) => (mode.unsupported ? null : index)).filter((index) => index != null);
  let max = modal.max;
  if (modal.bothWithCommander && state.objects.some((object) => object.zone === 'battlefield'
    && object.controller === actor && isCommander(state, object.id))) max = Math.max(max, 2);
  const combos = [];
  const walk = (start, picked) => {
    if (picked.length >= Math.max(1, modal.min) && picked.length <= max) combos.push([...picked]);
    if (picked.length === max) return;
    for (let index = start; index < usable.length; index += 1) walk(index + 1, [...picked, usable[index]]);
  };
  walk(0, []);
  return combos;
}

function modalPlan(modal, modes) {
  const effects = [];
  const immediate = [];
  const layers = [];
  for (const index of modes) {
    const plan = modal.modes[index].plan;
    immediate.push(...(plan.immediate ?? []));
    layers.push(...(plan.layers ?? []));
    effects.push(index);
  }
  return { immediate, layers, modes: effects };
}

// ---------------------------------------------------------------- flashback, cycling, play from exile
// 702.34a: "Flashback [cost]" means "You may cast this card from your
// graveyard ... by paying [cost] rather than paying its mana cost" and "If the
// flashback cost was paid, exile this card instead of putting it anywhere else
// any time it would leave the stack."
// 702.29a: "Cycling [cost]" means "[Cost], Discard this card: Draw a card."
// PLAY_CARD ("You may play that card this turn"): cards this resolution moved
// from its controller's library to exile may be played by that player until
// the stated time; casting them still costs their mana cost, and a land uses
// the land drop (305.2).

function keywordCost(card, keyword) {
  for (const raw of String(card.oracle_text ?? '').split('\n')) {
    const match = new RegExp(`^${keyword} ((?:\\{[^}]+\\})+)`, 'i').exec(raw.trim());
    if (match) return parseCost(match[1]);
  }
  return null;
}

let drawPlanCache = null;
function drawACardPlan() {
  drawPlanCache ??= buildResolutionPlan(analyzeCard('Draw a card.', 'cycling'));
  return drawPlanCache;
}

/** After a resolution: exile permissions from PLAY_CARD operations. */
function grantExilePlay(before, after, item) {
  const play = planOperations(item.plan).find((operation) => operation.type === 'PLAY_CARD');
  if (!play) return;
  const exiled = after.objects.filter((object) => object.zone === 'exile'
    && before.objects.find((entry) => entry.id === object.id)?.zone === 'library'
    && (after.game.owners?.[object.id] ?? object.controller) === item.controller);
  if (!exiled.length) return;
  const duration = String(play.params?.duration ?? play.actionText ?? '').toLowerCase();
  const nextTurn = /next turn/.test(duration);
  const permits = (after.game.playFromExile ??= {});
  for (const object of exiled) {
    // The source is kept for "When you play a card exiled with this creature" (Voltaic Visionary).
    permits[object.id] = { player: item.controller, turn: after.game.turn, nextTurn, sourceId: item.sourceId };
    log(after, `${item.name} exiles ${object.name}; ${item.controller} may play it ${nextTurn ? 'until the end of their next turn' : 'this turn'}`);
  }
}

function canPlayFromExile(state, actor, object) {
  const permit = state.game.playFromExile?.[object.id];
  return object.zone === 'exile' && permit?.player === actor;
}

/** At the end of a turn: drop permissions that ran out. */
function expireExilePlay(state) {
  const permits = state.game.playFromExile ?? {};
  for (const [id, permit] of Object.entries(permits)) {
    if (permit.adventure) {
      if (findObject(state, id)?.zone !== 'exile') delete permits[id];
      continue;
    }
    const ended = permit.nextTurn
      ? state.game.turn > permit.turn && state.game.active === permit.player
      : state.game.turn >= permit.turn;
    const gone = findObject(state, id)?.zone !== 'exile';
    if (ended || gone) delete permits[id];
  }
}

// ---------------------------------------------------------------- two-faced cards
// 712.8a / 712.12: a modal double-faced card is played with the face its
// player chooses (a back-face land is played as a land); everywhere but the
// battlefield and the stack it has its front face. 715.3: an adventurer card
// can be cast as its Adventure; 715.4: then "Instead of putting the spell into
// its owner's graveyard as it resolves, its controller exiles it. For as long
// as that card remains exiled, that player may cast it" (not as an Adventure).
// Transforming cards and split cards are not modelled.

// 712.2/712.14: a transforming double-faced card is cast with its front face;
// it transforms only when an effect says so (701.28). Its back face has the
// front face's mana value (712.8e).
const PLAYABLE_LAYOUTS = new Set(['modal_dfc', 'adventure', 'transform']);
const playableFaces = (card) => PLAYABLE_LAYOUTS.has(card?.layout) && Array.isArray(card.faces) && card.faces.length === 2;

/** Card fields for one face, as the game reads them. */
function faceView(card, index) {
  const face = card.faces[index];
  return {
    name: face.name,
    mana_cost: face.mana_cost,
    oracle_text: face.oracle_text,
    type_line: face.type_line,
    power: face.power,
    toughness: face.toughness,
    colors: face.colors ?? card.colors ?? [],
    // An adventurer card's mana value is its main face's; an MDFC uses the face (712.8c).
    cmc: ['adventure', 'transform'].includes(card.layout) ? card.cmc : (manaValueOfCost(face.mana_cost) ?? card.cmc),
  };
}

function manaValueOfCost(manaCost) {
  const symbols = String(manaCost ?? '').match(/\{[^}]+\}/g);
  if (!symbols) return 0;
  return symbols.reduce((sum, symbol) => {
    const inner = symbol.slice(1, -1);
    if (/^\d+$/.test(inner)) return sum + Number(inner);
    if (inner === 'X') return sum;
    return sum + 1;
  }, 0);
}

/** Turn an object to one face of its card (characteristics and game card data). */
function setFace(state, object, index) {
  const card = state.game.cards[object.id];
  if (!card?.faces || card.faceIndex === index) return;
  const view = faceView(card, index);
  const keywords = keywordsFrom(view.oracle_text);
  state.game.cards[object.id] = {
    ...card,
    ...view,
    image: card.faces[index].image ?? card.image,
    printedPower: numeric(view.power),
    printedToughness: numeric(view.toughness),
    keywords,
    unsupportedCombat: unsupportedCombatFrom(view.oracle_text),
    faceIndex: index,
  };
  object.name = view.name;
  object.types = typesFrom(view.type_line);
  object.subtypes = subtypesFrom(view.type_line);
  object.supertypes = supertypesFrom(view.type_line);
  object.colors = [...(view.colors ?? [])];
  object.abilities = [...keywords, ...targetKeywordsFrom(view.oracle_text)];
  object.power = numeric(view.power);
  object.toughness = numeric(view.toughness);
}

// ---------------------------------------------------------------- suspend
// 702.62a: "Suspend N—[cost]" means "If you could begin to cast this card by
// putting it onto the stack from your hand, you may pay [cost] and exile it
// with N time counters on it. This action doesn't use the stack," and "At the
// beginning of your upkeep, if this card is suspended, remove a time counter
// from it," and "When the last time counter is removed from this card, if
// it's exiled, you may play it without paying its mana cost if able. If you
// don't, it remains exiled. If you cast a creature spell this way, it gains
// haste until you lose control of the spell or the permanent it becomes."
// 702.62b: "A card is 'suspended' if it's in the exile zone, has suspend, and
// has a time counter on it."
const SUSPENDED_ONLY = /^activate only if this card is suspended\.?$/i;

function suspendOf(card) {
  const match = /^suspend (\d+)—((?:\{[^}]+\})+)/im.exec(String(card?.oracle_text ?? ''));
  return match ? { count: Number(match[1]), cost: parseCost(match[2]) } : null;
}

function isSuspended(state, object) {
  return object?.zone === 'exile' && Boolean(suspendOf(cardFor(state, object.id))) && (object.counters?.time ?? 0) > 0;
}

/** Remove a time counter; the last one triggers the free cast. */
function removeTimeCounter(state, object, controller) {
  if (!isSuspended(state, object)) return;
  object.counters.time -= 1;
  log(state, `${object.name}: a time counter is removed (${object.counters.time} left)`);
  if (object.counters.time > 0) return;
  delete object.counters.time;
  state.stack.push({
    id: `item-${state.game.nextStackId++}`, name: `${object.name} (suspend: last time counter)`, controller, kind: 'trigger',
    sourceId: object.id, plan: { immediate: [], layers: [] }, targets: {}, cost: '', script: { kind: 'suspendCast' },
  });
  state.game.passed = [];
  log(state, `${object.name}: the last time counter is removed; it may be cast without paying its mana cost`);
}

// ---------------------------------------------------------------- face-down permanents
// 708.2a: a face-down spell or permanent "is a 2/2 creature that has no text,
// no name, no subtypes, and no mana cost", colorless (708.2). It is cast face
// down with morph (702.37c: "by paying {3}"), or put onto the battlefield by
// manifest (701.40a). 702.37e / 701.40b: its controller may turn it face up
// any time they have priority (116.2b, a special action): a morph permanent
// for its morph cost; a manifested creature card for its mana cost. 708.9: one
// that leaves the battlefield is revealed (turned face up).
const FACE_DOWN_CARD = {
  name: 'Face-down creature', mana_cost: '', cmc: 0, oracle_text: '', type_line: 'Creature',
  image: null, printedPower: 2, printedToughness: 2, keywords: [], colors: [], color_identity: [],
  unsupportedCombat: null, faceDown: true,
};

/** Apply a card's printed characteristics to its object (one face). */
function applyCardView(object, card) {
  const keywords = keywordsFrom(card.oracle_text ?? '');
  object.name = card.name;
  object.types = typesFrom(card.type_line ?? '');
  object.subtypes = subtypesFrom(card.type_line ?? '');
  object.supertypes = supertypesFrom(card.type_line ?? '');
  object.colors = [...(card.colors ?? [])];
  object.abilities = [...keywords, ...targetKeywordsFrom(card.oracle_text ?? '')];
  object.power = card.printedPower ?? numeric(card.power);
  object.toughness = card.printedToughness ?? numeric(card.toughness);
}

function putFaceDown(state, object, how) {
  (state.game.faceDownCards ??= {})[object.id] = { card: state.game.cards[object.id], how };
  state.game.cards[object.id] = { ...FACE_DOWN_CARD };
  applyCardView(object, FACE_DOWN_CARD);
  object.faceDown = true;
}

function turnFaceUp(state, object) {
  const saved = state.game.faceDownCards?.[object.id];
  if (!object.faceDown || !saved) return;
  state.game.cards[object.id] = saved.card;
  delete state.game.faceDownCards[object.id];
  object.faceDown = false;
  const power = object.power;
  applyCardView(object, saved.card);
  return power;
}

/** What turning a face-down permanent face up costs, or null if it can't be (702.37e, 701.40b). */
function faceUpCost(state, object) {
  const saved = state.game.faceDownCards?.[object.id];
  if (!object.faceDown || !saved) return null;
  const morph = keywordCost(saved.card, 'Morph');
  if (morph) return morph;
  if (saved.how === 'manifest' && typesFrom(saved.card.type_line ?? '').includes('creature')) return parseCost(saved.card.mana_cost);
  return null;
}

/** 708.9: face-down objects that left the battlefield (and the stack) are revealed. */
function revealFaceDown(state) {
  for (const object of state.objects) {
    if (!object.faceDown || ['battlefield', 'stack'].includes(object.zone)) continue;
    turnFaceUp(state, object);
    log(state, `The face-down card is revealed: ${object.name}`);
  }
}

/** Back to the front face outside the battlefield and the stack. */
function restoreFrontFaces(state) {
  for (const object of state.objects) {
    const card = state.game.cards[object.id];
    if (card?.faces && card.faceIndex !== 0 && !['battlefield', 'stack'].includes(object.zone)) setFace(state, object, 0);
  }
}

// ---------------------------------------------------------------- unsafe effects
// Operation types that, measured in this game with the cards of a real deck,
// apply something wrong (Chaos Warp put itself onto the battlefield; Madcap
// Experiment moved a creature into its library; Wheel of Misfortune asked for
// objects instead of a secret number; Unsummon and Humble Defector's control
// change did nothing) or need a stack/zone model the game doesn't have.
// A spell or ability using one is not offered; the deck check says why.
const UNSAFE_OPERATION_TYPES = new Set([
  'MOVE_TO_BATTLEFIELD', 'SHUFFLE', 'REVEAL_UNTIL', 'MOVE_TO_LIBRARY_ZONE', 'CHOOSE_GENERIC',
  'CAST_SPELL', 'COUNTER_SPELL', 'CHANGE_TARGET', 'GAIN_CONTROL', 'MANIFEST', 'BOUNCE', 'GOAD',
  'COPY_SPELL', 'CHOOSE_BOTH',
  // The core doesn't turn the permanent over (measured on Delver of Secrets);
  // only Voltaic Visionary's wording is carried out by the game (markPlayedFromExile).
  'TRANSFORM',
]);

// ---------------------------------------------------------------- the stack as a target
// 701.6a: "To counter a spell or ability means to cancel it, removing it from
// the stack. It doesn't resolve and none of its effects occur. A countered
// spell is put into its owner's graveyard." 115.7a: "If an effect allows a
// player to 'change the target(s)' of a spell or ability, each target can be
// changed only to another legal target. If a target can't be changed to
// another legal target, the original target is unchanged". 115.7d: "If an
// effect allows a player to 'choose new targets' for a spell or ability, the
// player may leave any number of the targets unchanged". 115.5: "A spell or
// ability on the stack is an illegal target for itself."
// These wordings are carried out by the game (the core has no stack model):

function stackOpKind(operation) {
  const text = String(operation.actionText ?? '').replace(/\.$/, '').trim().toLowerCase();
  if (operation.type === 'COUNTER_SPELL' && text === 'counter target spell') return 'counter';
  if (operation.type === 'CHANGE_TARGET' && text === 'change the target of target spell or ability with a single target') return 'change';
  if (operation.type === 'CHOOSE_GENERIC' && text === 'you may choose new targets for target spell or ability') return 'newTargets';
  if (operation.type === 'COPY_STACK' && text === 'copy target instant spell, sorcery spell, activated ability, or triggered ability') return 'copy';
  return null;
}

/** "target instant spell, sorcery spell, activated ability, or triggered ability". */
function copyTargetOptions(state) {
  return (state.stack ?? []).filter((entry) => (entry.kind === 'spell'
    ? cardTypesOf(state, findObject(state, entry.sourceId) ?? {}).some((type) => type === 'instant' || type === 'sorcery')
    : ['ability', 'trigger'].includes(entry.kind)))
    .map((entry) => ({ value: entry.id, label: `${entry.name} (on the stack)` }));
}

// ---------------------------------------------------------------- copies on the stack
// 707.10: "To copy a spell, activated ability, or triggered ability means to
// put a copy of it onto the stack; a copy of a spell isn't cast and a copy of
// an activated ability isn't activated. A copy of a spell or ability copies
// both the characteristics of the spell or ability and all decisions made for
// it, including modes, targets, the value of X, and additional or alternative
// costs." 707.10c: "If a copy of a spell is put onto the stack and the effect
// that created it says the controller may choose new targets, that player may
// leave any number of the targets unchanged." 707.10a: a copy that leaves the
// stack ceases to exist.

/** Questions for the copy's new targets (from the copier's point of view), keyed `${prefix}_${field}`. */
function copyTargetQuestions(state, entry, copier, prefix) {
  const source = findObject(state, entry.sourceId);
  if (!source || !entry.plan) return [];
  const questions = [];
  for (const field of describePlanTargets(state, entry.plan, source, copier)) {
    const current = entry.targets?.[field.opId];
    if (current == null || Array.isArray(current)) continue;
    const others = field.options.map((option) => option.value).filter((value) => String(value) !== String(current) && value !== entry.id);
    if (!others.length) continue;
    questions.push({
      index: `${prefix}_${field.opId}`, kind: 'option', opId: null, multiple: false, limit: null, player: copier, payment: null,
      prompt: `Target for the copy of ${entry.name} ("${field.text}"); the first option keeps it`, candidates: [current, ...others],
    });
  }
  return questions;
}

/** Put a copy of `entry` on the stack under `copier`, with any new targets answered under `prefix`. */
function putCopyOnStack(state, entry, copier, answers = {}, prefix = '') {
  const copy = {
    ...entry,
    id: `item-${state.game.nextStackId++}`,
    name: entry.name.endsWith('(copy)') ? entry.name : `${entry.name} (copy)`,
    controller: copier,
    isCopy: true,
    copyOf: entry.id,
    targets: { ...(entry.targets ?? {}) },
    amounts: { ...(entry.amounts ?? {}) },
    answers: undefined,
  };
  for (const [key, value] of Object.entries(answers ?? {})) {
    if (!prefix || !key.startsWith(`${prefix}_`)) continue;
    const field = key.slice(prefix.length + 1);
    copy.targets[field] = value;
  }
  state.stack.push(copy);
  state.game.passed = [];
  const targets = Object.values(copy.targets).filter((value) => value != null && value !== '')
    .map((value) => (typeof value === 'number' ? findObject(state, value)?.name : value));
  log(state, `${copier} copies ${entry.name}${targets.length ? ` (targets: ${targets.join(', ')})` : ''}`);
  return copy;
}

const TIBALT = /^counter target spell\. choose 1, 2, or 3 at random\. its controller mills that many cards, then exiles cards from the top of their library until they exile a nonland card with a different name than that spell\. they may cast that card without paying its mana cost\. then they put the exiled cards on the bottom of their library in a random order\.?$/i;
const FREE_WITH_COMMANDER = /^if you control a commander, you may cast this spell without paying its mana cost\.?$/i;

/** Operation ids of a plan the game carries out itself (stack effects, Tibalt's Trickery's rest). */
function gameHandledIds(plan, text = '') {
  const ids = new Set();
  const operations = planOperations(plan);
  for (const operation of operations) if (stackOpKind(operation)) ids.add(operation.id);
  if (TIBALT.test(String(text).trim())) for (const operation of operations) ids.add(operation.id);
  // Deflecting Swat's first line is an alternative cost (118.9), offered when casting.
  const freeLine = String(text).split('\n').some((line) => FREE_WITH_COMMANDER.test(line.trim()));
  for (const operation of operations) {
    if (freeLine && operation.type === 'CAST_SPELL'
      && /^you may cast this spell without paying its mana cost$/i.test(String(operation.actionText ?? '').trim())) ids.add(operation.id);
  }
  return ids;
}

/** Number of targets chosen for a stack item. */
const targetCount = (item) => Object.values(item.targets ?? {}).filter((value) => value != null && value !== '').length;

/** Stack items a "target spell (or ability)" wording can target. */
function stackTargetOptions(state, text) {
  const lower = text.toLowerCase();
  const abilities = /\bspell or ability\b/.test(lower);
  const single = /\bwith a single target\b/.test(lower);
  const needsTargets = /\bnew targets\b|\bchange the target\b/.test(lower);
  return (state.stack ?? []).filter((entry) => (entry.kind === 'spell' || (abilities && entry.kind !== 'spell'))
    && (!single || targetCount(entry) === 1)
    && (!needsTargets || targetCount(entry) > 0))
    .map((entry) => ({ value: entry.id, label: `${entry.name} (on the stack)` }));
}

/** The target fields of a stack item, with what is legal for each now (for changing targets). */
function stackItemFields(state, entry) {
  const source = findObject(state, entry.sourceId);
  if (!source || !entry.plan) return [];
  return describePlanTargets(state, entry.plan, source, entry.controller)
    .filter((field) => entry.targets?.[field.opId] != null);
}

/** Questions for changing targets, asked before the item resolves. */
function stackQuestions(state, item) {
  const questions = [];
  for (const operation of planOperations(item.plan)) {
    const kind = stackOpKind(operation);
    if (kind === 'copy') {
      const entry = (state.stack ?? []).find((candidate) => candidate.id === item.targets?.[operation.id]);
      if (entry) questions.push(...copyTargetQuestions(state, entry, item.controller, `copy${operation.id}`));
      continue;
    }
    if (kind !== 'change' && kind !== 'newTargets') continue;
    const entry = (state.stack ?? []).find((candidate) => candidate.id === item.targets?.[operation.id]);
    if (!entry) continue;
    for (const field of stackItemFields(state, entry)) {
      const current = entry.targets[field.opId];
      // 115.5: not itself; the item doing the changing isn't on the stack while it resolves.
      const legal = field.options.filter((option) => option.value !== entry.id);
      if (kind === 'change') {
        // 115.7a: only to another legal target; none means unchanged.
        const others = legal.filter((option) => String(option.value) !== String(current));
        if (!others.length) continue;
        questions.push({
          index: `change${operation.id}`, kind: 'option', opId: operation.id, multiple: false, limit: null, player: null, payment: null,
          prompt: `Change the target of ${entry.name} ("${field.text}") to`, candidates: others.map((option) => option.value),
          field: field.opId, entryId: entry.id,
        });
      } else {
        // 115.7d: any target may stay as it is.
        const options = [current, ...legal.map((option) => option.value).filter((value) => String(value) !== String(current))];
        questions.push({
          index: `new${operation.id}_${field.opId}`, kind: 'option', opId: operation.id, multiple: false, limit: null, player: null, payment: null,
          prompt: `New target for ${entry.name} ("${field.text}"); the first option keeps it`, candidates: options,
          field: field.opId, entryId: entry.id,
        });
      }
    }
  }
  return questions;
}

/** Carry out the stack operations of a resolving item on `state` (after the core). */
function applyStackOps(state, item) {
  for (const operation of planOperations(item.plan)) {
    const kind = stackOpKind(operation);
    if (!kind) continue;
    const entry = state.stack.find((candidate) => candidate.id === item.targets?.[operation.id]);
    if (!entry) {
      log(state, `${item.name}: its target is no longer on the stack`);
      continue;
    }
    if (kind === 'copy') {
      putCopyOnStack(state, entry, item.controller, item.answers, `copy${operation.id}`);
      continue;
    }
    if (kind === 'counter') {
      state.stack = state.stack.filter((candidate) => candidate !== entry);
      const card = findObject(state, entry.sourceId);
      // 707.10a: a countered copy just ceases to exist; the card it copies stays.
      if (entry.kind === 'spell' && !entry.isCopy && card?.zone === 'stack') {
        card.zone = entry.flashback ? 'exile' : 'graveyard';
        card.controller = state.game.owners?.[card.id] ?? card.controller;
      }
      log(state, `${entry.name} is countered by ${item.name}`);
      if (TIBALT.test(String(cardFor(state, item.sourceId)?.oracle_text ?? '').trim()) && entry.kind === 'spell') {
        tibaltRest(state, item, entry);
      }
      continue;
    }
    for (const [key, value] of Object.entries(item.answers ?? {})) {
      const match = new RegExp(`^(?:change${operation.id}|new${operation.id}_(.+))$`).exec(key);
      if (!match) continue;
      const field = kind === 'change'
        ? stackItemFields(state, entry).find(() => true)?.opId
        : match[1];
      if (field == null) continue;
      if (String(entry.targets[field]) !== String(value)) {
        entry.targets[field] = value;
        log(state, `${entry.name} now targets ${typeof value === 'number' ? findObject(state, value)?.name : value}`);
      }
    }
  }
}

/**
 * Tibalt's Trickery after the counter: "Choose 1, 2, or 3 at random. Its
 * controller mills that many cards, then exiles cards from the top of their
 * library until they exile a nonland card with a different name than that
 * spell. They may cast that card without paying its mana cost. Then they put
 * the exiled cards on the bottom of their library in a random order."
 */
function tibaltRest(state, item, countered) {
  const player = countered.controller;
  const count = (hashSeed(`${state.game.seed ?? 'unseeded'}|${state.game.turn}|${item.id}|tibalt`) % 3) + 1;
  const library = () => state.objects.filter((object) => object.zone === 'library' && object.controller === player);
  const milled = library().slice(0, count);
  for (const object of milled) object.zone = 'graveyard';
  log(state, `${count} chosen at random: ${player} mills ${milled.map((object) => object.name).join(', ') || 'nothing'}`);
  const exiled = [];
  let hit = null;
  for (const object of library()) {
    object.zone = 'exile';
    exiled.push(object);
    if (isNonland(state, object) && object.name !== countered.name) {
      hit = object;
      break;
    }
  }
  log(state, `${player} exiles ${exiled.map((object) => object.name).join(', ') || 'nothing'}`);
  if (hit) {
    // 608.2g: the player may cast it during the resolution; offered right after.
    offerFreeCast(state, {
      player, candidates: [hit.id], exiled: exiled.map((object) => object.id), source: item.name, rest: 'bottomRandom',
    });
  } else {
    bottomRandom(state, exiled.map((object) => object.id));
  }
}

/**
 * A pending "you may cast ... without paying its mana cost" during a
 * resolution (608.2g, 707.12). `candidates` may be cast one after another
 * when `many` ("any number of spells"); `maxMv` keeps cascade's limit; `rest`
 * says what happens to the exiled cards nobody cast ('bottomRandom' or 'stay').
 */
function offerFreeCast(state, { player, candidates, exiled = candidates, source, rest = 'stay', many = false, maxMv = null }) {
  state.game.freeCast = { player, candidates: [...candidates], objectId: candidates[0], exiled: [...exiled], source, rest, many, maxMv };
}

function bottomRandom(state, ids) {
  const list = [...ids];
  for (let index = list.length - 1; index > 0; index -= 1) {
    const other = Math.floor(nextRandom(state) * (index + 1));
    [list[index], list[other]] = [list[other], list[index]];
  }
  putOnBottom(state, list);
}

/** After the free cast (or declining it): the rest of the exiled cards go to the bottom at random. */
function freeCastActions(state) {
  const pending = state.game.freeCast;
  const casts = [];
  for (const id of pending.candidates) {
    const object = findObject(state, id);
    const card = object ? cardFor(state, id) : null;
    if (!object || object.zone !== 'exile' || !card) continue;
    // 702.85a: "if the resulting spell's mana value is less than this spell's mana value".
    if (pending.maxMv != null && !((card.cmc ?? 0) < pending.maxMv)) continue;
    const view = { ...state, game: { ...state.game, freeCast: null, freeCastGrant: id, priority: pending.player } };
    for (const action of playActions(view, pending.player, object, card, { free: true })) {
      if (action.type !== 'cast') continue;
      casts.push({ ...action, free: true, label: `${action.label} without paying its mana cost (${pending.source})` });
    }
  }
  const names = pending.candidates.map((id) => findObject(state, id)?.name).filter(Boolean);
  // The decline isn't tied to a card, so clicking a card casts it.
  const label = pending.many ? `Done casting (${pending.source})` : `Don't cast ${names[0] ?? 'it'}`;
  return [...casts, { type: 'declineFreeCast', player: pending.player, label }];
}

function finishFreeCast(state) {
  const pending = state.game.freeCast;
  if (!pending) return;
  if (pending.rest === 'bottomRandom') {
    const rest = pending.exiled.filter((id) => findObject(state, id)?.zone === 'exile');
    bottomRandom(state, rest);
    log(state, `${pending.player} puts ${rest.length} exiled card${rest.length === 1 ? '' : 's'} on the bottom in a random order`);
  }
  state.game.freeCast = null;
  state.game.priority = firstPriority(state);
  state.game.passed = [];
}

/** Why a plan can't be offered, or null. */
function unsafePlan(plan, text = '') {
  const handled = gameHandledIds(plan, text);
  plan = {
    ...plan,
    immediate: (plan.immediate ?? []).filter((operation) => !handled.has(operation.id)),
    layers: (plan.layers ?? []).map((layer) => ({ ...layer, operations: (layer.operations ?? []).filter((operation) => !handled.has(operation.id)) })),
  };
  if (handled.size && !planOperations(plan).length) return null;
  const operations = planOperations(plan);
  if (!operations.length) return 'its effect is not recognized';
  const bad = operations.find((operation) => UNSAFE_OPERATION_TYPES.has(operation.type));
  if (bad) return `${bad.type.toLowerCase().replace(/_/g, ' ')} is not modelled`;
  // "Its controller may search their library": someone else searches, and the
  // core doesn't restrict what can be found; not offered rather than half done.
  if (operations.some((operation) => operation.type === 'SEARCH_LIBRARY')) return 'library searches are not modelled';
  if (/\bfor each\b.*\bthat player controls\b|\bhalf that player's life\b/i.test(text)) return 'per-player amounts are not modelled';
  // An amount the core would have to compute from game history ("equal to the
  // total mana value of other spells you've cast this turn") is not computed.
  const computed = operations.find((operation) => ['DAMAGE', 'GAIN_LIFE', 'LOSE_LIFE'].includes(operation.type)
    && typeof operation.params?.amount === 'string' && operation.params.amount !== 'X'
    && !/\bthat (?:many|much)\b/i.test(operation.params.amount));
  if (computed) return `its amount ("${String(computed.params.amount).slice(0, 50)}") is not modelled`;
  return null;
}

/** The plan a cast action resolves: the chosen modes of a modal spell, or the spell. */
function spellPlanFor(card, action) {
  const plans = plansFor(card);
  if (plans.modal && Array.isArray(action?.modes)) return modalPlan(plans.modal, action.modes);
  return plans.spell;
}

const planCache = new Map();

const isPumpOperation = (operation) => (
  operation?.type === 'PUMP'
  && numeric(operation.params?.power) != null
  && numeric(operation.params?.toughness) != null
  && /until end of turn/i.test(String(operation.params?.duration ?? ''))
);

/** A watcher trigger owns no target: `it` is the attacker that triggered it. */
function watcherTriggerFrom(group) {
  const match = /^(?:whenever|when)\s+(.+?)\s+attacks$/i
    .exec(String(group.key ?? '').replace(/\.$/, '').trim());
  if (!match) return null;
  const condition = conditionFromSubject(match[1]);
  if (!condition) return null;
  const prefix = String(group.key ?? '').replace(/\.$/, '').trim();
  const label = String(group.label ?? '').replace(/\.$/, '').trim();
  if (!label.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  if (!PUMP_TAIL.test(label.slice(prefix.length))) return null;
  const operations = planOperations(group.plan);
  if (operations.length !== 1 || !isPumpOperation(operations[0])) return null;
  return {
    kind: 'watcherPump',
    scope: 'watcher',
    key: group.key,
    label: group.label,
    plan: group.plan,
    players: [],
    condition,
    targetOps: [operations[0].id],
  };
}

/** Accept a trigger only when every operation is fully represented by applyPlan. */
function attackTriggerFrom(group) {
  if (group.kind !== 'triggered') return null;
  const watcher = watcherTriggerFrom(group);
  if (watcher) return watcher;
  if (!/^whenever this creature attacks$/i.test(group.key)) return null;
  const label = String(group.label ?? '').replace(/\.$/, '').trim();
  const kind = SUPPORTED_ATTACK_TRIGGERS.find((entry) => entry.re.test(label))?.kind;
  if (!kind) return null;
  const operations = planOperations(group.plan);
  if (!operations.length) return null;
  if (kind === 'selfPump') {
    if (!operations.every(isPumpOperation)) return null;
    return {
      kind,
      scope: 'self',
      key: group.key,
      label: group.label,
      plan: group.plan,
      players: [],
      targetOps: operations.map((operation) => operation.id),
    };
  }
  if (operations.length !== 1) return null;
  const operation = operations[0];
  const amount = numeric(operation.params?.amount);
  if (amount == null) return null;
  const who = String(operation.params?.who ?? '').toLowerCase().trim();
  let role = null;
  if (kind === 'opponentsLose' && operation.type === 'LOSE_LIFE' && who === 'each opponent') {
    role = 'opponents';
  }
  if (kind === 'defendingLoses' && operation.type === 'LOSE_LIFE' && who === 'defending player') {
    role = 'defending';
  }
  if (kind === 'controllerGains' && operation.type === 'GAIN_LIFE' && !who) role = 'controller';
  if (!role) return null;
  return {
    kind,
    scope: 'self',
    key: group.key,
    label: group.label,
    plan: group.plan,
    players: [{ id: operation.id, role, amount }],
    targetOps: [],
  };
}

/**
 * A mana ability written as reminder text ("({T}: Add {R} or {G}.)", shock
 * lands) is that line alone: the analyzer groups the next line with it ("As
 * this land enters, you may pay 2 life ..."), which is a different ability and
 * left the mana ability waiting on a choice it can't wait for (605.3b).
 */
function reminderManaLineOnly(plan, oracle) {
  const add = (plan?.immediate ?? []).find((operation) => operation.type === 'ADD_MANA');
  const raw = String(add?.raw ?? '').trim();
  if (!raw.startsWith('(')) return plan;
  const line = String(oracle ?? '').split('\n').find((entry) => entry.includes(raw));
  if (!line) return plan;
  const immediate = plan.immediate.filter((operation) => line.includes(String(operation.raw ?? '').trim()));
  return immediate.length === plan.immediate.length ? plan : { ...plan, immediate };
}

function plansFor(card) {
  if (planCache.has(card.name)) return planCache.get(card.name);
  const analysis = analyzeCard(card.oracle_text || '', card.name);
  // 608.3a: "If the object that's resolving has no targets, it becomes a
  // permanent and enters the battlefield under the control of the spell's
  // controller." Its text is abilities of the permanent, not spell effects.
  const permanentSpell = typesFrom(card.type_line).length > 0;
  // 601.2f: "As an additional cost to cast this spell, ..." is paid while
  // casting, not when the spell resolves; it leaves the resolution plan.
  const additional = additionalCostsFrom(analysis.effects ?? []);
  const spellEffects = (analysis.effects ?? []).filter((effect) => !additional.effectIds.has(effect.id));
  const spell = splitDrawAndCreate(splitCompoundDamage(buildResolutionPlan(permanentSpell ? { ...analysis, effects: [] } : { ...analysis, effects: spellEffects })));
  const groups = buildActivationPlans(analysis).groups;
  // 602.1a: "The activation cost is everything before the colon (:)." Only
  // groups with a cost are activations; static text ('card') never is.
  const abilities = groups.filter((group) => group.kind === 'activated').map((group, index) => ({
    index,
    key: group.key,
    label: group.label,
    cost: parseCost(group.key),
    extra: parseExtraCosts(group.key, card),
    // "Activate only ..." lines the analyzer attached to this ability.
    restrictions: (group.effects ?? []).filter((effect) => effect.type === 'RESTRICTION')
      .map((effect) => String(effect.raw ?? '').trim()),
    // The whole line of rules text (the label is only its first sentence).
    text: String(card.oracle_text ?? '').split('\n').find((line) => line.includes(String(group.key ?? ''))) ?? group.label,
    plan: reminderManaLineOnly(splitCompoundDamage(group.plan), card.oracle_text),
  }));
  abilities.push(...equipAbilitiesFrom(card, abilities.length));
  const triggers = groups.map(attackTriggerFrom).filter(Boolean);
  // Every triggered ability the analyzer found, with its trigger text (key)
  // and resolution plan; matched against game events in the trigger section.
  // A line after a trigger with no ability of its own ("Equipped creature
  // gets +1/+0") is grouped with it by the analyzer; only effects from the
  // trigger's own line (or depending on it) belong to the triggered ability.
  const lines = String(card.oracle_text || card.faces_text || '').split('\n');
  const triggerGroups = groups.filter((group) => group.kind === 'triggered').map((group) => {
    const root = (group.effects ?? []).find((effect) => effect.id === group.id);
    const line = lines.find((entry) => root && entry.includes(String(root.raw ?? '').trim().slice(0, 40))) ?? '';
    const own = (group.effects ?? []).filter((effect) => effect.id === group.id
      || effect.dependsOn?.id != null
      || (line && line.includes(String(effect.raw ?? '').trim().slice(0, 40))));
    return {
      key: String(group.key ?? ''),
      label: group.label,
      text: line,
      plan: splitCompoundDamage(own.length === (group.effects ?? []).length
        ? group.plan : buildResolutionPlan({ card: null, effects: own })),
    };
  });
  // 303.4a: "An Aura spell requires a target, which is defined by its enchant
  // ability." Enchant targeting/attachment is not modelled, so Auras are not cast.
  // 700.2a: a modal spell's controller chooses the mode(s) as it is cast
  // (601.2b). Mode choice is not modelled and the resolver would apply every
  // mode (measured on Healing Salve), so modal spells are not cast either.
  let unsupportedSpell = subtypesFrom(card.type_line).includes('aura')
    ? 'Aura spells (enchant targeting) are not modelled' : null;
  const modal = permanentSpell ? null : modalFrom(card, { ...analysis, effects: spellEffects });
  const bulleted = /\n•/.test(card.oracle_text || '');
  if (!unsupportedSpell && !permanentSpell && bulleted && /^choose (?:one|two|three|four|one or more|one or both|any number)\b/im.test(card.oracle_text || '')) {
    if (!modal) unsupportedSpell = 'Modal spells (choosing a mode) are not modelled';
    else if (modal.modes.every((mode) => mode.unsupported)) unsupportedSpell = 'None of its modes is modelled';
  }
  if (!unsupportedSpell && additional.unsupported.length) {
    unsupportedSpell = `Additional cost not modelled: ${additional.unsupported.join('; ')}`;
  }
  const entry = {
    spell,
    spellCost: parseCost(card.mana_cost),
    modal,
    additionalCosts: additional.alternatives,
    abilities,
    triggers,
    triggerGroups,
    unsupportedSpell,
  };
  planCache.set(card.name, entry);
  return entry;
}

function cardFor(state, objectId) {
  const card = state.game.cards[objectId];
  return card ?? null;
}

function findObject(state, id) {
  return state.objects.find((object) => object.id === Number(id)) ?? null;
}

function isPermanent(object) {
  return (object?.types ?? []).some((type) => PERMANENT_TYPES.includes(type));
}

function drawCard(state, player, track = true) {
  const card = state.objects.find((object) => (
    object.zone === 'library' && object.controller === player
  ));
  if (!card) {
    if (track) recordDeckOutAttempt(state, player);
    log(state, `${player} attempted to draw from an empty library`);
    return null;
  }
  card.zone = 'hand';
  log(state, `${player} draws a card`);
  return card;
}

function beginStep(state, step) {
  state.game.step = step;
  state.game.passed = [];
  state.game.priority = firstPriority(state);
  log(state, `Turn ${state.game.turn} · ${state.game.active} · ${step}`);
  // "At the beginning of ..." triggers (503.1a upkeep, 504.2 draw, 513.1a end step).
  if (['upkeep', 'draw', 'main1', 'end'].includes(step)) {
    recordEvent(state, { type: 'step', step, active: state.game.active });
  }
  if (step === 'beginCombat') {
    state.game.combat = emptyCombat();
  }
  if (step === 'declareBlockers') {
    // 802.4: "each defending player in APNAP order declares blockers".
    const [first] = pendingDefenders(state);
    if (first) state.game.priority = first;
    else state.game.combat.blockersDeclared = true;
  }
  if (step === 'assignDamage') {
    const blocked = Object.values(state.game.combat.blocks).some((ids) => ids.length > 0);
    if (!blocked) {
      state.game.combat.assigned = true;
      log(state, 'No combat damage to assign');
    }
  }
  if (step === 'combatDamageFirst') Object.assign(state, applyCombatDamage(state, 'first'));
  if (step === 'combatDamage') Object.assign(state, applyCombatDamage(state, 'regular'));
  if (step === 'endCombat') {
    for (const object of state.objects) {
      object.status.attacking = false;
      object.status.blocking = false;
    }
  }
  if (step === 'cleanup') {
    for (const object of state.objects) object.damage = 0;
    state.game.combat.deathtouchDamage = [];
  }
  if (step === 'draw') {
    // 103.8a: "In a two-player game, the player who plays first skips the draw
    // step ... of their first turn." 103.8c: "In all other multiplayer games, no
    // player skips the draw step of their first turn."
    if (state.game.turn === 1 && state.game.active === playersOf(state)[0]
      && playersOf(state).length === 2) {
      log(state, 'First player skips the draw step');
    } else {
      drawCard(state, state.game.active);
    }
    stateBasedActions(state);
  }
}

function restoreDurations(state) {
  for (const snapshot of [...state.game.eot].reverse()) {
    const object = findObject(state, snapshot.id);
    if (!object) continue;
    object.power = snapshot.power;
    object.toughness = snapshot.toughness;
    object.types = [...snapshot.types];
    if (snapshot.abilities) object.abilities = [...snapshot.abilities];
  }
  state.game.eot = [];
  // 514.2: "until end of turn" keyword losses end; the keywords come back.
  for (const entry of state.game.lostKeywords ?? []) {
    const object = findObject(state, entry.id);
    if (!object) continue;
    object.abilities = [...new Set([...(object.abilities ?? []), ...entry.removed])];
  }
  state.game.lostKeywords = [];
}

/**
 * 302.6 ("summoning sickness"): a creature can't attack or use a {T}/{Q}
 * ability "unless the creature has been under its controller's control
 * continuously since their most recent turn began". `turnEntered` holds the
 * turn it entered or changed control; `turnBegan` the number of each
 * player's most recent turn. A creature that arrived during its controller's
 * turn stays sick through the other players' turns that follow, until its
 * controller's next turn begins. A creature its controller got before any
 * turn of theirs began is sick too.
 */
function summoningSick(state, object) {
  const entered = state.game.turnEntered?.[object.id];
  if (entered == null) return false;
  // A game saved before turnBegan existed: only "entered this turn" is known.
  if (!state.game.turnBegan) return entered === state.game.turn;
  const began = state.game.turnBegan[object.controller];
  return began == null || entered >= began;
}

function nextTurn(state) {
  expireExilePlay(state);
  restoreDurations(state);
  state.game.combat = emptyCombat();
  // 800.4k: "If a player who has left the game would begin a turn, that turn doesn't begin."
  state.game.active = nextLivePlayer(state, state.game.active);
  state.game.turn += 1;
  (state.game.turnBegan ??= {})[state.game.active] = state.game.turn;
  expireGoads(state);
  for (const player of playersOf(state)) state.game.pools[player] = [];
  state.game.landPlayed = Object.fromEntries(playersOf(state).map((player) => [player, false]));
  for (const object of state.objects) {
    if (object.zone === 'battlefield' && object.controller === state.game.active) {
      // 502.3: permanents untap "unless an effect prevents" it, e.g. Mana Vault's
      // "This artifact doesn't untap during your untap step."
      const text = cardFor(state, object.id)?.oracle_text ?? '';
      if (!/(?:^|\n)this (?:artifact|creature|land|permanent) doesn't untap during your untap step/i.test(text)
        && !equipmentBonus(state, object).noUntap) {
        object.status.tapped = false;
      }
      object.status.attacking = false;
      object.status.blocking = false;
    }
  }
  log(state, `${state.game.active} untaps for turn ${state.game.turn}`);
  beginStep(state, 'upkeep');
}

/** 500.5: "As a step or phase ends, ... any unspent mana left in a player's mana pool empties." */
function emptyManaPools(state) {
  for (const player of playersOf(state)) {
    const pool = state.game.pools[player] ?? [];
    if (pool.length) log(state, `${player} loses unspent mana ${pool.join('')}`);
    state.game.pools[player] = [];
  }
}

function advanceStep(state) {
  emptyManaPools(state);
  const index = STEPS.indexOf(state.game.step);
  if (index < 0 || index === STEPS.length - 1) {
    nextTurn(state);
    return;
  }
  // 508.8: "If no creatures are declared as attackers or put onto the battlefield
  // attacking, skip the declare blockers and combat damage steps."
  if (state.game.step === 'declareAttackers' && !state.game.combat.attackers.length) {
    log(state, 'No attackers: declare blockers and combat damage steps are skipped');
    beginStep(state, 'endCombat');
    return;
  }
  beginStep(state, STEPS[index + 1]);
}

export function stateBasedActions(state) {
  // Rule 704.5b: an attempt to draw from an empty library since the last check
  // loses the game the next time a player would receive priority.
  const deckedOut = [...takeDeckOutAttempts(state)]
    .filter((player) => playersOf(state).includes(player) && !isEliminated(state, player));
  if (deckedOut.length) {
    if (state.game.result) {
      for (const player of deckedOut) log(state, `${player} attempted to draw from an empty library`);
    } else {
      leaveGame(state, deckedOut, 'deck-out');
    }
  }
  // 704.5d: "If a token is in a zone other than the battlefield, it ceases to exist."
  // 704.5e: "If a copy of a card is in any zone other than the stack or the
  // battlefield, it ceases to exist." (Not while it is being offered to cast, 707.12.)
  const offered = new Set(state.game.freeCast?.candidates ?? []);
  const gone = state.objects.filter((object) => (object.isToken || (object.isCopy && !offered.has(object.id)))
    && !['battlefield', 'stack'].includes(object.zone));
  if (gone.length) {
    state.objects = state.objects.filter((object) => !gone.includes(object));
    for (const token of gone) log(state, `${token.name} token ceases to exist`);
  }
  const deathtouch = state.game?.combat?.deathtouchDamage ?? [];
  for (const object of state.objects) {
    if (object.zone !== 'battlefield' || !object.types.includes('creature')) continue;
    const toughness = gamePT(state, object).toughness;
    // 704.5f: "If a creature has toughness 0 or less, it's put into its owner's
    // graveyard. Regeneration can't replace this event." Indestructible doesn't
    // stop it either: the creature isn't destroyed.
    if (Number.isFinite(toughness) && toughness <= 0) {
      log(state, `${object.name} dies with toughness ${toughness}`);
      object.zone = 'graveyard';
      object.controller = state.game.owners?.[object.id] ?? object.controller;
      object.damage = 0;
      object.status = { tapped: false, attacking: false, blocking: false };
      continue;
    }
    const lethal = object.damage > 0 && Number.isFinite(toughness)
      && (object.damage >= toughness || deathtouch.includes(object.id));
    if (!lethal || hasKeyword(state, object, 'indestructible')) continue;
    log(state, `${object.name} dies with ${object.damage}/${toughness} damage`);
    object.zone = 'graveyard';
    object.damage = 0;
    object.status = { tapped: false, attacking: false, blocking: false };
  }
  if (!state.game.result) {
    const dead = livePlayers(state).filter((player) => state.life[player] <= 0);
    if (dead.length) leaveGame(state, dead, 'life');
  }
  // 704.6c: "In a Commander game, a player who's been dealt 21 or more combat
  // damage by the same commander over the course of the game loses the game."
  unattachIllegalEquipment(state);
  syncGrantedSubtypes(state);
  revealFaceDown(state);
  // 120.3c: damage dealt to a planeswalker removes that many loyalty counters.
  // 704.5i: a planeswalker with 0 loyalty is put into its owner's graveyard.
  for (const object of state.objects) {
    if (object.zone !== 'battlefield' || !isPlaneswalker(object)) continue;
    if (object.damage > 0) {
      object.counters.loyalty = Math.max(0, loyaltyOf(object) - object.damage);
      log(state, `${object.name} loses ${object.damage} loyalty (${object.counters.loyalty})`);
      object.damage = 0;
    }
    if (loyaltyOf(object) <= 0) {
      object.zone = 'graveyard';
      object.controller = state.game.owners?.[object.id] ?? object.controller;
      log(state, `${object.name} has no loyalty and is put into the graveyard`);
    }
  }
  restoreFrontFaces(state);
  if (!state.game.result && state.game.commanderDamage) {
    const beaten = livePlayers(state).filter((player) => (
      Object.values(state.game.commanderDamage[player] ?? {}).some((amount) => amount >= 21)
    ));
    if (beaten.length) leaveGame(state, beaten, 'commander');
  }
  trackCommanderZones(state);
  return state;
}

/**
 * 903.9a / 704.6d: a commander put into a graveyard or exile since the last
 * check may be put into the command zone by its owner (a state-based action).
 * 903.9b: one that would be put into its owner's hand or library may go to the
 * command zone instead. That replacement is offered here right after the move,
 * which ends in the same place; no other event happens in between in this
 * engine. Either way the owner chooses; nothing is moved without that choice.
 */
function trackCommanderZones(state) {
  const commanders = state.game.commanders ?? {};
  const seen = (state.game.commanderZones ??= {});
  const choices = (state.game.commanderChoices ??= []);
  for (const [key, owner] of Object.entries(commanders)) {
    const object = findObject(state, key);
    if (!object) continue;
    const id = object.id;
    if (seen[key] !== object.zone
      && ['graveyard', 'exile', 'hand', 'library'].includes(object.zone)
      && !isEliminated(state, owner)
      && !choices.some((choice) => choice.objectId === id)) {
      choices.push({ objectId: id, owner, zone: object.zone });
      log(state, `${owner} may put ${object.name} into the command zone`);
    }
    seen[key] = object.zone;
  }
}

function commanderChoiceActions(state) {
  const choice = state.game.commanderChoices?.[0];
  if (!choice) return [];
  const name = findObject(state, choice.objectId)?.name ?? 'commander';
  const where = { graveyard: 'graveyard', exile: 'exile', hand: 'hand', library: 'library' }[choice.zone];
  return [
    { type: 'commanderToCommand', player: choice.owner, objectId: choice.objectId, label: `Put ${name} into the command zone` },
    { type: 'commanderStays', player: choice.owner, objectId: choice.objectId, label: `Leave ${name} in ${choice.zone === 'exile' ? 'exile' : `the ${where}`}` },
  ];
}

function takeCommanderChoice(draft, action) {
  const choice = draft.game.commanderChoices[0];
  if (action.player !== choice.owner) return `${choice.owner} decides where their commander goes`;
  if (Number(action.objectId) !== choice.objectId) return 'Decide on the commander first';
  const object = findObject(draft, choice.objectId);
  if (action.type === 'commanderToCommand') {
    if (object.zone === 'library') {
      // Taking it out of the library keeps the order of the other cards.
      const index = draft.objects.indexOf(object);
      draft.objects.splice(index, 1);
      draft.objects.push(object);
    }
    object.zone = 'command';
    object.controller = choice.owner;
    object.damage = 0;
    object.counters = {};
    object.status = { tapped: false, attacking: false, blocking: false };
    draft.game.commanderZones[choice.objectId] = 'command';
    log(draft, `${choice.owner} puts ${object.name} into the command zone`);
  } else if (action.type === 'commanderStays') {
    log(draft, `${choice.owner} leaves ${object.name} in the ${choice.zone}`);
  } else {
    return 'Choose where the commander goes first';
  }
  draft.game.commanderChoices.shift();
  return null;
}

/**
 * Players who lose leave the game together. 104.2a: "A player still in the
 * game wins the game if that player's opponents have all left the game."
 * Otherwise 800.4a applies: "all objects ... owned by that player leave the
 * game", their stack objects cease to exist, anything else they still
 * control is exiled, and priority passes to the next player still in the game.
 */
function leaveGame(state, players, reason) {
  state.game.eliminated = [...new Set([...(state.game.eliminated ?? []), ...players])];
  const remaining = livePlayers(state);
  const why = {
    life: 'is at 0 life',
    commander: 'has taken 21 combat damage from one commander',
  }[reason] ?? 'loses by deck-out';
  if (remaining.length <= 1) {
    const winner = remaining[0] ?? null;
    state.game.result = { winner, reason: winner ? reason : 'draw' };
    log(state, winner ? `${players.join(' and ')} ${why}; ${winner} wins` : `${players.join(' and ')} ${why}; the game is a draw`);
    return;
  }
  const owners = state.game.owners ?? {};
  for (const player of players) {
    log(state, `${player} ${why} and leaves the game`);
    for (const object of state.objects) {
      const owner = owners[object.id] ?? object.controller;
      if (owner === player) {
        object.zone = 'outside';
        object.status = { tapped: false, attacking: false, blocking: false };
      } else if (object.controller === player && object.zone === 'battlefield') {
        object.zone = 'exile';
      }
    }
    state.stack = state.stack.filter((item) => item.controller !== player);
    if (state.game.pendingWard?.payer === player) state.game.pendingWard = null;
  }
  // A ward trigger whose spell or ability ceased to exist has nothing left to counter.
  state.stack = state.stack.filter((item) => (
    item.kind !== 'ward' || state.stack.some((entry) => entry.id === item.counterItemId)
  ));
  state.game.passed = state.game.passed.filter((player) => !players.includes(player));
  if (isEliminated(state, state.game.priority)) {
    state.game.priority = nextLivePlayer(state, state.game.priority);
  }
}

function combatIssue(state, object) {
  const card = cardFor(state, object.id);
  if (!card) return 'unknown card';
  return card.unsupportedCombat ? `Unsupported combat wording: ${card.unsupportedCombat}` : null;
}

function candidateInfo(state, object) {
  const pt = gamePT(state, object);
  return {
    id: object.id,
    name: object.name,
    power: pt.power,
    toughness: pt.toughness,
    abilities: [...(object.abilities ?? [])],
    tapped: Boolean(object.status.tapped),
    mustAttack: mustAttack(state, object),
  };
}

/** Creatures that can be declared as attackers from the current state. */
export function attackerCandidates(state) {
  const active = state.game.active;
  return state.objects.filter((object) => (
    object.zone === 'battlefield'
    && object.controller === active
    && object.types.includes('creature')
    && !object.status.tapped
    && !hasKeyword(state, object, 'defender')
    && (!summoningSick(state, object) || hasKeyword(state, object, 'haste'))
    && !combatIssue(state, object)
  )).map((object) => candidateInfo(state, object));
}

/**
 * The defending player of a declared attacker (802.3). 506.2: for a creature
 * attacking a planeswalker, that's the planeswalker's controller.
 */
export function defenderOf(state, attackerId) {
  const target = attackTargetOf(state, attackerId);
  return typeof target === 'number' ? (findObject(state, target)?.controller ?? null) : target;
}

/** What a declared attacker is attacking: a player, or a planeswalker's id (508.1b). */
function attackTargetOf(state, attackerId) {
  return state.game.combat.attackTargets?.[attackerId]
    ?? opponentsOf(state, state.game.active)[0] ?? null;
}

/** 508.1b: the players and planeswalkers `actor` may attack. */
function attackableBy(state, actor) {
  const players = opponentsOf(state, actor);
  const walkers = state.objects.filter((object) => object.zone === 'battlefield' && isPlaneswalker(object)
    && players.includes(object.controller)).map((object) => object.id);
  return [...players, ...walkers];
}

/** Defending players who still have to declare blockers, in APNAP order (101.4, 802.4). */
export function pendingDefenders(state) {
  const combat = state.game.combat;
  const attacked = new Set(combat.attackers.map((id) => defenderOf(state, id)));
  const order = [];
  let player = state.game.active;
  for (let step = 0; step < playersOf(state).length; step += 1) {
    player = nextLivePlayer(state, player);
    if (!player || order.includes(player)) break;
    order.push(player);
  }
  return order.filter((entry) => (
    entry !== state.game.active
    && attacked.has(entry)
    && !combat.blockersDeclaredBy.includes(entry)
  ));
}

/**
 * Creatures that can block one declared attacker. 802.4a: "A defending player
 * can block only with creatures they control. Those creatures can block only
 * creatures attacking that player ..."
 */
export function blockerCandidates(state, attackerId) {
  const attacker = findObject(state, attackerId);
  const defender = defenderOf(state, attackerId);
  if (!attacker) return [];
  // "Equipped creature ... can't be blocked" (Brotherhood Regalia).
  if (equipmentBonus(state, attacker).unblockable) return [];
  const flying = hasKeyword(state, attacker, 'flying');
  return state.objects.filter((object) => (
    object.zone === 'battlefield'
    && object.controller === defender
    && object.types.includes('creature')
    // 509.1a: "The chosen creatures must be untapped".
    && !object.status?.tapped
    && (!flying || hasKeyword(state, object, 'flying') || hasKeyword(state, object, 'reach'))
    // 702.16f: it "can't be blocked by creatures that have the stated quality".
    && !protectedFrom(state, attacker, object)
    && !cantBlock(state, object)
    && !combatIssue(state, object)
  )).map((object) => candidateInfo(state, object));
}

function strikesIn(mode, state, object) {
  const first = hasKeyword(state, object, 'first strike');
  const double = hasKeyword(state, object, 'double strike');
  return mode === 'first' ? (first || double) : (!first || double);
}

function targetLabel(state, target) {
  if (playersOf(state).includes(target)) return target;
  return findObject(state, target)?.name ?? String(target);
}

/** One DAMAGE event, applied through applyPlan with explicit amount and target. */
function applyDamageEvent(state, sourceId, target, amount, { deathtouch = false } = {}) {
  const source = findObject(state, sourceId);
  const draft = resolutionDraft(state);
  draft.lastActor = sourceId;
  draft.amounts = { 1: amount };
  draft.damageTargetRefs = { 1: [target] };
  if (deathtouch && !playersOf(state).includes(target)) {
    draft.game.combat.deathtouchDamage = [
      ...new Set([...draft.game.combat.deathtouchDamage, target]),
    ];
  }
  const plan = {
    immediate: [{
      id: 1,
      type: 'DAMAGE',
      actionText: 'it deals damage',
      params: { amount, target: 'target' },
    }],
    layers: [],
  };
  const { state: next, summary } = applyPlan(plan, draft);
  if (summary.unsupported) {
    log(next, `Combat damage from ${source?.name ?? sourceId} was not applied`);
  }
  // The damage actually dealt: life it took from a player, damage marked on an object.
  const isPlayer = playersOf(state).includes(target);
  let dealt = isPlayer
    ? (state.life[target] ?? 0) - (next.life[target] ?? 0)
    : (findObject(next, target)?.damage ?? 0) - (findObject(state, target)?.damage ?? 0);
  if (dealt > 0) {
    dealt = replaceDamage(next, { sourceController: source?.controller ?? null, target, amount: dealt, combat: true, sourceId });
    if (dealt > 0) {
      recordEvent(next, {
        type: 'damage', sourceId, sourceController: source?.controller ?? null, target, amount: dealt, combat: true,
      });
    } else if (next.game.combat?.deathtouchDamage) {
      // Prevented damage isn't dealt, so deathtouch doesn't apply (702.2b).
      next.game.combat.deathtouchDamage = next.game.combat.deathtouchDamage.filter((id) => id !== target);
    }
  }
  // The damage actually dealt, for lifelink (prevented damage gains nothing).
  next.game.lastDealt = Math.max(0, dealt);
  return next;
}

/** Lifelink gain, also applied through applyPlan with an explicit player ref. */
function applyGainLifeEvent(state, player, amount) {
  const draft = resolutionDraft(state);
  draft.amounts = { 2: amount };
  draft.playerRefs = { 2: player };
  const plan = {
    immediate: [{
      id: 2,
      type: 'GAIN_LIFE',
      actionText: 'that player gains life',
      params: { amount, who: 'that player' },
    }],
    layers: [],
  };
  return applyPlan(plan, draft).state;
}

/** Apply one combat damage step from the explicit assignment made earlier. */
/**
 * 903.10a counts combat damage dealt to a player by the same commander. The
 * damage actually dealt is read as the life it took (prevented damage is not
 * dealt); 702.124d keeps each partner's count separate, as ids do here.
 */
function recordCommanderDamage(state, sourceId, player, lifeBefore) {
  if (!isCommander(state, sourceId)) return;
  const taken = Math.max(0, (lifeBefore ?? 0) - (state.life[player] ?? 0));
  if (!taken) return;
  const table = (state.game.commanderDamage[player] ??= {});
  table[sourceId] = (table[sourceId] ?? 0) + taken;
  log(state, `${player} has taken ${table[sourceId]} combat damage from commander ${findObject(state, sourceId)?.name}`);
}

function applyCombatDamage(state, mode) {
  let next = state;
  const combat = next.game.combat;

  for (const attackerId of combat.attackers) {
    const attacker = findObject(next, attackerId);
    if (!attacker || attacker.zone !== 'battlefield' || !strikesIn(mode, next, attacker)) continue;
    const defender = defenderOf(next, attackerId);
    // A defending player who has left the game can't be dealt damage.
    if (!defender || isEliminated(next, defender)) continue;
    // 510.1: an unblocked creature deals its damage to the player or planeswalker it attacks;
    // one attacking a planeswalker that has left the battlefield deals none (506.4).
    const attacked = attackTargetOf(next, attackerId);
    const hitsWalker = typeof attacked === 'number';
    const walkerGone = hitsWalker && findObject(next, attacked)?.zone !== 'battlefield';
    const damageTo = hitsWalker ? attacked : defender;
    const power = Math.max(0, gamePT(next, attacker).power ?? 0);
    const deathtouch = hasKeyword(next, attacker, 'deathtouch');
    const trample = hasKeyword(next, attacker, 'trample');
    const lifelink = hasKeyword(next, attacker, 'lifelink');
    const blockers = (combat.assignment[attackerId] ?? [])
      .map((id) => findObject(next, id))
      .filter((object) => object?.zone === 'battlefield');
    let dealt = 0;

    if (!blockers.length) {
      if (power > 0 && !walkerGone) {
        const lifeBefore = next.life[defender];
        next = applyDamageEvent(next, attackerId, damageTo, power);
        if (!hitsWalker) recordCommanderDamage(next, attackerId, defender, lifeBefore);
        dealt += next.game.lastDealt ?? power;
        log(next, `${attacker.name} deals ${power} combat damage to ${hitsWalker ? findObject(next, damageTo)?.name : defender}`);
      }
    } else {
      let remaining = power;
      for (const blocker of blockers) {
        if (remaining <= 0) break;
        const toughness = gamePT(next, blocker).toughness;
        const lethal = deathtouch ? 1
          : (Number.isFinite(toughness) ? Math.max(1, toughness) : remaining);
        const amount = Math.min(remaining, lethal);
        if (amount <= 0) continue;
        next = applyDamageEvent(next, attackerId, blocker.id, amount, { deathtouch });
        remaining -= amount;
        dealt += next.game.lastDealt ?? amount;
        log(next, `${attacker.name} deals ${amount} combat damage to ${blocker.name}`);
      }
      if (trample && remaining > 0 && !walkerGone) {
        const lifeBefore = next.life[defender];
        next = applyDamageEvent(next, attackerId, damageTo, remaining);
        if (!hitsWalker) recordCommanderDamage(next, attackerId, defender, lifeBefore);
        dealt += next.game.lastDealt ?? remaining;
        log(next, `${attacker.name} tramples ${remaining} combat damage to ${hitsWalker ? findObject(next, damageTo)?.name : defender}`);
      }
    }
    if (lifelink && dealt > 0) {
      next = applyGainLifeEvent(next, attacker.controller, dealt);
      log(next, `${attacker.controller} gains ${dealt} life from ${attacker.name}`);
      replaceLifeGain(next, attacker.controller, dealt);
    }
  }

  for (const [attackerId, blockerIds] of Object.entries(combat.blocks)) {
    for (const blockerId of blockerIds) {
      const blocker = findObject(next, blockerId);
      const attacker = findObject(next, Number(attackerId));
      if (!blocker || blocker.zone !== 'battlefield' || !strikesIn(mode, next, blocker)) continue;
      if (!attacker || attacker.zone !== 'battlefield') continue;
      const amount = Math.max(0, gamePT(next, blocker).power ?? 0);
      if (!amount) continue;
      next = applyDamageEvent(next, blocker.id, attacker.id, amount, {
        deathtouch: hasKeyword(next, blocker, 'deathtouch'),
      });
      log(next, `${blocker.name} deals ${amount} combat damage to ${attacker.name}`);
      const blockerDealt = next.game.lastDealt ?? amount;
      if (hasKeyword(next, blocker, 'lifelink') && blockerDealt > 0) {
        next = applyGainLifeEvent(next, blocker.controller, blockerDealt);
        log(next, `${blocker.controller} gains ${blockerDealt} life from ${blocker.name}`);
        replaceLifeGain(next, blocker.controller, blockerDealt);
      }
    }
  }

  stateBasedActions(next);
  return next;
}

function setTargetOverride(state, operation, value) {
  bindTarget(state, operation.id, [value], 'target', state.castId);
  state.statusTargetRefs[operation.id] = [value];
  state.propertyTargetRefs[operation.id] = [value];
  state.counterTargetRefs[operation.id] = [value];
  if (operation.type === 'DAMAGE') state.damageTargetRefs[operation.id] = [value];
}

function selfTargeted(state, operation, sourceId) {
  // For damage and fight only the receiving side counts: in "This land deals 2
  // damage to you" the land is the source, not where the damage goes.
  const texts = (['DAMAGE', 'FIGHT'].includes(operation.type)
    ? [targetText(operation)]
    : [operation.actionText, ...Object.values(operation.params ?? {})])
    .filter((value) => typeof value === 'string' && value.trim());
  const source = findObject(state, sourceId);
  if (!source) return false;
  for (const text of texts) {
    for (const match of text.matchAll(new RegExp(SELF_TYPE.source, 'gi'))) {
      const wanted = match[1].toLowerCase();
      if (wanted === 'permanent' || source.types.includes(wanted)) return true;
    }
  }
  return false;
}

function prepareInputs(draft, item) {
  const card = cardFor(draft, item.sourceId);
  const operations = planOperations(item.plan);
  for (const operation of operations) {
    draft.costPayments[operation.id] = true;
    draft.conditionResults[operation.id] = true;
  }
  if (item.xPaid != null) draft.xPaid = item.xPaid;
  if (card?.cmc != null) draft.manaValue = card.cmc;
  if (item.selfTarget) {
    for (const operation of operations) {
      const text = `${operation.actionText ?? ''} ${JSON.stringify(operation.params ?? {})}`;
      if (/\bit\b|\bthis (creature|permanent)\b/i.test(text)) {
        setTargetOverride(draft, operation, item.sourceId);
      }
    }
  }
  for (const operation of operations) {
    if (selfTargeted(draft, operation, item.sourceId)) {
      setTargetOverride(draft, operation, item.sourceId);
    }
  }
  for (const [key, target] of Object.entries(item.targets ?? {})) {
    const operation = operations.find((entry) => String(entry.id) === String(key));
    if (!operation || target == null || target === '') continue;
    if (playersOf(draft).includes(target)) {
      draft.playerRefs[operation.id] = target;
      if (operation.type === 'DAMAGE') draft.damageTargetRefs[operation.id] = [target];
    } else if (findObject(draft, target)) {
      setTargetOverride(draft, operation, Number(target));
    }
  }
  const playerKeys = Object.keys(draft.life ?? {});
  for (const [key, value] of Object.entries(item.playerRefs ?? {})) {
    if (Array.isArray(value)) {
      const allowed = value.filter((player) => playerKeys.includes(player));
      if (allowed.length) draft.playerRefs[key] = allowed;
    } else if (playerKeys.includes(value)) {
      draft.playerRefs[key] = value;
    }
  }
  for (const [key, value] of Object.entries(item.amounts ?? {})) {
    if (Number.isFinite(value)) draft.amounts[key] = value;
  }
  // A plain "Draw two cards" uses the spell's or ability's controller's
  // library; an explicit target player or playerRef is never overwritten.
  for (const operation of planOperations(item.plan)) {
    if (operation.type !== 'DRAW' || draft.playerRefs[operation.id] != null) continue;
    // "Each player draws ..." (51 cards) and "target player draws ..." keep
    // their wording instead of being assigned to the spell's controller.
    const wording = String(operation.actionText ?? '');
    if (!/\beach player\b|\btarget (?:player|opponent)\b/i.test(wording)) {
      draft.playerRefs[operation.id] = item.controller;
    }
  }
}

function captureDurations(state, plan) {
  const hasDuration = planOperations(plan)
    .some((operation) => /until end of turn/i.test(String(operation.params?.duration ?? '')));
  if (!hasDuration) return [];
  return state.objects.map((object) => ({
    id: object.id,
    power: object.power ?? null,
    toughness: object.toughness ?? null,
    types: [...(object.types ?? [])],
    // "gains lifelink until end of turn" (measured: Witch's Clinic's grant stayed).
    abilities: [...(object.abilities ?? [])],
  }));
}

/**
 * The resolution core reads "you" as the player key 'you' and "opponent" as
 * 'opponent'. Each item therefore resolves with its controller seated as
 * 'you' (and, in a two-player game, the other player as 'opponent'); the swap
 * is undone right after applyPlan. It is its own inverse.
 */
function perspectiveFor(state, controller) {
  if (!controller || controller === 'you' || !playersOf(state).includes('you')) return null;
  return { [controller]: 'you', you: controller };
}

function swapPerspective(state, map) {
  if (!map) return;
  const swap = (value) => {
    if (typeof value === 'string') return map[value] ?? value;
    if (Array.isArray(value)) return value.map(swap);
    return value;
  };
  for (const object of state.objects ?? []) object.controller = swap(object.controller);
  state.life = Object.fromEntries(Object.entries(state.life ?? {}).map(([key, value]) => [swap(key), value]));
  for (const entry of state.stack ?? []) entry.controller = swap(entry.controller);
  for (const key of ['playerRefs', 'damageTargetRefs', 'playerTargets']) {
    state[key] = Object.fromEntries(Object.entries(state[key] ?? {}).map(([id, value]) => [id, swap(value)]));
  }
  if (typeof state.lastPlayer === 'string') state.lastPlayer = swap(state.lastPlayer);
}

// With more than two players the core still maps these wordings onto the single
// key 'opponent' (or 'you' + 'opponent' for "each player"), which would hit the
// wrong seats, so they are not offered until they get explicit player inputs.
const TWO_PLAYER_WORDING = /\bopponents?\b|\beach player\b|\bcontroller\b|\bhalf (?:their|his|her) life\b/i;

function multiplayerWordingIssue(state, plan) {
  if (livePlayers(state).length <= 2 || !plan) return null;
  for (const operation of planOperations(plan)) {
    const texts = [operation.actionText, ...Object.values(operation.params ?? {})]
      .filter((value) => typeof value === 'string');
    const hit = texts.find((text) => TWO_PLAYER_WORDING.test(text));
    if (hit) return `Not modelled with more than two players: "${hit.trim()}"`;
  }
  return null;
}

// ---------------------------------------------------------------- resolution choices
// applyPlan asks every decision through a `choose(request)` callback. The game
// answers only what isn't a decision: a reference to the resolving object
// itself ("this artifact", "it"), an empty candidate list, or a coin flip
// (random from the game seed). Everything else (discard which card, "you may",
// a number, an option, an unbound target) is asked to a player: the resolution
// stops, the item stays on the stack, and once answered it is resolved again
// from the start with the answers so far. applyPlan is deterministic given its
// answers, so the replay reaches the same point and continues.

const SELF_REFERENCE = /^(?:it|this (?:artifact|creature|land|enchantment|equipment|permanent|planeswalker|vehicle|aura|spell))\b|\b(?:this (?:artifact|creature|land|enchantment|equipment|permanent|vehicle))\b/i;

function seededCoin(state, item, index) {
  return hashSeed(`${state.game.seed ?? 'unseeded'}|${state.game.turn}|${item.id}|${index}`) % 2 === 0 ? 'heads' : 'tails';
}

function autoAnswer(state, item, request, index) {
  const candidates = request.candidates ?? [];
  if (request.kind === 'coin') {
    const count = Number.isFinite(request.count) ? request.count : 1;
    const flips = Array.from({ length: count }, (_, n) => seededCoin(state, item, `${index}.${n}`));
    return { value: count === 1 ? flips[0] : flips };
  }
  if (request.kind === 'objects') {
    // "it deals 2 damage to any target": for an ability, "it" is its source.
    // The core only recognizes "it deals damage" and asks otherwise.
    if (request.operation?.type === 'DAMAGE' && item.kind !== 'spell' && item.sourceId != null
      && /(?:^|\band\s+|,\s*)(?:it|this (?:artifact|creature|land|enchantment|equipment|permanent|vehicle))\s+deals?\b/i.test(String(request.prompt ?? ''))) {
      return { value: [item.sourceId] };
    }
    // "exile the top card of your library" / "the top three cards": not a
    // choice; the core offers no candidates for it, so the game names them.
    const prompt = String(request.prompt ?? '');
    const top = /\bthe top (card|(a|an|one|two|three|four|five|\d+) cards) of your library\b/i.exec(prompt)
      ?? /\b((that many)|(a|an|one|two|three|four|five|\d+)) cards? from the top of your library\b/i.exec(prompt);
    if (top) {
      const bound = item.amounts?.[request.operation?.id] ?? item.bindings?.amount;
      const count = /that many/i.test(top[0]) ? (bound ?? 0) : (top[2] && !/that many/i.test(top[2]) ? countOf(top[2]) : (top[3] ? countOf(top[3]) : 1));
      const library = state.objects.filter((object) => object.zone === 'library' && object.controller === item.controller);
      const ids = library.slice(0, count).map((object) => object.id);
      // The text names the cards. The core's candidates can't be trusted here:
      // measured, Visions of Phyrexia's second upkeep offered the card the
      // first one had already exiled instead of the new top card.
      return { value: ids };
    }
    if (!candidates.length) return { value: [] };
    const self = item.sourceId != null && candidates.includes(item.sourceId);
    if (self && (candidates.length === 1 || SELF_REFERENCE.test(String(request.prompt ?? '')))) {
      return { value: [item.sourceId] };
    }
  }
  return null;
}

/**
 * "you may pay {4}" reaches the game as a yes/no question, but the core's
 * handler adds the cost to the mana it holds instead of spending it. The game
 * therefore treats a yes as a real payment: it is only accepted when the pool
 * can pay, and the game takes the mana after resolution.
 */
/** Energy symbols in a payment ("{E}{E}" → 2), or null for other costs. */
function energyCost(payment) {
  return /^(?:\{E\})+$/.test(String(payment ?? '')) ? String(payment).length / 3 : null;
}

function paymentOf(request) {
  const operation = request.operation;
  if (request.kind !== 'yesNo' || !operation) return null;
  if (!['OPTIONAL_PAY_COST', 'PAY_MANA'].includes(operation.type)) return null;
  const cost = String(operation.params?.cost ?? (/\{[^}]+\}(?:\{[^}]+\})*/.exec(operation.actionText ?? '') ?? [''])[0]);
  return cost && /^(?:\{[^}]+\})+$/.test(cost) ? cost : null;
}

function serializeRequest(request, unswap) {
  const kind = request.kind;
  const candidates = (request.candidates ?? []).map((value) => (typeof value === 'string' ? unswap(value) : value));
  // The core sometimes names only the zone ("hand"); the instruction says what to do.
  let prompt = String(request.prompt ?? request.operation?.actionText ?? '').trim();
  const instruction = String(request.operation?.actionText ?? '').trim();
  if (/^(?:hand|library|graveyard|battlefield|exile)$/i.test(prompt) && instruction) {
    prompt = instruction.charAt(0).toUpperCase() + instruction.slice(1);
  }
  return {
    kind,
    opType: request.operation?.type ?? null,
    prompt,
    opId: request.operation?.id ?? null,
    candidates,
    multiple: Boolean(request.multiple),
    // The core passes a discard count to its own selection but not to the
    // question; read it from the operation so "discard two cards" asks for two.
    limit: Number.isFinite(request.limit) ? request.limit
      : request.operation?.type === 'DISCARD'
        ? (Number.isFinite(request.operation.params?.count) ? request.operation.params.count
          : countOf((/discards? (a|an|one|two|three|four|\d+) cards?/i.exec(request.operation.actionText ?? '') ?? [])[1] ?? 'a'))
        : null,
    player: typeof request.player === 'string' ? unswap(request.player) : null,
    payment: paymentOf(request),
  };
}

function makeChooser(state, item, perspective) {
  const unswap = (value) => (perspective ? perspective[value] ?? value : value);
  const answers = item.answers ?? {};
  const payments = [];
  let index = 0;
  let missing = null;
  return {
    get missing() { return missing; },
    payments,
    choose(request) {
      const at = index++;
      const auto = autoAnswer(state, item, request, at);
      if (auto) return auto.value;
      if (Object.hasOwn(answers, at)) {
        const value = answers[at];
        const payment = paymentOf(request);
        if (payment && value === true) payments.push(payment);
        // Player answers were given in seat names; the core reads them swapped.
        if (typeof value === 'string') return unswap(value);
        return value;
      }
      if (!missing) missing = { index: at, ...serializeRequest(request, unswap) };
      // The rest of this run is thrown away; keep it going deterministically.
      return deterministicChoose(request);
    },
  };
}

function choiceChooser(state, item, request) {
  if (request.player && playersOf(state).includes(request.player)) return request.player;
  return item.controller;
}

function describeChoice(state, pending) {
  const { request } = pending;
  const options = request.candidates.map((value) => ({
    value,
    label: typeof value === 'number' ? (findObject(state, value)?.name ?? `#${value}`) : String(value),
  }));
  let min = 1;
  let max = 1;
  if (Number.isInteger(request.min) && Number.isInteger(request.max)) {
    min = request.min;
    max = request.max;
  } else if (request.kind === 'objects' || request.kind === 'options' || request.kind === 'multiple') {
    if (request.limit != null) {
      min = Math.min(request.limit, options.length);
      max = min;
    } else if (request.multiple) {
      max = options.length;
    }
  }
  return {
    type: 'answerChoice',
    player: pending.chooser,
    itemId: pending.itemId,
    kind: request.kind,
    prompt: request.prompt,
    source: pending.source,
    options,
    min,
    max,
    label: `${pending.source}: ${request.prompt}`,
  };
}

function validateAnswer(pending, value) {
  const { request } = pending;
  const allowed = request.candidates;
  switch (request.kind) {
    case 'yesNo':
      return typeof value === 'boolean' ? { value } : { error: 'Answer yes or no' };
    case 'number':
      return Number.isInteger(value) && value >= 0 ? { value } : { error: 'Choose a whole number, 0 or more' };
    case 'player':
    case 'option':
    case 'mode':
      return allowed.some((entry) => entry === value) ? { value } : { error: 'Choose one of the options' };
    case 'objects':
    case 'options':
    case 'multiple': {
      const list = Array.isArray(value) ? [...new Set(value)] : [value];
      if (list.some((entry) => !allowed.includes(request.kind === 'objects' ? Number(entry) : entry))) {
        return { error: 'Choose among the highlighted options' };
      }
      const action = describeChoice({ objects: [] }, pending);
      if (list.length < action.min || list.length > action.max) {
        return { error: action.min === action.max ? `Choose exactly ${action.min}` : `Choose between ${action.min} and ${action.max}` };
      }
      return { value: request.kind === 'objects' ? list.map(Number) : list };
    }
    default:
      return { error: `Choices of kind "${request.kind}" are not modelled` };
  }
}

function takeChoiceAnswer(draft, action) {
  const pending = draft.game.pendingChoice;
  if (action.type !== 'answerChoice') return { error: `${pending.chooser} must answer: ${pending.request.prompt}` };
  if (action.player !== pending.chooser) return { error: `${pending.chooser} answers this choice` };
  const checked = validateAnswer(pending, action.value);
  if (checked.error) return { error: checked.error };
  if (pending.request.payment && checked.value === true) {
    const energy = energyCost(pending.request.payment);
    if (energy != null) {
      if ((draft.game.energy?.[pending.chooser] ?? 0) < energy) return { error: `You need ${energy} energy, or answer no` };
    } else if (!paymentPlan(parseCost(pending.request.payment), draft.game.pools[pending.chooser])) {
      return { error: `Add ${pending.request.payment} to your mana pool first (tap mana sources), or answer no` };
    }
  }
  const item = draft.stack.find((entry) => entry.id === pending.itemId);
  if (!item || draft.stack.at(-1) !== item) return { error: 'The choice no longer applies' };
  item.answers = { ...(item.answers ?? {}), [pending.request.index]: checked.value };
  draft.game.pendingChoice = null;
  log(draft, pending.request.secret
    ? `${pending.chooser} chooses secretly for ${item.name}`
    : `${pending.chooser} chooses for ${item.name}: ${formatAnswer(draft, checked.value)}`);
  return { state: resolveTop(draft) };
}

function formatAnswer(state, value) {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) {
    return value.map((entry) => (typeof entry === 'number' ? findObject(state, entry)?.name ?? `#${entry}` : String(entry))).join(', ') || 'none';
  }
  return String(value);
}

/**
 * applyPlan changes life and damage directly and keeps no record of who dealt
 * it, so the game reads the events off the difference. Life a player lost is
 * damage from the resolving item's source only when the plan's only life
 * changing operations are DAMAGE (no LOSE_LIFE, PAY_LIFE or GAIN_LIFE that
 * would blur the amount); otherwise no damage event is claimed and the log
 * says so. Damage marked on objects is always damage.
 */
const LIFE_CHANGE_TYPES = new Set(['LOSE_LIFE', 'GAIN_LIFE', 'PAY_LIFE', 'SET_LIFE', 'EXCHANGE_LIFE']);

function recordResolutionEvents(before, after, item) {
  const operations = planOperations(item.plan);
  const dealsDamage = operations.some((operation) => operation.type === 'DAMAGE');
  const source = findObject(after, item.sourceId) ?? findObject(before, item.sourceId);
  const sourceController = item.kind === 'spell' ? item.controller : (source?.controller ?? item.controller);
  if (dealsDamage) {
    const mixed = operations.some((operation) => LIFE_CHANGE_TYPES.has(operation.type));
    for (const player of playersOf(after)) {
      const lost = (before.life[player] ?? 0) - (after.life[player] ?? 0);
      if (lost <= 0) continue;
      if (mixed) {
        log(after, `${player}'s life change from ${item.name} mixes damage and life loss; no damage event recorded`);
        continue;
      }
      const amount = replaceDamage(after, { sourceController, target: player, amount: lost, combat: false });
      recordEvent(after, {
        type: 'damage', sourceId: item.sourceId, sourceController, target: player, amount, combat: false,
      });
    }
    for (const object of after.objects) {
      const was = before.objects.find((entry) => entry.id === object.id);
      const dealt = (object.damage ?? 0) - (was?.damage ?? 0);
      if (was && dealt > 0) {
        const amount = replaceDamage(after, { sourceController, target: object.id, amount: dealt, combat: false, sourceId: item.sourceId });
        recordEvent(after, {
          type: 'damage', sourceId: item.sourceId, sourceController, target: object.id, amount, combat: false,
        });
      }
    }
  }
  for (const object of after.objects) {
    const was = before.objects.find((entry) => entry.id === object.id);
    if (object.zone === 'battlefield' && (!was || was.zone !== 'battlefield')) {
      recordEvent(after, { type: 'enters', objectId: object.id, controller: object.controller });
    }
  }
  // Life gained and cards drawn by this resolution, for Alhammarret's Archive.
  const gains = operations.some((operation) => operation.type === 'GAIN_LIFE');
  const losses = operations.some((operation) => ['DAMAGE', 'LOSE_LIFE', 'PAY_LIFE'].includes(operation.type));
  for (const player of playersOf(after)) {
    const gained = (after.life[player] ?? 0) - (before.life[player] ?? 0);
    if (gains && !losses && gained > 0) replaceLifeGain(after, player, gained);
    if (operations.some((operation) => operation.type === 'DRAW')) {
      const drawn = after.objects.filter((object) => object.zone === 'hand' && object.controller === player
        && before.objects.find((entry) => entry.id === object.id)?.zone === 'library').length;
      replaceDraws(after, player, drawn);
    }
  }
}

/**
 * "Then if there are seven or more time counters on it, ..." inside an
 * ability's effect. The game used to mark every such condition true; for
 * triggered and activated abilities each one is now evaluated by its exact
 * wording, and an operation whose condition is false or not recognized is
 * skipped (and logged) instead of assumed. Counters the same ability put
 * earlier are counted. A trigger's own intervening "if" was already checked.
 */
function inlineSkips(state, item) {
  const skip = new Set();
  // "you get {E}{E}": energy is added by the game (afterScriptedResolution).
  for (const operation of planOperations(item.plan)) {
    if (operation.type === 'GET_COUNTER' && /^(?:\{E\})+$/.test(String(operation.params?.counters ?? '').trim())) skip.add(operation.id);
  }
  if (item.kind === 'spell') return skip;
  const operations = planOperations(item.plan);
  const source = findObject(state, item.sourceId);
  operations.forEach((operation, position) => {
    const raw = String(operation.raw ?? '');
    const match = /(?:^|\.\s+|\bthen\s+)if ([^,]+),/i.exec(raw);
    if (!match) return;
    if (/^(?:when|whenever|at)\b/i.test(raw) && position === 0) return;
    const text = match[1].toLowerCase().trim();
    // "If you do" follows an optional payment the core already gates on.
    if (/^(?:you|they|that player) (?:do|don't|did|didn't)$/.test(text)) return;
    let holds = null;
    const counters = /^there are (\w+) or more (\S+) counters on (?:it|this \w+)$/.exec(text);
    if (counters) {
      const name = counters[2];
      let count = source?.counters?.[name] ?? 0;
      for (const earlier of operations.slice(0, position)) {
        if (earlier.type === 'PUT_COUNTER' && String(earlier.params?.counter ?? '').toLowerCase() === name) {
          count += Number.isFinite(earlier.params?.count) ? earlier.params.count : 1;
        }
      }
      holds = count >= (countOf(counters[1]) ?? Infinity);
    }
    if (holds !== true) {
      skip.add(operation.id);
      log(state, `${item.name}: "${match[0].replace(/,$/, '')}" is ${holds === false ? 'false' : 'not modelled'}; that part does nothing`);
    }
  });
  return skip;
}

/** One plan, or two when a choice-phase operation depends ("Then") on a layer operation. */
function planStages(plan) {
  const layerIds = new Set((plan.layers ?? []).flatMap((layer) => (layer.operations ?? []).map((operation) => operation.id)));
  const first = new Set();
  for (const operation of plan.immediate ?? []) {
    const on = operation.dependsOn?.id;
    if (on != null && layerIds.has(on) && CHOICE_PHASE_TYPES.has(operation.type)) first.add(on);
  }
  if (!first.size) return [plan];
  const pick = (keep) => ({
    ...plan,
    immediate: (plan.immediate ?? []).filter((operation) => keep(operation.id)),
    layers: (plan.layers ?? []).map((layer) => ({ ...layer, operations: (layer.operations ?? []).filter((operation) => keep(operation.id)) })),
  });
  return [pick((id) => first.has(id)), pick((id) => !first.has(id))];
}
// Operation types the core handles in its choice phase (before layers).
const CHOICE_PHASE_TYPES = new Set(['PAY_MANA', 'OPTIONAL_PAY_COST', 'CHOOSE_MODE', 'CHOOSE_FROM', 'CHOOSE_OPTION', 'CHOOSE_NUMBER', 'CHOOSE_COUNT']);

/**
 * 608.2c: a resolving spell's instructions are followed in order. While the
 * game waits for an answer the resolution is replayed from the start, so the
 * state still shows the moment before it began; this is what the instructions
 * before the question already did ("Draw two cards, then discard two cards":
 * the two drawn cards are in the hand when the discard is chosen). Only for
 * the view; the answer replays the whole resolution as before. Null when
 * nothing visible changed or the partial run can't be made.
 */
function resolutionPreview(state, item, opId) {
  try {
    const operations = planOperations(item.plan);
    const at = operations.findIndex((operation) => operation.id === opId);
    if (at <= 0) return null;
    const earlier = new Set(operations.slice(0, at).map((operation) => operation.id));
    const keep = (operation) => earlier.has(operation.id);
    const partial = {
      ...item.plan,
      immediate: (item.plan.immediate ?? []).filter(keep),
      layers: (item.plan.layers ?? []).map((layer) => ({ ...layer, operations: (layer.operations ?? []).filter(keep) })),
    };
    const draft = resolutionDraft(state);
    draft.mana = [...(draft.game.pools[item.controller] ?? [])];
    draft.castId = item.id;
    draft.stack = [...draft.stack, { ...item }];
    prepareInputs(draft, item);
    const perspective = perspectiveFor(draft, item.controller);
    swapPerspective(draft, perspective);
    const chooser = makeChooser(state, item, perspective);
    const skip = inlineSkips(draft, item);
    for (const id of gameHandledIds(item.plan, cardFor(state, item.sourceId)?.oracle_text ?? '')) skip.add(id);
    const result = applyPlan(partial, draft, { choose: chooser.choose, ...(skip.size ? { skip } : {}) });
    if (chooser.missing) return null;
    const after = result.state;
    if (perspective) swapPerspective(after, perspective);
    const zones = {};
    for (const object of after.objects ?? []) {
      const before = findObject(state, object.id);
      if (before && before.zone !== object.zone) zones[object.id] = object.zone;
    }
    const life = {};
    for (const [player, value] of Object.entries(after.life ?? {})) {
      if (state.life[player] !== value) life[player] = value;
    }
    return Object.keys(zones).length || Object.keys(life).length ? { zones, life } : null;
  } catch {
    return null;
  }
}

function resolveItem(state, item) {
  const actor = item.controller;
  const before = captureDurations(state, item.plan);
  const draft = resolutionDraft(state);
  draft.mana = [...(draft.game.pools[actor] ?? [])];
  draft.castId = item.id;
  draft.stack = [...draft.stack, { ...item }];
  prepareInputs(draft, item);
  const perspective = perspectiveFor(draft, actor);
  swapPerspective(draft, perspective);
  const chooser = makeChooser(state, item, perspective);
  // 702.12b: "A permanent with indestructible can't be destroyed." The core's
  // DESTROY moves it anyway (measured: Shatter put Darksteel Ingot into the
  // graveyard). When the only way this resolution puts permanents into a
  // graveyard is destroying them, indestructible ones are put back as they were.
  const graveyardMoves = planOperations(item.plan).map((operation) => operation.type)
    .filter((type) => ['DESTROY', 'SACRIFICE', 'MOVE_TO_GRAVEYARD'].includes(type));
  const shielded = graveyardMoves.length && graveyardMoves.every((type) => type === 'DESTROY')
    ? state.objects.filter((object) => object.zone === 'battlefield' && hasKeyword(state, object, 'indestructible'))
      .map((object) => ({ id: object.id, name: object.name, controller: object.controller, damage: object.damage, attachedTo: object.attachedTo,
        status: { ...object.status }, counters: { ...object.counters } }))
    : [];
  const skip = inlineSkips(draft, item);
  // Stack effects and Tibalt's Trickery are carried out by the game (applyStackOps).
  for (const id of gameHandledIds(item.plan, cardFor(state, item.sourceId)?.oracle_text ?? '')) skip.add(id);
  // applyPlan processes choices before layer effects. "Put a +1/+1 counter on
  // this creature. Then you may pay {X}" makes the payment depend on a layer
  // operation, which then hasn't happened yet and the payment is skipped
  // (measured on Primordial Ooze). Such plans run in two stages: first the
  // operations a later "Then" depends on, then the rest, in one state.
  let resolved = draft;
  const summary = { applied: 0, skipped: 0, unsupported: 0 };
  const applied = new Set();
  for (const stage of planStages(item.plan)) {
    const result = applyPlan(stage, resolved, { choose: chooser.choose, ...(skip.size ? { skip } : {}) });
    resolved = result.state;
    for (const key of Object.keys(summary)) summary[key] += result.summary[key];
    for (const entry of result.trace) if (entry.status === 'applied') applied.add(entry.id);
  }
  // "If you don't, tap this creature and it deals X damage to you": the core
  // deals the damage only; the game taps.
  for (const operation of planOperations(item.plan)) {
    if (applied.has(operation.id) && /\btap this creature and\b/i.test(String(operation.actionText ?? ''))) {
      const source = findObject(resolved, item.sourceId);
      if (source?.zone === 'battlefield') source.status.tapped = true;
    }
  }
  // "remove those counters and it deals 20 damage": the core deals the damage
  // but keeps the counters.
  for (const operation of planOperations(item.plan)) {
    const removal = /\bremove those counters\b/i.test(String(operation.raw ?? operation.actionText ?? ''));
    const counter = /(\S+) counters on (?:it|this \w+)/i.exec(String(operation.raw ?? ''))?.[1]?.toLowerCase();
    const source = findObject(resolved, item.sourceId);
    if (removal && counter && !skip.has(operation.id) && source?.counters?.[counter]) {
      delete source.counters[counter];
    }
  }
  if (chooser.missing) {
    // Not resolved: the item waits on top of the stack for the answer.
    const waiting = cloneGame(state);
    waiting.stack.push(item);
    const request = chooser.missing;
    const who = choiceChooser(waiting, item, request);
    const preview = resolutionPreview(state, item, request.opId);
    // 701.9a: a player discards from their own hand. The core offers every
    // hand card in the game (measured on Faithless Looting: the opponent's
    // Lightning Bolt and Forests were offered); keep the chooser's, including
    // cards the earlier instructions just drew.
    if (request.opType === 'DISCARD' && request.kind === 'objects') {
      request.candidates = request.candidates.filter((id) => {
        const object = findObject(state, id);
        return object?.controller === who && (preview?.zones?.[id] ?? object.zone) === 'hand';
      });
    }
    waiting.game.pendingChoice = {
      itemId: item.id, source: item.name, chooser: who, request, preview,
    };
    waiting.game.priority = who;
    waiting.game.passed = [];
    return waiting;
  }
  if (perspective) {
    const attempts = [...takeDeckOutAttempts(resolved)];
    swapPerspective(resolved, perspective);
    for (const player of attempts) recordDeckOutAttempt(resolved, perspective[player] ?? player);
  }
  for (const snapshot of shielded) {
    const object = findObject(resolved, snapshot.id);
    if (!object || object.zone !== 'graveyard') continue;
    Object.assign(object, {
      zone: 'battlefield', controller: snapshot.controller, damage: snapshot.damage, attachedTo: snapshot.attachedTo,
      status: snapshot.status, counters: snapshot.counters,
    });
    log(resolved, `${snapshot.name} is indestructible and isn't destroyed (702.12b)`);
  }
  // applyPlan clones the stack for copy handlers; the item itself has already
  // been consumed and must not linger after a mana ability resolves.
  resolved.stack = resolved.stack.filter((entry) => entry.id !== item.id);
  applyStackOps(resolved, item);
  if (before.length) {
    for (const snapshot of before) {
      const object = resolved.objects.find((entry) => entry.id === snapshot.id);
      if (!object) continue;
      const changed = object.power !== snapshot.power
        || object.toughness !== snapshot.toughness
        || (object.types ?? []).join('|') !== snapshot.types.join('|')
        || (object.abilities ?? []).join('|') !== snapshot.abilities.join('|');
      if (changed) resolved.game.eot.push(snapshot);
    }
  }
  // Optional payments answered yes: drop what the core added and really pay.
  for (const payment of chooser.payments) {
    const at = resolved.mana.lastIndexOf(payment);
    if (at >= 0) resolved.mana.splice(at, 1);
  }
  resolved.game.pools[actor] = poolSymbols(resolved.mana);
  for (const payment of chooser.payments) {
    // 107.14: "To pay {E}, a player removes one energy counter from themselves."
    const energy = energyCost(payment);
    if (energy != null) {
      (resolved.game.energy ??= {})[actor] = (resolved.game.energy[actor] ?? 0) - energy;
      log(resolved, `${actor} pays ${payment}`);
      continue;
    }
    const left = paymentPlan(parseCost(payment), resolved.game.pools[actor]);
    if (left) {
      resolved.game.pools[actor] = left;
      log(resolved, `${actor} pays ${payment}`);
    } else {
      log(resolved, `${actor} could not pay ${payment}`);
    }
  }
  resolved.mana = [];
  registerTokens(state, resolved, item);
  recordResolutionEvents(state, resolved, item);
  grantExilePlay(state, resolved, item);
  const source = findObject(resolved, item.sourceId);
  if (source && item.kind === 'spell' && !item.isCopy && source.zone === 'stack') {
    if (isPermanent(source)) {
      source.zone = 'battlefield';
      source.status.tapped = false;
      resolved.game.turnEntered[source.id] = resolved.game.turn;
      // 107.3m: its enters trigger uses the X paid for the spell.
      (resolved.game.enteredX ??= {})[source.id] = item.xPaid ?? 0;
      source.suspendHaste = item.suspendHaste ? item.controller : undefined;
      recordEvent(resolved, { type: 'enters', objectId: source.id, controller: source.controller });
    } else if (item.flashback) {
      // 702.34a: exiled instead of going anywhere else.
      source.zone = 'exile';
      log(resolved, `${source.name} is exiled (flashback)`);
    } else if (cardFor(resolved, source.id)?.layout === 'adventure' && cardFor(resolved, source.id)?.faceIndex === 1) {
      // 715.4: exiled instead of the graveyard; its owner may cast it later from exile.
      source.zone = 'exile';
      (resolved.game.playFromExile ??= {})[source.id] = { player: item.controller, adventure: true };
      log(resolved, `${source.name} goes on an adventure: ${item.controller} may cast it later from exile`);
    } else {
      source.zone = 'graveyard';
    }
  }
  resolved.game.priority = firstPriority(resolved);
  resolved.game.passed = [];
  log(resolved, `${item.name} resolves (${summary.applied} applied, ${summary.skipped} skipped${summary.unsupported ? `, ${summary.unsupported} not modelled` : ''})`);
  stateBasedActions(resolved);
  return resolved;
}

// ---------------------------------------------------------------- X from counters
// "where X is the number of descent counters on this enchantment" (Descent
// into Avernus), "{X}, where X is the number of +1/+1 counters on it"
// (Primordial Ooze). X is counted as the ability resolves, including counters
// the same ability put on its source before that point; the plan gets the
// number in place of X (amounts and payment costs).
const COUNTER_X = /where x is the number of (\S+) counters on (?:it|this \w+)/i;

function counterXOf(state, item) {
  const operations = planOperations(item.plan);
  const words = operations.map((operation) => `${operation.actionText ?? ''} ${operation.raw ?? ''} ${JSON.stringify(operation.params ?? {})}`).join(' ');
  const match = COUNTER_X.exec(words);
  if (!match) return null;
  const counter = match[1].toLowerCase();
  let x = findObject(state, item.sourceId)?.counters?.[counter] ?? 0;
  for (const operation of operations) {
    if (operation.type === 'PUT_COUNTER' && String(operation.params?.counter ?? '').toLowerCase() === counter
      && /\b(?:this|it)\b/i.test(operation.actionText ?? '')) {
      x += Number.isFinite(operation.params?.count) ? operation.params.count : 1;
    }
  }
  return x;
}

function bindCounterX(state, item) {
  const x = counterXOf(state, item);
  if (x == null) return item;
  const amounts = { ...(item.amounts ?? {}) };
  const bind = (operation) => {
    const next = { ...operation, params: { ...(operation.params ?? {}) } };
    if (next.params.amount === 'X' || COUNTER_X.test(String(next.params.amount ?? ''))) {
      next.params.amount = x;
      amounts[operation.id] = x;
    }
    if (typeof next.params.cost === 'string' && /^\{X\}/i.test(next.params.cost)) next.params.cost = `{${x}}`;
    next.actionText = String(next.actionText ?? '').replace(/\{X\}, where X is the number of \S+ counters on (?:it|this \w+)/i, `{${x}}`);
    return next;
  };
  return {
    ...item,
    x,
    amounts,
    plan: {
      ...item.plan,
      immediate: (item.plan.immediate ?? []).map(bind),
      layers: (item.plan.layers ?? []).map((layer) => ({ ...layer, operations: (layer.operations ?? []).map(bind) })),
    },
  };
}

/** "untap equipped creature": the creature the source Equipment is attached to. */
function bindEquippedCreature(state, item) {
  const equipped = findObject(state, item.sourceId)?.attachedTo;
  if (item.kind === 'spell' || equipped == null) return item;
  const targets = { ...(item.targets ?? {}) };
  let changed = false;
  for (const operation of planOperations(item.plan)) {
    if (/\bequipped creature\b/i.test(String(operation.actionText ?? '')) && targets[operation.id] == null) {
      targets[operation.id] = equipped;
      changed = true;
    }
  }
  return changed ? { ...item, targets } : item;
}

/** A predefined token (111.10) created by the game itself, owned and controlled by `player`. */
function createGameToken(state, player, kind) {
  const preset = PREDEFINED_TOKENS[kind.toLowerCase()];
  const name = kind[0].toUpperCase() + kind.slice(1).toLowerCase();
  const id = Math.max(0, ...state.objects.map((object) => object.id)) + 1;
  const [object] = createState({
    objects: [{ id, name, controller: player, zone: 'battlefield', types: preset?.types ?? ['artifact'], subtypes: [kind.toLowerCase()], colors: [...(preset?.colors ?? [])] }],
  }).objects;
  object.isToken = true;
  object.supertypes = /legendary/i.test(preset?.type_line ?? '') ? ['legendary'] : [];
  state.objects.push(object);
  state.game.owners[id] = player;
  state.game.cards[id] = {
    name, mana_cost: '', cmc: 0, oracle_text: preset?.oracle_text ?? '', type_line: preset?.type_line ?? `Token Artifact — ${name}`,
    image: null, printedPower: null, printedToughness: null, keywords: [], unsupportedCombat: null, token: true,
  };
  recordEvent(state, { type: 'enters', objectId: id, controller: player });
  return object;
}

function resolveTop(state) {
  const top = state.stack.at(-1);
  if (!top) return state;
  const item = bindEquippedCreature(state, bindCounterX(state, top));
  const draft = cloneGame(state);
  draft.stack.pop();
  // 603.4: "If the condition isn't true at that time, the ability is removed
  // from the stack and does nothing."
  if (item.kind === 'trigger' && !conditionHolds(draft, item.condition, item.sourceId, item.bindings ?? {})) {
    log(draft, `${item.name}'s ability does nothing: its condition is no longer true`);
    draft.game.priority = firstPriority(draft);
    draft.game.passed = [];
    return draft;
  }
  if (item.equip) {
    // 702.6a: attach this permanent to target creature you control. 608.2b: an
    // illegal target on resolution means the ability does nothing.
    const equipment = findObject(draft, item.sourceId);
    const host = findObject(draft, item.targets?.equip);
    const legal = equipment?.zone === 'battlefield' && host?.zone === 'battlefield'
      && host.types.includes('creature') && host.controller === item.controller
      && (!item.equip.legendary || (host.supertypes ?? []).includes('legendary'));
    if (legal) {
      equipment.attachedTo = host.id;
      log(draft, `${equipment.name} is attached to ${host.name}`);
    } else {
      log(draft, `${item.name}: equip does nothing, its target is no longer legal`);
    }
    draft.game.priority = firstPriority(draft);
    draft.game.passed = [];
    return stateBasedActions(draft);
  }
  if (item.optional) {
    if (!Object.hasOwn(item.answers ?? {}, 'may')) {
      draft.stack.push(item);
      draft.game.pendingChoice = {
        itemId: item.id,
        source: item.name,
        chooser: item.controller,
        request: { index: 'may', kind: 'yesNo', prompt: item.optional, opId: null, candidates: [], payment: null },
      };
      draft.game.priority = item.controller;
      draft.game.passed = [];
      return draft;
    }
    if (item.answers.may === false) {
      log(draft, `${item.name}'s ability: ${item.controller} chooses not to`);
      draft.game.priority = firstPriority(draft);
      draft.game.passed = [];
      return draft;
    }
  }
  // Questions the card's text asks that the core doesn't (see scriptedQuestions).
  for (const question of scriptedQuestions(draft, item)) {
    if (Object.hasOwn(item.answers ?? {}, question.index)) continue;
    draft.stack.push(item);
    const chooser = question.player && playersOf(draft).includes(question.player) ? question.player : item.controller;
    draft.game.pendingChoice = { itemId: item.id, source: item.name, chooser, request: question };
    draft.game.priority = chooser;
    draft.game.passed = [];
    return draft;
  }
  if (scriptedResolution(draft, item)) return stateBasedActions(draft);
  const resolved = resolveItem(draft, item);
  if (!resolved.game.pendingChoice) afterScriptedResolution(state, resolved, item);
  return resolved;
}

// ---------------------------------------------------------------- scripted wordings
// Exact card wordings whose effect the analyzer leaves incomplete. Each was
// measured to be missing (Valakut Awakening drew one card without asking;
// Descent into Avernus made no Treasures; T-45's counter and energy were
// absent) and is completed here by its own text, nothing more.

const VALAKUT_TEXT = 'put any number of cards from your hand on the bottom of your library, then draw that many cards plus one.';
const KEYWORD_COUNTER_CHOICE = /put your choice of an? ((?:[a-z ]+?)(?:, (?:or )?[a-z ]+?)+) counter on it/i;

function scriptedQuestions(state, item) {
  const card = cardFor(state, item.sourceId);
  const questions = [];
  if (item.kind === 'spell' && String(card?.oracle_text ?? '').trim().toLowerCase() === VALAKUT_TEXT) {
    const hand = state.objects.filter((object) => object.zone === 'hand' && object.controller === item.controller);
    questions.push({
      index: 'bottom', kind: 'objects', opId: null, multiple: true, limit: null, player: null, payment: null,
      prompt: 'Put any number of cards from your hand on the bottom of your library (in the order chosen)',
      candidates: hand.map((object) => object.id), min: 0, max: hand.length,
    });
  }
  const choice = item.kind === 'trigger' ? KEYWORD_COUNTER_CHOICE.exec(item.text ?? item.label ?? '') : null;
  // Asked only once the optional payment before it was answered yes.
  if (item.script?.kind === 'kaboom') questions.push(...kaboomQuestions(state, item));
  if (item.script?.kind === 'loyaltyEffect' && item.script.effect.kind === 'surveil') {
    const top = libraryTop(state, item.controller, item.script.effect.count);
    if (top.length) {
      questions.push({
        index: 'surveil', kind: 'objects', opId: null, multiple: true, limit: null, player: null, payment: null,
        prompt: `Surveil ${item.script.effect.count}: choose the cards to put into your graveyard (the rest stay on top)`,
        candidates: top.map((object) => object.id), min: 0, max: top.length,
      });
    }
  }
  // 701.62a: look at the top two cards and manifest one of them.
  if (item.script?.kind === 'manifestDreadAttach') {
    const top = libraryTop(state, item.controller, 2);
    if (top.length === 2) {
      questions.push({
        index: 'manifest', kind: 'objects', opId: null, multiple: false, limit: null, player: null, payment: null,
        prompt: 'Manifest dread: choose the card to manifest (the other goes to your graveyard)', candidates: top.map((object) => object.id), min: 1, max: 1,
      });
    }
  }
  if (item.script?.kind === 'copySpell') {
    const entry = (state.stack ?? []).find((candidate) => candidate.id === item.script.entryId);
    if (entry) questions.push(...copyTargetQuestions(state, entry, item.controller, 'copy'));
  }
  if (item.script?.kind === 'replicate') {
    const entry = (state.stack ?? []).find((candidate) => candidate.id === item.script.entryId);
    for (let index = 0; entry && index < item.script.count; index += 1) {
      questions.push(...copyTargetQuestions(state, entry, item.controller, `copy${index + 1}`)
        .map((question) => ({ ...question, prompt: `Copy ${index + 1}: ${question.prompt}` })));
    }
  }
  if (item.script?.kind === 'chosenDamageYouAndTarget' && scriptedTargetLegal(state, item, 'creature')) {
    questions.push({
      index: 'amount', kind: 'number', opId: null, multiple: false, limit: null, player: null, payment: null,
      prompt: `Choose the amount of damage ${item.name} deals to you and to ${findObject(state, item.targets.creature)?.name}`, candidates: [],
    });
  }
  if (item.script?.kind === 'enchantmentPunisher' && scriptedTargetLegal(state, item, 'enchantment')) {
    const enchantment = findObject(state, item.targets.enchantment);
    questions.push({
      index: 'sacrifice', kind: 'yesNo', opId: null, multiple: false, limit: null, player: enchantment.controller, payment: null,
      prompt: `Sacrifice ${enchantment.name}? If not, it deals ${cardFor(state, enchantment.id)?.cmc ?? 0} damage to you`, candidates: [],
    });
  }
  // 903.9b: a commander that would be put into its owner's library may go to
  // the command zone instead; asked before the shuffle, which happens either way.
  if (item.script?.kind === 'chaosWarp') {
    const target = chaosWarpTarget(state, item);
    if (target && isCommander(state, target.id)) {
      const owner = state.game.owners?.[target.id] ?? target.controller;
      questions.push({
        index: 'command', kind: 'yesNo', opId: null, multiple: false, limit: null, player: owner, payment: null,
        prompt: `Put ${target.name} into the command zone instead of shuffling it into your library?`, candidates: [],
      });
    }
  }
  // Each player chooses in APNAP order (101.4); the number isn't logged until
  // all are revealed at once. Hot seat: whoever sits at the screen sees the box.
  if (item.script?.kind === 'wheelOfMisfortune') {
    for (const player of apnapPlayers(state)) {
      questions.push({
        index: `number_${player}`, kind: 'number', opId: null, multiple: false, limit: null, player, payment: null, secret: true,
        prompt: 'Secretly choose a number, 0 or greater', candidates: [],
      });
    }
  }
  questions.push(...stackQuestions(state, item));
  if (choice && Object.values(item.answers ?? {}).includes(true)) {
    const options = choice[1].split(/,\s*(?:or\s+)?/).map((entry) => entry.trim().toLowerCase());
    questions.push({
      index: 'counter', kind: 'option', opId: null, multiple: false, limit: null, player: null, payment: null,
      prompt: `Put your choice of a ${options.join(', ')} counter on the equipped creature`, candidates: options,
    });
  }
  return questions;
}

// ---------------------------------------------------------------- reveal until
// 701.20a: "To reveal a card, show that card to all players for a brief time."
// 701.20b: "Revealing a card doesn't cause it to leave the zone it's in."
// Measured: the core moved the wrong objects for these wordings (Madcap
// Experiment sent a creature to the library), so the game resolves them by
// their exact text:
//   "Reveal cards from the top of your library until you reveal an artifact
//    card. Put that card onto the battlefield and the rest on the bottom of
//    your library in a random order. [Source] deals damage to you equal to the
//    number of cards revealed this way." (Madcap Experiment, Audacious Reshapers)
//   Kaboom!: "Choose any number of target players or planeswalkers. For each
//    of them, reveal cards from the top of your library until you reveal a
//    nonland card, Kaboom! deals damage equal to that card's mana value to that
//    player or planeswalker, then you put the revealed cards on the bottom of
//    your library in any order." Planeswalkers aren't modelled: players only.

const REVEAL_TO_BATTLEFIELD = /^reveal cards from the top of your library until you reveal an? (artifact|creature|enchantment|land|permanent) card\. put that card onto the battlefield and the rest on the bottom of your library in a random order\. .+? deals damage to you equal to the number of cards revealed this way\.?$/i;
const KABOOM = /^choose any number of target players or planeswalkers\. for each of them, reveal cards from the top of your library until you reveal a nonland card, .+? deals damage equal to that card's mana value to that player or planeswalker, then you put the revealed cards on the bottom of your library in any order\.?$/i;

// Per-player amounts, by their exact wording. Each amount is determined for
// every player first, then all the damage is dealt at once (608.2h: the values
// are determined once, as the effect is applied).
//   Heartless Hidetsugu: "{T}: Heartless Hidetsugu deals damage to each player
//    equal to half that player's life total, rounded down."
//   Incite Rebellion: "For each player, Incite Rebellion deals damage to that
//    player and each creature that player controls equal to the number of
//    creatures they control."
//   Wheel of Misfortune: "Each player secretly chooses a number 0 or greater,
//    then all players reveal those numbers simultaneously and determine the
//    highest and lowest numbers revealed this way. Wheel of Misfortune deals
//    damage equal to the highest number to each player who chose that number.
//    Each player who didn't choose the lowest number discards their hand, then
//    draws seven cards."
const HALF_LIFE_DAMAGE = /^.+? deals damage to each player equal to half that player's life total, rounded down\.?$/i;
const CREATURE_COUNT_DAMAGE = /^for each player, .+? deals damage to that player and each creature that player controls equal to the number of creatures they control\.?$/i;
const WHEEL_OF_MISFORTUNE = /^each player secretly chooses a number 0 or greater, then all players reveal those numbers simultaneously and determine the highest and lowest numbers revealed this way\. .+? deals damage equal to the highest number to each player who chose that number\. each player who didn't choose the lowest number discards their hand, then draws seven cards\.?$/i;

/** The scripted effect of a spell's text or an activated ability's effect, if any. */
function scriptOf(text) {
  const effect = String(text ?? '').trim().replace(/^[^:]*:\s*/, (prefix) => (/\{|sacrifice|discard/i.test(prefix) ? '' : prefix));
  const reveal = REVEAL_TO_BATTLEFIELD.exec(effect);
  if (reveal) return { kind: 'revealToBattlefield', type: reveal[1].toLowerCase() };
  if (KABOOM.test(effect)) return { kind: 'kaboom' };
  if (HALF_LIFE_DAMAGE.test(effect)) return { kind: 'halfLifeDamage' };
  if (CREATURE_COUNT_DAMAGE.test(effect)) return { kind: 'creatureCountDamage' };
  if (WHEEL_OF_MISFORTUNE.test(effect.replace(/\s*\n\s*/g, ' '))) return { kind: 'wheelOfMisfortune' };
  if (CHAOS_WARP.test(effect)) return { kind: 'chaosWarp' };
  const giveAway = GIVE_AWAY.exec(effect);
  if (giveAway) return { kind: 'drawGiveAway', count: countOf(giveAway[1]) };
  const bombs = PUMPKIN_BOMBS.exec(effect);
  if (bombs) return { kind: 'drawFuseGiveAway', count: countOf(bombs[1]) };
  if (NEXT_SPELL_COPY.test(effect)) return { kind: 'nextSpellCopy' };
  if (/^remove a time counter from this card\.(?:\s*activate only if this card is suspended\.)?$/i.test(effect)) return { kind: 'removeTimeCounter' };
  const lose = OPPONENTS_LOSE_KEYWORDS.exec(effect);
  if (lose) return { kind: 'opponentsLoseKeywords', keywords: lose[1].toLowerCase().split(/\s+and\s+/) };
  return null;
}

// Shadowspear: "{1}: Permanents your opponents control lose hexproof and
// indestructible until end of turn." 611.2c: the set of affected permanents is
// fixed when it resolves; permanents that come later aren't affected.
const OPPONENTS_LOSE_KEYWORDS = /^permanents your opponents control lose ((?:hexproof|indestructible|shroud)(?: and (?:hexproof|indestructible|shroud))*) until end of turn\.?$/i;

/** Has this object lost `keyword` until end of turn? */
function lostKeyword(state, object, keyword) {
  return (state.game.lostKeywords ?? []).some((entry) => entry.id === object.id && entry.keywords.includes(keyword));
}

// Cursed Recording: "{T}: When you next cast an instant or sorcery spell this
// turn, copy that spell. You may choose new targets for the copy." A delayed
// triggered ability (603.7): it triggers once, on that player's next instant
// or sorcery this turn, and goes on the stack above the spell.
const NEXT_SPELL_COPY = /^when you next cast an instant or sorcery spell this turn, copy that spell\. you may choose new targets for the copy\.?$/i;

/** Delayed "copy that spell" triggers waiting for `actor`'s next instant or sorcery. */
function fireDelayedCopies(state, actor, spellItem, types) {
  if (!types.some((type) => type === 'instant' || type === 'sorcery')) return;
  const waiting = state.game.delayedCopies ?? [];
  const firing = waiting.filter((entry) => entry.player === actor && entry.turn === state.game.turn);
  if (!firing.length) return;
  state.game.delayedCopies = waiting.filter((entry) => !firing.includes(entry));
  for (const entry of firing) {
    state.stack.push({
      id: `item-${state.game.nextStackId++}`,
      name: `${entry.name} (copy ${spellItem.name})`,
      controller: actor,
      kind: 'trigger',
      sourceId: entry.sourceId,
      plan: { immediate: [], layers: [] },
      targets: {},
      cost: '',
      script: { kind: 'copySpell', entryId: spellItem.id },
    });
    log(state, `${entry.name}'s delayed ability triggers: copy ${spellItem.name}`);
  }
}

// Control changes, by exact wording (613.1b: a control-changing effect with no
// duration lasts indefinitely):
//   Humble Defector: "{T}: Draw two cards. Target opponent gains control of
//    this creature. Activate only during your turn."
//   Pumpkin Bombs: "{T}, Discard two cards: Draw three cards, then put a fuse
//    counter on this artifact. It deals damage equal to the number of fuse
//    counters on it to target opponent. They gain control of this artifact."
// (The core's plan for Pumpkin Bombs dropped "Draw three cards"; measured.)
const GIVE_AWAY = /^draw (a|one|two|three|\d+) cards?\. target opponent gains control of this (?:creature|artifact|permanent)\.(?:\s*activate only [^.]+\.)?$/i;
const PUMPKIN_BOMBS = /^draw (a|one|two|three|\d+) cards?, then put a fuse counter on this artifact\. it deals damage equal to the number of fuse counters on it to target opponent\. they gain control of this artifact\.?$/i;

/**
 * `player` gains control of a permanent. 302.6: it can't attack or {T} until
 * its new controller has controlled it continuously since their most recent
 * turn began (turnEntered marks this turn). 506.4: a permanent whose
 * controller changes is removed from combat.
 */
function giveControl(state, object, player) {
  if (!object || object.zone !== 'battlefield' || object.controller === player) return;
  object.controller = player;
  state.game.turnEntered[object.id] = state.game.turn;
  object.status = { ...object.status, attacking: false, blocking: false };
  log(state, `${player} gains control of ${object.name}`);
}

/** The target opponent of a scripted ability, if still legal (608.2b). */
function targetOpponent(state, item) {
  const player = Object.values(item.targets ?? {}).find((value) => typeof value === 'string');
  return player && player !== item.controller && livePlayers(state).includes(player) ? player : null;
}

// Chaos Warp: "The owner of target permanent shuffles it into their library,
// then reveals the top card of their library. If it's a permanent card, they
// put it onto the battlefield."
const CHAOS_WARP = /^the owner of target permanent shuffles it into their library, then reveals the top card of their library\. if it's a permanent card, they put it onto the battlefield\.?$/i;

/** The permanent a Chaos Warp item targets, if still a legal target (608.2b). */
function chaosWarpTarget(state, item) {
  const id = Object.values(item.targets ?? {}).find((value) => typeof value === 'number');
  if (id == null) return null;
  const source = targetSource(findObject(state, item.sourceId), item.controller);
  return candidateObjectIds(state, 'target permanent', null, false, source).includes(id) ? findObject(state, id) : null;
}

/** 608.2b: is a scripted trigger's target (by field) still legal on resolution? */
function scriptedTargetLegal(state, item, key, id = item.targets?.[key]) {
  if (id == null) return false;
  const text = key === 'enchantment' ? 'target enchantment' : 'target creature';
  const source = targetSource(findObject(state, item.sourceId), item.controller);
  return candidateObjectIds(state, text, null, key !== 'enchantment', source).includes(id);
}

/** Live players in APNAP order (101.4). */
const apnapPlayers = (state) => [...livePlayers(state)].sort((a, b) => apnapRank(state, a) - apnapRank(state, b));

// Improvisation Capstone: "Exile cards from the top of your library until you
// exile cards with total mana value 4 or greater. You may cast any number of
// spells from among them without paying their mana costs." + Paradigm.
const EXILE_CAST_ANY = /^exile cards from the top of your library until you exile cards with total mana value (\d+) or greater\. you may cast any number of spells from among them without paying their mana costs\.?$/i;
// Call Forth the Tempest: "... deals damage to each creature your opponents
// control equal to the total mana value of other spells you've cast this turn."
const STORM_DAMAGE = /^.+? deals damage to each creature your opponents control equal to the total mana value of other spells you've cast this turn\.?$/i;

/** "Cascade" instances on a card ("Cascade, cascade" is two, 702.85c). */
function cascadeCount(card) {
  for (const raw of String(card?.oracle_text ?? '').split('\n')) {
    const line = raw.replace(/\s*\([^)]*\)/g, '').trim().toLowerCase();
    if (/^cascade(?:, cascade)*$/.test(line)) return line.split(',').length;
  }
  return 0;
}

const hasParadigm = (card) => /^paradigm\b/im.test(String(card?.oracle_text ?? ''));

function spellScript(card) {
  // A permanent spell's text is its abilities, not an effect (measured: Greater
  // Gargadon's "Remove a time counter" ability was read as its spell effect).
  if (typesFrom(card?.type_line ?? '').some((type) => PERMANENT_TYPES.includes(type))) return null;
  const whole = scriptOf(card?.oracle_text);
  if (whole) return whole;
  for (const raw of String(card?.oracle_text ?? '').split('\n')) {
    const line = raw.replace(/\s*\([^)]*\)/g, '').trim();
    const exile = EXILE_CAST_ANY.exec(line);
    if (exile) return { kind: 'exileCastAny', total: Number(exile[1]), paradigm: hasParadigm(card) };
    if (STORM_DAMAGE.test(line)) return { kind: 'stormDamage' };
    const counterGoad = COUNTER_THEN_GOAD.exec(line);
    if (counterGoad) return { kind: 'counterThenGoad', counter: counterGoad[1].toLowerCase() };
  }
  return null;
}

// Spectacular Showdown: "Put a double strike counter on target creature, then
// goad each creature that had a double strike counter put on it this way."
// Overload (702.96a/b): cast for its overload cost, "target" becomes "each".
const COUNTER_THEN_GOAD = /^put an? ([a-z ]+?) counter on target creature, then goad each creature that had an? \1 counter put on it this way\.?$/i;
const abilityScript = (ability) => (ability?.text || ability?.label ? scriptOf(ability.text ?? ability.label) : null);

/** Cards revealed from the top of `player`'s library until `test` passes (all of them if none does). */
function revealUntil(state, player, test) {
  const revealed = [];
  for (const object of state.objects) {
    if (object.zone !== 'library' || object.controller !== player) continue;
    revealed.push(object);
    if (test(object)) return { revealed, hit: object };
  }
  return { revealed, hit: null };
}

/** Damage the game deals itself (not through applyPlan), with replacements and its event. */
function dealGameDamage(state, { sourceId, sourceController, target, amount }) {
  if (!(amount > 0)) return 0;
  if (typeof target === 'string') state.life[target] -= amount;
  else {
    const object = findObject(state, target);
    if (!object) return 0;
    object.damage += amount;
  }
  const dealt = replaceDamage(state, { sourceController, target, amount, combat: false, sourceId });
  recordEvent(state, { type: 'damage', sourceId, sourceController, target, amount: dealt, combat: false });
  const source = findObject(state, sourceId);
  log(state, `${source?.name ?? 'It'} deals ${dealt} damage to ${typeof target === 'string' ? target : findObject(state, target)?.name}`);
  return dealt;
}

const isNonland = (state, object) => !cardTypesOf(state, object).includes('land');

/** Kaboom!: the reveals, simulated from the current library with the order answers so far. */
function kaboomBatches(state, item) {
  const order = item.answers?.order ?? item.kaboom;
  const library = state.objects.filter((object) => object.zone === 'library' && object.controller === item.controller).map((object) => object.id);
  const batches = [];
  for (const [index, player] of order.entries()) {
    const batch = [];
    while (library.length) {
      const id = library.shift();
      batch.push(id);
      if (isNonland(state, findObject(state, id))) break;
    }
    batches.push({ player, ids: batch });
    // The batch goes to the bottom in the order chosen (or as revealed when one card).
    const chosen = item.answers?.[`bottom${index}`];
    library.push(...(Array.isArray(chosen) && chosen.length === batch.length ? chosen : batch));
  }
  return batches;
}

function kaboomQuestions(state, item) {
  const questions = [];
  if (item.kaboom.length > 1) {
    questions.push({
      index: 'order', kind: 'options', opId: null, multiple: true, limit: null, player: null, payment: null,
      prompt: 'Choose the order Kaboom! deals damage to its targets (first click goes first)',
      candidates: [...item.kaboom], min: item.kaboom.length, max: item.kaboom.length,
    });
    if (!Object.hasOwn(item.answers ?? {}, 'order')) return questions;
  }
  kaboomBatches(state, item).forEach((batch, index) => {
    if (batch.ids.length < 2) return;
    questions.push({
      index: `bottom${index}`, kind: 'objects', opId: null, multiple: true, limit: null, player: null, payment: null,
      prompt: `Cards revealed for ${batch.player}: click them in the order they go to the bottom of your library (first click is closest to the top)`,
      candidates: batch.ids, min: batch.ids.length, max: batch.ids.length,
    });
  });
  return questions;
}

function resolveScript(state, item) {
  const script = item.script;
  const source = findObject(state, item.sourceId);
  const sourceController = item.controller;
  let spellZone = item.flashback ? 'exile' : 'graveyard';
  if (script.kind === 'exileCastAny') {
    const exiled = [];
    let total = 0;
    for (const object of state.objects.filter((entry) => entry.zone === 'library' && entry.controller === item.controller)) {
      if (total >= script.total) break;
      object.zone = 'exile';
      exiled.push(object);
      total += cardFor(state, object.id)?.cmc ?? 0;
    }
    log(state, `${item.controller} exiles ${exiled.map((object) => object.name).join(', ') || 'nothing'} (total mana value ${total})`);
    const spells = exiled.filter((object) => isNonland(state, object)).map((object) => object.id);
    if (spells.length) {
      offerFreeCast(state, { player: item.controller, candidates: spells, exiled: exiled.map((object) => object.id), source: item.name, rest: 'stay', many: true });
    }
    // 702.192a: "Exile this spell", and the first time a spell with this name
    // resolves, a copy can be cast at each of your precombat main phases.
    if (script.paradigm) {
      spellZone = 'exile';
      const paradigms = (state.game.paradigms ??= []);
      if (!source?.isCopy && !paradigms.some((entry) => entry.player === item.controller && entry.name === item.name)) {
        paradigms.push({ player: item.controller, name: item.name, objectId: item.sourceId, card: { ...cardFor(state, item.sourceId) } });
        log(state, `${item.name}: paradigm, a copy can be cast at the beginning of each of ${item.controller}'s precombat main phases`);
      }
    }
  } else if (script.kind === 'stormDamage') {
    const total = (state.game.spellsCast ?? [])
      .filter((entry) => entry.turn === state.game.turn && entry.player === item.controller && entry.objectId !== item.sourceId)
      .reduce((sum, entry) => sum + entry.mv, 0);
    log(state, `Total mana value of other spells ${item.controller} cast this turn: ${total}`);
    for (const creature of state.objects.filter((entry) => entry.zone === 'battlefield' && entry.types.includes('creature') && entry.controller !== item.controller)) {
      dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: creature.id, amount: total });
    }
  } else if (script.kind === 'cascade') {
    // 702.85a: exile until a nonland card with lesser mana value; it may be
    // cast if the resulting spell's mana value is less; the rest go to the bottom.
    const exiled = [];
    let hit = null;
    for (const object of state.objects.filter((entry) => entry.zone === 'library' && entry.controller === item.controller)) {
      object.zone = 'exile';
      exiled.push(object);
      if (isNonland(state, object) && (cardFor(state, object.id)?.cmc ?? 0) < script.mv) {
        hit = object;
        break;
      }
    }
    log(state, `Cascade exiles ${exiled.map((object) => object.name).join(', ') || 'nothing'}`);
    if (hit) {
      offerFreeCast(state, {
        player: item.controller, candidates: [hit.id], exiled: exiled.map((object) => object.id), source: item.name,
        rest: 'bottomRandom', maxMv: script.mv,
      });
    } else {
      bottomRandom(state, exiled.map((object) => object.id));
    }
  } else if (script.kind === 'paradigm') {
    // 707.12: the copy is created in exile and may be cast.
    const copy = createCardCopy(state, script.card, item.controller, 'exile');
    offerFreeCast(state, { player: item.controller, candidates: [copy.id], source: `${script.card.name} (paradigm)`, rest: 'stay' });
  } else if (script.kind === 'revealToBattlefield') {
    const test = (object) => {
      const types = cardTypesOf(state, object);
      return script.type === 'permanent' ? types.some((type) => PERMANENT_TYPES.includes(type)) : types.includes(script.type);
    };
    const { revealed, hit } = revealUntil(state, item.controller, test);
    log(state, `${item.controller} reveals ${revealed.map((object) => object.name).join(', ') || 'no cards'}`);
    if (hit) {
      hit.zone = 'battlefield';
      hit.status = { tapped: false, attacking: false, blocking: false };
      state.game.turnEntered[hit.id] = state.game.turn;
      if (state.game.enteredX) delete state.game.enteredX[hit.id];
      recordEvent(state, { type: 'enters', objectId: hit.id, controller: hit.controller });
      log(state, `${hit.name} is put onto the battlefield`);
    }
    // "the rest on the bottom of your library in a random order"
    const rest = revealed.filter((object) => object !== hit);
    for (let index = rest.length - 1; index > 0; index -= 1) {
      const other = Math.floor(nextRandom(state) * (index + 1));
      [rest[index], rest[other]] = [rest[other], rest[index]];
    }
    putOnBottom(state, rest.map((object) => object.id));
    dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: item.controller, amount: revealed.length });
  } else if (script.kind === 'xDamageUpToX') {
    const chosen = item.targets?.targets ?? [];
    const legal = chosen.filter((id) => scriptedTargetLegal(state, item, 'targets', id));
    // 608.2b: with targets chosen and all of them illegal, it doesn't resolve.
    if (chosen.length && !legal.length) log(state, `${item.name} doesn't resolve: all its targets are illegal`);
    for (const id of legal) dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: id, amount: item.x ?? 0 });
  } else if (script.kind === 'chosenDamageYouAndTarget') {
    if (!scriptedTargetLegal(state, item, 'creature')) {
      log(state, `${item.name} doesn't resolve: its target is illegal`);
    } else {
      const amount = Number(item.answers?.amount ?? 0);
      // "The damage can't be prevented": this game models no prevention.
      dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: item.controller, amount });
      dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: item.targets.creature, amount });
    }
  } else if (script.kind === 'enchantmentPunisher') {
    const enchantment = findObject(state, item.targets?.enchantment);
    if (!scriptedTargetLegal(state, item, 'enchantment')) {
      log(state, `${item.name} doesn't resolve: its target is illegal`);
    } else if (item.answers?.sacrifice === true) {
      enchantment.zone = 'graveyard';
      enchantment.controller = state.game.owners?.[enchantment.id] ?? enchantment.controller;
      enchantment.attachedTo = null;
      recordEvent(state, { type: 'leaves', objectId: enchantment.id, to: 'graveyard', sacrificed: true });
      log(state, `${enchantment.controller} sacrifices ${enchantment.name}`);
    } else {
      // The enchantment is the source of the damage, dealt to its controller.
      dealGameDamage(state, {
        sourceId: enchantment.id, sourceController: enchantment.controller, target: enchantment.controller,
        amount: cardFor(state, enchantment.id)?.cmc ?? 0,
      });
    }
  } else if (script.kind === 'opponentsLoseKeywords') {
    const affected = state.objects.filter((object) => object.zone === 'battlefield' && object.controller !== item.controller);
    for (const object of affected) {
      const removed = script.keywords.filter((keyword) => (object.abilities ?? []).includes(keyword));
      object.abilities = (object.abilities ?? []).filter((keyword) => !script.keywords.includes(keyword));
      (state.game.lostKeywords ??= []).push({ id: object.id, keywords: [...script.keywords], removed });
    }
    log(state, `${affected.length} permanent${affected.length === 1 ? '' : 's'} of ${item.controller}'s opponents lose ${script.keywords.join(' and ')} until end of turn`);
  } else if (script.kind === 'nextSpellCopy') {
    (state.game.delayedCopies ??= []).push({ player: item.controller, turn: state.game.turn, sourceId: item.sourceId, name: source?.name ?? item.name });
    log(state, `${item.controller}'s next instant or sorcery spell this turn will be copied`);
  } else if (script.kind === 'manifestDreadAttach') {
    const top = libraryTop(state, item.controller, 2);
    const pick = top.length === 1 ? top[0] : top.find((object) => object.id === Number([item.answers?.manifest].flat()[0]));
    if (pick) {
      // 701.40a: put it onto the battlefield face down as a 2/2 creature.
      pick.zone = 'battlefield';
      pick.controller = item.controller;
      pick.status = { tapped: false, attacking: false, blocking: false };
      putFaceDown(state, pick, 'manifest');
      state.game.turnEntered[pick.id] = state.game.turn;
      recordEvent(state, { type: 'enters', objectId: pick.id, controller: item.controller });
      log(state, `${item.controller} manifests dread: a face-down 2/2 enters`);
    }
    for (const object of top.filter((entry) => entry !== pick)) {
      object.zone = 'graveyard';
      log(state, `${object.name} is put into the graveyard (manifest dread)`);
    }
    if (pick && source?.zone === 'battlefield') {
      source.attachedTo = pick.id;
      log(state, `${source.name} is attached to the manifested creature`);
    }
  } else if (script.kind === 'empowerJace') {
    // 701.66a: put N loyalty counters on a Jace token you control; create one first if you control none.
    let jace = state.objects.find((object) => object.zone === 'battlefield' && object.controller === item.controller
      && object.isToken && isPlaneswalker(object) && (object.subtypes ?? []).includes('jace'));
    if (!jace) {
      jace = createGameToken(state, item.controller, 'jace');
      log(state, `${item.controller} creates a Jace planeswalker token`);
    }
    jace.counters.loyalty = loyaltyOf(jace) + script.count;
    log(state, `Jace gets ${script.count} loyalty counter${script.count === 1 ? '' : 's'} (${jace.counters.loyalty})`);
  } else if (script.kind === 'loyaltyEffect') {
    const effect = script.effect;
    if (effect.kind === 'draw') {
      for (let index = 0; index < effect.count; index += 1) drawCard(state, item.controller);
      replaceDraws(state, item.controller, effect.count);
    } else if (effect.kind === 'mana') {
      state.game.pools[item.controller] = [...(state.game.pools[item.controller] ?? []), ...effect.symbols];
      log(state, `${item.controller} adds ${effect.symbols.join('')}`);
    } else if (effect.kind === 'surveil') {
      // 701.25a: look at the top N; put any number into the graveyard and the rest back on top.
      const top = libraryTop(state, item.controller, effect.count);
      const binned = new Set([item.answers?.surveil ?? []].flat().map(Number));
      for (const object of top.filter((entry) => binned.has(entry.id))) object.zone = 'graveyard';
      log(state, `${item.controller} surveils ${effect.count}: ${binned.size} to the graveyard, ${top.length - binned.size} back on top`);
    }
  } else if (script.kind === 'transformSelf') {
    // 701.28a: it turns over to its other face; it stays the same object (712.18).
    const card = source ? cardFor(state, source.id) : null;
    if (source?.zone === 'battlefield' && card?.layout === 'transform' && (card.faceIndex ?? 0) === 0) {
      const front = source.name;
      setFace(state, source, 1);
      log(state, `${front} transforms into ${source.name}`);
    }
  } else if (script.kind === 'suspendTick' || script.kind === 'removeTimeCounter') {
    // 603.4: the upkeep trigger checks "if this card is suspended" again on resolution.
    removeTimeCounter(state, source, item.controller);
  } else if (script.kind === 'suspendCast') {
    if (source?.zone === 'exile') {
      (state.game.suspendCasts ??= {})[source.id] = true;
      offerFreeCast(state, { player: item.controller, candidates: [source.id], source: `${source.name} (suspend)`, rest: 'stay' });
    }
  } else if (script.kind === 'counterThenGoad') {
    const chosen = Object.values(item.targets ?? {}).find((value) => typeof value === 'number');
    const creatures = item.overload
      ? state.objects.filter((object) => object.zone === 'battlefield' && object.types.includes('creature'))
      : (() => {
        const object = findObject(state, chosen);
        const source = targetSource(findObject(state, item.sourceId), item.controller);
        return object && candidateObjectIds(state, 'target creature', null, false, source).includes(object.id) ? [object] : [];
      })();
    if (!item.overload && !creatures.length) log(state, `${item.name} doesn't resolve: its target is illegal`);
    for (const object of creatures) {
      object.counters[script.counter] = (object.counters[script.counter] ?? 0) + 1;
      log(state, `${object.name} gets a ${script.counter} counter`);
    }
    for (const object of creatures) goad(state, object, item.controller);
  } else if (script.kind === 'replicate') {
    const entry = state.stack.find((candidate) => candidate.id === script.entryId);
    if (!entry) log(state, `${item.name}: the spell is no longer on the stack`);
    for (let index = 0; entry && index < script.count; index += 1) {
      putCopyOnStack(state, entry, item.controller, item.answers, `copy${index + 1}`);
    }
  } else if (script.kind === 'copySpell') {
    const entry = state.stack.find((candidate) => candidate.id === script.entryId);
    // The copy is made from the spell on the stack; one that already left isn't copied here.
    if (!entry) log(state, `${item.name}: the spell is no longer on the stack`);
    else putCopyOnStack(state, entry, item.controller, item.answers, 'copy');
  } else if (script.kind === 'drawGiveAway' || script.kind === 'drawFuseGiveAway') {
    const opponent = targetOpponent(state, item);
    if (!opponent) {
      log(state, `${item.name} doesn't resolve: its target is illegal`);
    } else {
      for (let index = 0; index < script.count; index += 1) drawCard(state, item.controller);
      replaceDraws(state, item.controller, script.count);
      if (script.kind === 'drawFuseGiveAway') {
        if (source?.zone === 'battlefield') {
          source.counters.fuse = (source.counters.fuse ?? 0) + 1;
          log(state, `${source.name} gets a fuse counter`);
        }
        dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: opponent, amount: source?.counters?.fuse ?? 0 });
      }
      giveControl(state, source, opponent);
    }
  } else if (script.kind === 'chaosWarp') {
    const target = chaosWarpTarget(state, item);
    if (!target) {
      log(state, `${item.name} doesn't resolve: its target is illegal`);
    } else {
      const owner = state.game.owners?.[target.id] ?? target.controller;
      const reset = (object) => {
        object.controller = owner;
        object.damage = 0;
        object.counters = {};
        object.attachedTo = null;
        object.status = { tapped: false, attacking: false, blocking: false };
      };
      if (isCommander(state, target.id) && item.answers?.command === true) {
        reset(target);
        target.zone = 'command';
        (state.game.commanderZones ??= {})[target.id] = 'command';
        log(state, `${owner} puts ${target.name} into the command zone`);
      } else if (target.isToken || target.isCopy) {
        // 111.8 / 704.5d: a token (or copy) that leaves the battlefield ceases to exist.
        state.objects.splice(state.objects.indexOf(target), 1);
        log(state, `${target.name} is shuffled away and ceases to exist`);
      } else {
        reset(target);
        target.zone = 'library';
        state.objects.splice(state.objects.indexOf(target), 1);
        state.objects.push(target);
        // Its owner already chose to leave it there (903.9b): not asked again.
        if (isCommander(state, target.id)) (state.game.commanderZones ??= {})[target.id] = 'library';
        log(state, `${owner} shuffles ${target.name} into their library`);
      }
      if (state.objects.includes(target)) recordEvent(state, { type: 'leaves', objectId: target.id, to: target.zone });
      shuffleLibrary(state, owner);
      const top = state.objects.find((object) => object.zone === 'library' && object.controller === owner);
      log(state, `${owner} reveals ${top?.name ?? 'nothing (empty library)'}`);
      if (top && cardTypesOf(state, top).some((type) => PERMANENT_TYPES.includes(type))) {
        top.zone = 'battlefield';
        top.status = { tapped: false, attacking: false, blocking: false };
        state.game.turnEntered[top.id] = state.game.turn;
        if (state.game.enteredX) delete state.game.enteredX[top.id];
        recordEvent(state, { type: 'enters', objectId: top.id, controller: owner });
        log(state, `${top.name} is put onto the battlefield`);
      }
    }
  } else if (script.kind === 'halfLifeDamage') {
    const amounts = apnapPlayers(state).map((player) => [player, Math.max(0, Math.floor(state.life[player] / 2))]);
    for (const [player, amount] of amounts) dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: player, amount });
  } else if (script.kind === 'creatureCountDamage') {
    const creaturesOf = (player) => state.objects.filter((entry) => entry.zone === 'battlefield' && entry.controller === player && entry.types.includes('creature'));
    const hits = apnapPlayers(state).map((player) => {
      const creatures = creaturesOf(player);
      return { player, creatures: creatures.map((entry) => entry.id), amount: creatures.length };
    });
    for (const hit of hits) {
      log(state, `${hit.player} controls ${hit.amount} creature${hit.amount === 1 ? '' : 's'}`);
      dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: hit.player, amount: hit.amount });
      for (const id of hit.creatures) dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: id, amount: hit.amount });
    }
  } else if (script.kind === 'wheelOfMisfortune') {
    const chosen = apnapPlayers(state).map((player) => [player, Number(item.answers?.[`number_${player}`] ?? 0)]);
    log(state, `Numbers revealed: ${chosen.map(([player, number]) => `${player} ${number}`).join(', ')}`);
    const numbers = chosen.map(([, number]) => number);
    const highest = Math.max(...numbers);
    const lowest = Math.min(...numbers);
    for (const [player, number] of chosen) {
      if (number === highest) dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: player, amount: highest });
    }
    for (const [player, number] of chosen) {
      if (number === lowest) continue;
      const hand = state.objects.filter((entry) => entry.zone === 'hand' && entry.controller === player);
      for (const card of hand) card.zone = 'graveyard';
      log(state, `${player} discards their hand (${hand.length} card${hand.length === 1 ? '' : 's'})`);
      for (let index = 0; index < 7; index += 1) drawCard(state, player);
      replaceDraws(state, player, 7);
    }
  } else if (script.kind === 'kaboom') {
    const batches = kaboomBatches(state, item);
    const legal = (player) => livePlayers(state).includes(player);
    // 608.2b: with every target illegal the spell doesn't resolve.
    if (!item.kaboom.some(legal)) {
      log(state, `${item.name} doesn't resolve: all its targets are illegal`);
    } else {
      for (const [index, batch] of batches.entries()) {
        const { revealed, hit } = revealUntil(state, item.controller, (object) => isNonland(state, object));
        log(state, `${item.controller} reveals ${revealed.map((object) => object.name).join(', ') || 'no cards'} for ${batch.player}`);
        if (hit && legal(batch.player)) {
          dealGameDamage(state, { sourceId: item.sourceId, sourceController, target: batch.player, amount: cardFor(state, hit.id)?.cmc ?? 0 });
        }
        const chosen = item.answers?.[`bottom${index}`];
        const ids = revealed.map((object) => object.id);
        putOnBottom(state, Array.isArray(chosen) && chosen.length === ids.length && chosen.every((id) => ids.includes(id)) ? chosen : ids);
      }
    }
  }
  if (source?.zone === 'stack' && item.kind === 'spell' && !item.isCopy) source.zone = spellZone;
  log(state, `${item.name} resolves`);
  state.game.priority = firstPriority(state);
  state.game.passed = [];
  return true;
}

/** A copy of a card (707.12), created in `zone` under `player`; it isn't a card (704.5e). */
function createCardCopy(state, card, player, zone) {
  const id = Math.max(0, ...state.objects.map((object) => object.id)) + 1;
  const [object] = createState({
    objects: [{
      id, name: card.name, controller: player, zone,
      types: typesFrom(card.type_line), subtypes: subtypesFrom(card.type_line), colors: [],
      power: card.printedPower ?? null, toughness: card.printedToughness ?? null,
    }],
  }).objects;
  object.isCopy = true;
  object.supertypes = supertypesFrom(card.type_line);
  state.objects.push(object);
  state.game.owners[id] = player;
  state.game.cards[id] = { ...card, faces: null };
  log(state, `A copy of ${card.name} is created in ${zone}`);
  return object;
}

/** Valakut Awakening, resolved by its text. Returns true when it handled the item. */
function scriptedResolution(state, item) {
  if (item.script) return resolveScript(state, item);
  const card = cardFor(state, item.sourceId);
  if (item.kind !== 'spell' || String(card?.oracle_text ?? '').trim().toLowerCase() !== VALAKUT_TEXT) return false;
  const chosen = (item.answers?.bottom ?? []).filter((id) => findObject(state, id)?.zone === 'hand');
  putOnBottom(state, chosen);
  log(state, `${item.controller} puts ${chosen.length} card${chosen.length === 1 ? '' : 's'} on the bottom of their library`);
  const draws = chosen.length + 1;
  for (let index = 0; index < draws; index += 1) drawCard(state, item.controller);
  replaceDraws(state, item.controller, draws);
  const source = findObject(state, item.sourceId);
  if (source?.zone === 'stack' && !item.isCopy) source.zone = item.flashback ? 'exile' : 'graveyard';
  log(state, `${item.name} resolves`);
  state.game.priority = firstPriority(state);
  state.game.passed = [];
  return true;
}

function afterScriptedResolution(before, state, item) {
  // Descent into Avernus: "Then each player creates X Treasure tokens ..."
  const text = planOperations(item.plan).map((operation) => operation.raw ?? operation.actionText ?? '').join(' ');
  if (item.x != null && /each player creates X Treasure tokens/i.test(text)) {
    for (const player of livePlayers(state)) {
      for (let index = 0; index < item.x; index += 1) createGameToken(state, player, 'treasure');
    }
    log(state, `Each player creates ${item.x} Treasure token${item.x === 1 ? '' : 's'}`);
  }
  // "you get {E}{E}" (107.14 energy counters on the player).
  for (const operation of planOperations(item.plan)) {
    const energy = /^(?:\{E\})+$/.exec(String(operation.params?.counters ?? '').trim());
    if (operation.type === 'GET_COUNTER' && energy) {
      const amount = energy[0].length / 3;
      (state.game.energy ??= {})[item.controller] = (state.game.energy[item.controller] ?? 0) + amount;
      log(state, `${item.controller} gets ${amount} energy`);
    }
  }
  // T-45: "untap equipped creature, then put your choice of ... counter on it."
  const counter = item.answers?.counter;
  if (counter) {
    const equipped = findObject(state, findObject(state, item.sourceId)?.attachedTo);
    if (equipped?.zone === 'battlefield') {
      equipped.counters[counter] = (equipped.counters[counter] ?? 0) + 1;
      log(state, `${equipped.name} gets a ${counter} counter`);
    }
  }
}

function passPriority(state) {
  const actor = state.game.priority;
  state.game.passed = [...new Set([...state.game.passed, actor])];
  log(state, `${actor} passes priority`);
  // 117.4: "If all players pass in succession ..., the spell or ability on top
  // of the stack resolves or, if the stack is empty, the phase or step ends."
  if (livePlayers(state).every((player) => state.game.passed.includes(player))) {
    state.game.passed = [];
    if (state.stack.length) {
      const top = state.stack.at(-1);
      if (top.kind === 'ward') return beginWardChoice(state, top);
      return resolveTop(state);
    }
    advanceStep(state);
    return state;
  }
  state.game.priority = nextLivePlayer(state, actor);
  return state;
}

/**
 * `seed` shuffles every library before the opening hands (103.3); without it
 * the deck order is kept, which the tests rely on. `startingLife` follows 103.4
 * (20, or 40 in Commander per 903.7). `mulligan` opens the London mulligan
 * (103.5) before the first turn; it needs a seed to shuffle with.
 */
export function createGame({
  catalog, players = PLAYERS, decks = decksFor(players),
  seed = null, startingLife = STARTING_LIFE, mulligan = false,
} = {}) {
  if (!catalog) throw new Error('createGame needs a card catalog');
  if (!Array.isArray(players) || players.length < 2 || new Set(players).size !== players.length) {
    throw new Error('createGame needs two or more distinct players');
  }
  const rawObjects = [];
  const cards = {};
  const owners = {};
  const commanders = {};
  let nextId = 1;
  for (const player of players) {
    const named = (decks[player] ?? []).filter((entry) => entry.commander);
    if (named.length > 2 || named.some((entry) => (entry.count ?? 1) !== 1)) {
      throw new Error(`${player}: a deck has one commander, or two with a partner ability (702.124a)`);
    }
    for (const entry of decks[player] ?? []) {
      const catalogCard = catalog.get(entry.name);
      if (!catalogCard) throw new Error(`Unknown card: ${entry.name}`);
      // Modal double-faced and adventurer cards start with their front face
      // (712.8a, 715.4: in every zone but the stack they have their main characteristics).
      const card = playableFaces(catalogCard)
        ? { ...catalogCard, ...faceView(catalogCard, 0), image: catalogCard.faces[0].image ?? catalogCard.image }
        : catalogCard;
      const keywords = keywordsFrom(card.oracle_text);
      const targetKeywords = targetKeywordsFrom(card.oracle_text);
      const unsupportedCombat = unsupportedCombatFrom(card.oracle_text);
      for (let copy = 0; copy < (entry.count ?? 1); copy += 1) {
        const id = nextId++;
        owners[id] = player;
        // 903.6: "each player puts their commander from their deck face up
        // into the command zone" before the rest is shuffled.
        if (entry.commander) commanders[id] = player;
        rawObjects.push({
          id,
          name: card.name,
          controller: player,
          zone: entry.commander ? 'command' : 'library',
          types: typesFrom(card.type_line),
          subtypes: subtypesFrom(card.type_line),
          supertypes: supertypesFrom(card.type_line),
          colors: [...card.colors],
          abilities: [...keywords, ...targetKeywords],
          power: numeric(card.power),
          toughness: numeric(card.toughness),
          loyalty: numeric(card.loyalty),
        });
        cards[id] = {
          name: card.name,
          mana_cost: card.mana_cost,
          cmc: card.cmc,
          oracle_text: card.oracle_text,
          type_line: card.type_line,
          image: card.image ?? null,
          // Printed power/toughness, for display only (null for "*" and non-creatures).
          printedPower: numeric(card.power),
          printedToughness: numeric(card.toughness),
          keywords,
          unsupportedCombat,
          commander: Boolean(entry.commander),
          color_identity: [...(card.color_identity ?? [])],
          ...(playableFaces(catalogCard) ? {
            layout: catalogCard.layout,
            faces: catalogCard.faces.map((face) => ({ ...face, image: face.image ?? catalogCard.image ?? null })),
            faceIndex: 0,
          } : {}),
        };
      }
    }
  }
  const state = createState({
    objects: rawObjects,
    life: Object.fromEntries(players.map((player) => [player, startingLife])),
  });
  for (const object of state.objects) {
    const raw = rawObjects.find((entry) => entry.id === object.id);
    if (raw?.loyalty != null) object.loyalty = raw.loyalty;
    else delete object.loyalty;
    // createState keeps no supertypes; "legendary" matters for equip and commanders.
    object.supertypes = [...(raw?.supertypes ?? [])];
  }
  state.game = {
    cards,
    players: [...players],
    eliminated: [],
    owners,
    turn: 1,
    active: players[0],
    step: 'upkeep',
    priority: players[0],
    passed: [],
    landPlayed: Object.fromEntries(players.map((player) => [player, false])),
    pools: Object.fromEntries(players.map((player) => [player, []])),
    turnEntered: {},
    // 302.6: each player's most recent turn (see summoningSick).
    turnBegan: { [players[0]]: 1 },
    eot: [],
    combat: emptyCombat(),
    log: [],
    result: null,
    nextStackId: 1,
    seed: seed == null ? null : String(seed),
    rng: seed == null ? 0 : hashSeed(seed),
    setup: null,
    // Commander (903): which objects are commanders and who owns them, how
    // often each was cast from the command zone (903.8), combat damage dealt
    // by each commander to each player (903.10a), the zone each was last seen
    // in by state-based actions (903.9a), and pending return-to-command choices.
    commanders,
    commanderCasts: Object.fromEntries(Object.keys(commanders).map((id) => [id, 0])),
    commanderDamage: Object.fromEntries(players.map((player) => [player, {}])),
    commanderZones: Object.fromEntries(Object.keys(commanders).map((id) => [id, 'command'])),
    commanderChoices: [],
  };
  log(state, 'Game started');
  if (seed != null) {
    for (const player of players) shuffleLibrary(state, player);
    log(state, `Libraries shuffled (seed ${seed})`);
  }
  // Rule 103.5 draws opening hands; it is not a rule 121 draw step, so an
  // undersized test deck must not trigger rule 704.5b before the first turn.
  for (const player of players) {
    for (let index = 0; index < OPENING_HAND; index += 1) drawCard(state, player, false);
  }
  if (mulligan) {
    if (seed == null) throw new Error('A mulligan needs a seed to shuffle with');
    startMulligans(state);
    return state;
  }
  beginStep(state, 'upkeep');
  return state;
}

// ---------------------------------------------------------------- mulligans
// 103.5: "First, the starting player declares whether they will take a
// mulligan. Then each other player in turn order does the same. Once each
// player has made a declaration, all players who decided to take mulligans do
// so at the same time. To take a mulligan, a player shuffles the cards in their
// hand back into their library, draws a new hand ..., then puts a number of
// those cards equal to the number of times that player has taken a mulligan on
// the bottom of their library." 103.5c: in a multiplayer game "the first
// mulligan a player takes doesn't count toward the number of cards that player
// will put on the bottom".

function startMulligans(state) {
  state.game.step = 'mulligan';
  state.game.setup = {
    phase: 'declare',
    waiting: [...playersOf(state)],
    decisions: {},
    mulligans: Object.fromEntries(playersOf(state).map((player) => [player, 0])),
    kept: [],
    bottom: [],
  };
  state.game.priority = state.game.setup.waiting[0];
  log(state, 'Mulligans: each player keeps or mulligans, in turn order');
}

/** Cards to put on the bottom after the player's latest mulligan. */
function bottomCount(state, player) {
  const taken = state.game.setup.mulligans[player];
  return playersOf(state).length > 2 ? Math.max(0, taken - 1) : taken;
}

function nextMulliganRound(state) {
  const setup = state.game.setup;
  setup.waiting = playersOf(state).filter((player) => !setup.kept.includes(player));
  setup.decisions = {};
  if (!setup.waiting.length) {
    log(state, 'All opening hands kept');
    state.game.setup = null;
    beginStep(state, 'upkeep');
    return;
  }
  setup.phase = 'declare';
  state.game.priority = setup.waiting[0];
}

function takeMulligans(state) {
  const setup = state.game.setup;
  const takers = playersOf(state).filter((player) => setup.decisions[player] === 'mulligan');
  for (const player of takers) {
    for (const object of state.objects) {
      if (object.zone === 'hand' && object.controller === player) object.zone = 'library';
    }
    shuffleLibrary(state, player);
    for (let index = 0; index < OPENING_HAND; index += 1) drawCard(state, player, false);
    setup.mulligans[player] += 1;
    const count = bottomCount(state, player);
    log(state, `${player} takes mulligan ${setup.mulligans[player]}${count ? ` and puts ${count} on the bottom` : ''}`);
    if (count) setup.bottom.push({ player, count });
  }
  if (setup.bottom.length) {
    setup.phase = 'bottom';
    state.game.priority = setup.bottom[0].player;
    return;
  }
  nextMulliganRound(state);
}

function mulliganActions(state) {
  const setup = state.game.setup;
  const actor = state.game.priority;
  const hand = state.objects.filter((object) => object.zone === 'hand' && object.controller === actor);
  if (setup.phase === 'bottom') {
    const { count } = setup.bottom[0];
    return [{
      type: 'bottomCards', player: actor, count,
      label: `Put ${count} card${count === 1 ? '' : 's'} on the bottom`,
      options: hand.map((object) => ({ value: object.id, label: object.name })),
    }];
  }
  const actions = [{ type: 'keepHand', player: actor, label: `Keep ${hand.length} cards` }];
  // After seven counted mulligans there would be nothing left to keep.
  const next = setup.mulligans[actor] + 1;
  const nextBottom = playersOf(state).length > 2 ? next - 1 : next;
  if (nextBottom < OPENING_HAND) {
    actions.push({
      type: 'mulligan', player: actor,
      label: nextBottom ? `Mulligan (draw 7, put ${nextBottom} on the bottom)` : 'Mulligan (free, draw 7)',
    });
  }
  return actions;
}

function takeMulliganAction(draft, action, actor) {
  const setup = draft.game.setup;
  if (setup.phase === 'bottom') {
    if (action.type !== 'bottomCards') return 'Choose the cards to put on the bottom';
    const { count } = setup.bottom[0];
    const ids = [...new Set((action.cards ?? []).map(Number))];
    const hand = new Set(draft.objects
      .filter((object) => object.zone === 'hand' && object.controller === actor)
      .map((object) => object.id));
    if (ids.length !== count || ids.some((id) => !hand.has(id))) {
      return `Choose exactly ${count} card${count === 1 ? '' : 's'} from your hand`;
    }
    putOnBottom(draft, ids);
    log(draft, `${actor} puts ${count} card${count === 1 ? '' : 's'} on the bottom`);
    setup.bottom.shift();
    if (setup.bottom.length) draft.game.priority = setup.bottom[0].player;
    else nextMulliganRound(draft);
    return null;
  }
  if (actor !== setup.waiting[0]) return 'It is not your turn to declare';
  if (action.type === 'keepHand') {
    setup.decisions[actor] = 'keep';
    setup.kept.push(actor);
    log(draft, `${actor} keeps`);
  } else if (action.type === 'mulligan') {
    if (!mulliganActions(draft).some((entry) => entry.type === 'mulligan')) return 'No more mulligans';
    setup.decisions[actor] = 'mulligan';
    log(draft, `${actor} declares a mulligan`);
  } else {
    return 'Keep or mulligan first';
  }
  setup.waiting.shift();
  if (setup.waiting.length) draft.game.priority = setup.waiting[0];
  else takeMulligans(draft);
  return null;
}

/**
 * How well the game engine plays a card, for deck reports. Lands always play.
 * A spell is unplayable when its cost has unmodelled symbols, when it is an
 * Aura, or when an instant/sorcery has no recognized effect.
 */
export function cardSupport(card) {
  if (!card) return { playable: false, reason: 'Unknown card' };
  // The engine reads one face's rules text; double-faced, split, adventure and
  // modal cards keep theirs on the faces and would be played as blank cards.
  if (card.name.includes(' // ')) {
    // Modal double-faced and adventurer cards: each face is checked on its own.
    if (playableFaces(card)) {
      const faces = card.faces.map((face, index) => ({
        face, support: cardSupport({ ...card, ...faceView(card, index), name: face.name, faces: null, layout: 'normal' }),
      }));
      const usable = faces.filter((entry) => entry.support.playable);
      if (!usable.length) return { playable: false, reason: faces.map((entry) => `${entry.face.name}: ${entry.support.reason}`).join('; ') };
      const notes = faces.flatMap((entry) => (entry.support.playable
        ? (entry.support.notes ?? []).map((note) => `${entry.face.name}: ${note}`)
        : [`${entry.face.name} can't be played: ${entry.support.reason}`]));
      return { playable: true, notes };
    }
    return { playable: false, reason: 'Split cards are not modelled' };
  }
  const types = typesFrom(card.type_line);
  if (types.includes('land')) {
    const entry = landEntry(card);
    return { playable: true, notes: entry?.unmodelled ? [`Enters tapped: condition not modelled ("${entry.unmodelled}")`] : [] };
  }
  const plans = plansFor(card);
  if (plans.spellCost.unsupported.length) {
    return { playable: false, reason: `Cost symbols not modelled: ${plans.spellCost.unsupported.join(' ')}` };
  }
  if (plans.unsupportedSpell) return { playable: false, reason: plans.unsupportedSpell };
  if (!types.length && !planOperations(plans.spell).length && !plans.modal) {
    return { playable: false, reason: 'Card type or spell effect not recognized' };
  }
  if (!types.length && !plans.modal && !spellScript(card)) {
    const unsafe = unsafePlan(plans.spell, card.oracle_text);
    if (unsafe) return { playable: false, reason: `Not modelled: ${unsafe}` };
  }
  const notes = [];
  const combat = unsupportedCombatFrom(card.oracle_text);
  if (types.includes('creature') && combat) notes.push(`Can't attack or block: ${combat}`);
  // Triggered abilities: only the trigger events of the trigger section fire,
  // and only with an effect the analyzer recognized.
  const short = (text) => (text.length > 70 ? `${text.slice(0, 67)}...` : text);
  if (types.length) {
    for (const group of plans.triggerGroups) {
      if (isSupportedAttackTrigger(`${group.key}, ${group.label}`)) continue;
      // Carried out by the game by exact wording (see triggerScript and markPlayedFromExile).
      if (triggerScript(group) || TRANSFORM_ON_PLAY.test(String(group.text ?? '').trim())) continue;
      if (!triggerEventModelled(group.key, card.name)) {
        notes.push(`Trigger not modelled: "${short(group.key)}"`);
      } else if (interveningCondition(group.text, group.key).unsupported) {
        notes.push(`Trigger condition not modelled: "${short(group.text)}"`);
      } else if (triggerUnsupported(group)) {
        notes.push(`Trigger not modelled (${triggerUnsupported(group)}): "${short(group.text)}"`);
      } else if (!planOperations(group.plan).length && !triggerScript(group)) {
        notes.push(`Triggered effect not recognized: "${short(group.text)}"`);
      }
    }
    const equipment = equipStaticsFrom(card.oracle_text);
    for (const part of equipment.unsupported) notes.push(`Equipment text not modelled: "${short(part)}"`);
    for (const ability of plans.abilities) {
      // "Planeswalkers you control have "[+1]: ..."": a loyalty ability granted to them (see loyaltyAbilities).
      if (GRANTED_LOYALTY.test(String(ability.text ?? ability.label ?? ''))) continue;
      if (ability.extra.unsupported.length) notes.push(`Cost not modelled: "${short(ability.extra.unsupported.join(', '))}"`);
      const unsafe = ability.equip || abilityScript(ability) ? null : unsafePlan(ability.plan, ability.label);
      if (unsafe) notes.push(`Ability not offered (${unsafe}): "${short(ability.label)}"`);
      for (const restriction of ability.restrictions ?? []) {
        if (!/^activate only\b/i.test(restriction) && abilityScript(ability)) continue;
        if (RESTRICTED_WORDING.test(restriction.trim())) continue;
        if (SUSPENDED_ONLY.test(restriction.trim()) && suspendOf(card)) continue;
        if (!/^activate only (?:during your turn|as a sorcery|if there are seven or more cards in your graveyard|once each turn)\.?$/i.test(restriction)) {
          notes.push(`Restriction not modelled: "${short(restriction)}"`);
        }
      }
    }
  }
  return { playable: true, notes };
}

function targetText(operation) {
  if (operation.type === 'DAMAGE') return String(operation.params?.target ?? '');
  if (operation.type === 'FIGHT') return String(operation.params?.second ?? '');
  return String(operation.actionText ?? '');
}

/** Explicit target choices exposed by an action. No value is inferred. */
/**
 * 601.2: "If a player is unable to comply with the requirements of a step
 * listed below while performing that step, the casting of the spell is
 * illegal" (602.2 says the same of activations). 601.2c requires a target for
 * each "target" the spell has, so one with no legal choice is not offered.
 * "Up to" targets may be zero and do not block it.
 */
function hasUnfillableTarget(action) {
  return (action.fields ?? []).some((field) => (
    field.required && !field.options.length && !/\bup to\b/i.test(field.text)
  ));
}

export function describeActionTargets(state, action) {
  const card = cardFor(state, action.objectId);
  if (!card) return [];
  const ability = action.kind === 'activated' ? plansFor(card).abilities[action.abilityIndex] : null;
  // Kaboom!'s targets are chosen as a list of players (kaboomTargets).
  if (!ability && spellScript(card)?.kind === 'kaboom') return [];
  // 702.96b: with overload, "target" becomes "each": no targets.
  if (!ability && action.overload) return [];
  // Chaos Warp: the core's field read "library" in the text and offered library
  // cards; its one target is a permanent (measured).
  if (!ability && spellScript(card)?.kind === 'chaosWarp') {
    const controller = action.player ?? findObject(state, action.objectId)?.controller ?? 'you';
    const source = targetSource(findObject(state, action.objectId), controller);
    const options = candidateObjectIds(state, 'target permanent', null, false, source)
      .map((id) => findObject(state, id))
      .filter((object) => object?.zone === 'battlefield')
      .map((object) => ({ value: object.id, label: `${object.name} (#${object.id}, ${object.zone})` }));
    return [{ opId: 'permanent', text: 'target permanent', options, required: true }];
  }
  const plan = ability ? ability.plan : spellPlanFor(card, action);
  if (!plan) return [];
  const sourceObject = findObject(state, action.objectId);
  if (ability?.equip) {
    return equipFields(state, sourceObject, action.player ?? sourceObject?.controller, ability.equip.legendary);
  }
  return describePlanTargets(state, plan, sourceObject, action.player ?? sourceObject?.controller ?? 'you');
}

/** Target fields of any plan (a spell, an activated or a triggered ability). */
function describePlanTargets(state, plan, sourceObject, controller) {
  const source = targetSource(sourceObject, controller);
  const fields = [];
  for (const operation of planOperations(plan)) {
    const text = targetText(operation);
    // 115.10a: "Unless that object or player is identified by the word "target"
    // in the text ..., it's not a target." "Each opponent" or "this creature"
    // never opens a target choice.
    if (!/\btarget\b/i.test(text)) continue;
    if (stackOpKind(operation) === 'copy') {
      fields.push({ opId: operation.id, text: text.trim(), options: copyTargetOptions(state), required: true });
      continue;
    }
    const options = [];
    // "target spell", "target spell or ability": objects on the stack.
    if (/\btarget spell\b/i.test(text)) {
      fields.push({ opId: operation.id, text: text.trim(), options: stackTargetOptions(state, text), required: true });
      continue;
    }
    // "target opponent" is a player other than the controller (102.3).
    const opponentOnly = /\btarget opponents?\b/i.test(text);
    if (/\b(?:any target|player|opponent)\b/i.test(text)) {
      const players = livePlayers(state).filter((player) => canTargetPlayer(
        player, source, playerKeywordsInState(state, player),
      ) && (!opponentOnly || player !== controller));
      for (const player of players) options.push({ value: player, label: `${player} (player)` });
    }
    // "target player" / "target opponent" alone never targets an object.
    const playerOnly = /\btarget (?:player|opponent)s?\b/i.test(text)
      && !/\bany target\b|\bor (?:planeswalker|creature|battle)\b/i.test(text);
    // "target commander" is a commander (903.3), not any creature.
    const commanderOnly = /\btarget commanders?\b/i.test(text);
    for (const id of playerOnly ? [] : candidateObjectIds(state, text, null, operation.type === 'DAMAGE', source)) {
      const object = findObject(state, id);
      if (!object || (commanderOnly && !isCommander(state, object.id))) continue;
      options.push({ value: object.id, label: `${object.name} (#${object.id}, ${object.zone})` });
    }
    // A required target with no legal candidates stays required; dropping the
    // field would let an untargetable spell resolve without a target.
    if (!options.length && !/\btarget\b|\bany target\b/i.test(text)) continue;
    fields.push({
      opId: operation.id,
      text: text.trim(),
      options,
      required: true,
    });
  }
  return fields;
}

const MAIN_STEPS = new Set(['main1', 'main2']);

function hasFlash(card) {
  return withoutReminders(card?.oracle_text ?? '')
    .split(/\r?\n/)
    .some((line) => line.replace(/[.]/g, '').trim().toLowerCase() === 'flash');
}

function canPlayLandNow(state, actor) {
  return state.game.active === actor
    && MAIN_STEPS.has(state.game.step)
    && state.stack.length === 0
    && !state.game.landPlayed[actor];
}

// ---------------------------------------------------------------- commander
const isCommander = (state, id) => state.game.commanders?.[id] != null;

/**
 * 903.8: "A player may cast a commander they own from the command zone. A
 * commander cast from the command zone costs an additional {2} for each
 * previous time the player casting it has cast it from the command zone that
 * game." 702.124d: with partners, each commander counts only its own casts.
 */
function commanderTax(state, object) {
  if (object.zone !== 'command' || !isCommander(state, object.id)) return 0;
  return 2 * (state.game.commanderCasts?.[object.id] ?? 0);
}

/**
 * 601.2f: the total cost is the mana cost plus additional costs (commander
 * tax) minus reductions. Reductions recognized by exact wording:
 *   "Red spells you cast cost {1} less to cast." (Ruby Medallion and its
 *     colored siblings), from each such permanent you control;
 *   "This spell costs {1} less to cast for each creature on the battlefield."
 *     (Blasphemous Act).
 * Reductions only lower the generic part; colored symbols stay.
 */
const COLOR_WORD = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };

function costReduction(state, object, card) {
  let reduction = 0;
  const colors = colorsOfCost(card.mana_cost);
  for (const permanent of state.objects) {
    if (permanent.zone !== 'battlefield' || permanent.controller !== object.controller) continue;
    const match = /(?:^|\n)(white|blue|black|red|green) spells you cast cost \{(\d+)\} less to cast\./i
      .exec(cardFor(state, permanent.id)?.oracle_text ?? '');
    if (match && colors.includes(COLOR_WORD[match[1].toLowerCase()])) reduction += Number(match[2]);
  }
  const self = /this spell costs \{(\d+)\} less to cast for each creature on the battlefield/i.exec(card.oracle_text ?? '');
  if (self) {
    const creatures = state.objects.filter((entry) => entry.zone === 'battlefield' && entry.types.includes('creature')).length;
    reduction += Number(self[1]) * creatures;
  }
  return reduction;
}

function colorsOfCost(manaCost) {
  return [...new Set((String(manaCost ?? '').match(/\{([^}]+)\}/g) ?? [])
    .flatMap((symbol) => symbol.slice(1, -1).split('/'))
    .filter((part) => /^[WUBRG]$/.test(part)))];
}

/**
 * Casting "without paying its mana cost": the card Tibalt's Trickery exiled
 * (during its resolution, 608.2g), or Deflecting Swat's "If you control a
 * commander, you may cast this spell without paying its mana cost." (118.9).
 */
function freeCastAllowed(state, actor, object, card) {
  if (state.game.freeCastGrant === object.id) return true;
  const swat = String(card?.oracle_text ?? '').split('\n').some((line) => FREE_WITH_COMMANDER.test(line.trim()));
  return swat && state.objects.some((entry) => entry.zone === 'battlefield' && entry.controller === actor && isCommander(state, entry.id));
}

// 702.51a Convoke: "For each colored mana in this spell's total cost, you may
// tap an untapped creature of that color you control rather than pay that
// mana. For each generic mana in this spell's total cost, you may tap an
// untapped creature you control rather than pay that mana." Tapping for
// convoke isn't a {T} cost, so summoning sickness doesn't matter (302.6).
const hasConvoke = (card) => /^convoke\b/im.test(String(card?.oracle_text ?? ''));

function convokeCandidates(state, actor) {
  return state.objects.filter((object) => object.zone === 'battlefield' && object.controller === actor
    && object.types.includes('creature') && !object.status?.tapped);
}

/** The cost left after tapping `creatures` for convoke, or { error }. */
function convokeReduce(cost, creatures) {
  const colored = [];
  let generic = 0;
  for (const symbol of cost.mana) {
    const number = /^\{(\d+)\}$/.exec(symbol);
    if (number) generic += Number(number[1]);
    else colored.push(symbol);
  }
  // Creatures that can pay a colored symbol go first, monocolored before multicolored.
  const order = [...creatures].sort((a, b) => {
    const score = (object) => {
      const matches = (object.colors ?? []).filter((color) => colored.includes(`{${color}}`)).length;
      return matches ? (object.colors.length === 1 ? 0 : 1) : 2;
    };
    return score(a) - score(b);
  });
  for (const creature of order) {
    const at = colored.findIndex((symbol) => (creature.colors ?? []).some((color) => symbol === `{${color}}`));
    if (at >= 0) colored.splice(at, 1);
    else if (generic > 0) generic -= 1;
    else return { error: `${creature.name} has nothing left to pay for` };
  }
  const symbols = [...(generic ? [`{${generic}}`] : []), ...colored];
  return { cost: { ...parseCost(symbols.join('')), hasX: cost.hasX, symbols: [...symbols, ...(cost.hasX ? ['{X}'] : [])] } };
}

/** The fewest creatures needed for convoke with this pool (greedy), or null when even all of them can't. */
function convokeMinimum(cost, creatures, pool, xPaid, spend) {
  for (let count = 0; count <= creatures.length; count += 1) {
    const reduced = convokeReduce(cost, creatures.slice(0, count));
    if (!reduced.error && paymentPlan(reduced.cost, pool, xPaid, spend)) return count;
  }
  return null;
}

/** 702.172a: the additional costs of the chosen spree modes. */
function spreeCost(card, modes) {
  const modal = plansFor(card).modal;
  if (!modal?.spree || !Array.isArray(modes)) return '';
  return modes.map((index) => modal.modes[index]?.cost ?? '').join('');
}

function castCost(state, object, card, { free = false, modes = null, replicate = 0, overload = false, faceDown = false } = {}) {
  // 702.37c: a morph card cast face down costs {3} (an alternative cost, 118.9).
  if (faceDown) {
    const tax = commanderTax(state, object);
    return parseCost(`{3}${tax ? `{${tax}}` : ''}`);
  }
  // 702.96a: overload is an alternative cost (118.9), paid instead of the mana cost.
  if (overload) {
    const cost = keywordCost(card, 'Overload');
    const tax = commanderTax(state, object);
    return parseCost(`${cost?.symbols.join('') ?? ''}${tax ? `{${tax}}` : ''}`);
  }
  // 702.56a Replicate: "As an additional cost to cast this spell, you may pay
  // [cost] any number of times" (an additional cost: paid even when free).
  const repeat = keywordCost(card, 'Replicate');
  if (repeat && replicate > 0) {
    const base = castCost(state, object, card, { free, modes });
    return parseCost([...base.symbols, ...Array(replicate).fill(repeat.symbols.join(''))].join(''));
  }
  const spree = spreeCost(card, modes);
  if (spree) {
    // Spree costs are additional costs (118.9d: still paid when cast for free).
    const base = castCost(state, object, card, { free });
    return parseCost([...base.symbols ?? base.mana ?? [], spree].join(''));
  }
  if (free) {
    // Additional costs (commander tax) still apply; the mana cost doesn't.
    const tax = commanderTax(state, object);
    const zero = parseCost(tax ? `{${tax}}` : '');
    return zero;
  }
  // 702.34a: flashback pays its cost "rather than paying its mana cost".
  const base = object.zone === 'graveyard' ? (keywordCost(card, 'Flashback') ?? plansFor(card).spellCost) : plansFor(card).spellCost;
  const tax = commanderTax(state, object);
  let mana = [...base.mana];
  if (tax) mana.push(`{${tax}}`);
  let reduce = costReduction(state, object, card);
  if (reduce > 0) {
    mana = mana.map((symbol) => {
      const generic = /^\{(\d+)\}$/.exec(symbol);
      if (!generic || reduce <= 0) return symbol;
      const take = Math.min(reduce, Number(generic[1]));
      reduce -= take;
      return `{${Number(generic[1]) - take}}`;
    }).filter((symbol) => symbol !== '{0}');
  }
  if (mana.length === base.mana.length && mana.every((symbol, index) => symbol === base.mana[index])) return base;
  return { ...base, symbols: mana, mana };
}

/**
 * Where a card can be cast from: its controller's hand; a commander from its
 * owner's command zone; a flashback card from its owner's graveyard; a card
 * exiled with a "you may play it" permission.
 */
function castableZone(state, actor, object) {
  if (object.zone === 'hand') return object.controller === actor;
  if (object.zone === 'command') return state.game.commanders?.[object.id] === actor;
  if (object.zone === 'graveyard') {
    const card = cardFor(state, object.id);
    return object.controller === actor && Boolean(card && keywordCost(card, 'Flashback'))
      && /\b(?:instant|sorcery)\b/i.test(card.type_line ?? '');
  }
  if (object.zone === 'exile') return canPlayFromExile(state, actor, object);
  return false;
}

/** Instants and flash spells follow priority; everything else is main-phase only. */
function canCastNow(state, actor, object, card) {
  if (/\binstant\b/i.test(card?.type_line ?? '')) return true;
  if (hasFlash(card)) return true;
  return state.game.active === actor && MAIN_STEPS.has(state.game.step);
}

/** The only actions offered are the ones the current state can actually pay for. */
function combatGate(state) {
  const { step, combat } = state.game;
  if (step === 'declareAttackers' && !combat.attackersDeclared) return 'Attackers must be declared';
  if (step === 'declareBlockers' && !combat.blockersDeclared) return 'Blockers must be declared';
  if (step === 'assignDamage' && !combat.assigned) return 'Combat damage must be assigned';
  return null;
}

function cardTypesOf(state, object) {
  const line = state.game.cards[object.id]?.type_line ?? '';
  const prefix = String(line).split('—')[0].toLowerCase();
  return ['creature', 'artifact', 'enchantment', 'instant', 'sorcery', 'land', 'planeswalker', 'battle', 'kindred']
    .filter((type) => new RegExp(`\\b${type}s?\\b`, 'i').test(prefix));
}

function handCards(state, player, cardTypes) {
  return state.objects.filter((object) => (
    object.controller === player
    && object.zone === 'hand'
    && (!cardTypes?.length || cardTypesOf(state, object).some((type) => cardTypes.includes(type)))
  ));
}

function manaValueOf(state, object) {
  const card = state.game.cards[object.id];
  const value = Number(card?.cmc ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function matchesPermanentFilter(state, object, filter) {
  if (!filter) return true;
  if (filter.type && filter.type !== 'permanent' && !(object.types ?? []).includes(filter.type)) return false;
  if (filter.subtype && !(object.subtypes ?? []).includes(filter.subtype)) return false;
  if (filter.supertype) {
    const line = state.game.cards[object.id]?.type_line ?? '';
    const prefix = String(line).split('—')[0].toLowerCase();
    if (!new RegExp(`\\b${filter.supertype}\\b`, 'i').test(prefix)) return false;
  }
  return true;
}

function battlefieldPermanents(state, player, cost) {
  return state.objects.filter((object) => (
    object.controller === player
    && object.zone === 'battlefield'
    && (cost.what === 'permanent' || object.types.includes(cost.what))
    && (!cost.subtype || (object.subtypes ?? []).includes(cost.subtype))
    && (cost.minManaValue == null || manaValueOf(state, object) >= cost.minManaValue)
    && (!cost.anyOf || cost.anyOf.some((filter) => matchesPermanentFilter(state, object, filter)))
  ));
}

function wardLifeAmount(state, item) {
  if (item.wardCost.kind === 'life') return item.wardCost.amount;
  if (item.wardCost.kind === 'lifeEqualPower') {
    const source = findObject(state, item.sourceId);
    if (!source) return null;
    return Math.max(0, Number(gamePT(state, source).power ?? 0));
  }
  return null;
}

function canPayWardCost(state, player, item) {
  const cost = item.wardCost;
  const amount = wardLifeAmount(state, item);
  if (amount != null) return Number(state.life?.[player] ?? 0) >= amount;
  if (cost.kind === 'mana') {
    return Boolean(paymentPlan(parseCost(cost.symbol), state.game.pools[player], null));
  }
  if (cost.kind === 'discard') return handCards(state, player, cost.cardTypes).length > 0;
  if (cost.kind === 'sacrifice') {
    return battlefieldPermanents(state, player, cost).length > 0;
  }
  return false;
}

function wardNoun(cost) {
  return cost.label.charAt(0).toLowerCase() + cost.label.slice(1);
}

function wardField(state, player, cost) {
  if (cost.kind === 'discard') {
    return {
      opId: 'discard',
      text: cost.label,
      options: handCards(state, player, cost.cardTypes).map((object) => ({
        value: object.id,
        label: `${object.name} (#${object.id})`,
      })),
      required: true,
    };
  }
  if (cost.kind === 'sacrifice') {
    return {
      opId: 'sacrifice',
      text: cost.label,
      options: battlefieldPermanents(state, player, cost).map((object) => ({
        value: object.id,
        label: `${object.name} (#${object.id})`,
      })),
      required: true,
    };
  }
  return null;
}

function wardCostLabel(state, item) {
  const amount = wardLifeAmount(state, item);
  if (item.wardCost.kind === 'lifeEqualPower' && amount != null) return `${amount} life`;
  return item.wardCost.label;
}

function wardPayLabel(state, item) {
  const cost = item.wardCost;
  if (cost.kind === 'discard') return `${cost.label} for ${item.name}`;
  if (cost.kind === 'sacrifice') return `${cost.label} for ${item.name}`;
  return `Pay ${wardCostLabel(state, item)} for ${item.name}`;
}

function wardDeclineLabel(state, item, targetName) {
  const cost = item.wardCost;
  if (cost.kind === 'discard') return `Decline to ${wardNoun(cost)} (counter ${targetName})`;
  if (cost.kind === 'sacrifice') return `Decline to ${wardNoun(cost)} (counter ${targetName})`;
  return `Decline ${wardCostLabel(state, item)} (counter ${targetName})`;
}

/**
 * Play/cast actions for one card the actor may play from where it is (hand,
 * command zone, flashback graveyard, exile with permission).
 */
function handActions(state, actor, object, card) {
  const actions = playActions(state, actor, object, card);
  // 702.37c Morph: cast it face down as a 2/2 creature for {3} (creature timing).
  if (keywordCost(card, 'Morph') && object.zone === 'hand' && canCastNow(state, actor, object, card)
    && paymentPlan(castCost(state, object, card, { faceDown: true }), state.game.pools[actor], null, { allowRestricted: false })) {
    actions.push({
      type: 'cast', kind: 'spell', player: actor, objectId: object.id, xPaid: null, fields: [], faceDown: true,
      label: `Cast ${object.name} face down as a 2/2 for {3} (morph)`,
    });
  }
  // 702.96a Overload: one more way to cast it, for its overload cost, with no targets.
  const overload = keywordCost(card, 'Overload');
  const plain = actions.find((entry) => entry.type === 'cast' && !entry.free);
  if (overload && plain) {
    const cost = castCost(state, object, card, { overload: true });
    if (paymentPlan(cost, state.game.pools[actor], null, { allowRestricted: restrictedManaPays(card) })) {
      actions.push({ ...plain, overload: true, fields: [], label: `${plain.label} with overload ${cost.symbols.join('')}` });
    }
  }
  // Deflecting Swat-style "you may cast this spell without paying its mana cost".
  if (!object.types.includes('land') && state.game.freeCastGrant !== object.id && freeCastAllowed(state, actor, object, card)) {
    for (const action of playActions(state, actor, object, card, { free: true })) {
      actions.push({ ...action, free: true, label: `${action.label} without paying its mana cost` });
    }
  }
  return actions;
}

// ---------------------------------------------------------------- lands entering tapped
// A land's own text about how it enters (614.1c/614.12: it applies as the land
// enters): always tapped, tapped unless something holds on the table, or
// untapped if the player pays life or reveals a card as they play it.

const LAND_COUNT_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const countWord = (word) => LAND_COUNT_WORDS[String(word).toLowerCase()] ?? Number(word);
const landsOf = (state, player, exceptId) => state.objects.filter((entry) => entry.zone === 'battlefield'
  && entry.controller === player && entry.id !== exceptId && entry.types.includes('land'));
const isKind = (object, word) => {
  const kind = String(word).toLowerCase().replace(/s$/, '');
  return (object.subtypes ?? []).includes(kind) || object.types.includes(kind);
};

/** "This land enters tapped unless <clause>": a test that is true when it enters untapped, or null if not read. */
function unlessTest(clause) {
  const text = clause.trim().replace(/\.$/, '');
  let match;
  if ((match = /^you control (\w+) or more other lands$/i.exec(text))) {
    const n = countWord(match[1]);
    return (state, actor, id) => landsOf(state, actor, id).length >= n;
  }
  if ((match = /^you control (\w+) or fewer other lands$/i.exec(text))) {
    const n = countWord(match[1]);
    return (state, actor, id) => landsOf(state, actor, id).length <= n;
  }
  if ((match = /^you control (\w+) or more basic lands$|^you control (a) basic land$/i.exec(text))) {
    const n = countWord(match[1] ?? match[2]);
    return (state, actor, id) => landsOf(state, actor, id).filter((entry) => (entry.supertypes ?? []).includes('basic')).length >= n;
  }
  if ((match = /^a player has (\w+) or less life$/i.exec(text))) {
    const n = countWord(match[1]);
    return (state) => livePlayers(state).some((player) => (state.life[player] ?? 0) <= n);
  }
  if ((match = /^you have (\w+) or more opponents$/i.exec(text))) {
    const n = countWord(match[1]);
    return (state, actor) => livePlayers(state).filter((player) => player !== actor).length >= n;
  }
  if ((match = /^your opponents control (\w+) or more lands$/i.exec(text))) {
    const n = countWord(match[1]);
    return (state, actor) => livePlayers(state).filter((player) => player !== actor)
      .reduce((sum, player) => sum + landsOf(state, player, null).length, 0) >= n;
  }
  // Check lands: "you control a Mountain or a Forest"; also "a planeswalker", "a Mount or Vehicle".
  if ((match = /^you control an? (\w+)(?: or (?:an? )?(\w+))?$/i.exec(text))) {
    const kinds = [match[1], match[2]].filter(Boolean);
    return (state, actor, id) => state.objects.some((entry) => entry.zone === 'battlefield' && entry.controller === actor
      && entry.id !== id && kinds.some((kind) => isKind(entry, kind)));
  }
  return null;
}

/**
 * How a land enters, from its own text: `{ tapped }`, `{ unless }` (a table
 * test), `{ pay }` (life, shock lands), `{ reveal }` (card kinds, snarls), or
 * `{ unmodelled }` for a wording not read here (it enters tapped, and the
 * deck check says so). Null when the land says nothing about it.
 */
function landEntry(card) {
  const name = String(card?.name ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const raw of String(card?.oracle_text ?? '').split('\n')) {
    const line = raw.trim();
    let match;
    if (new RegExp(`^(?:this land|${name}) enters(?: the battlefield)? tapped\\.?$`, 'i').test(line)) return { tapped: true };
    if ((match = /^As this land enters, you may pay (\d+) life\. If you don't, it enters tapped\.?$/i.exec(line))) {
      return { pay: Number(match[1]) };
    }
    if ((match = /^As this land enters, you may reveal an? (\w+)(?: or (?:an? )?(\w+))? card from your hand\. If you don't, this land enters tapped\.?$/i.exec(line))) {
      return { reveal: [match[1], match[2]].filter(Boolean) };
    }
    if ((match = /^This land enters tapped unless (.+)$/i.exec(line))) {
      const unless = unlessTest(match[1]);
      return unless ? { unless } : { unmodelled: line };
    }
    if ((match = /^If you control (\w+) or more other lands, this land enters tapped\.?$/i.exec(line))) {
      const n = countWord(match[1]);
      return { unless: (state, actor, id) => landsOf(state, actor, id).length < n };
    }
    if (new RegExp(`\\b(?:this land|it|${name}) enters(?: the battlefield)? tapped\\b`, 'i').test(line)) return { unmodelled: line };
  }
  return null;
}

/** A card in `actor`'s hand a snarl may reveal ("a Mountain or Forest card"), or null. */
function revealable(state, actor, object, kinds) {
  return state.objects.find((entry) => entry.zone === 'hand' && entry.controller === actor && entry.id !== object.id
    && kinds.some((kind) => isKind(entry, kind))) ?? null;
}

function playActions(state, actor, object, card, { free = false } = {}) {
  const actions = [];
  const pool = state.game.pools[actor];
  if (object.types.includes('land')) {
    if ((object.zone === 'hand' || (object.zone === 'exile' && canPlayFromExile(state, actor, object)))
      && canPlayLandNow(state, actor)) {
      const play = { type: 'playLand', player: actor, objectId: object.id, label: `Play ${object.name}` };
      const entry = landEntry(card);
      // The choice is made as the land is played: untapped for its price, or tapped.
      if (entry?.pay != null) {
        // 119.4: life can be paid only up to one's life total.
        if ((state.life[actor] ?? 0) >= entry.pay) {
          actions.push({ ...play, entry: 'pay', label: `Play ${object.name}, paying ${entry.pay} life (untapped)` });
        }
        actions.push({ ...play, entry: 'tapped', label: `Play ${object.name} tapped` });
      } else if (entry?.reveal) {
        const shown = revealable(state, actor, object, entry.reveal);
        if (shown) actions.push({ ...play, entry: 'reveal', label: `Play ${object.name}, revealing ${shown.name} (untapped)` });
        actions.push({ ...play, entry: 'tapped', label: shown ? `Play ${object.name} tapped` : play.label });
      } else {
        actions.push(play);
      }
    }
    return actions;
  }
  // 608.2g: a spell cast during a resolution isn't bound by timing.
  if (!(free && state.game.freeCastGrant === object.id) && !canCastNow(state, actor, object, card)) return actions;
  const { unsupportedSpell, spell } = plansFor(card);
      const spellCost = castCost(state, object, card, { free });
      if (spellCost.unsupported.length || unsupportedSpell) return actions;
      if (multiplayerWordingIssue(state, spell)) return actions;
      const xPaid = spellCost.hasX ? 0 : null;
      const spend = { allowRestricted: restrictedManaPays(card) };
      // Convoke: untapped creatures may pay part of the cost.
      const convokers = !free && hasConvoke(card)
        ? convokeCandidates(state, actor).sort((a, b) => (b.colors?.length ?? 0) - (a.colors?.length ?? 0))
        : [];
      const convokeMin = convokers.length ? convokeMinimum(spellCost, convokers, pool, xPaid, spend) : null;
      if (!paymentPlan(spellCost, pool, xPaid, spend) && convokeMin == null) return actions;
      const tax = commanderTax(state, object);
      const action = {
        type: 'cast', kind: 'spell', player: actor, objectId: object.id,
        xPaid, label: `Cast ${object.name}`,
      };
      if (object.zone === 'command') {
        action.fromCommand = true;
        action.tax = tax;
        action.label = `Cast ${object.name} from the command zone${tax ? ` (+{${tax}} tax)` : ''}`;
      }
      // Kaboom!: "any number of target players": one action per non-empty set.
      if (spellScript(card)?.kind === 'kaboom') {
        const source = targetSource(object, actor);
        const players = livePlayers(state).filter((player) => canTargetPlayer(player, source, playerKeywordsInState(state, player)));
        for (let mask = 1; mask < 2 ** players.length; mask += 1) {
          const chosen = players.filter((_player, index) => mask & (1 << index));
          actions.push({ ...action, fields: [], kaboomTargets: chosen, label: `${action.label} → ${chosen.join(', ')}` });
        }
        return actions;
      }
      // 700.2a: modes are chosen while casting; one action per legal choice.
      const modal = plansFor(card).modal;
      const modeSets = modal ? modeChoices(state, modal, actor) : [null];
      for (const modes of modeSets) {
        const moded = modes ? {
          ...action,
          modes,
          label: `${action.label} — ${modes.map((index) => modal.modes[index].text.replace(/\.$/, '')).join(' + ')}`,
        } : { ...action };
        moded.fields = describeActionTargets(state, moded);
        if (hasUnfillableTarget(moded)) continue;
        if (modal?.spree) {
          const total = castCost(state, object, card, { free, modes });
          if (!paymentPlan(total, pool, xPaid, spend)) continue;
          moded.label = `${moded.label} (${total.symbols.join('')})`;
        }
        // Instants and sorceries only (a permanent spell's text is its abilities).
        if (!isPermanent(object) && !spellScript(card) && unsafePlan(spellPlanFor(card, moded), card.oracle_text)) continue;
        // One cast action per way of paying the additional cost (601.2f).
        const alternatives = plansFor(card).additionalCosts ?? [[]];
        for (const [costOption, parts] of alternatives.entries()) {
          const extra = extraCostChoices(state, parts, actor, null, { excludeIds: [object.id] });
          if (extra.error) continue;
          const variant = { ...moded, costOption, costChoices: extra.choices };
          if (parts.length) variant.label = `${moded.label} (${parts.map((part) => part.text.toLowerCase()).join(', ')})`;
          if (convokeMin != null) {
            const manaCount = spellCost.mana.reduce((sum, symbol) => sum + (Number(/^\{(\d+)\}$/.exec(symbol)?.[1]) || 1), 0);
            variant.costChoices = [...variant.costChoices, {
              key: 'convoke', kind: 'convoke', min: convokeMin, max: Math.min(convokers.length, manaCount),
              label: 'Convoke: tap creatures to help pay',
              options: convokers.map((creature) => ({ value: creature.id, label: creature.name })),
            }];
            variant.label = `${variant.label} (convoke: click creatures to tap)`;
          }
          // Replicate: how many times to pay it, up to what the pool can pay.
          const repeat = keywordCost(card, 'Replicate');
          if (repeat) {
            let max = 0;
            while (max < 20 && paymentPlan(castCost(state, object, card, { free, modes, replicate: max + 1 }), pool, xPaid, spend)) max += 1;
            variant.costChoices = [...variant.costChoices, {
              key: 'replicate', kind: 'x', min: 0, max, label: `Replicate ${repeat.symbols.join('')}: times (each makes a copy)`,
            }];
          }
          actions.push(variant);
        }
      }

  return actions;
}

export function legalActions(state) {
  const actor = state.game.priority;
  const actions = [];
  if (state.game.result) return actions;
  if (state.game.step === 'mulligan' && state.game.setup) return mulliganActions(state);
  if (state.game.pendingChoice) {
    const choice = describeChoice(state, state.game.pendingChoice);
    // While deciding a payment the chooser may activate mana abilities (605.3a).
    if (!state.game.pendingChoice.request.payment) return [choice];
    const open = { ...state, game: { ...state.game, pendingChoice: null, priority: state.game.pendingChoice.chooser } };
    return [choice, ...legalActions(open).filter((entry) => entry.type === 'activate' && entry.mana)];
  }
  if (state.game.commanderChoices?.length) return commanderChoiceActions(state);
  // Triggers still waiting after placement are waiting for their targets.
  if (state.game.pendingTriggers?.length) return triggerTargetActions(state);
  // Tibalt's Trickery: "They may cast that card without paying its mana cost."
  if (state.game.freeCast) return freeCastActions(state);
  if (state.game.pendingWard) {
    if (actor === state.game.pendingWard.payer) {
      const item = state.stack.find((entry) => entry.id === state.game.pendingWard.itemId);
      if (item) {
        const target = state.stack.find((entry) => entry.id === item.counterItemId);
        const targetName = target?.name ?? 'spell';
        actions.push({
          type: 'declineWard', player: actor, wardId: item.id,
          label: wardDeclineLabel(state, item, targetName),
        });
        if (canPayWardCost(state, actor, item)) {
          const pay = {
            type: 'payWard', player: actor, wardId: item.id,
            label: wardPayLabel(state, item),
          };
          const field = wardField(state, actor, item.wardCost);
          if (field) pay.fields = [field];
          actions.push(pay);
        }
      }
    }
    return actions;
  }
  if (!state.game.result && !['untap', 'cleanup'].includes(state.game.step)) {
    const pool = state.game.pools[actor];
    for (const object of state.objects) {
      if (!castableZone(state, actor, object)) continue;
      const card = cardFor(state, object.id);
      if (!card) continue;
      actions.push(...handActions(state, actor, object, card));
      // The other face of a two-faced card in hand: an MDFC's back (a land is
      // played, a spell cast) or an adventurer card's Adventure (715.3).
      if (card.faces && object.zone === 'hand' && card.layout !== 'transform') {
        const other = cloneGame(state);
        const turned = findObject(other, object.id);
        setFace(other, turned, 1);
        const suffix = card.layout === 'adventure' ? ' (Adventure)' : '';
        for (const action of handActions(other, actor, turned, cardFor(other, object.id))) {
          actions.push({ ...action, face: 1, label: `${action.label}${suffix}` });
        }
      }
    }
    for (const object of state.objects) {
      if (object.controller !== actor || object.zone !== 'battlefield') continue;
      const card = cardFor(state, object.id);
      if (!card) continue;
      for (const ability of plansFor(card).abilities) {
        if (ability.cost.unsupported.length || ability.extra.unsupported.length) continue;
        if (multiplayerWordingIssue(state, ability.plan)) continue;
        if (!ability.equip && !abilityScript(ability) && unsafePlan(ability.plan, ability.label)) continue;
        if (ability.cost.tap && object.status.tapped) continue;
        if (ability.cost.tap && object.types.includes('creature')
          && summoningSick(state, object) && !hasKeyword(state, object, 'haste')) continue;
        if (!paymentPlan(ability.cost, pool, ability.cost.hasX ? 0 : null)) continue;
        if (restrictionProblem(state, ability, object, actor)) continue;
        const extra = extraCostChoices(state, ability.extra.parts, actor, object.id);
        if (extra.error) continue;
        const action = {
          type: 'activate', kind: 'activated', player: actor, objectId: object.id,
          abilityIndex: ability.index, label: `${object.name}: ${ability.label}`,
          xPaid: ability.cost.hasX ? 0 : null,
          mana: isManaAbility(ability),
          costChoices: extra.choices,
        };
        action.fields = describeActionTargets(state, action);
        if (hasUnfillableTarget(action)) continue;
        // "Add one mana of any color", "Add {R} or {G}": the color is chosen as the mana is added.
        const choice = action.mana ? manaChoice(state, ability, actor) : null;
        if (choice) {
          for (const color of choice.colors) {
            actions.push({ ...action, manaColor: color, label: `${action.label} → ${`{${color}}`.repeat(choice.count)}` });
          }
          continue;
        }
        actions.push(action);
      }
    }
    // 116.2b: turn a face-down permanent face up (morph cost, or a manifested creature card's mana cost).
    for (const object of state.objects) {
      if (object.controller !== actor || object.zone !== 'battlefield' || !object.faceDown) continue;
      const cost = faceUpCost(state, object);
      if (!cost || cost.unsupported.length || !paymentPlan(cost, pool, null)) continue;
      actions.push({
        type: 'turnFaceUp', player: actor, objectId: object.id,
        label: `Turn face up: ${state.game.faceDownCards[object.id].card.name} (${cost.symbols.join('') || '{0}'})`,
      });
    }
    // 606.3: loyalty abilities, at sorcery speed, once per turn per planeswalker.
    const sorcerySpeed = state.game.active === actor && MAIN_STEPS.has(state.game.step) && !state.stack.length;
    for (const object of state.objects) {
      if (!sorcerySpeed || object.controller !== actor || object.zone !== 'battlefield' || !isPlaneswalker(object)) continue;
      if (state.game.loyaltyUsed?.[object.id] === state.game.turn) continue;
      for (const ability of loyaltyAbilities(state, object)) {
        if (!ability.effect || loyaltyOf(object) + ability.change < 0) continue;
        actions.push({ type: 'loyalty', player: actor, objectId: object.id, abilityIndex: ability.index, label: `${object.name}: ${ability.label}` });
      }
    }
    // 702.62a Suspend: exile it from the hand with N time counters, paying its suspend cost.
    for (const object of state.objects) {
      if (object.zone !== 'hand' || object.controller !== actor) continue;
      const card = cardFor(state, object.id);
      const suspend = suspendOf(card);
      if (!suspend || !canCastNow(state, actor, object, card) || !paymentPlan(suspend.cost, pool, null)) continue;
      actions.push({
        type: 'suspend', player: actor, objectId: object.id,
        label: `Suspend ${object.name} (${suspend.count} time counters, ${suspend.cost.symbols.join('')})`,
      });
    }
    // Abilities that work while the card is suspended ("Activate only if this card is suspended").
    for (const object of state.objects) {
      if (object.zone !== 'exile' || object.controller !== actor || !isSuspended(state, object)) continue;
      const card = cardFor(state, object.id);
      for (const ability of plansFor(card).abilities) {
        if (!(ability.restrictions ?? []).some((text) => SUSPENDED_ONLY.test(text.trim()))) continue;
        if (ability.cost.unsupported.length || ability.extra.unsupported.length || abilityScript(ability)?.kind !== 'removeTimeCounter') continue;
        if (!paymentPlan(ability.cost, pool, null)) continue;
        const extra = extraCostChoices(state, ability.extra.parts, actor, object.id);
        if (extra.error) continue;
        actions.push({
          type: 'activate', kind: 'activated', player: actor, objectId: object.id, abilityIndex: ability.index,
          label: `${object.name} (suspended, ${object.counters.time} left): ${ability.label.split(':')[0].trim()} → remove a time counter`,
          xPaid: null, mana: false, costChoices: extra.choices, fields: [],
        });
      }
    }
  }

  // 702.29a: cycling, activated from the hand whenever the player has priority.
  if (!state.game.result && !['untap', 'cleanup'].includes(state.game.step)) {
    for (const object of state.objects) {
      if (object.zone !== 'hand' || object.controller !== actor) continue;
      const card = cardFor(state, object.id);
      const cost = card ? keywordCost(card, 'Cycling') : null;
      if (!cost || cost.unsupported.length || !paymentPlan(cost, state.game.pools[actor], null)) continue;
      actions.push({
        type: 'cycle', player: actor, objectId: object.id,
        label: `Cycle ${object.name} (${cost.symbols.join('')})`,
      });
    }
  }

  if (state.game.step === 'declareAttackers' && actor === state.game.active
    && !state.game.combat.attackersDeclared) {
    actions.push({
      type: 'declareAttackers', player: actor, label: 'Declare attackers',
      candidates: attackerCandidates(state),
      // 508.1b / 802.3: each attacker names the player or planeswalker it attacks.
      defenders: attackableBy(state, actor),
      defenderLabels: Object.fromEntries(attackableBy(state, actor).filter((entry) => typeof entry === 'number')
        .map((id) => [id, `${findObject(state, id)?.name} (${findObject(state, id)?.controller}, loyalty ${loyaltyOf(findObject(state, id))})`])),
    });
  }
  if (state.game.step === 'declareBlockers' && !state.game.combat.blockersDeclared
    && pendingDefenders(state)[0] === actor) {
    actions.push({
      type: 'declareBlockers', player: actor, label: 'Declare blockers',
      attackers: state.game.combat.attackers
        .filter((id) => defenderOf(state, id) === actor)
        .map((id) => {
          const attacker = findObject(state, id);
          return {
            id,
            name: attacker?.name ?? String(id),
            menace: hasKeyword(state, attacker, 'menace'),
            candidates: blockerCandidates(state, id),
          };
        }),
    });
  }
  if (state.game.step === 'assignDamage' && actor === state.game.active
    && !state.game.combat.assigned) {
    actions.push({
      type: 'assignDamage', player: actor, label: 'Assign combat damage',
      attackers: state.game.combat.attackers
        .filter((id) => (state.game.combat.blocks[id] ?? []).length > 0)
        .map((id) => {
          const attacker = findObject(state, id);
          return {
            id,
            name: attacker?.name ?? String(id),
            blockers: state.game.combat.blocks[id].map((blockerId) => ({
              id: blockerId,
              name: findObject(state, blockerId)?.name ?? String(blockerId),
            })),
          };
        }),
    });
  }

  if (!combatGate(state)) {
    actions.push({ type: 'pass', player: actor, label: `Pass (${actor})` });
  }
  return actions;
}

/** Resolve a watcher condition from the real attacker, source and card text. */
function watcherMatches(state, source, attacker, condition) {
  if (!source || !attacker || !condition) return false;
  if (attacker.controller !== source.controller) return false;
  if (condition.type === 'another' && attacker.id === source.id) return false;
  if (condition.type === 'subtype') {
    return (attacker.subtypes ?? []).some((entry) => entry.toLowerCase() === condition.subtype);
  }
  if (condition.type === 'keyword') return (attacker.abilities ?? []).includes(condition.keyword);
  if (condition.type === 'basePT') {
    return numeric(attacker.power) === condition.power
      && numeric(attacker.toughness) === condition.toughness;
  }
  if (condition.type === 'historic') {
    const card = cardFor(state, attacker.id);
    return Boolean(
      (attacker.types ?? []).includes('artifact')
      || (attacker.subtypes ?? []).includes('saga')
      || /\blegendary\b/i.test(card?.type_line ?? ''),
    );
  }
  return true;
}

function enqueueAttackTrigger(state, source, trigger, attacker) {
  const playerKeys = Object.keys(state.life ?? {});
  const item = {
    id: `item-${state.game.nextStackId++}`,
    name: `${source.name} trigger`,
    controller: source.controller,
    kind: 'trigger',
    sourceId: source.id,
    plan: trigger.plan,
    targets: {},
    selfTarget: trigger.scope === 'self' && trigger.kind === 'selfPump',
    cost: trigger.key,
  };
  if (trigger.scope === 'watcher') {
    item.targets = Object.fromEntries(trigger.targetOps.map((id) => [id, attacker.id]));
  }
  if (trigger.players.length) {
    const others = opponentsOf(state, source.controller);
    const playerRefs = {};
    const amounts = {};
    let unresolved = false;
    for (const entry of trigger.players) {
      let value;
      if (entry.role === 'controller') value = source.controller;
      else if (entry.role === 'defending') {
        // 802.2a: an attacking creature's "defending player" is the player it attacks.
        const defender = defenderOf(state, attacker.id);
        if (!defender) unresolved = true;
        value = defender ? [defender] : [];
      } else value = others;
      if (Array.isArray(value) ? !value.length : !playerKeys.includes(value)) unresolved = true;
      playerRefs[entry.id] = value;
      amounts[entry.id] = entry.amount;
    }
    if (unresolved) {
      log(state, `${source.name}: attack trigger has no valid player reference`);
      return;
    }
    item.playerRefs = playerRefs;
    item.amounts = amounts;
  }
  state.stack.push(item);
  log(state, `${source.name}: ${trigger.label}`);
}

/** Queue one ward trigger per warded permanent targeted by an opponent's item. */
function enqueueWardTriggers(state, item, controller) {
  const warded = new Set();
  for (const value of Object.values(item.targets ?? {})) {
    const targetId = Number(value);
    if (!Number.isInteger(targetId) || warded.has(targetId)) continue;
    const object = findObject(state, targetId);
    if (!object || object.zone !== 'battlefield' || object.controller === controller) continue;
    warded.add(targetId);
    const card = cardFor(state, targetId);
    // Its own ward and any granted by Equipment ("Equipped creature has ward {2}").
    const granted = equipmentBonus(state, object).ward.map((cost) => `Ward ${cost}`).join('\n');
    for (const cost of wardCostsFrom([card?.oracle_text ?? '', granted].join('\n'))) {
      const trigger = {
        id: `item-${state.game.nextStackId++}`,
        name: `${object.name} ward trigger`,
        controller: object.controller,
        kind: 'ward',
        sourceId: object.id,
        payer: controller,
        wardCost: cost,
        counterItemId: item.id,
      };
      state.stack.push(trigger);
      log(state, `${object.name}: ward ${cost.label} triggers`);
    }
  }
}

/** The payer chooses whether to pay when the ward trigger resolves. */
function beginWardChoice(state, item) {
  state.game.pendingWard = { itemId: item.id, payer: item.payer, cost: item.wardCost };
  state.game.priority = item.payer;
  state.game.passed = [];
  log(state, `${item.payer} chooses whether to pay ${item.wardCost.label} for ${item.name}`);
  return state;
}

function takeWardChoice(state, action, actor) {
  const pending = state.game.pendingWard;
  const item = state.stack.find((entry) => entry.id === pending?.itemId);
  if (!item || actor !== pending.payer || action.wardId !== item.id) {
    return { state, error: 'No matching ward choice is pending' };
  }
  if (action.type !== 'payWard' && action.type !== 'declineWard') {
    return { state, error: 'Invalid ward choice' };
  }
  if (action.type === 'payWard') {
    if (!canPayWardCost(state, actor, item)) {
      return { state, error: `Cannot pay ${wardCostLabel(state, item)}` };
    }
    const amount = wardLifeAmount(state, item);
    if (amount != null) {
      state.life[actor] -= amount;
      log(state, `${actor} pays ${amount} life for ${item.name}`);
    } else if (item.wardCost.kind === 'discard') {
      const discarded = findObject(state, Number(action.targets?.discard));
      const valid = handCards(state, actor, item.wardCost.cardTypes)
        .some((object) => object.id === discarded?.id);
      if (!valid) {
        const needed = item.wardCost.cardTypes?.length
          ? 'an enchantment, instant, or sorcery card'
          : 'a card from the payer\'s hand';
        return { state, error: `Ward needs ${needed} to discard` };
      }
      discarded.zone = 'graveyard';
      log(state, `${actor} discards ${discarded.name} for ${item.name}`);
    } else if (item.wardCost.kind === 'sacrifice') {
      const sacrificed = findObject(state, Number(action.targets?.sacrifice));
      if (!sacrificed || sacrificed.zone !== 'battlefield'
        || sacrificed.controller !== actor
        || !battlefieldPermanents(state, actor, item.wardCost)
          .some((object) => object.id === sacrificed.id)) {
        const needed = item.wardCost.label.replace(/^Sacrifice /i, '');
        return { state, error: `Ward needs ${needed} to sacrifice` };
      }
      sacrificed.zone = 'graveyard';
      log(state, `${actor} sacrifices ${sacrificed.name} for ${item.name}`);
    } else {
      state.game.pools[actor] = paymentPlan(
        parseCost(item.wardCost.symbol), state.game.pools[actor], null,
      );
      log(state, `${actor} pays ${item.wardCost.label} for ${item.name}`);
    }
  } else {
    const target = state.stack.find((entry) => entry.id === item.counterItemId);
    if (target) {
      state.stack = state.stack.filter((entry) => entry.id !== target.id);
      const source = findObject(state, target.sourceId);
      // 702.34a: a flashback spell is exiled instead of going anywhere else.
      if (source && source.zone === 'stack' && target.kind === 'spell' && !target.isCopy) source.zone = target.flashback ? 'exile' : 'graveyard';
      log(state, `${target.name} is countered by ${item.name}`);
    } else {
      log(state, `${item.name} has no spell to counter`);
    }
  }
  state.stack = state.stack.filter((entry) => entry.id !== item.id);
  state.game.pendingWard = null;
  state.game.priority = state.game.active;
  state.game.passed = [];
  return { state: stateBasedActions(state), error: null };
}

/** Queue measured self and watcher attack triggers; they resolve via the stack. */
function queueAttackTriggers(state, attackerIds) {
  const battlefield = state.objects.filter((object) => object.zone === 'battlefield');
  for (const id of attackerIds) {
    const attacker = findObject(state, id);
    const card = attacker ? cardFor(state, attacker.id) : null;
    if (!attacker || !card) continue;
    for (const trigger of plansFor(card).triggers ?? []) {
      if (trigger.scope === 'self') enqueueAttackTrigger(state, attacker, trigger, attacker);
    }
    for (const source of battlefield) {
      const sourceCard = cardFor(state, source.id);
      if (!sourceCard) continue;
      for (const trigger of plansFor(sourceCard).triggers ?? []) {
        if (trigger.scope !== 'watcher') continue;
        if (!watcherMatches(state, source, attacker, trigger.condition)) continue;
        enqueueAttackTrigger(state, source, trigger, attacker);
      }
    }
  }
}

function declareAttackers(draft, action, actor) {
  const combat = draft.game.combat;
  if (draft.game.step !== 'declareAttackers' || actor !== draft.game.active
    || combat.attackersDeclared) return 'Attackers cannot be declared now';
  const ids = action.attackers ?? [];
  if (!Array.isArray(ids)) return 'Attackers must be a list';
  const allowed = new Set(attackerCandidates(draft).map((entry) => entry.id));
  const chosen = [...new Set(ids.map(Number))];
  for (const id of chosen) {
    if (!allowed.has(id)) return `Object ${id} cannot attack`;
  }
  // 508.1d: a creature that "attacks each combat if able" and can attack must.
  for (const candidate of attackerCandidates(draft)) {
    if (candidate.mustAttack && !chosen.includes(candidate.id)) return `${candidate.name} attacks each combat if able (508.1d)`;
  }
  // 508.1b: "the active player announces which player ... each of the chosen
  // creatures is attacking". With one opponent there is nothing to announce.
  const defenders = opponentsOf(draft, actor);
  // A planeswalker an opponent controls can be attacked too (508.1b).
  const attackable = attackableBy(draft, actor);
  const announced = action.attackTargets ?? {};
  const attackTargets = {};
  for (const id of chosen) {
    const raw = announced[id] ?? (defenders.length === 1 ? defenders[0] : null);
    const target = raw != null && attackable.includes(Number(raw)) ? Number(raw) : raw;
    if (target == null) return `Choose which player ${findObject(draft, id)?.name ?? id} attacks`;
    if (!attackable.includes(target)) return `${target} is not a player or planeswalker you can attack`;
    // 701.15b: a goaded creature attacks a player other than the goading player if able.
    const goaders = goadedBy(draft, findObject(draft, id));
    if (typeof target === 'string' && goaders.includes(target) && defenders.some((player) => !goaders.includes(player))) {
      return `${findObject(draft, id)?.name} is goaded: it attacks a player other than ${goaders.join(', ')} if able (701.15b)`;
    }
    attackTargets[id] = target;
  }
  combat.attackers = chosen;
  combat.attackTargets = attackTargets;
  for (const id of chosen) {
    const object = findObject(draft, id);
    object.status.attacking = true;
    if (!hasKeyword(draft, object, 'vigilance')) object.status.tapped = true;
  }
  combat.attackersDeclared = true;
  draft.game.passed = [];
  log(draft, `${actor} declares ${chosen.length} attacker${chosen.length === 1 ? '' : 's'}`);
  queueAttackTriggers(draft, chosen);
  return null;
}

function declareBlockers(draft, action, actor) {
  const combat = draft.game.combat;
  if (draft.game.step !== 'declareBlockers' || combat.blockersDeclared
    || pendingDefenders(draft)[0] !== actor) return 'Blockers cannot be declared now';
  const blocks = action.blocks ?? {};
  if (!blocks || Array.isArray(blocks) || typeof blocks !== 'object') {
    return 'Blocks must be grouped by attacker';
  }
  const used = new Set();
  const normalized = {};
  for (const [key, values] of Object.entries(blocks)) {
    const attackerId = Number(key);
    if (!combat.attackers.includes(attackerId)) return `Object ${attackerId} is not an attacker`;
    if (!Array.isArray(values)) return `Blocks for ${attackerId} must be a list`;
    if (defenderOf(draft, attackerId) !== actor) {
      if (values.length) return `Object ${attackerId} is not attacking ${actor}`;
      continue;
    }
    const allowed = new Set(blockerCandidates(draft, attackerId).map((entry) => entry.id));
    const ids = [...new Set(values.map(Number))];
    for (const id of ids) {
      if (!allowed.has(id)) return `Object ${id} cannot block object ${attackerId}`;
      if (used.has(id)) return `Object ${id} cannot block two attackers`;
      used.add(id);
    }
    // 702.111b restricts a block to two or more creatures; not blocking stays legal.
    if (hasKeyword(draft, findObject(draft, attackerId), 'menace') && ids.length === 1) {
      return `${findObject(draft, attackerId)?.name ?? attackerId} must be blocked by two or more creatures`;
    }
    normalized[attackerId] = ids;
  }
  combat.blocks = { ...combat.blocks, ...normalized };
  for (const ids of Object.values(normalized)) {
    for (const id of ids) findObject(draft, id).status.blocking = true;
  }
  combat.blockersDeclaredBy = [...combat.blockersDeclaredBy, actor];
  draft.game.passed = [];
  log(draft, `${actor} declares ${used.size} blocker${used.size === 1 ? '' : 's'}`);
  // 802.4: "The first defending player declares all their blocks, then the second ..."
  const [nextDefender] = pendingDefenders(draft);
  if (nextDefender) {
    draft.game.priority = nextDefender;
  } else {
    combat.blockersDeclared = true;
  }
  return null;
}

function assignDamage(draft, action, actor) {
  const combat = draft.game.combat;
  if (draft.game.step !== 'assignDamage' || actor !== draft.game.active
    || combat.assigned) return 'Combat damage cannot be assigned now';
  const order = action.order ?? {};
  const assignment = {};
  for (const [key, blockers] of Object.entries(combat.blocks)) {
    const attackerId = Number(key);
    if (!blockers.length) continue;
    const expected = [...blockers].sort((a, b) => a - b);
    const given = [...new Set((order[attackerId] ?? []).map(Number))];
    if (given.length !== expected.length
      || expected.some((id) => !given.includes(id))) {
      return `Object ${attackerId} needs an order for every blocker`;
    }
    assignment[attackerId] = given;
  }
  combat.assignment = assignment;
  combat.assigned = true;
  draft.game.passed = [];
  log(draft, `${actor} assigns combat damage`);
  return null;
}

function takeAction(state, action) {
  const draft = cloneGame(state);
  const actor = draft.game.priority;
  // Mana abilities while a payment question is open (605.3a).
  if (draft.game.pendingChoice?.request.payment && action.type === 'activate') {
    const pending = draft.game.pendingChoice;
    const open = cloneGame(state);
    open.game.pendingChoice = null;
    open.game.priority = pending.chooser;
    const card = cardFor(open, action.objectId);
    const ability = card ? plansFor(card).abilities[action.abilityIndex] : null;
    if (!ability || !isManaAbility(ability)) return { state, error: 'Only mana abilities can be activated now' };
    const result = takeAction(open, action);
    if (result.error) return { state, error: result.error };
    result.state.game.pendingChoice = pending;
    result.state.game.priority = pending.chooser;
    return result;
  }
  // A resolving spell or ability waiting for a player's decision.
  if (draft.game.pendingChoice) {
    const result = takeChoiceAnswer(draft, action);
    return result.error ? { state, error: result.error } : { state: result.state, error: null };
  }
  // A commander's owner decides on the command zone before anyone acts (903.9).
  if (draft.game.commanderChoices?.length) {
    const error = takeCommanderChoice(draft, action);
    return error ? { state, error } : { state: stateBasedActions(draft), error: null };
  }
  // A triggered ability whose controller must choose its targets (603.3d).
  if (draft.game.pendingTriggers?.length) {
    const error = takeTriggerTargets(draft, action);
    return error ? { state, error } : { state: draft, error: null };
  }
  // Tibalt's Trickery's free cast, during its resolution (608.2g).
  if (draft.game.freeCast) {
    const pending = draft.game.freeCast;
    if (action.player !== pending.player) return { state, error: `${pending.player} decides whether to cast it` };
    if (action.type === 'declineFreeCast') {
      log(draft, `${pending.player} doesn't cast ${findObject(draft, pending.objectId)?.name}`);
      finishFreeCast(draft);
      // 704.5e: an uncast copy ceases to exist.
      return { state: stateBasedActions(draft), error: null };
    }
    const id = Number(action.objectId);
    if (action.type !== 'cast' || !action.free
      || !freeCastActions(draft).some((entry) => entry.type === 'cast' && entry.objectId === id)) {
      return { state, error: `Cast one of the offered cards without paying its mana cost, or decline` };
    }
    const open = cloneGame(state);
    open.game.freeCast = null;
    open.game.freeCastGrant = id;
    open.game.priority = pending.player;
    const result = takeAction(open, action);
    if (result.error) return { state, error: result.error };
    delete result.state.game.freeCastGrant;
    // "any number of spells": keep offering the others until done.
    const left = pending.candidates.filter((candidate) => candidate !== id);
    result.state.game.freeCast = { ...pending, candidates: left, objectId: left[0] };
    if (!pending.many || !freeCastActions(result.state).some((entry) => entry.type === 'cast')) {
      finishFreeCast(result.state);
      stateBasedActions(result.state);
    } else {
      result.state.game.priority = pending.player;
    }
    return result;
  }
  if (action.player !== actor) {
    return { state, error: `It is ${actor}'s priority` };
  }
  if (draft.game.step === 'mulligan' && draft.game.setup) {
    const error = takeMulliganAction(draft, action, actor);
    return error ? { state, error } : { state: draft, error: null };
  }
  if (draft.game.pendingWard) {
    const result = takeWardChoice(draft, action, actor);
    return result.error ? { state, error: result.error } : result;
  }
  if (action.type === 'pass') {
    const gate = combatGate(draft);
    if (gate) return { state, error: gate };
    return { state: passPriority(draft), error: null };
  }
  if (draft.game.result) return { state, error: 'The game is over' };

  if (action.type === 'declareAttackers') {
    const error = declareAttackers(draft, action, actor);
    return error ? { state, error } : { state: stateBasedActions(draft), error: null };
  }
  if (action.type === 'declareBlockers') {
    const error = declareBlockers(draft, action, actor);
    return error ? { state, error } : { state: stateBasedActions(draft), error: null };
  }
  if (action.type === 'assignDamage') {
    const error = assignDamage(draft, action, actor);
    return error ? { state, error } : { state: stateBasedActions(draft), error: null };
  }
  if (draft.game.result) return { state, error: 'The game is over' };
  const object = findObject(draft, action.objectId);
  let card = object ? cardFor(draft, object.id) : null;
  if (!object || !card) return { state, error: 'Unknown card' };
  // The state targets are checked against: the one the player saw, turned to
  // the chosen face when a two-faced card is played by its other face.
  let seen = state;
  if (action.face != null && action.face !== (card.faceIndex ?? 0)) {
    if (!card.faces || card.layout === 'transform' || object.zone !== 'hand' || ![0, 1].includes(action.face)) {
      return { state, error: `${object.name} can't be played by that face` };
    }
    setFace(draft, object, action.face);
    card = cardFor(draft, object.id);
    seen = cloneGame(state);
    setFace(seen, findObject(seen, object.id), action.face);
  }
  // 702.37c: cast face down as a 2/2 creature spell with no text.
  if (action.type === 'cast' && action.faceDown) {
    if (!keywordCost(card, 'Morph') || object.zone !== 'hand' || action.free) return { state, error: `${object.name} can't be cast face down` };
    putFaceDown(draft, object, 'morph');
    card = cardFor(draft, object.id);
  }
  // 606: activating a loyalty ability (its cost is paid now; the effect uses the stack).
  if (action.type === 'loyalty') {
    const ability = loyaltyAbilities(draft, object).find((entry) => entry.index === Number(action.abilityIndex));
    const sorcerySpeed = draft.game.active === actor && MAIN_STEPS.has(draft.game.step) && !draft.stack.length;
    if (!ability?.effect || object.zone !== 'battlefield' || object.controller !== actor || !sorcerySpeed
      || draft.game.loyaltyUsed?.[object.id] === draft.game.turn) return { state, error: `${object.name} can't activate that loyalty ability now` };
    if (loyaltyOf(object) + ability.change < 0) return { state, error: `${object.name} doesn't have enough loyalty` };
    object.counters.loyalty = loyaltyOf(object) + ability.change;
    (draft.game.loyaltyUsed ??= {})[object.id] = draft.game.turn;
    draft.stack.push({
      id: `item-${draft.game.nextStackId++}`, name: `${object.name}: ${ability.label}`, controller: actor, kind: 'ability',
      sourceId: object.id, plan: { immediate: [], layers: [] }, targets: {}, cost: ability.label.split(':')[0],
      script: { kind: 'loyaltyEffect', effect: ability.effect },
    });
    draft.game.passed = [];
    draft.game.priority = actor;
    log(draft, `${actor} activates ${object.name}: ${ability.label} (loyalty ${object.counters.loyalty})`);
    return { state: stateBasedActions(draft), error: null };
  }
  // 702.62a: suspending a card is a special action (116.2f) from the hand.
  if (action.type === 'suspend') {
    const suspend = suspendOf(card);
    if (!suspend || object.zone !== 'hand' || object.controller !== actor || !canCastNow(draft, actor, object, card)) {
      return { state, error: `${object.name} can't be suspended now` };
    }
    const left = paymentPlan(suspend.cost, draft.game.pools[actor], null);
    if (!left) return { state, error: `Cannot pay ${suspend.cost.symbols.join('')}` };
    draft.game.pools[actor] = left;
    object.zone = 'exile';
    object.counters = { ...object.counters, time: suspend.count };
    log(draft, `${actor} suspends ${object.name} with ${suspend.count} time counters`);
    return { state: stateBasedActions(draft), error: null };
  }
  // 702.37e / 701.40b: turning a face-down permanent face up is a special action (116.2b).
  if (action.type === 'turnFaceUp') {
    const cost = faceUpCost(draft, object);
    if (object.zone !== 'battlefield' || object.controller !== actor || !cost) return { state, error: `${object.name} can't be turned face up` };
    const left = paymentPlan(cost, draft.game.pools[actor], null);
    if (!left) return { state, error: `Cannot pay ${cost.symbols.join('')}` };
    draft.game.pools[actor] = left;
    turnFaceUp(draft, object);
    log(draft, `${actor} turns ${object.name} face up`);
    return { state: stateBasedActions(draft), error: null };
  }

  if (action.type === 'cycle') {
    const cost = keywordCost(card, 'Cycling');
    if (!cost || object.zone !== 'hand' || object.controller !== actor) return { state, error: `${object.name} can't be cycled now` };
    const left = paymentPlan(cost, draft.game.pools[actor], null);
    if (!left) return { state, error: `Cannot pay ${cost.symbols.join('')}` };
    draft.game.pools[actor] = left;
    object.zone = 'graveyard';
    log(draft, `${actor} cycles ${object.name}`);
    draft.stack.push({
      id: `item-${draft.game.nextStackId++}`,
      name: `${object.name} (cycling)`,
      controller: actor,
      kind: 'ability',
      sourceId: object.id,
      plan: drawACardPlan(),
      targets: {},
      xPaid: null,
      cost: cost.symbols.join(''),
    });
    draft.game.passed = [];
    draft.game.priority = actor;
    return { state: stateBasedActions(draft), error: null };
  }

  if (action.type === 'playLand') {
    const fromExile = object.zone === 'exile' && canPlayFromExile(draft, actor, object);
    if ((object.zone !== 'hand' && !fromExile) || !object.types.includes('land')) {
      return { state, error: `${object.name} is not a land in hand` };
    }
    if (fromExile) {
      const permit = draft.game.playFromExile[object.id];
      delete draft.game.playFromExile[object.id];
      markPlayedFromExile(draft, actor, object, permit);
    }
    if (object.controller !== actor || draft.game.landPlayed[actor]) {
      return { state, error: actor === draft.game.active ? 'A land was already played this turn' : 'Only the active player can play a land' };
    }
    if (!canPlayLandNow(draft, actor)) {
      return { state, error: 'A land can only be played in a main phase with an empty stack' };
    }
    // How it enters (see landEntry): a price the player chose to pay, or tapped.
    const entry = landEntry(card);
    let entersTapped = Boolean(entry?.tapped || entry?.unmodelled);
    if (entry?.unless) entersTapped = !entry.unless(draft, actor, object.id);
    if (entry?.pay != null) {
      if (action.entry === 'pay') {
        if ((draft.life[actor] ?? 0) < entry.pay) return { state, error: `Can't pay ${entry.pay} life` };
        draft.life[actor] -= entry.pay;
        log(draft, `${actor} pays ${entry.pay} life for ${object.name}`);
      } else {
        entersTapped = true;
      }
    }
    if (entry?.reveal) {
      const shown = action.entry === 'reveal' ? revealable(draft, actor, object, entry.reveal) : null;
      if (action.entry === 'reveal' && !shown) return { state, error: `No ${entry.reveal.join(' or ')} card to reveal` };
      if (shown) log(draft, `${actor} reveals ${shown.name} for ${object.name}`);
      else entersTapped = true;
    }
    object.zone = 'battlefield';
    object.status.tapped = false;
    draft.game.landPlayed[actor] = true;
    draft.game.turnEntered[object.id] = draft.game.turn;
    draft.game.passed = [];
    log(draft, `${actor} plays ${object.name}`);
    flushDeferredTriggers(draft);
    recordEvent(draft, { type: 'enters', objectId: object.id, controller: actor });
    if (entersTapped) {
      object.status.tapped = true;
      log(draft, `${object.name} enters tapped`);
    }
    return { state: stateBasedActions(draft), error: null };
  }

  const ability = action.type === 'activate'
    ? plansFor(card).abilities[action.abilityIndex]
    : null;
  if (action.type === 'cast' && action.free && !freeCastAllowed(draft, actor, object, card)) {
    return { state, error: `${object.name} can't be cast without paying its mana cost now` };
  }
  const replicate = !ability && keywordCost(card, 'Replicate') ? Number(action.costs?.replicate ?? 0) : 0;
  if (!Number.isInteger(replicate) || replicate < 0) return { state, error: 'Choose how many times to pay replicate' };
  const overload = action.type === 'cast' && Boolean(action.overload) && Boolean(keywordCost(card, 'Overload')) && !action.free;
  let cost = ability ? ability.cost : castCost(draft, object, card, {
    free: action.type === 'cast' && Boolean(action.free), modes: action.modes ?? null, replicate, overload,
    faceDown: action.type === 'cast' && Boolean(action.faceDown),
  });
  // 702.51a: the creatures tapped for convoke pay part of the total cost.
  const convokeIds = !ability && action.type === 'cast' && !action.free && hasConvoke(card)
    ? [...new Set((action.costs?.convoke ?? []).map(Number))] : [];
  let convoked = [];
  if (convokeIds.length) {
    const allowed = convokeCandidates(draft, actor);
    convoked = convokeIds.map((id) => allowed.find((entry) => entry.id === id));
    if (convoked.some((entry) => !entry)) return { state, error: 'Convoke taps untapped creatures you control' };
    const reduced = convokeReduce(cost, convoked);
    if (reduced.error) return { state, error: reduced.error };
    cost = reduced.cost;
  }
  const plan = ability ? ability.plan : spellPlanFor(card, action);
  if (!ability && spellScript(card)?.kind === 'kaboom') {
    const chosen = Array.isArray(action.kaboomTargets) ? action.kaboomTargets : [];
    const source = targetSource(object, actor);
    const legal = livePlayers(draft).filter((player) => canTargetPlayer(player, source, playerKeywordsInState(draft, player)));
    if (!chosen.length || new Set(chosen).size !== chosen.length || chosen.some((player) => !legal.includes(player))) {
      return { state, error: 'Choose one or more players to target' };
    }
  }
  if (!ability && plansFor(card).modal) {
    const legal = modeChoices(draft, plansFor(card).modal, actor);
    const chosen = JSON.stringify(action.modes ?? null);
    if (!legal.some((modes) => JSON.stringify(modes) === chosen)) return { state, error: 'Choose a legal mode' };
  }
  if (!cost || cost.unsupported.length) return { state, error: 'Unsupported cost' };
  const granted = draft.game.freeCastGrant === object.id && object.zone === 'exile';
  if (action.type === 'cast' && !granted && !castableZone(draft, actor, object)) {
    return { state, error: `${object.name} is not in hand` };
  }
  if (action.type === 'cast' && object.types.includes('land')) {
    return { state, error: 'Lands are played, not cast' };
  }
  if (action.type === 'cast' && plansFor(card).unsupportedSpell) {
    return { state, error: plansFor(card).unsupportedSpell };
  }
  const wordingIssue = multiplayerWordingIssue(draft, plan);
  if (wordingIssue) return { state, error: wordingIssue };
  if (action.type === 'cast' && !granted && !canCastNow(draft, actor, object, card)) {
    return { state, error: `${object.name} cannot be cast at this time` };
  }
  // Greater Gargadon: "Activate only if this card is suspended" works from exile.
  const fromSuspension = action.type === 'activate' && object.zone === 'exile' && object.controller === actor
    && isSuspended(draft, object) && (ability?.restrictions ?? []).some((text) => SUSPENDED_ONLY.test(text.trim()));
  if (action.type === 'activate' && !fromSuspension && (object.zone !== 'battlefield' || object.controller !== actor)) {
    return { state, error: `${object.name} is not on the battlefield` };
  }
  if (action.type === 'activate' && cost.tap) {
    if (object.status.tapped) return { state, error: `${object.name} is already tapped` };
    if (object.types.includes('creature') && summoningSick(draft, object)
      && !hasKeyword(draft, object, 'haste')) {
      return { state, error: `${object.name} has summoning sickness` };
    }
  }
  if (ability) {
    if (ability.extra.unsupported.length) return { state, error: `Cost not modelled: ${ability.extra.unsupported.join('; ')}` };
    const restricted = restrictionProblem(draft, ability, object, actor);
    if (restricted) return { state, error: restricted };
  }
  let xPaid = cost.hasX ? action.xPaid : null;
  const remaining = paymentPlan(cost, draft.game.pools[actor], xPaid, {
    allowRestricted: action.type !== 'cast' || restrictedManaPays(card),
  });
  if (!remaining) return { state, error: `Cannot pay ${String(card.mana_cost || ability?.key || '')}` };
  draft.game.pools[actor] = remaining;
  for (const creature of convoked) {
    findObject(draft, creature.id).status.tapped = true;
    log(draft, `${actor} taps ${creature.name} for convoke`);
  }
  // Non-mana costs: discard, sacrifice, remove counters, pay life (601.2h, 602.2b).
  const extraParts = ability
    ? ability.extra.parts
    : (plansFor(card).additionalCosts ?? [[]])[Number(action.costOption ?? 0)];
  if (!extraParts) return { state, error: 'Unknown way to pay the additional cost' };
  if (action.type === 'cast' && extraParts.some((part) => part.kind === 'discard')
    && (action.costs ? Object.values(action.costs).flat().map(Number).includes(object.id) : false)) {
    return { state, error: `${object.name} can't be discarded to pay for itself` };
  }
  const paid = payExtraCosts(draft, extraParts, actor, ability ? object.id : null, action.costs ?? {});
  if (paid.error) return { state, error: paid.error };
  // "Remove X ... counters": the X of the effect is the number removed.
  if (paid.x != null) xPaid = paid.x;
  if (ability) {
    (draft.game.activatedThisTurn ??= {})[`${object.id}:${ability.index}`] = draft.game.turn;
  }

  const fields = describeActionTargets(seen, action);
  const targets = {};
  for (const field of fields) {
    const value = action.targets?.[field.opId];
    if (value == null || value === '') {
      return { state, error: `Operation ${field.opId} needs a target` };
    }
    if (!field.options.some((option) => String(option.value) === String(value))) {
      return { state, error: `Operation ${field.opId}: invalid target` };
    }
    targets[field.opId] = value;
  }

  let flashback = false;
  if (action.type === 'activate') {
    if (cost.tap) {
      object.status.tapped = true;
      recordEvent(draft, { type: 'tapped', objectId: object.id, controller: actor });
      // 106.12 / 605.1a: tapping a land for mana is what "taps a land for mana" sees.
      if (isManaAbility(ability) && object.types.includes('land')) {
        recordEvent(draft, { type: 'tapForMana', objectId: object.id, controller: actor });
      }
    }
    log(draft, `${actor} activates ${ability.label}`);
  } else if (object.zone === 'command') {
    const tax = commanderTax(draft, object);
    draft.game.commanderCasts[object.id] = (draft.game.commanderCasts[object.id] ?? 0) + 1;
    object.zone = 'stack';
    log(draft, `${actor} casts ${object.name} from the command zone${tax ? ` paying {${tax}} commander tax` : ''}`);
  } else {
    if (object.zone === 'graveyard') {
      flashback = true;
      log(draft, `${actor} casts ${object.name} with flashback`);
    } else {
      const permit = object.zone === 'exile' ? draft.game.playFromExile?.[object.id] : null;
      if (object.zone === 'exile' && draft.game.playFromExile) delete draft.game.playFromExile[object.id];
      if (object.zone === 'exile') markPlayedFromExile(draft, actor, object, permit);
      log(draft, `${actor} casts ${object.name}${object.zone === 'exile' ? ' from exile' : ''}`);
    }
    object.zone = 'stack';
  }
  const item = {
    id: `item-${draft.game.nextStackId++}`,
    name: card.name,
    controller: actor,
    kind: action.type === 'cast' ? 'spell' : 'ability',
    sourceId: object.id,
    plan,
    targets,
    xPaid,
    cost: String(card.mana_cost || ability?.key || ''),
    equip: ability?.equip ?? null,
    flashback,
    script: ability ? abilityScript(ability) : spellScript(card),
    kaboom: action.kaboomTargets ?? null,
    overload: overload || undefined,
    // Cast from suspension (702.62a): the permanent will have haste.
    suspendHaste: (granted && draft.game.suspendCasts?.[object.id]) || undefined,
  };
  if (draft.game.suspendCasts) delete draft.game.suspendCasts[object.id];
  draft.game.passed = [];
  draft.game.priority = actor;
  if (action.type === 'activate' && isManaAbility(ability)) {
    const resolved = resolveItem(draft, item);
    // 605.3b: mana abilities don't use the stack, so they can't wait for a choice.
    if (resolved.game.pendingChoice) return { state, error: `${ability.label} needs a choice that mana abilities can't wait for` };
    // 605.3b: no stack, so the player who activated it keeps priority.
    resolved.game.priority = actor;
    // "This mana can't be spent to cast a nonartifact spell": the mana it just added is restricted.
    if ((ability.restrictions ?? []).some((text) => RESTRICTED_WORDING.test(text.trim()))) {
      const before = [...(draft.game.pools[actor] ?? [])];
      const after = resolved.game.pools[actor] ?? [];
      const added = [...after];
      for (const symbol of before) {
        const at = added.indexOf(symbol);
        if (at >= 0) added.splice(at, 1);
      }
      const kept = [...after];
      for (const symbol of added) {
        const at = kept.lastIndexOf(symbol);
        if (at >= 0 && /^\{[WUBRGC]\}$/.test(symbol)) kept.splice(at, 1, symbol.replace('}', ':artifact}'));
      }
      resolved.game.pools[actor] = kept;
    }
    const choice = manaChoice(draft, ability, actor);
    if (choice) {
      const { colors } = choice;
      if (!colors.includes(action.manaColor)) {
        return { state, error: colors.length ? `Choose a color: ${colors.join(', ')}` : 'No color to add (903.4f)' };
      }
      // The pool received the ability's words ("{R} or {G}"): the chosen mana replaces them.
      const pool = resolved.game.pools[actor];
      const index = pool.findIndex((entry) => !/^\{[WUBRGC](?::\w+)?\}$/.test(entry));
      if (index >= 0) pool.splice(index, 1, ...Array(choice.count).fill(`{${action.manaColor}}`));
    }
    return { state: stateBasedActions(resolved), error: null };
  }
  draft.stack.push(item);
  if (action.type === 'cast') {
    recordEvent(draft, {
      // Card types from the type line: object.types holds permanent types only.
      type: 'cast', objectId: object.id, controller: actor, types: cardTypesOf(draft, object), active: draft.game.active,
    });
    // Spells cast this turn, for "the total mana value of other spells you've cast this turn".
    (draft.game.spellsCast ??= []).push({ player: actor, objectId: object.id, mv: card.cmc ?? 0, turn: draft.game.turn });
    // 702.85a/c: each instance of cascade triggers when the spell is cast.
    for (let index = 0; index < cascadeCount(card); index += 1) {
      draft.stack.push({
        id: `item-${draft.game.nextStackId++}`,
        name: `${object.name} (cascade)`,
        controller: actor,
        kind: 'trigger',
        sourceId: object.id,
        plan: { immediate: [], layers: [] },
        targets: {},
        cost: '',
        script: { kind: 'cascade', mv: card.cmc ?? 0 },
      });
      log(draft, `${object.name}'s cascade triggers`);
    }
    fireDelayedCopies(draft, actor, item, cardTypesOf(draft, object));
    flushDeferredTriggers(draft);
    // 702.56a: "When you cast this spell, if a replicate cost was paid for it,
    // copy it for each time its replicate cost was paid. If the spell has any
    // targets, you may choose new targets for any of the copies."
    if (replicate > 0) {
      draft.stack.push({
        id: `item-${draft.game.nextStackId++}`,
        name: `${object.name} (replicate ×${replicate})`,
        controller: actor,
        kind: 'trigger',
        sourceId: object.id,
        plan: { immediate: [], layers: [] },
        targets: {},
        cost: '',
        script: { kind: 'replicate', entryId: item.id, count: replicate },
      });
      log(draft, `${object.name}'s replicate triggers (${replicate} cop${replicate === 1 ? 'y' : 'ies'})`);
    }
  }
  enqueueWardTriggers(draft, item, actor);
  return { state: stateBasedActions(draft), error: null };
}

export function applyAction(state, action) {
  if (!action || typeof action !== 'object') return { state, error: 'Invalid action' };
  if (state.game.result) return { state, error: 'The game is over' };
  try {
    const result = takeAction(state, action);
    if (result.error) return result;
    // 603.3: triggered abilities wait until a player would receive priority.
    return { state: processTriggers(result.state), error: null };
  } catch (error) {
    return { state, error: String(error.message ?? error) };
  }
}

export function serializeGame(state) {
  const plain = JSON.parse(JSON.stringify(state, (_key, value) => (
    value instanceof Set ? [...value] : value
  )));
  for (const object of plain.objects ?? []) {
    const effective = gamePT(state, findObject(state, object.id));
    object.effectivePower = effective.power;
    object.effectiveToughness = effective.toughness;
  }
  // A resolution waiting for an answer shows what its earlier instructions did (608.2c).
  const preview = state.game.pendingChoice?.preview;
  if (preview) {
    for (const object of plain.objects ?? []) {
      const zone = preview.zones?.[object.id];
      if (zone) {
        object.previewFrom = object.zone;
        object.zone = zone;
      }
    }
    Object.assign(plain.life, preview.life ?? {});
  }
  plain.stack = (plain.stack ?? []).map((item) => ({
    id: item.id,
    name: item.name,
    controller: item.controller,
    kind: item.kind,
    sourceId: item.sourceId,
    cost: item.cost,
    xPaid: item.xPaid ?? null,
    targets: item.targets ?? {},
    operationCount: planOperations(item.plan).length,
  }));
  plain.legalActions = legalActions(state);
  return plain;
}

// ---------------------------------------------------------------- computer player
// Read-only views for game/ai.js; the AI only ever chooses among legalActions.

/** Power and toughness as the game uses them (counters, effects, Equipment). */
export function aiPowerToughness(state, objectId) {
  const object = findObject(state, objectId);
  return object ? gamePT(state, object) : { power: null, toughness: null };
}

/** Whether an object has a keyword right now (printed, granted or from Equipment). */
export function aiHasKeyword(state, objectId, keyword) {
  const object = findObject(state, objectId);
  return Boolean(object) && hasKeyword(state, object, keyword);
}

// ---------------------------------------------------------------- debug
/** Catalog names matching `query` (case-insensitive substring), exact match first. */
export function debugCardNames(catalog, query, limit = 20) {
  const wanted = String(query ?? '').trim().toLowerCase();
  if (wanted.length < 2) return [];
  const exact = [];
  const starts = [];
  const contains = [];
  for (const name of catalog.keys()) {
    const lower = name.toLowerCase();
    if (lower === wanted) exact.push(name);
    else if (lower.startsWith(wanted)) starts.push(name);
    else if (contains.length < limit && lower.includes(wanted)) contains.push(name);
  }
  return [...exact, ...starts.sort(), ...contains].slice(0, limit);
}

/**
 * Debug only: put a new copy of a catalog card into `player`'s hand. The object
 * and its card data are built exactly as createGame builds a deck card (faces,
 * keywords, combat wording), then given a fresh id. Returns { state, error }.
 */
export function debugAddToHand(state, catalog, player, name) {
  if (!playersOf(state).includes(player)) return { state, error: `Unknown player: ${player}` };
  const exact = catalog.get(String(name ?? '').trim())
    ?? [...catalog.values()].find((card) => card.name.toLowerCase() === String(name ?? '').trim().toLowerCase());
  if (!exact) {
    const close = debugCardNames(catalog, name, 5);
    return { state, error: `Unknown card: ${name}${close.length ? ` (did you mean ${close.join(', ')}?)` : ''}` };
  }
  const players = playersOf(state);
  const built = createGame({ catalog, players, decks: Object.fromEntries(players.map((seat) => [seat, seat === player ? [{ name: exact.name, count: 1 }] : []])) });
  const template = built.objects.find((object) => object.controller === player);
  const next = cloneGame(state);
  const id = Math.max(0, ...next.objects.map((object) => object.id)) + 1;
  next.objects.push({ ...structuredClone(template), id, zone: 'hand', controller: player });
  next.game.owners[id] = player;
  next.game.cards[id] = structuredClone(built.game.cards[template.id]);
  log(next, `[debug] ${exact.name} is put into ${player}'s hand`);
  return { state: next, error: null };
}

// Internal hooks for measurement scripts; not part of the game API.
export const __plansFor = (card) => plansFor(card);
export const __draft = (state) => resolutionDraft(state);
