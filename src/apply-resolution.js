// Engine step 4: minimal, read-only application of a resolution plan.
//
// This module applies the operations produced by resolution.js to a small
// game state. It is deliberately narrow: it does not implement priority, the
// stack, state-based actions, combat or the full layer rules. Operations that
// are not implemented are recorded as `unsupported` instead of being guessed.
//
// The input state is cloned. The returned state and trace are new objects.

import {
  canTargetObject, canTargetPlayer, playerKeywordsInState, targetSource,
} from './target-legality.js';

// Deck-out attempts are engine bookkeeping, not state data. A WeakMap keeps
// them out of /api/card payloads and out of serialized game snapshots.
const deckOutAttempts = new WeakMap();

const TYPE_WORDS = [
  'creature', 'artifact', 'enchantment', 'land', 'planeswalker',
  'instant', 'sorcery', 'battle', 'tribal', 'legendary', 'basic', 'snow',
];

const COLOR_NAMES = new Set([
  'white', 'blue', 'black', 'red', 'green', 'colorless',
]);

const COUNT_WORDS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function parseCount(text, fallback = 1) {
  const lower = String(text ?? '').toLowerCase();
  const digit = lower.match(/\b(\d+)\b/);
  if (digit) return Number(digit[1]);
  for (const [word, value] of Object.entries(COUNT_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(lower)) return value;
  }
  return fallback;
}

const SUBTYPE_SINGULAR = {
  elves: 'elf', dwarves: 'dwarf', allies: 'ally', slivers: 'sliver', zombies: 'zombie',
  vampires: 'vampire', spirits: 'spirit', soldiers: 'soldier',
  clerics: 'cleric', shrines: 'shrine', gates: 'gate', rats: 'rat',
  wolves: 'wolf', mice: 'mouse', dinosaurs: 'dinosaur',
};

function countWhere(state, predicate) {
  return state.objects.filter(predicate).length;
}

// Only phrases whose meaning is unambiguous are counted. Anything else
// returns null so the operation stays `unsupported` instead of being guessed.
function countPhrase(state, value, object = null) {
  let phrase = String(value ?? '').toLowerCase()
    .replace(/_/g, ' ')
    .replace(/[."]+$/, '')
    .trim();
  if (/^the number of\s+/.test(phrase)) phrase = phrase.replace(/^the number of\s+/, '').trim();

  if (/^opponents you have$/.test(phrase)) {
    return Object.keys(state.life ?? {}).filter((key) => key !== 'you').length;
  }
  if (/^cards? in (?:your|the) hand$/.test(phrase)) {
    return countWhere(state, (item) => item.zone === 'hand' && item.controller === 'you');
  }
  if (/^cards in their hand$/.test(phrase)) {
    return countWhere(state, (item) => item.zone === 'hand' && item.controller !== 'you');
  }
  if (/^cards in that player's hand$/.test(phrase)) {
    if (!state.lastPlayer) return null;
    return countWhere(state, (item) => item.zone === 'hand' && item.controller === state.lastPlayer);
  }
  const graveyard = phrase.match(/^(instant and sorcery|creature|land|artifact|permanent) cards in (your|their|all(?: the)?) graveyards?$/);
  if (graveyard) {
    const [, kind, owner] = graveyard;
    return countWhere(state, (item) => {
      if (item.zone !== 'graveyard') return false;
      if (owner === 'your' && item.controller !== 'you') return false;
      if (owner === 'their' && item.controller === 'you') return false;
      if (kind === 'permanent') return true;
      if (kind === 'instant and sorcery') return ['instant', 'sorcery'].some((type) => item.types?.includes(type));
      return Boolean(item.types?.includes(kind));
    });
  }
  if (/^attacking creatures?$/.test(phrase)) {
    return countWhere(state, (item) => item.status?.attacking);
  }
  if (/^differently named lands you control$/.test(phrase)) {
    return new Set(state.objects
      .filter((item) => item.zone === 'battlefield' && item.controller === 'you'
        && item.types?.includes('land'))
      .map((item) => item.name)).size;
  }
  if (/^basic land types among lands you control$/.test(phrase)) {
    const basics = ['plains', 'island', 'swamp', 'mountain', 'forest'];
    return basics.filter((basic) => state.objects.some((item) => item.zone === 'battlefield'
      && item.controller === 'you' && item.types?.includes('land')
      && (item.types?.includes(basic) || item.name?.toLowerCase().includes(basic)))).length;
  }
  const counters = phrase.match(/^([a-z][a-z -]+?) counters on it$/);
  if (counters && object) {
    const key = counters[1].replace(/^1\/1$/, '+1/+1');
    return Number.isFinite(object.counters?.[key]) ? object.counters[key] : null;
  }
  if (/^artifacts your opponents control$/.test(phrase)) {
    return countWhere(state, (item) => item.zone === 'battlefield' && item.controller !== 'you'
      && (item.types?.includes('artifact') || item.subtypes?.includes('artifact')));
  }
  if (/^lands defending player controls$/.test(phrase)) {
    return countWhere(state, (item) => item.zone === 'battlefield'
      && item.controller !== 'you' && item.types?.includes('land'));
  }
  if (/^colors among permanents you control$/.test(phrase)) {
    return new Set(state.objects
      .filter((item) => item.zone === 'battlefield' && item.controller === 'you')
      .flatMap((item) => item.colors ?? [])).size;
  }
  // Compound phrases need rules this engine does not model yet.
  if (/among|died|drawn|revealed|looked at|mutated|times|types of|colors of|vowels/.test(phrase)) return null;

  const shape = phrase.match(/^([a-z][a-z ]*?) (you control|on the battlefield|you have|in your graveyard)$/);
  if (!shape) return null;
  const [, subject, place] = shape;
  const words = subject.trim().split(' ');
  if (words.length > 2) return null;
  if (words.length === 2 && !['creature', 'land', 'artifact', 'instant', 'sorcery', 'nonland'].includes(words[0])) return null;
  const last = words[words.length - 1];
  const singular = SUBTYPE_SINGULAR[last] ?? last.replace(/s$/, '');
  const typed = ['creature', 'land', 'artifact', 'enchantment', 'planeswalker',
    'permanent', 'card', 'instant', 'sorcery'];
  return countWhere(state, (item) => {
    if (place === 'you control' && item.controller !== 'you') return false;
    if (place === 'you have' && item.controller !== 'you') return false;
    if (place === 'on the battlefield' && item.zone !== 'battlefield') return false;
    if (place === 'in your graveyard'
      && (item.zone !== 'graveyard' || item.controller !== 'you')) return false;
    if (typed.includes(singular)) {
      if (singular === 'card') return true;
      return singular === 'permanent'
        ? item.types?.some((type) => type !== 'instant' && type !== 'sorcery')
        : Boolean(item.types?.includes(singular));
    }
    return item.types?.includes(singular) || item.name?.toLowerCase().includes(singular);
  });
}

function slugify(text) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function matchesName(object, slug) {
  const name = slugify(object?.name);
  return Boolean(name && (name === slug || name.split('_')[0] === slug));
}

/**
 * Resolve `[POWER:...]` without guessing between objects that share a name.
 * The object the effect is currently acting on wins, then an unambiguous
 * reference, then a single object with that name. Otherwise return null.
 */
function resolveNamedPower(state, marker, object = null) {
  const key = String(marker ?? '').replace(/_/g, ' ');
  if (/^(?:the )?sacrificed creature$/.test(key)) {
    return effectivePT(state, state.lastSacrificed).power;
  }
  if (/^(?:that creature|this creature|it)$/.test(key)) {
    const ids = state.lastChosen.length ? state.lastChosen
      : (state.lastActor != null ? [state.lastActor] : []);
    if (ids.length !== 1) return null;
    return effectivePT(state, findById(state, ids[0])).power;
  }
  const slug = String(marker ?? '');
  if (matchesName(object, slug)) return effectivePT(state, object).power;
  const ids = state.lastChosen.length ? state.lastChosen
    : (state.lastActor != null ? [state.lastActor] : []);
  const referenced = ids.map((id) => findById(state, id))
    .filter((item) => matchesName(item, slug) && Number.isFinite(effectivePT(state, item).power));
  if (referenced.length === 1) return effectivePT(state, referenced[0]).power;
  const named = state.objects.filter(
    (item) => matchesName(item, slug) && Number.isFinite(effectivePT(state, item).power),
  );
  return named.length === 1 ? effectivePT(state, named[0]).power : null;
}

/** Resolve an amount from a parameter, a COUNT marker or a known state value. */
function resolveAmount(value, state, params = {}, object = null) {
  if (Number.isFinite(value)) return value;
  let text = String(value ?? '').trim();
  if (!text) return null;
  if (/^[+-]?\d+$/.test(text)) return Number(text);
  if (/^x$/i.test(text)) {
    const defined = String(params.xDefinition ?? params.xDefinitionRaw ?? '');
    if (!defined) return Number.isFinite(state.xPaid) ? state.xPaid : null;
    text = defined;
  }
  const marker = text.match(/^\[COUNT:([^\]]+)\]$/);
  if (marker) return countPhrase(state, marker[1], object);
  if (text === '[POWER]') return effectivePT(state, object).power;
  const namedPower = text.match(/^\[POWER:([^\]]+)\]$/);
  if (namedPower) return resolveNamedPower(state, namedPower[1], object);
  const greatestPower = text.match(/^\[MAX_POWER:([^\]]+)\]$/);
  if (greatestPower) {
    // Only wordings whose group can be described with candidateIds are safe.
    if (!/^(?:creatures_you_control|creatures_on_the_battlefield)$/.test(greatestPower[1])) return null;
    const ids = candidateIds(state, greatestPower[1].replace(/_/g, ' '));
    const powers = ids.map((id) => effectivePT(state, findById(state, id)).power).filter(Number.isFinite);
    return powers.length ? Math.max(...powers) : null;
  }
  if (text === '[LIFE_GAINED]') {
    return Number.isFinite(state.lifeGained) ? state.lifeGained : null;
  }
  if (text === '[LIFE_TOTAL]') return Number.isFinite(state.life?.you) ? state.life.you : null;
  // Mana value is not part of the minimal state; only an explicitly supplied
  // value can resolve it. Never borrow the target creature's mana value.
  if (text === '[MANA_VALUE]') {
    return Number.isFinite(params.manaValue) ? params.manaValue
      : (Number.isFinite(state.manaValue) ? state.manaValue : null);
  }

  let plain = text.replace(/^(?:damage )?equal to\s+/i, '').replace(/[."]+$/, '').trim();
  // Referenced mana values resolve only from an explicitly supplied value.
  // Collections, totals and conditional wordings are deliberately not matched.
  if (/^(?:its|that (?:card|spell|permanent|artifact|creature)'s|the (?:revealed card|exiled card|sacrificed permanent|sacrificed artifact|sacrificed creature)'s) mana value$/i.test(plain)) {
    return Number.isFinite(state.manaValue) ? state.manaValue : null;
  }
  if (/^(?:a|an|one)$/i.test(plain)) return 1;
  const last = Number.isFinite(state.lastAmount) ? state.lastAmount : null;
  if (/^that much(?: damage)?$/i.test(plain)) return last;
  if (/^(?:twice|double) that(?: much| damage)?$/i.test(plain)) return last == null ? null : last * 2;
  const plusLast = plain.match(/^that much(?: damage)? plus (\d+)$/i);
  if (plusLast) return last == null ? null : last + Number(plusLast[1]);
  if (/^the (life lost this way|damage dealt this way|damage prevented this way)$/i.test(plain)) return last;
  if (/^half (?:their|his|her|your) life(?:, rounded up)?$/i.test(plain)) {
    const key = params.lifePlayer ?? state.lastPlayer ?? 'opponent';
    return Math.ceil((state.life?.[key] ?? 0) / 2);
  }
  const plus = plain.match(/^(\d+) plus (?:the number of )?(.+)$/i);
  if (plus) {
    const rest = countPhrase(state, plus[2], object);
    return rest == null ? null : Number(plus[1]) + rest;
  }
  const multiplier = plain.match(/^(?:twice|double) (?:its|this creature's|that creature's|his|her) (power|toughness)$/i);
  if (multiplier) {
    const key = multiplier[1].toLowerCase();
    return effectivePT(state, object)[key] * 2;
  }
  const twiceCount = plain.match(/^(?:twice|double) (?:the number of )?(.+)$/i);
  if (twiceCount) {
    const base = countPhrase(state, twiceCount[1], object);
    return base == null ? null : base * 2;
  }
  const self = plain.match(/^(?:its|this creature's|that creature's|his|her|their) (power|toughness)$/i);
  if (self) return effectivePT(state, object)[self[1].toLowerCase()];
  const sacrificed = plain.match(/^the sacrificed creature's (power|toughness)$/i);
  if (sacrificed) {
    return effectivePT(state, state.lastSacrificed)[sacrificed[1].toLowerCase()];
  }
  const named = plain.match(/^(.+?)'s (power|toughness)$/i);
  if (named) {
    const target = state.objects.find((candidate) => candidate.name?.toLowerCase() === named[1].toLowerCase());
    return target ? effectivePT(state, target)[named[2].toLowerCase()] : null;
  }
  return countPhrase(state, plain, object);
}

const ZONE_WORDS = [
  ['graveyard', 'graveyard'], ['exile', 'exile'], ['hand', 'hand'],
  ['library', 'library'], ['stack', 'stack'],
  ['battlefield', 'battlefield'], ['creature', 'battlefield'],
  ['permanent', 'battlefield'], ['land', 'battlefield'],
];

const DESCRIPTION_TYPES = [
  'artifact', 'creature', 'land', 'enchantment', 'planeswalker',
  'instant', 'sorcery', 'equipment', 'aura',
];

const DESCRIPTION_WORDS = new Set([
  'A', 'An', 'All', 'Any', 'Another', 'Each', 'It', 'One', 'Other',
  'That', 'The', 'This', 'Target', 'Up', 'You', 'Your',
  'Artifact', 'Aura', 'Creature', 'Enchantment', 'Equipment', 'Instant',
  'Land', 'Permanent', 'Planeswalker', 'Sorcery',
]);

// Rules 115.4 and 120.1a: "any target" / "another target" on a damage effect
// means a creature, player, planeswalker or battle. Lands are not damage targets.
const DAMAGE_TARGET_TYPES = new Set(['creature', 'planeswalker', 'battle']);
const ANY_TARGET_WORDING = /\b(?:any|another) target\b/i;

function legalDamageObject(object) {
  return Boolean(object) && (object.types ?? []).some((type) => DAMAGE_TARGET_TYPES.has(type));
}

function hasOpenDamageWording(text) {
  return ANY_TARGET_WORDING.test(String(text ?? ''));
}

/** Player-target candidates under the source's controller and current state. */
function legalPlayerKeys(state, keys, source = null) {
  return keys.filter((key) => canTargetPlayer(
    key, source, playerKeywordsInState(state, key),
  ));
}

/** Explicit damage refs are checked against the same rules filter as candidates. */
export function legalDamageTargetIds(state, ids, text, source = null) {
  if (!hasOpenDamageWording(text)) return ids;
  return ids.filter((id) => {
    const object = findById(state, id);
    return legalDamageObject(object) && canTargetObject(object, source);
  });
}

const CHOICE_TYPES = new Set([
  'CHOOSE_TARGET', 'CHOOSE_GENERIC', 'CHOOSE_MODE', 'CHOOSE_COUNT',
  'OPTIONAL_PAY_COST', 'PAY_MANA', 'ROLL_DIE', 'REVEAL_CARD',
  'REVEAL_OPENING_HAND', 'DRAFT',
]);

// A recorded flip is an outcome, not a decision: it must not set choiceMade.
// Revealing until a condition is met is likewise not a player choice, and
// being tempted by the Ring is an event rather than an optional decision.
// Static permissions state what is allowed; they are not decisions either.
const NON_CHOICE_TYPES = new Set([
  'FLIP_COIN', 'REVEAL_UNTIL', 'RING_TEMPTS',
  'ANY_PLAYER_ACTIVATE', 'CHOOSE_SAME_MODE', 'ALTERNATE_COST', 'EQUIP',
  'VENTURE', 'EXPLORE', 'CLASH', 'EXERT', 'WIN_GAME', 'LOSE_GAME', 'MANIFEST',
  'EXTRA_COMBAT_PHASE', 'ASSIGN_DAMAGE', 'ASSIGN_AS_UNBLOCKED',
  'CHOOSE_OPTION', 'REPEAT_PROCESS',
  'OPEN_ATTRACTION', 'TAKE_INITIATIVE', 'CHANGE_TARGET', 'CHOOSE_BOTH',
  'BEGIN_GAME_ON_BATTLEFIELD', 'SKIP_DRAW', 'SKIP_TURN', 'TURN_FACE_UP',
  'DRAFT_FACE_UP', 'CLAIM_PRIZE', 'TIME_TRAVEL', 'COPY_CARDS', 'DOES_THE_SAME',
  'ROUND_UP', 'REVEAL_CHOICES', 'GUESS_NUMBER', 'NOTE_LIFE', 'REMOVE',
  'DOUBLE_LIFE', 'ROLL_MODIFIER', 'TURN_FACE_DOWN', 'END_PHASE',
  'PUT_INTO_BOOSTER_PACK', 'ENTERS_ATTACHED', 'PASSIVE_PT',
]);

// Reserved for the future cast/announce step. Targets chosen there are bound
// to a stable slot, scoped by cast, so every later handler reads the same ids
// instead of choosing again. Nothing is applied automatically yet.
export const PHASES = ['announce', 'choice', 'layer', 'action'];

export function targetSlot(operationId, kind = 'target', castId = null) {
  return castId ? `${castId}:${operationId}:${kind}` : `${operationId}:${kind}`;
}

export function bindTarget(state, operationId, ids, kind = 'target', castId = null) {
  state.targets ??= {};
  const slot = targetSlot(operationId, kind, castId);
  state.targets[slot] = normalizeIds(ids);
  return state.targets[slot];
}

/** `null` means unbound; an empty array means bound to no legal target. */
export function boundTarget(state, operationId, kind = 'target', castId = null) {
  return state.targets?.[targetSlot(operationId, kind, castId)] ?? null;
}

export function bindPlayer(state, operationId, value, kind = 'target', castId = null) {
  state.playerTargets ??= {};
  const slot = targetSlot(operationId, kind, castId);
  state.playerTargets[slot] = value;
  return value;
}

export function boundPlayer(state, operationId, kind = 'target', castId = null) {
  return state.playerTargets?.[targetSlot(operationId, kind, castId)] ?? null;
}

// Announce phase reserves player targets in the `player` slot; resolution used
// to bind them in `target`. Read both so a declared target is never re-chosen.
function announcedPlayer(state, operation, ctx) {
  return boundPlayer(state, operation.id, 'player', ctx.castId)
    ?? boundPlayer(state, operation.id, 'target', ctx.castId);
}

function planOperations(plan) {
  const operations = [
    ...(plan?.immediate ?? []),
    ...(plan?.layers ?? []).flatMap((layer) => layer.operations ?? []),
  ];
  return operations.filter((operation, index) => operations.findIndex(
    (other) => other.id === operation.id,
  ) === index);
}

function targetTexts(operation) {
  if (operation.type === 'ATTACH') {
    const { what, to } = attachParts(operation);
    const slots = [];
    if (/\btarget\b/i.test(what)) slots.push(['what', what]);
    if (/\btarget\b/i.test(to)) slots.push(['destination', to]);
    return slots;
  }
  const params = operation.params ?? {};
  const explicit = [params.on, params.what, params.where, params.target]
    .find((value) => /\btarget\b/i.test(String(value ?? '')));
  const text = explicit
    ?? (/\btarget\b/i.test(String(operation.actionText ?? '')) ? operation.actionText : null);
  if (!text) return [];
  const clean = String(text).replace(/,\s*where X is .+$/i, '');
  // Mixed "player or planeswalker" targets need a union chooser the engine
  // does not model yet, so only pure player targets are reserved here.
  if (/\btarget player\b/i.test(clean) && !/\bplaneswalker\b/i.test(clean)) {
    return [['player', clean]];
  }
  return [['target', clean]];
}

function ensureCastItem(state, plan, castId) {
  const id = castId ?? state.castId ?? `cast-${state.stack.length + 1}`;
  let item = state.stack.find((entry) => entry.id === id);
  if (!item) {
    item = {
      id,
      name: plan?.name ?? 'spell',
      controller: plan?.controller ?? 'you',
      targets: {},
      operations: planOperations(plan).map((operation) => operation.id),
    };
    state.stack.push(item);
  }
  state.castId = id;
  return item;
}

/**
 * Reserve an announce/cast phase. It fills stable target slots but applies no
 * effect. applyPlan reads those slots, so a UI can choose targets here without
 * changing resolution handlers later. Passing no castId creates one stack item.
 */
export function announceTargets(plan, state, { choose = deterministicChoose, castId = null } = {}) {
  const next = structuredClone(state);
  next.targets ??= {};
  next.stack ??= [];
  const ctx = { choose, castId: castId ?? next.castId ?? null, card: plan.card ?? null };
  const item = ensureCastItem(next, plan, ctx.castId);
  ctx.castId = item.id;
  ctx.source = sourceCharacteristics(next, ctx);
  for (const operation of planOperations(plan)) {
    for (const [kind, text] of targetTexts(operation)) {
      if (kind === 'player') {
        if (boundPlayer(next, operation.id, kind, item.id) !== null) continue;
        const candidates = legalPlayerKeys(next, Object.keys(next.life ?? {}), ctx.source);
        const chosen = ctx.choose({
          kind: 'player', prompt: text, operation, state: next, candidates,
        });
        if (!candidates.includes(chosen)) continue;
        bindPlayer(next, operation.id, chosen, kind, item.id);
        item.targets[targetSlot(operation.id, kind, item.id)] = chosen;
        continue;
      }
      if (boundTarget(next, operation.id, kind, item.id) !== null) continue;
      const chosen = requestObjects(ctx, next, operation, text, {
        slot: kind,
        multiple: /and target|\beach\b/i.test(text),
      });
      bindTarget(next, operation.id, chosen, kind, item.id);
      item.targets[targetSlot(operation.id, kind, item.id)] = [...next.targets[
        targetSlot(operation.id, kind, item.id)
      ]];
    }
  }
  return next;
}

function castCostOperations(plan) {
  return planOperations(plan).filter((operation) => operation.type === 'SACRIFICE'
    && /^kicker\b/i.test(String(operation.raw ?? operation.actionText ?? '')));
}

function payCastCosts(plan, state, ctx) {
  const next = state;
  const trace = [];
  const costOps = castCostOperations(plan);
  next.castCostIds ??= new Set();
  next.flags ??= {};
  for (const operation of costOps) {
    const paid = ctx.choose({
      kind: 'yesNo', prompt: operation.actionText, operation, state: next,
      candidates: [],
    });
    if (!paid) {
      next.castCostIds.add(operation.id);
      trace.push(traceEntry(operation, 'cast', 'skipped', false, 'cost not paid'));
      continue;
    }
    const result = applyImmediateOperation(next, operation, ctx);
    if (result === null) {
      trace.push(traceEntry(operation, 'cast', 'unsupported', false, 'no cost handler'));
      continue;
    }
    next.castCostIds.add(operation.id);
    if (result === false) {
      trace.push(traceEntry(operation, 'cast', 'skipped', false, 'no legal cost object'));
      continue;
    }
    next.flags.kicked = true;
    trace.push(traceEntry(operation, 'cast', 'applied', true, null));
  }
  if (costOps.length && next.flags.kicked !== true) next.flags.kicked = false;
  return { state: next, trace };
}

function guardAllows(operation, state) {
  const text = String(operation.raw ?? operation.actionText ?? '');
  if (/^if (?:this spell )?was kicked\b/i.test(text)
    && state.flags?.kicked === false) return false;
  const flipGuard = text.match(/^if\s+you\s+(win|lose)\s+the\s+flip\b/i);
  if (flipGuard) {
    const entries = state.coinFlips ?? [];
    const last = [...entries].reverse().find((entry) => entry.player === 'you');
    // No attempt means the plan never flipped, so keep the old behavior.
    // A recorded but unknown outcome must not let either branch through.
    if (!last) return true;
    if (last.result == null) return false;
    return (last.result === 'heads') === (flipGuard[1].toLowerCase() === 'win');
  }
  return true;
}

/**
 * Announce a spell, pay its recognized cast costs, then resolve it. Only
 * kicker—Sacrifice costs are paid here; other cost wordings are left for the
 * caller instead of being guessed. applyPlan remains the resolution-only API.
 */
export function castPlan(plan, state, { choose = deterministicChoose, castId = null } = {}) {
  const announced = announceTargets(plan, state, { choose, castId });
  const ctx = { choose, castId: announced.castId };
  const { state: paid, trace: castTrace } = payCastCosts(plan, announced, ctx);
  const result = applyPlan(plan, paid, { choose, castId: paid.castId });
  const trace = [...castTrace, ...result.trace];
  return {
    state: result.state,
    trace,
    summary: {
      applied: trace.filter((entry) => entry.status === 'applied').length,
      skipped: trace.filter((entry) => entry.status === 'skipped').length,
      unsupported: trace.filter((entry) => entry.status === 'unsupported').length,
    },
  };
}

/** A deterministic chooser: first candidate, first two when multiple. */
export function deterministicChoose(request) {
  if (request.kind === 'objects') {
    const ids = request.candidates ?? [];
    if (!ids.length) return null;
    if (Number.isFinite(request.limit)) return ids.slice(0, request.limit);
    return request.multiple ? ids.slice(0, 2) : [ids[0]];
  }
  if (request.kind === 'number') return 1;
  if (request.kind === 'mode') return 0;
  if (request.kind === 'option') return request.candidates?.[0] ?? null;
  if (request.kind === 'options') {
    const limit = Number.isFinite(request.limit) ? request.limit : 1;
    return request.candidates?.slice(0, limit) ?? [];
  }
  if (request.kind === 'player') return request.candidates?.[0] ?? 'opponent';
  if (request.kind === 'yesNo') return true;
  return true;
}

/** Build a normalized state. All objects live in `objects` with a `zone`. */
export function createState({
  objects = [], life, mana, flags, attachments, xPaid = null, manaValue = null,
  copySources = {}, transformResults = {}, playerRefs = {}, characteristicValues = {}, amounts = {},
  damageTargetRefs = {}, counterTargetRefs = {}, tokenOverrides = {}, coinFlipOutcomes = {},
  chooseFromSources = {}, revealSources = {}, revealUntilSources = {}, lookAtSources = {},
  statusTargetRefs = {},
  propertyTargetRefs = {}, counterDistribution = {}, stickerTargetRefs = {}, stickerValues = {},
  conditionResults = {}, restSources = {}, costPayments = {}, counterMoves = {},
  counterRemovals = {}, pileAssignments = {}, evidenceCollections = {},
  enterAttachments = {},
} = {}) {
  return {
    objects: objects.map((object, index) => ({
      id: object.id ?? index + 1,
      name: object.name ?? `object ${index + 1}`,
      originalName: object.originalName ?? object.name ?? `object ${index + 1}`,
      controller: object.controller ?? 'you',
      zone: object.zone ?? 'battlefield',
      types: [...(object.types ?? [])],
      subtypes: [...(object.subtypes ?? [])],
      colors: [...(object.colors ?? [])],
      abilities: [...(object.abilities ?? [])],
      power: object.power ?? null,
      toughness: object.toughness ?? null,
      counters: { ...(object.counters ?? {}) },
      status: { tapped: false, attacking: false, blocking: false, ...(object.status ?? {}) },
      damage: object.damage ?? 0,
      attachedTo: object.attachedTo ?? null,
      isToken: Boolean(object.isToken),
      copyOf: object.copyOf ?? null,
      stickers: [...(object.stickers ?? [])],
    })),
    attachments: Object.fromEntries(Object.entries(attachments ?? {}).map(
      ([host, ids]) => [host, [...ids]],
    )),
    life: life ? { ...life } : { you: 40, opponent: 40 },
    // Mana paid for X is an explicit input. Without it, X stays unresolved.
    xPaid: Number.isFinite(xPaid) ? xPaid : null,
    // Mana value of the referenced card or spell is also an explicit input.
    manaValue: Number.isFinite(manaValue) ? manaValue : null,
    // Copy sources are explicit per operation: a state object id or a
    // descriptor. Without one, a copy stays `unsupported`.
    copySources: { ...(copySources ?? {}) },
    // Transformed faces are explicit per operation and object. Back faces are
    // not in the state, so neither a face nor its characteristics are guessed.
    transformResults: { ...(transformResults ?? {}) },
    // Unbound player references are explicit per operation. Without one, a
    // wording such as "that player" is never silently assigned to "you".
    playerRefs: { ...(playerRefs ?? {}) },
    // Characteristic-defining abilities need an explicit object and value.
    // Without one, a computed P/T is never inferred from the fixture.
    characteristicValues: { ...(characteristicValues ?? {}) },
    // Amounts the card text cannot resolve alone are explicit per operation.
    // An absent or non-finite amount falls through to the parsed wording.
    amounts: { ...(amounts ?? {}) },
    // Damage targets the text cannot resolve alone are explicit per operation:
    // a life key, an object id, or a list of either. An invalid ref stays
    // unsupported instead of being guessed.
    damageTargetRefs: { ...(damageTargetRefs ?? {}) },
    // Counter targets whose wording needs an unmodeled object or parent
    // choice are supplied explicitly as existing object ids.
    counterTargetRefs: { ...(counterTargetRefs ?? {}) },
    // Copy exceptions and counted copies need the resulting characteristics
    // supplied by the caller. Without an override, those wordings stay
    // `unsupported` instead of being approximated from the source.
    tokenOverrides: { ...(tokenOverrides ?? {}) },
    // Repeated, optional or per-player flips cannot be resolved from the text
    // alone. Their outcomes are supplied explicitly per operation, never
    // derived from the fixture or from a stop condition.
    coinFlipOutcomes: { ...(coinFlipOutcomes ?? {}) },
    // "those cards", "them" and similar choices need their candidate list
    // supplied by the caller. Numbers must be existing object ids.
    chooseFromSources: { ...(chooseFromSources ?? {}) },
    // Reveals from zones the state does not model (draft, sideboard, outside
    // the game, at random) need their contents supplied by the caller. Numbers
    // must be existing object ids; strings are labels such as card names.
    revealSources: { ...(revealSources ?? {}) },
    // Reveal-until conditions the engine cannot evaluate (X, chosen kinds,
    // mana values, custom qualifiers) need the revealed sequence supplied by
    // the caller. Numbers must be existing library objects; strings are labels.
    revealUntilSources: { ...(revealUntilSources ?? {}) },
    // Hidden information behind a "look at" is supplied by the caller. Numbers
    // must be existing object ids; strings are labels for unmodeled cards.
    lookAtSources: { ...(lookAtSources ?? {}) },
    // Status targets (phase out, goad) whose wording needs an unmodeled
    // choice or relation are supplied explicitly as existing object ids.
    statusTargetRefs: { ...(statusTargetRefs ?? {}) },
    // Color properties with an unresolvable subject take explicit object ids.
    // The engine validates ids but never guesses which objects were meant.
    propertyTargetRefs: { ...(propertyTargetRefs ?? {}) },
    // A distribution's per-object allocation is supplied by the caller. The
    // engine validates the total and object ids but never splits a count.
    counterDistribution: Object.fromEntries(Object.entries(counterDistribution ?? {})
      .map(([id, allocation]) => [id, { ...(allocation ?? {}) }])),
    // Sticker targets and the chosen name or art are explicit per operation.
    stickerTargetRefs: { ...(stickerTargetRefs ?? {}) },
    stickerValues: { ...(stickerValues ?? {}) },
    // A conditional game ending needs the caller's outcome, never a guess
    // derived from an unmodeled board condition.
    conditionResults: { ...(conditionResults ?? {}) },
    // "The rest" refers to cards chosen elsewhere. The caller supplies the
    // library objects; the engine validates their zone before moving them.
    restSources: { ...(restSources ?? {}) },
    // Optional costs are explicit outcomes. A false payment stays a resolved
    // operation without a CHOICE_MADE mark, so CHOICE_NOT_MADE gates can open.
    costPayments: { ...(costPayments ?? {}) },
    // Counter moves are explicit allocations: a name/count map per operation.
    counterMoves: { ...(counterMoves ?? {}) },
    // Anaphoric "remove them all" needs the counter kind and whether the whole
    // set is removed. Without both, no counters are removed.
    counterRemovals: { ...(counterRemovals ?? {}) },
    // Pile separations are explicit per player: { [id]: { you: [[1], [2]] } }.
    pileAssignments: { ...(pileAssignments ?? {}) },
    // Collect evidence is optional and needs the exiled graveyard cards and
    // their supplied total mana value; a decline is recorded explicitly.
    evidenceCollections: { ...(evidenceCollections ?? {}) },
    // "It enters attached to that creature" has two anaphoric objects. Both
    // the entering Aura/Equipment and its host are supplied by the caller.
    enterAttachments: { ...(enterAttachments ?? {}) },
    // Coin flips are random outcomes, never player choices. They live outside
    // `choiceMade` so they cannot open or close CHOICE_MADE gates.
    coinFlips: [],
    lifeGained: 0,
    mana: mana ? [...mana] : [],
    flags: flags ? { ...flags } : {},
    choices: {},
    targets: {},
    playerTargets: {},
    castCostIds: new Set(),
    stack: [],
    castId: null,
    resolved: new Set(),
    choiceMade: new Set(),
    // Declined optional costs are resolved without a CHOICE_MADE mark.
    noChoiceIds: new Set(Object.entries(costPayments ?? {})
      .filter(([, paid]) => paid === false)
      .map(([id]) => Number(id))),
    // Reveals resolved from an explicit outcome are not decisions: random or
    // anaphoric reveals must not open CHOICE_MADE gates.
    revealOutcomeIds: new Set(),
    // Looking at hidden information is not a decision: permissions and
    // caller-supplied looks must not open CHOICE_MADE gates.
    lookOutcomeIds: new Set(),
    lastChosen: [],
    lastAmount: null,
    lastActor: null,
    lastSacrificed: null,
    lastPlayer: null,
  };
}

function normalizeIds(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map(Number).filter(Number.isFinite);
  if (typeof value === 'object' && 'id' in value) return [Number(value.id)];
  const id = Number(value);
  return Number.isFinite(id) ? [id] : [];
}

function findById(state, id) {
  return state.objects.find((object) => object.id === id) ?? null;
}

/** Characteristics of the spell or ability that is choosing a target. */
function sourceCharacteristics(state, ctx) {
  const castId = ctx?.castId ?? state.castId ?? null;
  const item = (state.stack ?? []).find((entry) => entry.id === castId) ?? null;
  let object = item?.sourceId != null ? findById(state, item.sourceId) : null;
  if (!object && ctx?.card) {
    object = state.objects.find((entry) => (
      entry.name === ctx.card || entry.originalName === ctx.card
    )) ?? null;
  }
  if (!object) return null;
  return targetSource(object, item?.controller ?? object.controller ?? null);
}

/** Resolve an explicitly supplied copy source without inferring one. */
function resolveCopySource(state, reference) {
  if (Number.isFinite(reference)) return findById(state, reference);
  if (typeof reference === 'string' && /^\d+$/.test(reference.trim())) {
    return findById(state, Number(reference.trim()));
  }
  if (reference && typeof reference === 'object') {
    if (Number.isFinite(reference.id)) {
      const existing = findById(state, reference.id);
      if (existing) return existing;
    }
    return createState({ objects: [reference] }).objects[0] ?? null;
  }
  return null;
}

/** Resolve an explicit list of object ids or labels. Numbers must exist in state. */
function resolveExplicitList(state, reference) {
  if (!Array.isArray(reference) || !reference.length) return null;
  const objectIds = new Set((state.objects ?? []).map((object) => object.id));
  const candidates = [];
  for (const entry of reference) {
    if (Number.isFinite(entry)) {
      if (!objectIds.has(entry)) return null;
      candidates.push(entry);
    } else if (typeof entry === 'string' && entry.trim()) {
      candidates.push(entry.trim());
    } else {
      return null;
    }
  }
  return candidates;
}

/** Resolve an explicitly supplied spell source from the stack or a descriptor. */
function resolveSpellSource(state, reference) {
  const stack = state.stack ?? [];
  if (typeof reference === 'string') {
    const item = stack.find((entry) => entry.id === reference);
    if (item) return item;
  }
  if (Number.isFinite(reference)) {
    const item = stack[reference];
    if (item) return item;
  }
  if (reference && typeof reference === 'object' && !Array.isArray(reference)) {
    return {
      id: reference.id ?? `source-${reference.name ?? 'spell'}`,
      name: reference.name ?? 'spell',
      controller: reference.controller ?? 'you',
      targets: { ...(reference.targets ?? {}) },
    };
  }
  return null;
}

// Names are matched as whole words or phrases. A substring test would make
// an object called "A" match "artifact" and an object called "Hex" match
// "hexproof", which invents references the card text never made.
function hasWholeName(text, name) {
  const value = String(name ?? '');
  if (!value) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = `(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`;
  return new RegExp(pattern, 'iu').test(String(text ?? ''));
}

function findNamedObjects(state, text) {
  return state.objects
    .filter((object) => [object.name, object.originalName]
      .filter(Boolean)
      .some((name) => hasWholeName(text, name)
        || (name.includes(',') && hasWholeName(text, name.split(',')[0]))))
    .map((object) => object.id);
}

function candidateIds(state, text, excludeId = null, damage = false, source = null) {
  const lower = String(text ?? '').toLowerCase();
  let objects = state.objects;
  let zoneMatched = false;
  for (const [word, zone] of ZONE_WORDS) {
    if (lower.includes(word)) {
      objects = objects.filter((object) => object.zone === zone);
      zoneMatched = true;
      break;
    }
  }
  if (!zoneMatched && /\btarget\b/.test(lower)) {
    objects = objects.filter((object) => object.zone === 'battlefield');
  }
  if (damage && hasOpenDamageWording(text)) {
    objects = objects.filter(legalDamageObject);
  }
  // A description such as "an artifact or Goblin" is a union of the named
  // types and subtypes, not a request for an object whose name is "A"/"B".
  const wantedTypes = DESCRIPTION_TYPES.filter(
    (type) => new RegExp(`\\b${type}s?\\b`).test(lower),
  );
  const wantedSubtypes = (String(text ?? '').match(/\b[A-Z][a-z]+\b/g) ?? [])
    .filter((word) => !DESCRIPTION_WORDS.has(word))
    .flatMap((word) => {
      const lower = word.toLowerCase();
      const singular = SUBTYPE_SINGULAR[lower]
        ?? (/ss$/.test(lower) ? lower : lower.replace(/s$/, ''));
      return [lower, singular];
    });
  if (wantedTypes.length || wantedSubtypes.length) {
    objects = objects.filter((object) => wantedTypes.some((type) => object.types?.includes(type)
      || object.subtypes?.includes(type))
      || wantedSubtypes.some((subtype) => object.types?.includes(subtype)
        || object.subtypes?.includes(subtype)));
  }
  const bothControllers = lower.includes('you control')
    && (lower.includes("don't control") || lower.includes('opponent'));
  if (lower.includes('you control') && !bothControllers) {
    objects = objects.filter((object) => object.controller === 'you');
  }
  if (!bothControllers && (lower.includes('opponent') || lower.includes("don't control"))) {
    objects = objects.filter((object) => object.controller !== 'you');
  }
  if (lower.includes('another') && excludeId != null) {
    objects = objects.filter((object) => object.id !== excludeId);
  }
  if (source) objects = objects.filter((object) => canTargetObject(object, source));
  let ids = objects.map((object) => object.id);
  if (!ids.length && /\b(it|this)\b/i.test(lower)) {
    // Anaphoric "it" is not narrowed by type words elsewhere in the wording.
    const pronouns = source
      ? state.objects.filter((object) => canTargetObject(object, source))
      : state.objects;
    ids = pronouns
      .filter((object) => object.zone === 'battlefield' && object.id !== excludeId)
      .map((object) => object.id);
  }
  return ids;
}

/** Read-only view of the objects a wording can target in the current state. */
export function candidateObjectIds(state, text, excludeId = null, damage = false, source = null) {
  return candidateIds(state, text, excludeId, damage, source);
}

function requestObjects(ctx, state, operation, text, options = {}) {
  const candidates = candidateIds(
    state, text, options.excludeId, operation.type === 'DAMAGE', ctx.source,
  );
  if (options.slot) {
    const bound = boundTarget(state, operation.id, options.slot, ctx.castId);
    if (bound !== null) return bound.filter((id) => candidates.includes(id));
  }
  const chosen = normalizeIds(ctx.choose({
    kind: 'objects',
    prompt: text,
    operation,
    state,
    candidates,
    multiple: Boolean(options.multiple),
  }));
  if (options.slot && chosen.length) {
    bindTarget(state, operation.id, chosen, options.slot, ctx.castId);
  }
  return chosen;
}

function resolveTargets(state, operation, ctx, textOverride = null) {
  const rawText = textOverride
    ?? operation.params?.on
    ?? operation.params?.what
    ?? operation.params?.where
    ?? operation.actionText;
  // The definition of X describes a value, not the effect's target. Leaving
  // it in would filter targets by "artifacts"/names mentioned only in `where X is`.
  const text = String(rawText ?? '').replace(/,\s*where X is .+$/i, '');
  const bound = boundTarget(state, operation.id, 'target', ctx.castId);
  if (bound !== null) {
    const candidates = candidateIds(
      state, text, null, operation.type === 'DAMAGE', ctx.source,
    );
    return bound.filter((id) => candidates.includes(id));
  }
  let ids = [];
  if (operation.source === 'become-pt' && state.lastChosen.length) {
    ids = state.lastChosen;
  } else {
    const named = findNamedObjects(state, text);
    if (/\b(those creatures|them)\b/i.test(text) && state.lastChosen.length) {
      ids = state.lastChosen;
    } else {
      const parentChoice = operation.dependsOn?.id
        ? state.choices[operation.dependsOn.id]
        : null;
      if (parentChoice && /\b(it|that creature|her|him|and)\b/i.test(text)) {
        ids = [...new Set([...named, ...normalizeIds(parentChoice)])];
      }
      if (!ids.length && named.length) ids = named;
      if (!ids.length) {
        ids = requestObjects(ctx, state, operation, text, {
          slot: 'target',
          multiple: /and target|\beach\b/i.test(text),
        });
      }
    }
  }
  if (ids.length) state.lastActor = ids[0];
  return ids;
}

/**
 * Targets for simple status flags. Collective wording takes every matching
 * object; pronouns only resolve from a recorded choice. References that need
 * an unmodeled relation, a chosen player or an unknown X stay unsupported
 * instead of picking an arbitrary object.
 */
function statusTargets(state, operation, ctx, what) {
  const text = String(what ?? '').trim();
  if (!text) return null;
  const explicit = state.statusTargetRefs?.[operation.id];
  if (explicit != null) {
    // The caller names the objects; relations the state cannot resolve are
    // never guessed from the wording.
    const ids = normalizeIds(explicit).filter((id) => findById(state, id));
    return ids.length ? ids : null;
  }
  if (/\bX\b|where X|this way|suspected|phase in|phased-out|chosen this way|that player|player to your left|enchanted|equipped|monstrous|up to (?:X|that many)|that many|any number|another|they control|their|that type|entered this turn|\bhe\b|\bshe\b|^[IVX]+\b/i.test(text)) {
    return null;
  }
  let ids = [];
  const collectivePlayer = text.match(/^(?:each|all) creatures?\s+(target opponent|target player)\s+controls$/i);
  if (collectivePlayer) {
    const keys = resolvePlayerKeys(state, operation, ctx, collectivePlayer[1]);
    if (keys?.length) {
      ids = state.objects
        .filter((object) => object.zone === 'battlefield'
          && object.types?.includes('creature') && keys.includes(object.controller))
        .map((object) => object.id);
    }
  } else if (/^up to\b/i.test(text)) {
    return null;
  } else {
    const parentChoice = operation.dependsOn?.id
      ? normalizeIds(state.choices[operation.dependsOn.id] ?? []) : [];
    if (/^(?:it|they|them|those (?:permanents|creatures)|these)\b/i.test(text)) {
      ids = state.lastChosen.length ? [...state.lastChosen] : parentChoice;
    } else if (/^(?:he|she|that (?:creature|permanent))\b/i.test(text)) {
      ids = parentChoice;
    } else if (/^this (?:creature|permanent)\b/i.test(text)) {
      ids = ctx.card ? findNamedObjects(state, ctx.card) : [];
    } else {
      const named = findNamedObjects(state, text);
      if (named.length) ids = named;
      else if (/^(?:all|each|every)\b/i.test(text)) ids = candidateIds(state, text);
      else ids = resolveTargets(state, operation, ctx, text);
    }
  }
  return ids.length ? ids : null;
}

// The parser can split an "attach X to Y" line at a "to" inside X, so use
// the complete action text whenever the stored params look truncated.
function attachParts(operation) {
  const params = operation.params ?? {};
  const match = String(operation.actionText ?? '').match(/^(?:you may\s+)?attach\s+(.+?)\s+to\s+(.+)$/i);
  if (match && (/^up$/i.test(String(params.what ?? ''))
    || /\bto\b/i.test(String(params.to ?? '')))) {
    return { what: match[1].trim(), to: match[2].trim() };
  }
  return { what: String(params.what ?? 'it').trim(), to: String(params.to ?? '').trim() };
}

function requestAttachObjects(state, operation, ctx, text, options = {}) {
  let candidates = candidateIds(state, text, options.excludeId);
  if (/\battached\b/i.test(text)) {
    candidates = candidates.filter((id) => findById(state, id)?.attachedTo != null);
  }
  if (options.slot) {
    const bound = boundTarget(state, operation.id, options.slot, ctx.castId);
    if (bound !== null) return bound.filter((id) => candidates.includes(id));
  }
  const chosen = normalizeIds(ctx.choose({
    kind: 'objects', prompt: text, operation, state, candidates,
    multiple: Boolean(options.multiple),
  }));
  if (options.slot && chosen.length) {
    bindTarget(state, operation.id, chosen, options.slot, ctx.castId);
  }
  return chosen;
}

function attachmentReference(state) {
  return state.lastChosen.length ? [...state.lastChosen]
    : (state.lastActor != null ? [state.lastActor] : []);
}

function isAttachment(object) {
  return Boolean(object && ['equipment', 'aura'].some((kind) => object.types?.includes(kind)
    || object.subtypes?.includes(kind)));
}

function resolveAttachWhat(state, operation, ctx, text) {
  const lower = text.toLowerCase().trim();
  const bound = boundTarget(state, operation.id, 'what', ctx.castId);
  if (bound !== null) {
    const candidates = candidateIds(
      state, text, null, operation.type === 'DAMAGE', ctx.source,
    );
    return bound.filter((id) => candidates.includes(id));
  }
  if (/^(it|this (?:equipment|aura)|that (?:equipment|aura)|the (?:equipment|aura))$/.test(lower)) {
    // A prior operation may have left a creature as `lastActor`. The thing
    // being attached is always an Equipment or Aura, so reject other kinds.
    const attachable = attachmentReference(state).filter((id) => isAttachment(findById(state, id)));
    if (attachable.length) return attachable.slice(0, 1);
  }
  if (/^(the chosen (?:creature|permanent)|that creature|this creature)$/.test(lower)
    && state.lastChosen.length) {
    return [...state.lastChosen];
  }
  const named = findNamedObjects(state, text);
  if (named.length) return named.length === 1 ? named : [];
  const lookup = lower === 'it' ? 'it Equipment' : text;
  return requestAttachObjects(state, operation, ctx, lookup, {
    slot: 'what',
    multiple: /^(all|any number|those)\b/i.test(lower),
  });
}

function resolveAttachDestination(state, operation, ctx, text) {
  const parts = String(text ?? '').split(/\s+to\s+/i);
  const destination = parts[parts.length - 1].trim();
  const bound = boundTarget(state, operation.id, 'destination', ctx.castId);
  if (bound !== null) {
    const candidates = candidateIds(state, destination);
    return bound.filter((id) => candidates.includes(id));
  }
  if (/^(it|this creature|that creature|the chosen (?:creature|permanent))$/i.test(destination)) {
    const reference = state.lastChosen.length ? state.lastChosen
      : (state.lastActor != null ? [state.lastActor] : []);
    if (reference.length) return reference.slice(0, 1);
  }
  const named = findNamedObjects(state, destination);
  if (named.length) return named.length === 1 ? named : [];
  return requestAttachObjects(state, operation, ctx, destination, { slot: 'destination' });
}

function applyAttach(state, operation, ctx) {
  const { what, to } = attachParts(operation);
  if (!to) return null;
  const objects = resolveAttachWhat(state, operation, ctx, what);
  const hosts = resolveAttachDestination(state, operation, ctx, to);
  if (!objects.length || !hosts.length) return false;
  state.attachments ??= {};
  for (const id of hosts) {
    state.attachments[id] ??= [];
    for (const objectId of objects) {
      const object = findById(state, objectId);
      if (!object || object.zone !== 'battlefield') return null;
      object.attachedTo = id;
      if (!state.attachments[id].includes(objectId)) state.attachments[id].push(objectId);
    }
  }
  return true;
}

function parseTypes(text) {
  const found = [];
  for (const word of TYPE_WORDS) {
    if (new RegExp(`\\b${word}\\b`, 'i').test(text)) found.push(word);
  }
  for (const match of String(text).matchAll(/\b([A-Z][a-z]+)\b/g)) {
    if (!['Until', 'The', 'Put', 'Its', 'Its'].includes(match[1])) {
      found.push(match[1].toLowerCase());
    }
  }
  return [...new Set(found)];
}

function parsePT(text) {
  const match = String(text).match(/([+-]?\d+)\/([+-]?\d+)/);
  return match ? { power: Number(match[1]), toughness: Number(match[2]) } : null;
}

function addPT(object, power, toughness) {
  if (Number.isFinite(power)) object.power = (object.power ?? 0) + power;
  if (Number.isFinite(toughness)) object.toughness = (object.toughness ?? 0) + toughness;
}

function passiveMatches(state, effect, object) {
  if (effect.objectId != null && effect.objectId !== object.id) return false;
  if (effect.excludeSource && (effect.sourceId === object.id
    || (effect.sourceName && effect.sourceName === object.name))) return false;
  if (effect.scope && !candidateIds(state, effect.scope, effect.sourceId).includes(object.id)) {
    return false;
  }
  return true;
}

/**
 * Current P/T = base stats + counters + passive modifiers. Counters and
 * passive effects are data, never writes to `object.power` / `object.toughness`.
 */
export function effectivePT(state, object) {
  const power = object?.power;
  const toughness = object?.toughness;
  if (!Number.isFinite(power) || !Number.isFinite(toughness)) {
    return { power: power ?? null, toughness: toughness ?? null };
  }
  let resultPower = power;
  let resultToughness = toughness;
  for (const [key, count] of Object.entries(object.counters ?? {})) {
    const counterPT = parsePT(key);
    if (!counterPT || !Number.isFinite(count)) continue;
    resultPower += counterPT.power * count;
    resultToughness += counterPT.toughness * count;
  }
  for (const effect of state?.flags?.passivePT ?? []) {
    if (!passiveMatches(state, effect, object)) continue;
    resultPower += Number.isFinite(effect.power) ? effect.power : 0;
    resultToughness += Number.isFinite(effect.toughness) ? effect.toughness : 0;
  }
  return { power: resultPower, toughness: resultToughness };
}

function moveObjects(state, ids, zone, modifiers = {}) {
  for (const id of ids) {
    const object = findById(state, id);
    if (!object) continue;
    object.zone = zone;
    if (zone === 'battlefield' && modifiers.tapped) object.status.tapped = true;
    if (zone !== 'battlefield') {
      object.status.tapped = false;
      object.status.attacking = false;
      object.status.blocking = false;
    }
  }
}

function takeFromTop(state, zone, count, player = null) {
  return state.objects
    .filter((object) => object.zone === zone
      && (player === null || object.controller === player))
    .slice(0, count)
    .map((object) => object.id);
}

export function recordDeckOutAttempt(state, player) {
  if (!deckOutAttempts.has(state)) deckOutAttempts.set(state, new Set());
  deckOutAttempts.get(state).add(player);
}

/** Consume deck-out attempts recorded during the last applyPlan() call. */
export function takeDeckOutAttempts(state) {
  const players = deckOutAttempts.get(state);
  deckOutAttempts.delete(state);
  return players ? [...players] : [];
}

/** Draw wordings with a numeric count draw one card at a time (rule 121.2). */
function drawCards(state, operation, ctx, count) {
  const wording = String(operation.actionText ?? '');
  const targetPlayer = wording.match(/\btarget (player|opponent)\b/i);
  const who = /\beach player\b/i.test(wording)
    ? 'each player'
    : targetPlayer
      ? `target ${targetPlayer[1].toLowerCase()}`
      : (operation.params?.who ?? 'you');
  const players = resolvePlayerKeys(state, operation, ctx, who);
  if (!players) return false;
  for (const player of players) {
    const ids = takeFromTop(state, 'library', count, player);
    moveObjects(state, ids, 'hand');
    if (Number.isFinite(count) && count > 0 && ids.length < count) {
      recordDeckOutAttempt(state, player);
    }
  }
  return true;
}

/** Peek at a library without moving any card; revealing and looking are read-only. */
function peekFromLibrary(state, player, count, side = 'top') {
  const ids = state.objects
    .filter((object) => object.zone === 'library' && object.controller === player)
    .map((object) => object.id);
  return side === 'bottom' ? ids.slice(-count) : ids.slice(0, count);
}

/**
 * Objects a `reveal ... from your hand/library` can show. Draft, sideboard,
 * outside-the-game and random reveals are not in the state, and unbound
 * references such as "that card" must not silently pick a first match.
 */
function revealCandidates(state, what, keys) {
  const text = String(what ?? '').toLowerCase();
  if (/outside the game|sideboard|booster|planar deck|\bdraft\b|\bat random\b|mana value/.test(text)) {
    return null;
  }
  if (/^(?:that|those|it|them|the card)\b/.test(text)) return null;
  const colors = ['black', 'blue', 'green', 'red', 'white']
    .filter((color) => new RegExp(`\\b${color}\\b`).test(text));
  const nonland = /non-?land/.test(text);
  const noncreature = /non-?creature/.test(text);
  // Subtypes from card data are title-case, while candidateIds matches them
  // lowercased. Normalize a copy so a "Goblin" card is found by "Goblin".
  const lowered = {
    ...state,
    objects: state.objects.map((object) => ({
      ...object,
      subtypes: (object.subtypes ?? []).map((value) => value.toLowerCase()),
    })),
  };
  return candidateIds(lowered, what).filter((id) => {
    const object = findById(state, id);
    if (!object || !keys.includes(object.controller)) return false;
    if (object.zone !== 'hand' && object.zone !== 'library') return false;
    if (colors.length && !colors.some((color) => object.colors?.includes(color)
      || object.colors?.includes(color[0].toUpperCase()))) return false;
    if (nonland && object.types?.includes('land')) return false;
    if (noncreature && object.types?.includes('creature')) return false;
    return true;
  });
}

// Only descriptors whose truth can be read from object types, subtypes and
// colors are accepted. References to another object, a chosen value, mana
// value or an unknown X are deliberately absent.
const REVEAL_UNTIL_DESCRIPTORS = new Set([
  'creature', 'nonland', 'land', 'artifact', 'planeswalker', 'instant',
  'sorcery', 'enchantment', 'battle', 'creature or planeswalker',
  'instant or sorcery', 'nonland permanent', 'historic', 'basic land',
  'non-human creature', 'nonlegendary creature', 'shrine', 'aura',
  'saga', 'equipment', 'elf or elemental', 'white',
]);

function revealUntilSpec(condition) {
  const text = String(condition ?? '').trim().toLowerCase();
  if (/mana value|converted mana cost|\bx\b|chosen|that|those|shares|for each|result|shiny|wild vote|legendary creatures you control|number of/i.test(text)) {
    return null;
  }
  const match = text.match(/^(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(.+?)\s+cards?$/);
  if (!match) return null;
  const count = parseCount(text, NaN);
  const descriptor = match[1].trim();
  if (!Number.isFinite(count) || count < 1 || !REVEAL_UNTIL_DESCRIPTORS.has(descriptor)) {
    return null;
  }
  return { count, descriptor };
}

function matchesRevealUntil(object, descriptor) {
  const hasType = (...types) => types.some((type) => object.types?.includes(type));
  const hasSubtype = (...names) => names.some((name) => object.subtypes
    ?.some((subtype) => subtype.toLowerCase() === name));
  switch (descriptor) {
    case 'creature': return hasType('creature');
    case 'nonland': return !hasType('land');
    case 'land': return hasType('land');
    case 'artifact': return hasType('artifact');
    case 'planeswalker': return hasType('planeswalker');
    case 'instant': return hasType('instant');
    case 'sorcery': return hasType('sorcery');
    case 'enchantment': return hasType('enchantment');
    case 'battle': return hasType('battle');
    case 'creature or planeswalker': return hasType('creature', 'planeswalker');
    case 'instant or sorcery': return hasType('instant', 'sorcery');
    case 'nonland permanent': return !hasType('land', 'instant', 'sorcery')
      && hasType('creature', 'artifact', 'enchantment', 'planeswalker', 'battle');
    case 'historic': return hasType('artifact', 'legendary') || hasSubtype('saga');
    case 'basic land': return hasType('land')
      && hasSubtype('forest', 'island', 'mountain', 'plains', 'swamp');
    case 'non-human creature': return hasType('creature') && !hasSubtype('human');
    case 'nonlegendary creature': return hasType('creature') && !hasType('legendary');
    case 'shrine': return hasSubtype('shrine');
    case 'aura': return hasSubtype('aura');
    case 'saga': return hasSubtype('saga');
    case 'equipment': return hasSubtype('equipment');
    case 'elf or elemental': return hasSubtype('elf', 'elemental');
    case 'white': return object.colors?.includes('white') || object.colors?.includes('W');
    default: return false;
  }
}

function applyCopy(state, operation, ctx) {
  const params = operation.params ?? {};
  const targetIds = findNamedObjects(state, operation.actionText).length
    ? findNamedObjects(state, operation.actionText)
    : requestObjects(ctx, state, operation, operation.actionText, { slot: 'copy-target' });
  if (!targetIds.length) return false;
  const target = findById(state, targetIds[0]);
  if (!target) return false;
  const sourceText = params.copyOf ?? operation.actionText;
  const sourceIds = requestObjects(ctx, state, operation, sourceText, {
    slot: 'copy-source',
    excludeId: target.id,
  });
  const source = findById(state, sourceIds[0]);
  if (!source || source.id === target.id) return false;
  target.originalName = target.originalName ?? target.name;
  if (!/except (?:its|his|her) name is/i.test(operation.actionText)) {
    target.name = source.name;
  }
  target.types = [...source.types];
  target.colors = [...source.colors];
  target.abilities = [...source.abilities];
  target.power = source.power;
  target.toughness = source.toughness;
  state.choices[operation.id] = [source.id];
  return true;
}

function applyTypeChange(state, operation, ctx) {
  const ids = resolveTargets(state, operation, ctx);
  if (!ids.length) return false;
  state.lastChosen = ids;
  for (const id of ids) {
    const object = findById(state, id);
    if (object) object.types = [...new Set([...object.types, ...parseTypes(operation.params?.into ?? '')])];
  }
  return true;
}

/**
 * Doubling changes each named counter by its current count. The caller names
 * the objects: "it", "this enchantment" and "any number of target permanents"
 * are relations the engine does not reconstruct.
 */
function applyDoubleCounters(state, operation, params) {
  const explicit = state.counterTargetRefs?.[operation.id];
  const ids = normalizeIds(explicit).filter((id) => findById(state, id));
  if (!ids.length) return null;
  const raw = String(params.counter ?? '').toLowerCase().trim();
  const eachKind = /^each kind of$/i.test(raw);
  let key = raw === '1/1' ? '+1/+1' : raw.replace(/\s+/g, ' ');
  if (!eachKind) {
    const pt = parsePT(key);
    if (!pt && !/^[a-z][a-z '-]{0,30}$/.test(key)) return null;
  }
  const changes = [];
  for (const id of ids) {
    const object = findById(state, id);
    if (!object) return null;
    const names = eachKind ? Object.keys(object.counters ?? {}) : [key];
    for (const name of names) {
      const before = object.counters?.[name] ?? 0;
      if (!Number.isInteger(before) || before < 0) return null;
      changes.push({ object, name, before, pt: parsePT(name) });
    }
  }
  const record = {};
  for (const { object, name, before, pt } of changes) {
    object.counters[name] = before * 2;
    record[object.id] ??= {};
    record[object.id][name] = object.counters[name];
  }
  (state.flags.counterDoubles ??= []).push({
    id: operation.id, counters: record, text: String(operation.actionText ?? ''),
  });
  return true;
}

function applyCounterChange(state, operation, ctx, params) {
  let counter = String(params.counter ?? params.counters ?? 'counter').toLowerCase().trim();
  if (/^1\/1$/.test(counter)) counter = '+1/+1';
  const pt = parsePT(counter);
  const isPT = /^[+-]?\d+\/[+-]?\d+$/.test(counter) && pt !== null;
  // Named counters are safe for put/remove/enters/escapes.
  const namedAllowed = /^[a-z][a-z '-]{0,30}$/.test(counter);
  if (!isPT && !namedAllowed) return null;
  const explicitRef = state.counterTargetRefs?.[operation.id];
  let ids;
  if (explicitRef != null) {
    ids = normalizeIds(explicitRef).filter((id) => findById(state, id));
    if (!ids.length) return null;
  } else {
    ids = resolveTargets(state, operation, ctx);
    if (!ids.length) return false;
  }
  const key = isPT ? counter : counter.replace(/\s+/g, ' ');
  const removeAll = operation.type === 'REMOVE_COUNTER'
    && /^all$/i.test(String(params.count ?? ''));
  const explicit = explicitAmount(state, operation);
  const changes = ids.map((id) => {
    const object = findById(state, id);
    if (!object) return { object: null, count: null };
    const resolved = removeAll ? Number.POSITIVE_INFINITY
      : (explicit ?? resolveAmount(params.count ?? 1, state, params, object));
    // An unresolved count is never silently treated as one counter.
    return { object, count: resolved };
  });
  if (changes.some((change) => !change.object || change.count == null)) return null;
  for (const { object, count } of changes) {
    const before = object.counters[key] ?? 0;
    const delta = operation.type === 'REMOVE_COUNTER'
      ? -Math.min(count, before)
      : count;
    object.counters[key] = Math.max(0, before + delta);
  }
  return true;
}

/**
 * A distribution is split by the caller, never by the engine: the allocation
 * must name existing objects and add up to the count the text states.
 */
function applyCounterDistribution(state, operation, params) {
  const counter = String(params.counter ?? params.counters ?? 'counter').toLowerCase().trim();
  const pt = parsePT(counter);
  const isPT = /^[+-]?\d+\/[+-]?\d+$/.test(counter) && pt !== null;
  if (!isPT && !/^[a-z][a-z '-]{0,30}$/.test(counter)) return null;
  const allocation = state.counterDistribution?.[operation.id];
  if (!allocation || typeof allocation !== 'object' || Array.isArray(allocation)) return null;
  const entries = Object.entries(allocation);
  if (!entries.length) return null;
  const total = explicitAmount(state, operation)
    ?? resolveAmount(params.count, state, params);
  if (!Number.isFinite(total)) return null;
  const changes = [];
  let allocated = 0;
  for (const [key, value] of entries) {
    const id = Number(key);
    const object = findById(state, id);
    if (!object || !Number.isInteger(value) || value < 0) return null;
    changes.push({ object, value });
    allocated += value;
  }
  if (allocated !== total) return null;
  const name = isPT ? counter : counter.replace(/\s+/g, ' ');
  for (const { object, value } of changes) {
    object.counters[name] = (object.counters[name] ?? 0) + value;
  }
  return true;
}

/**
 * Counter movement needs the source, destination and exact allocation from
 * the caller. "Its counters" usually names a creature that already left the
 * battlefield, so no source or count is inferred from the wording.
 */
function applyCounterMove(state, operation, params) {
  const move = state.counterMoves?.[operation.id];
  if (!move || typeof move !== 'object' || Array.isArray(move)) return null;
  const destination = findById(state, move.to);
  if (!destination || destination.zone !== 'battlefield') return null;
  const allocation = move.counters;
  if (!allocation || typeof allocation !== 'object' || Array.isArray(allocation)) return null;
  const entries = Object.entries(allocation);
  if (!entries.length) return null;
  let source = null;
  if (Number.isFinite(move.from)) source = findById(state, move.from);
  else if (typeof move.from !== 'string' || !move.from.trim()) return null;
  const isAll = /^all$/i.test(String(params.count ?? ''));
  for (const [name, count] of entries) {
    if (!name.trim() || !Number.isInteger(count) || count < 0) return null;
    if (source) {
      const available = source.counters?.[name] ?? 0;
      if (count > available || (isAll && count !== available)) return null;
    }
  }
  if (source) {
    for (const [name, count] of entries) source.counters[name] -= count;
  }
  for (const [name, count] of entries) {
    destination.counters[name] = (destination.counters[name] ?? 0) + count;
  }
  (state.flags.counterMoves ??= []).push({
    id: operation.id, from: move.from, to: destination.id,
    counters: { ...allocation }, text: String(operation.actionText ?? ''),
  });
  return true;
}

function recordBecomeInstruction(state, operation, params) {
  state.flags.becomeInstructions ??= [];
  state.flags.becomeInstructions.push({
    id: operation.id,
    into: String(params.into ?? ''),
    duration: params.duration ? String(params.duration) : null,
    layer: operation.layer ?? null,
    text: String(operation.actionText ?? ''),
  });
  state.noChoiceIds?.add(operation.id);
  return true;
}

function recordPropertyInstruction(state, operation, params) {
  state.flags.propertyInstructions ??= [];
  state.flags.propertyInstructions.push({
    id: operation.id,
    who: String(params.who ?? ''),
    value: String(params.value ?? ''),
    layer: operation.layer ?? null,
    text: String(operation.actionText ?? ''),
  });
  state.noChoiceIds?.add(operation.id);
  return true;
}

function applyBecome(state, operation, ctx) {
  const params = operation.params ?? {};
  const into = String(params.into ?? '');
  // Power/toughness become definitions depend on combat relations and a
  // referenced creature's current P/T. A guarded type change also depends on
  // an unmodeled condition. Record these instead of inferring values.
  if (/^(?:equal to\b|the\s+(?:power|toughness)\b)/i.test(into)
    || /^if\s+/i.test(String(operation.actionText ?? ''))) {
    return recordBecomeInstruction(state, operation, params);
  }
  return /copy/i.test(into)
    ? applyCopy(state, operation, ctx)
    : applyTypeChange(state, operation, ctx);
}

function applyLayerOperation(state, operation, ctx) {
  const params = operation.params ?? {};
  switch (operation.type) {
    case 'COPY_CARDS': {
      // Exiled cards, stack spells and abilities are not copy sources here.
      // Record the instruction without creating copies or choosing targets.
      state.flags.copyInstructions ??= [];
      state.flags.copyInstructions.push({
        id: operation.id,
        what: String(params.what ?? operation.actionText ?? ''),
        who: params.who ? String(params.who) : null,
        scope: params.scope ? String(params.scope) : null,
        kind: 'multiple',
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'COPY_CARD':
    case 'ENTER_AS_COPY':
      return applyCopy(state, operation, ctx);
    case 'BECOME':
      return applyBecome(state, operation, ctx);
    case 'GAIN_CONTROL': {
      const ids = resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      for (const id of ids) {
        const object = findById(state, id);
        if (object) object.controller = 'you';
      }
      return true;
    }
    case 'EXCHANGE_CONTROL': {
      const ids = resolveTargets(state, operation, ctx, operation.actionText);
      if (ids.length < 2) return false;
      const first = findById(state, ids[0]);
      const second = findById(state, ids[1]);
      if (!first || !second) return false;
      [first.controller, second.controller] = [second.controller, first.controller];
      return true;
    }
    case 'HAS_TEXT': {
      const ids = resolveTargets(state, operation, ctx, params.what ?? operation.actionText);
      if (!ids.length || !params.ability) return false;
      for (const id of ids) findById(state, id)?.abilities.push(params.ability);
      return true;
    }
    case 'GAIN_KEYWORD': {
      if (!params.keyword) return null;
      const ids = resolveTargets(state, operation, ctx, operation.actionText);
      if (!ids.length) return false;
      for (const id of ids) {
        const object = findById(state, id);
        if (object && !object.abilities.includes(params.keyword)) {
          object.abilities.push(params.keyword);
        }
      }
      return true;
    }
    case 'TRIGGER_ADDITIONAL':
      state.flags.triggerAdditional = true;
      return true;
    case 'BASE_PT': {
      const ids = resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      const pt = Number.isFinite(params.power) && Number.isFinite(params.toughness)
        ? { power: params.power, toughness: params.toughness }
        : parsePT(params.value ?? operation.actionText);
      if (!pt) return null;
      for (const id of ids) {
        const object = findById(state, id);
        if (object) {
          object.power = pt.power;
          object.toughness = pt.toughness;
        }
      }
      return true;
    }
    case 'PUMP': {
      const ids = resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      const pt = explicitPT(state, operation);
      const convert = (object, raw, key) => {
        if (raw == null || raw === '' || raw === 0 || raw === '0') return 0;
        const supplied = pt?.[key];
        if (Number.isFinite(supplied)) return supplied;
        const text = String(raw);
        const negative = text.startsWith('-');
        const amount = resolveAmount(text.replace(/^[+-]/, ''), state, params, object);
        return amount == null ? null : amount * (negative ? -1 : 1);
      };
      const changes = ids.map((id) => {
        const object = findById(state, id);
        return {
          object,
          power: object ? convert(object, params.power, 'power') : null,
          toughness: object ? convert(object, params.toughness, 'toughness') : null,
        };
      });
      if (changes.some((change) => !change.object
        || change.power == null || change.toughness == null)) return null;
      for (const change of changes) addPT(change.object, change.power, change.toughness);
      return true;
    }
    case 'DISTRIBUTE_COUNTERS': {
      return applyCounterDistribution(state, operation, params);
    }
    case 'MOVE_COUNTERS': {
      return applyCounterMove(state, operation, params);
    }
    case 'PUT_COUNTER':
    case 'REMOVE_COUNTER':
    case 'ENTERS_WITH_COUNTERS':
    case 'ESCAPES_WITH_COUNTERS': {
      return applyCounterChange(state, operation, ctx, params);
    }
    case 'DOUBLE_COUNTERS': {
      return applyDoubleCounters(state, operation, params);
    }
    case 'SWITCH_PT': {
      const ids = resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      for (const id of ids) {
        const object = findById(state, id);
        if (object) [object.power, object.toughness] = [object.toughness, object.power];
      }
      return true;
    }
    case 'PLAY_LAND':
      state.flags.canPlayLand = true;
      return true;
    case 'MAX_HAND_SIZE':
      state.flags.maxHandSize = params.count ?? params.value ?? null;
      return true;
    case 'NO_LOSS':
      state.flags.noLoss = true;
      return true;
    case 'MANA_NOT_LOST':
      state.flags.manaNotLost = true;
      return true;
    case 'PROPERTY':
      if (operation.layer === 8) {
        state.flags.costModifiers ??= [];
        state.flags.costModifiers.push(operation.actionText);
        return true;
      }
      if (operation.layer === 5) {
        const explicit = state.propertyTargetRefs?.[operation.id];
        const ids = explicit != null
          ? normalizeIds(explicit).filter((id) => findById(state, id))
          : resolveTargets(state, operation, ctx);
        const color = String(params.value ?? '').toLowerCase();
        if (!ids.length || !COLOR_NAMES.has(color)) return null;
        for (const id of ids) {
          const object = findById(state, id);
          // Colorless is the absence of color, not a fifth color.
          if (object) object.colors = color === 'colorless' ? [] : [color];
        }
        return true;
      }
      if (operation.layer === 7 && operation.sublayer === '7a') {
        const ids = resolveTargets(state, operation, ctx, params.what ?? params.who ?? operation.actionText);
        const characteristic = String(params.characteristic ?? '').toLowerCase();
        const both = characteristic.includes('power and toughness');
        const explicit = state.characteristicValues?.[operation.id];
        const parsedCharacteristic = both || ['power', 'toughness'].includes(characteristic);
        const text = String(operation.actionText ?? '');
        const who = String(params.who ?? '').toLowerCase().trim();
        const value = String(params.value ?? '').toLowerCase().trim();
        // An alternative-cost definition only states a wording. The
        // referenced mana cost is not modeled, so it is never evaluated.
        if (/\bcost is equal to (?:its|their) mana cost\b/i.test(text)
          && /cost$/i.test(who)) {
          (state.flags.costModifiers ??= []).push(text);
          return true;
        }
        // Split markers put both halves of a P/T definition into `who` and
        // `value`. Only explicit numbers are written; a reference such as
        // devotion is never computed from the fixture.
        const halves = /\bpower is equal to\b/i.test(text)
          && /\btoughness is equal to\b/i.test(text);
        const single = who.match(/\b(power|toughness)$/i)?.[1].toLowerCase() ?? null;
        const definition = /\b(?:is|are)\s+(?:each\s+)?equal to\b/i.test(text)
          && (halves || Boolean(single) || parsedCharacteristic);
        if (!definition) return recordPropertyInstruction(state, operation, params);
        const explicitObject = explicit && typeof explicit === 'object' && !Array.isArray(explicit)
          ? explicit : null;
        if (explicitObject) {
          const explicitIds = explicitObject.objectId != null
            ? normalizeIds(explicitObject.objectId) : ids;
          const shared = Number.isFinite(explicitObject.value) ? explicitObject.value : null;
          const power = Number.isFinite(explicitObject.power) ? explicitObject.power : shared;
          const toughness = Number.isFinite(explicitObject.toughness)
            ? explicitObject.toughness : shared;
          if (!explicitIds.length) return null;
          const writePowerTarget = halves
            || (parsedCharacteristic ? both || characteristic === 'power' : single === 'power');
          const writeToughnessTarget = halves
            || (parsedCharacteristic ? both || characteristic === 'toughness'
              : single === 'toughness');
          const writePower = writePowerTarget && Number.isFinite(power);
          const writeToughness = writeToughnessTarget && Number.isFinite(toughness);
          if (!writePower && !writeToughness) return null;
          const objects = explicitIds.map((id) => findById(state, id));
          if (objects.some((object) => !object)) return null;
          for (const object of objects) {
            if (writePower) object.power = power;
            if (writeToughness) object.toughness = toughness;
          }
          return true;
        }
        if (!ids.length || !parsedCharacteristic) return null;
        const changes = ids.map((id) => {
          const object = findById(state, id);
          return { object, value: object ? resolveAmount(params.value, state, params, object) : null };
        });
        if (changes.some((change) => !change.object || change.value == null)) return null;
        for (const { object, value } of changes) {
          if (both || characteristic === 'power') object.power = value;
          if (both || characteristic === 'toughness') object.toughness = value;
        }
        return true;
      }
      return null;
    default:
      return null;
  }
}

function resolveDamageSources(state, operation, ctx, sourceText) {
  const lower = sourceText.toLowerCase().trim();
  if (/^(?:it|he|she|this creature|that creature|that permanent)$/.test(lower)) {
    const actor = findById(state, state.lastActor);
    return actor ? [actor] : [];
  }
  if (/each creatures?|all creatures?/.test(lower)) {
    return state.objects.filter((item) => item.zone === 'battlefield'
      && item.types?.includes('creature'));
  }
  const named = findNamedObjects(state, sourceText);
  if (named.length) return named.map((id) => findById(state, id)).filter(Boolean);
  return requestObjects(ctx, state, operation, sourceText, { slot: 'source' })
    .map((id) => findById(state, id)).filter(Boolean);
}

/** Resolve an explicitly supplied amount for an operation. */
function explicitAmount(state, operation) {
  const value = state.amounts?.[operation.id];
  return Number.isFinite(value) ? value : null;
}

/** Resolve explicit signed P/T modifiers for a PUMP operation. */
function explicitPT(state, operation) {
  const value = state.amounts?.[operation.id];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const power = Number.isFinite(value.power) ? value.power : null;
  const toughness = Number.isFinite(value.toughness) ? value.toughness : null;
  return power == null && toughness == null ? null : { power, toughness };
}

/** Resolve an explicitly supplied referent for an unbound player wording. */
function explicitPlayerRef(state, operation) {
  const reference = state.playerRefs?.[operation.id];
  const keys = Object.keys(state.life ?? {});
  if (Array.isArray(reference)) {
    const chosen = reference.filter((key) => keys.includes(key));
    return chosen.length ? chosen : null;
  }
  return typeof reference === 'string' && keys.includes(reference) ? [reference] : null;
}

function damageTargets(state, operation, ctx, targetText, sources) {
  const text = targetText.toLowerCase().replace(/[."]+$/, '');
  const life = new Set();
  const ids = new Set();

  const targetRef = state.damageTargetRefs?.[operation.id];
  if (targetRef != null) {
    const keys = Object.keys(state.life ?? {});
    const legalPlayers = legalPlayerKeys(state, keys, ctx.source);
    const values = Array.isArray(targetRef) ? targetRef : [targetRef];
    for (const value of values) {
      if (typeof value === 'string' && keys.includes(value)) {
        if (!legalPlayers.includes(value)) return null;
        life.add(value);
      }
      else if (Number.isFinite(value)
        && legalDamageTargetIds(state, [value], text, ctx.source).length) ids.add(value);
      else return null;
    }
    if (!life.size && !ids.size) return null;
    return { life, ids };
  }

  if (/each player\b/.test(text)) {
    life.add('you');
    life.add('opponent');
  } else if (/each opponent\b/.test(text)) {
    life.add('opponent');
  } else if (/\b(?:target|that) player\b|\bplayer it'?s attacking\b/.test(text)) {
    const explicit = explicitPlayerRef(state, operation);
    const announced = announcedPlayer(state, operation, ctx);
    const candidates = legalPlayerKeys(state, Object.keys(state.life ?? {}), ctx.source);
    const chosen = explicit?.[0] ?? announced ?? ctx.choose({
      kind: 'player', prompt: targetText, operation, state, candidates,
    });
    if (!candidates.includes(chosen)) return null;
    if (explicit === null && announced === null) {
      bindPlayer(state, operation.id, chosen, 'target', ctx.castId);
    }
    state.lastPlayer = chosen;
    life.add(chosen);
  } else if (/controller\b/.test(text)) {
    const explicit = explicitPlayerRef(state, operation);
    if (explicit) {
      for (const key of explicit) life.add(key);
    } else {
      let key;
      if (/spell/.test(text)) {
        const countered = findById(state, state.flags.counteredSpells?.[0]);
        if (!countered) return null;
        key = countered.controller === 'you' ? 'you' : 'opponent';
      } else if (sources.length) {
        key = sources[0].controller === 'you' ? 'you' : 'opponent';
      } else {
        return null;
      }
      life.add(key);
    }
  } else if (/\b(?:them|him|her)\b/.test(text)) {
    // A bare pronoun has no player to bind to. Accept only an explicit ref.
    const explicit = explicitPlayerRef(state, operation);
    if (!explicit) return null;
    for (const key of explicit) life.add(key);
  } else if (/^(?:to\s+)?you\b/.test(text)) {
    life.add('you');
  }

  const objectText = text.replace(
    /\beach player\b|\beach opponent\b|\band\/or players?\b|\bor players?\b|\btarget player\b|\bthat player\b|\b(?:that spell'?s|its) controller\b|\bplayer it'?s attacking\b/g,
    ' ',
  );
  const each = /\beach (?:creature|planeswalker|permanent)\b|\ball creatures\b|\bcreatures and planeswalkers they control\b/.test(objectText);
  if (each) {
    const opponentOnly = /they control/.test(objectText);
    const wanted = /\bplaneswalker\b/.test(objectText)
      ? ['creature', 'planeswalker']
      : /\bcreature\b/.test(objectText) ? ['creature'] : ['permanent'];
    for (const item of state.objects) {
      if (item.zone !== 'battlefield') continue;
      if (opponentOnly && item.controller === 'you') continue;
      if (wanted.some((type) => item.types?.includes(type))) ids.add(item.id);
    }
  } else if (/\bitself\b/.test(objectText)) {
    for (const source of sources) ids.add(source.id);
  } else if (/\b(?:target|any)\b|\bcreature\b|\bpermanent\b|\bplaneswalker\b|\bit\b|\bthat\b/.test(objectText)) {
    for (const id of requestObjects(ctx, state, operation, objectText, { slot: 'target' })) ids.add(id);
  }
  if (!life.size && !ids.size) return null;
  return { life: [...life], ids: [...ids] };
}

/**
 * Resolve the player an operation refers to. Anaphoric wording must have a
 * bound or previously chosen player; otherwise the operation stays
 * unsupported instead of silently defaulting to "you".
 */
function resolvePlayerKeys(state, operation, ctx, who, reference = null) {
  const text = String(who ?? '').toLowerCase().trim();
  const keys = Object.keys(state.life ?? {});
  const explicit = explicitPlayerRef(state, operation);
  if (explicit) {
    if (/^(?:target player|target opponent|an opponent)$/.test(text)) {
      const legal = legalPlayerKeys(state, explicit, ctx?.source ?? null);
      return legal.length ? legal : null;
    }
    return explicit;
  }
  if (/^each player$/.test(text)) return keys;
  if (/^you\b/.test(text)) return ['you'];
  if (/^each opponent$/.test(text)) return keys.filter((key) => key !== 'you');
  if (/^(?:target player|target opponent|an opponent)$/.test(text)) {
    const bound = announcedPlayer(state, operation, ctx);
    const options = /opponent/.test(text) ? keys.filter((key) => key !== 'you') : keys;
    const candidates = legalPlayerKeys(state, options, ctx?.source ?? null);
    const chosen = bound !== null ? bound : ctx.choose({
      kind: 'player', prompt: who, operation, state, candidates,
    });
    if (!candidates.includes(chosen)) return null;
    return [chosen];
  }
  if (/^(?:that player|that opponent|it|they|he|she)$/.test(text)) {
    const bound = announcedPlayer(state, operation, ctx);
    const chosen = bound !== null ? bound : state.lastPlayer;
    if (!keys.includes(chosen)) return null;
    return [chosen];
  }
  if (/controller\b/.test(text)) {
    let object = reference;
    const parentChoice = operation.dependsOn?.id
      ? state.choices[operation.dependsOn.id]
      : null;
    if (!object && parentChoice) object = findById(state, normalizeIds(parentChoice)[0]);
    const controller = object?.controller;
    if (!keys.includes(controller)) return null;
    return [controller];
  }
  return ['you'];
}

function applyImmediateOperation(state, operation, ctx) {
  const params = operation.params ?? {};
  if (operation.type === 'BECOME') return applyBecome(state, operation, ctx);
  switch (operation.type) {
    case 'PASSIVE_PT': {
      const scope = String(params.scope ?? '').trim();
      if (!scope) return null;
      (state.flags.passivePT ??= []).push({
        id: operation.id,
        sourceId: ctx.castId ?? null,
        sourceName: typeof ctx.card === 'string' ? ctx.card : (ctx.card?.name ?? null),
        excludeSource: Boolean(params.excludeSource),
        scope,
        power: Number.isFinite(params.power) ? params.power : 0,
        toughness: Number.isFinite(params.toughness) ? params.toughness : 0,
        text: String(operation.actionText ?? ''),
      });
      state.noChoiceIds?.add(operation.id);
      return true;
    }
    case 'CHOOSE_TARGET':
    case 'CHOOSE_GENERIC': {
      const chosen = requestObjects(ctx, state, operation, operation.actionText, {
        slot: 'target',
        multiple: /and target|\beach\b/i.test(operation.actionText),
      });
      if (!chosen.length) return false;
      state.choices[operation.id] = chosen;
      if (operation.type === 'CHOOSE_TARGET') state.lastChosen = chosen;
      return true;
    }
    case 'ROUND_UP': {
      // A rounding note qualifies other effects; it is not an action and the
      // divided values are not recomputed from the state here.
      (state.flags.roundingInstructions ??= []).push({
        id: operation.id,
        rounding: String(params.rounding ?? 'up'),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'REVEAL_CHOICES': {
      // Secret choices are caller decisions. Record that a reveal happened,
      // never reconstruct the hidden numbers or objects from the state.
      (state.flags.revealedChoices ??= []).push({
        id: operation.id,
        what: String(params.what ?? ''),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'GUESS_NUMBER': {
      // The guess and its answer are hidden caller decisions. Record the
      // minigame instruction without choosing a guess, revealing the answer or
      // claiming a right or wrong result.
      (state.flags.guessNumberInstructions ??= []).push({
        id: operation.id,
        who: params.who ? String(params.who) : null,
        guess: String(params.guess ?? ''),
        then: params.then ? String(params.then) : null,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'NOTE_LIFE': {
      const what = String(params.what ?? operation.actionText ?? '');
      const who = /\byour\b/i.test(what) ? 'you' : (params.who ?? null);
      const keys = resolvePlayerKeys(state, operation, ctx, who);
      if (!keys?.length) return null;
      (state.flags.notedLifeTotals ??= []).push({
        id: operation.id,
        player: keys[0],
        life: state.life[keys[0]],
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'DOUBLE_LIFE': {
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      const changes = keys.map((key) => ({ key, before: state.life[key] }));
      if (changes.some((change) => !Number.isFinite(change.before))) return null;
      (state.flags.lifeDoublings ??= []);
      for (const change of changes) {
        state.life[change.key] = change.before * 2;
        state.flags.lifeDoublings.push({
          id: operation.id,
          player: change.key,
          before: change.before,
          after: state.life[change.key],
          text: String(operation.actionText ?? ''),
        });
      }
      return true;
    }
    case 'REMOVE': {
      // "Them" is anaphoric: the caller must name both the counter kind and
      // whether all of that kind are removed. The synthetic operation reuses
      // the existing counter-removal path and its validation.
      const removal = state.counterRemovals?.[operation.id];
      if (!removal || typeof removal !== 'object' || Array.isArray(removal)) return null;
      const counter = String(removal.counter ?? '').trim();
      if (!counter) return null;
      const all = removal.all === true || /^all$/i.test(String(removal.count ?? ''));
      const count = all ? 'all' : removal.count;
      if (!all && !Number.isFinite(Number(count))) return null;
      const synthetic = {
        ...operation,
        type: 'REMOVE_COUNTER',
        params: { ...params, counter, count },
      };
      return applyCounterChange(state, synthetic, ctx, synthetic.params);
    }
    case 'SEPARATE_PILES': {
      // Which cards land in which pile is a caller decision. The wording and
      // its `who` are not resolved to objects or players by the engine.
      const assignment = state.pileAssignments?.[operation.id];
      if (!assignment || typeof assignment !== 'object' || Array.isArray(assignment)) return null;
      const playerKeys = Object.keys(state.life ?? {});
      const count = Number.isInteger(params.piles) ? params.piles : 2;
      const record = {};
      for (const [key, piles] of Object.entries(assignment)) {
        if (!playerKeys.includes(key) || !Array.isArray(piles) || piles.length !== count) return null;
        const normalized = piles.map((pile) => {
          if (!Array.isArray(pile)) return null;
          const ids = normalizeIds(pile);
          return ids.length === pile.length && ids.every((id) => findById(state, id)) ? ids : null;
        });
        if (normalized.some((pile) => pile === null)) return null;
        record[key] = normalized;
      }
      if (!Object.keys(record).length) return null;
      (state.flags.piles ??= []).push({
        id: operation.id, piles: record, text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'CHOOSE_MODE': {
      const chosen = ctx.choose({
        kind: 'mode', prompt: operation.actionText, operation, state,
        candidates: [0, 1, 2, 3],
      });
      if (chosen == null) return false;
      state.choices[operation.id] = chosen;
      return true;
    }
    case 'CHOOSE_FROM': {
      const candidates = resolveExplicitList(state, state.chooseFromSources?.[operation.id]);
      if (!candidates) return null;
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      const count = Number.isFinite(params.count) ? params.count : explicitAmount(state, operation);
      if (!Number.isFinite(count) || count < 0 || count > candidates.length) return null;
      const numeric = candidates.every((candidate) => Number.isFinite(candidate));
      const kind = numeric ? 'objects' : (count > 1 ? 'options' : 'option');
      for (const key of keys) {
        const chosen = ctx.choose({
          kind, prompt: operation.actionText, operation, state,
          candidates, player: key, multiple: count > 1, limit: count, count,
        });
        const picked = Array.isArray(chosen) ? chosen : [chosen];
        if (picked.length !== count || picked.some((value) => !candidates.includes(value))) return null;
        state.choices[count === 1 ? operation.id : `${operation.id}:${key}`] = count === 1 ? picked[0] : picked;
      }
      return true;
    }
    case 'CHOOSE_OPTION': {
      const options = Array.isArray(params.options) ? params.options : [];
      // `choose both instead` depends on a cast or graveyard condition that is
      // not modeled. Record the option without claiming the condition held.
      if (params.instead) {
        if (!options.length) return null;
        state.flags.chooseOptionPermissions ??= [];
        state.flags.chooseOptionPermissions.push({
          id: operation.id, options: [...options], instead: true,
          text: String(operation.actionText ?? ''),
        });
        return true;
      }
      if (!options.length) return null;
      const perPlayer = /for each player/i.test(String(operation.raw ?? operation.actionText));
      const keys = perPlayer
        ? Object.keys(state.life ?? {})
        : resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      for (const key of keys) {
        const chosen = ctx.choose({
          kind: 'option', prompt: operation.actionText, operation, state,
          candidates: options, player: key,
        });
        if (!options.includes(chosen)) return null;
        state.choices[perPlayer ? `${operation.id}:${key}` : operation.id] = chosen;
      }
      return true;
    }
    case 'ANY_PLAYER_ACTIVATE': {
      // A static permission on an ability, not an activation by anyone.
      state.flags.anyPlayerActivate ??= [];
      state.flags.anyPlayerActivate.push(operation.actionText);
      return true;
    }
    case 'CHOOSE_SAME_MODE': {
      if (params.repeatable !== true) return null;
      // A permission for the modal choice; it does not select a mode.
      state.flags.sameMode ??= [];
      state.flags.sameMode.push(operation.actionText);
      return true;
    }
    case 'EQUIP': {
      const what = String(params.what ?? '').trim();
      // A plain "Equip {3}" is static keyword text, not an action to perform.
      if (!what) return null;
      // Restrictions and cost reductions are permissions, not an attachment
      // or a payment. Keep the wording; the engine has no cost pipeline.
      state.flags.equipPermissions ??= [];
      state.flags.equipPermissions.push({
        id: operation.id,
        what,
        text: String(operation.actionText ?? ''),
      });
      if (/cost\s+.+\s+less to (?:activate|cast)/i.test(what)) {
        state.flags.costModifiers ??= [];
        state.flags.costModifiers.push(String(operation.actionText ?? ''));
      }
      return true;
    }
    case 'PUT_STICKER': {
      const targetIds = normalizeIds(state.stickerTargetRefs?.[operation.id]);
      const object = targetIds.length ? findById(state, targetIds[0]) : null;
      if (!object || object.zone !== 'battlefield') return null;
      const kind = String(params.kind ?? '').toLowerCase() || 'sticker';
      let value = null;
      if (kind === 'name' || kind === 'art') {
        const supplied = state.stickerValues?.[operation.id];
        if (typeof supplied !== 'string' || !supplied.trim()) return null;
        value = supplied.trim();
      }
      object.stickers ??= [];
      object.stickers.push({
        kind, value, id: operation.id, text: String(operation.actionText ?? ''),
      });
      (state.flags.stickers ??= []).push({
        id: operation.id, objectId: object.id, kind, value,
      });
      return true;
    }
    case 'DOES_THE_SAME': {
      // The earlier action is anaphoric and may involve an unmodeled player or
      // attack relation. Record the instruction; do not repeat that action.
      state.flags.doesTheSameInstructions ??= [];
      state.flags.doesTheSameInstructions.push({
        id: operation.id,
        who: params.who ? String(params.who) : null,
        what: String(params.what ?? 'the same'),
        text: String(operation.actionText ?? ''),
        dependsOn: operation.dependsOn ? { ...operation.dependsOn } : null,
      });
      return true;
    }
    case 'COPY_CARDS': {
      // Exiled cards, stack spells and triggered abilities are not modeled as
      // copy sources. Record the instruction verbatim; no copy is created, no
      // count is inferred and no target or cast decision is claimed.
      state.flags.copyInstructions ??= [];
      state.flags.copyInstructions.push({
        id: operation.id,
        what: String(params.what ?? operation.actionText ?? ''),
        who: params.who ? String(params.who) : null,
        scope: params.scope ? String(params.scope) : null,
        kind: 'multiple',
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'COPY_SPELL': {
      const text = String(operation.actionText ?? '');
      // Counted and conditional copies need rules the engine does not model.
      // A plain copy is recorded on the stack; its effects are never resolved.
      if (/for each|for every|mana value X|\bX\b|any number|at random|choose both/i.test(text)) {
        // Counted and conditional copies need unmodeled rules. Record the
        // instruction only: no stack copy, no resolved count and no decision.
        state.flags.copyInstructions ??= [];
        state.flags.copyInstructions.push({
          id: operation.id,
          what: String(params.what ?? ''),
          newTargets: params.newTargets === true,
          text,
        });
        state.noChoiceIds?.add(operation.id);
        return true;
      }
      const source = resolveSpellSource(state, state.copySources?.[operation.id]);
      if (!source) return null;
      const id = `copy-${operation.id}`;
      if (state.stack.some((entry) => entry.id === id)) return null;
      state.stack.push({
        id,
        name: source.name ?? 'spell copy',
        controller: 'you',
        targets: { ...(source.targets ?? {}) },
        operations: [],
        isCopy: true,
        copyOf: source.id ?? source.name,
      });
      state.choices[operation.id] = [id];
      return true;
    }
    case 'FLIP_COIN': {
      const text = String(operation.actionText ?? '');
      // Repeated, optional and per-player flips need their outcomes supplied
      // explicitly. The engine records them as given: it never chooses a stop
      // condition, a flipping player or a result from the fixture.
      const explicit = state.coinFlipOutcomes?.[operation.id];
      if (explicit != null) {
        const provided = Array.isArray(explicit) ? explicit : [explicit];
        if (!provided.length) return null;
        const players = Object.keys(state.life ?? {});
        const objectIds = (state.objects ?? []).map((object) => object.id);
        const records = [];
        for (const entry of provided) {
          const detailed = entry && typeof entry === 'object';
          const result = detailed ? entry.result : entry;
          const player = detailed ? (entry.player ?? 'you') : 'you';
          const objectId = detailed ? entry.objectId : undefined;
          if (result !== 'heads' && result !== 'tails') return null;
          if (!players.includes(player)) return null;
          if (objectId !== undefined && !objectIds.includes(objectId)) return null;
          records.push(objectId === undefined ? { player, result } : { player, result, objectId });
        }
        (state.coinFlips ??= []).push(...records.map((record) => ({
          id: operation.id, ...record,
        })));
        return true;
      }
      // Per-object and repeating flips need one outcome each. Collapsing them
      // into a single result would invent results for the other flips.
      if (/for each|for every|\buntil\b|\byou may\b|\bX coins?\b/i.test(text)) {
        (state.coinFlips ??= []).push({ id: operation.id, player: 'you', result: null });
        return null;
      }
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      const count = Number.isFinite(params.count) ? params.count : 1;
      state.coinFlips ??= [];
      for (const player of keys) {
        const chosen = ctx.choose({
          kind: 'coin', prompt: text, operation, state,
          candidates: ['heads', 'tails'], count,
        });
        const results = Array.isArray(chosen) ? chosen : [chosen];
        if (results.length !== count
          || results.some((result) => result !== 'heads' && result !== 'tails')) {
          state.coinFlips.push({ id: operation.id, player, result: null });
          return null;
        }
        for (const result of results) {
          state.coinFlips.push({ id: operation.id, player, result });
        }
      }
      return true;
    }
    case 'CHOOSE_COUNT':
    case 'ROLL_DIE': {
      const chosen = ctx.choose({
        kind: 'number', prompt: operation.actionText, operation, state,
        candidates: [],
      });
      if (chosen == null) return false;
      state.choices[operation.id] = chosen;
      return true;
    }
    case 'ROLL_MODIFIER': {
      // Which way to change a roll is a caller decision, but the roll result
      // itself is not modeled. Record the direction and amount without
      // rewriting a stored roll or claiming a final result.
      const amount = Number(params.amount);
      if (!Number.isFinite(amount) || amount <= 0) return null;
      const directions = (Array.isArray(params.directions) ? params.directions : [])
        .filter((direction) => direction === 'increase' || direction === 'decrease');
      if (!directions.length) return null;
      const chosen = ctx.choose({
        kind: 'option', prompt: operation.actionText, operation, state,
        candidates: directions,
      });
      if (!directions.includes(chosen)) return null;
      state.choices[operation.id] = chosen;
      (state.flags.rollModifiers ??= []).push({
        id: operation.id,
        direction: chosen,
        amount,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'ALTERNATE_COST': {
      // "rather than pay ..." grants an option; it does not spend mana or life.
      // The engine records the option as given instead of inventing a decision
      // or resolving an unbound mana value from the state.
      const alternative = String(params.alternative ?? '').trim();
      if (!alternative) return null;
      (state.flags.alternateCosts ??= []).push({
        id: operation.id,
        alternative,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'PAY_LIFE': {
      // Paying life is a decision with an outcome supplied by the caller.
      // A decline is still resolved, but without a CHOICE_MADE mark.
      const paid = state.costPayments?.[operation.id];
      if (typeof paid !== 'boolean') return null;
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      let amount = explicitAmount(state, operation);
      if (amount == null) {
        amount = /^x$/i.test(String(params.amount ?? '')) ? state.xPaid : params.amount;
      }
      if (!Number.isFinite(amount) || amount < 0) return null;
      (state.flags.costPayments ??= []).push({
        id: operation.id, players: [...keys], amount, paid,
        text: String(operation.actionText ?? ''),
      });
      if (paid) {
        for (const key of keys) state.life[key] = (state.life[key] ?? 0) - amount;
      }
      return true;
    }
    case 'OPTIONAL_PAY_COST':
    case 'PAY_MANA': {
      const paid = ctx.choose({
        kind: 'yesNo', prompt: operation.actionText, operation, state,
        candidates: [],
      });
      if (!paid) return false;
      if (params.cost) state.mana.push(String(params.cost));
      return true;
    }
    case 'DRAW': {
      const count = Number.isFinite(params.count) ? params.count : 1;
      return drawCards(state, operation, ctx, count);
    }
    case 'MILL': {
      const count = Number.isFinite(params.count) ? params.count : 1;
      moveObjects(state, takeFromTop(state, 'library', count), 'graveyard');
      return true;
    }
    case 'SCRY':
    case 'SURVEIL': {
      const count = Number.isFinite(params.count) ? params.count : 1;
      state.choices[operation.id] = takeFromTop(state, 'library', count);
      return true;
    }
    case 'SHUFFLE':
      state.flags.shuffled = true;
      return true;
    case 'ATTACH':
      return applyAttach(state, operation, ctx);
    case 'ENTERS_ATTACHED': {
      // The entering Equipment/Aura and "that creature" are anaphoric. Only
      // caller-supplied, existing battlefield objects may be paired here.
      const entry = state.enterAttachments?.[operation.id];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const object = findById(state, entry.objectId);
      const host = findById(state, entry.hostId);
      if (!object || !host || object.zone !== 'battlefield' || host.zone !== 'battlefield') {
        return null;
      }
      if (!isAttachment(object)) return null;
      state.attachments ??= {};
      state.attachments[host.id] ??= [];
      object.attachedTo = host.id;
      if (!state.attachments[host.id].includes(object.id)) {
        state.attachments[host.id].push(object.id);
      }
      (state.flags.entersAttached ??= []).push({
        id: operation.id, objectId: object.id, hostId: host.id,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'UNATTACH': {
      const ids = resolveAttachWhat(state, operation, ctx, String(params.what ?? 'it'));
      if (!ids.length) return false;
      for (const id of ids) {
        const object = findById(state, id);
        if (!object) continue;
        const host = object.attachedTo;
        object.attachedTo = null;
        if (host != null && state.attachments?.[host]) {
          state.attachments[host] = state.attachments[host].filter((value) => value !== id);
        }
      }
      return true;
    }
    case 'DAMAGE': {
      const split = operation.actionText.match(/^(.*?)\s+deals?\s+damage\b/i);
      const sourceText = split?.[1] ?? operation.actionText;
      const sources = resolveDamageSources(state, operation, ctx, sourceText);
      if (sources[0]) state.lastActor = sources[0].id;
      const reference = sources[0] ?? findById(state, state.lastChosen[0]) ?? null;
      const explicit = explicitAmount(state, operation);
      const amount = explicit ?? resolveAmount(params.amount, state, params, reference);
      if (amount == null) return null;
      state.lastAmount = Math.abs(amount);
      const targetText = String(params.target
        ?? (split ? operation.actionText.slice(split[0].length) : operation.actionText));
      if (/\bitself\b/i.test(targetText)) {
        for (const source of sources) {
          const own = explicit ?? resolveAmount(params.amount, state, params, source);
          if (own == null) return null;
          state.lastAmount = Math.abs(own);
          source.damage += own;
        }
        return true;
      }
      const targets = damageTargets(state, operation, ctx, targetText, sources);
      if (!targets) return null;
      for (const key of targets.life) {
        state.life[key] = (state.life[key] ?? 0) - amount;
      }
      for (const id of targets.ids) {
        const object = findById(state, id);
        if (object) object.damage += amount;
      }
      return true;
    }
    case 'GAIN_LIFE':
    case 'LOSE_LIFE': {
      // Anaphoric amounts ("its toughness") refer to the last unambiguous
      // acted-on object. lastChosen wins; lastActor is the engine's existing
      // reference for destroy/exile/sacrifice targets.
      const reference = findById(state, state.lastChosen[0])
        ?? findById(state, state.lastActor)
        ?? null;
      const keys = resolvePlayerKeys(state, operation, ctx, params.who, reference);
      if (!keys?.length) return null;
      const explicit = explicitAmount(state, operation);
      const base = explicit ?? resolveAmount(params.amount, state, { ...params, lifePlayer: keys[0] }, reference);
      if (base == null) return null;
      // "you gain that much life plus 1" keeps the extra term separate in the
      // parsed params; applying it here avoids claiming only the base amount.
      const amount = base + (Number.isFinite(params.plus) ? params.plus : 0);
      state.lastAmount = Math.abs(amount);
      const sign = operation.type === 'GAIN_LIFE' ? 1 : -1;
      for (const key of keys) {
        state.life[key] = (state.life[key] ?? 0) + sign * amount;
        if (operation.type === 'GAIN_LIFE' && key === 'you') {
          state.lifeGained = (state.lifeGained ?? 0) + amount;
        }
      }
      return true;
    }
    case 'DISTRIBUTE_COUNTERS': {
      return applyCounterDistribution(state, operation, params);
    }
    case 'MOVE_COUNTERS': {
      return applyCounterMove(state, operation, params);
    }
    case 'PUT_COUNTER':
    case 'REMOVE_COUNTER':
    case 'ENTERS_WITH_COUNTERS':
    case 'ESCAPES_WITH_COUNTERS': {
      return applyCounterChange(state, operation, ctx, params);
    }
    case 'DOUBLE_COUNTERS': {
      return applyDoubleCounters(state, operation, params);
    }
    case 'GET_COUNTER': {
      const ids = resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      const counter = String(params.counter ?? params.counters ?? 'counter').toLowerCase();
      const count = Number.isFinite(params.count) ? params.count : 1;
      for (const id of ids) {
        const object = findById(state, id);
        if (!object) continue;
        object.counters[counter] = Math.max(
          0,
          (object.counters[counter] ?? 0) + (operation.type === 'REMOVE_COUNTER' ? -count : count),
        );
      }
      return true;
    }
    case 'TAP':
    case 'ENTERS_TAPPED': {
      const ids = resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      for (const id of ids) {
        const object = findById(state, id);
        if (object) object.status.tapped = true;
      }
      return true;
    }
    case 'UNTAP': {
      const ids = resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      for (const id of ids) {
        const object = findById(state, id);
        if (object) object.status.tapped = false;
      }
      return true;
    }
    case 'GOAD':
    case 'DETAIN':
    case 'SUSPECT':
    case 'PHASE_OUT': {
      const ids = statusTargets(state, operation, ctx, params.what ?? operation.actionText);
      if (!ids) return null;
      const field = operation.type === 'GOAD' ? 'goaded'
        : operation.type === 'DETAIN' ? 'detained'
        : operation.type === 'SUSPECT' ? 'suspected' : 'phasedOut';
      for (const id of ids) {
        const object = findById(state, id);
        if (object?.zone === 'battlefield') object.status[field] = true;
      }
      return true;
    }
    case 'REMOVE_FROM_COMBAT': {
      // Attacking and blocking assignments are not modeled. The caller names
      // the creatures; an anaphoric or collective wording is never resolved.
      const explicit = state.statusTargetRefs?.[operation.id];
      const ids = normalizeIds(explicit).filter((id) => findById(state, id));
      if (!ids.length) return null;
      for (const id of ids) {
        const object = findById(state, id);
        if (object?.zone !== 'battlefield' || !object.types?.includes('creature')) return null;
        object.status.removedFromCombat = true;
      }
      return true;
    }
    case 'RING_TEMPTS': {
      state.flags.ringTempts = (state.flags.ringTempts ?? 0) + 1;
      return true;
    }
    case 'VENTURE': {
      // Dungeons and rooms are not in the state. Record the event without
      // choosing a dungeon, entering a room or claiming a condition was met.
      const text = String(operation.actionText ?? '');
      const condition = text.match(/\bif\s+(.+?),\s*venture\b/i)?.[1] ?? null;
      state.flags.ventures ??= [];
      state.flags.ventures.push(condition
        ? { id: operation.id, text, condition, conditionMet: null }
        : { id: operation.id, text });
      return true;
    }
    case 'EXPLORE': {
      // The keyword's reveal and counter rules are not in the card text.
      // Record the event without inventing a revealed card or a counter. A
      // conditional wording also keeps the unmodeled condition unresolved.
      const text = String(operation.actionText ?? '');
      const condition = text.match(/\bif\s+(.+?),\s*it explores\b/i)?.[1] ?? null;
      if (/\bif\b/i.test(text) && !condition) return null;
      state.flags.explores ??= [];
      state.flags.explores.push(condition
        ? { id: operation.id, text, condition, conditionMet: null }
        : { id: operation.id, text });
      return true;
    }
    case 'CLASH': {
      // The reveal, comparison and card movement are keyword rules, not card
      // text. Record the clash without inventing an opponent or an outcome.
      state.flags.clashes ??= [];
      state.flags.clashes.push({
        id: operation.id, text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'MANIFEST': {
      // Manifesting is recorded, but the hidden card, the face-down creature
      // and any attached "then" action are not invented here.
      const text = String(operation.actionText ?? '');
      if (/\bif\b/i.test(text)) {
        const supplied = state.conditionResults?.[operation.id];
        if (typeof supplied !== 'boolean') return null;
        if (!supplied) return true;
      }
      state.flags.manifests ??= [];
      state.flags.manifests.push({
        id: operation.id, text, what: String(params.what ?? ''),
      });
      return true;
    }
    case 'EXERT': {
      // Exerting depends on an attack that is not modeled here. Record the
      // permission without setting a status that would claim it happened.
      state.flags.exerts ??= [];
      state.flags.exerts.push({
        id: operation.id, text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'PUT_REST_TO_GRAVEYARD': {
      // "The rest" is an anaphoric set of revealed library cards. The caller
      // names them; a missing ref or a card outside the library stays
      // unsupported instead of being inferred from the fixture.
      const ids = normalizeIds(state.restSources?.[operation.id]);
      if (!ids.length || ids.some((id) => findById(state, id)?.zone !== 'library')) return null;
      moveObjects(state, ids, 'graveyard');
      state.flags.restToGraveyard ??= [];
      state.flags.restToGraveyard.push({
        id: operation.id, objectIds: [...ids], text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'END_PHASE': {
      // Ending a phase is a turn-structure change. Record the instruction
      // without removing attackers or blockers, exiling the stack or moving
      // to the next phase.
      (state.flags.endedPhases ??= []).push({
        id: operation.id,
        phase: String(params.phase ?? ''),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'EXTRA_COMBAT_PHASE': {
      // The extra phase is recorded, but untapping, combat steps and the rest
      // of the turn structure are not simulated here.
      state.flags.extraCombatPhases ??= [];
      state.flags.extraCombatPhases.push({
        id: operation.id,
        count: Number.isFinite(params.count) ? params.count : 1,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'ASSIGN_DAMAGE': {
      // A static damage-assignment rule is recorded as a permission. It never
      // changes power, toughness or damage already assigned.
      state.flags.damageAssignments ??= [];
      state.flags.damageAssignments.push({
        id: operation.id,
        who: String(params.who ?? ''),
        amount: String(params.amount ?? ''),
        ratherThan: String(params.ratherThan ?? ''),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'ASSIGN_AS_UNBLOCKED': {
      // Combat assignment is not simulated. Record the permission without
      // choosing a creature, changing blockers or assigning any damage.
      state.flags.unblockedAssignments ??= [];
      state.flags.unblockedAssignments.push({
        id: operation.id,
        what: String(params.what ?? ''),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'REPEAT_PROCESS': {
      // The referenced process and its stop condition are not modeled. Record
      // the instruction, but never repeat the earlier operations or resolve X.
      state.flags.repeatedProcesses ??= [];
      state.flags.repeatedProcesses.push({
        id: operation.id,
        what: String(params.what ?? ''),
        times: params.times ?? null,
        for: params.for ?? null,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'OPEN_ATTRACTION': {
      // Attractions and their visitor effects are not modeled. Record how
      // many were opened, without choosing or revealing an Attraction.
      state.flags.openedAttractions ??= [];
      state.flags.openedAttractions.push({
        id: operation.id,
        count: Number.isFinite(params.count) ? params.count : 1,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'SKIP_TURN': {
      // Turn structure is not simulated. Record the player permission without
      // ending a turn, moving to another player or marking a choice.
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      (state.flags.skippedTurns ??= []).push({
        id: operation.id, player: keys[0], text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'SKIP_DRAW': {
      // Draw steps are not simulated. Record the permission with its player
      // and duration; no draw is skipped and no choice is marked.
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      (state.flags.skipDrawSteps ??= []).push({
        id: operation.id, player: keys[0], thisTurn: params.thisTurn === true,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'TAKE_INITIATIVE': {
      // The initiative card and its room triggers are not modeled. Record the
      // player event without claiming a dungeon or a trigger was resolved.
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      state.flags.initiativeEvents ??= [];
      for (const key of keys) {
        state.flags.initiativeEvents.push({
          id: operation.id, player: key, text: String(operation.actionText ?? ''),
        });
      }
      return true;
    }
    case 'BEGIN_GAME_ON_BATTLEFIELD': {
      // Starting the game is outside this engine. Record the permission
      // without moving a card or claiming the choice was made.
      (state.flags.beginGameOnBattlefield ??= []).push({
        id: operation.id,
        what: String(params.what ?? ''),
        zone: String(params.zone ?? 'battlefield'),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'CHOOSE_BOTH': {
      // "You may choose both instead" grants an option. The two modes and the
      // player's decision are not modeled, so nothing is chosen here.
      (state.flags.chooseBothPermissions ??= []).push({
        id: operation.id,
        options: params.options ?? 'both',
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'CHANGE_TARGET': {
      // Stack objects and their original targets are not modeled. Record the
      // instruction only: no bound target changes, no payment is evaluated and
      // no condition such as "if that target is you" is assumed true.
      state.flags.targetChangeInstructions ??= [];
      state.flags.targetChangeInstructions.push({
        id: operation.id,
        what: String(params.what ?? ''),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'TRANSFORM': {
      // The other face is not in the state. The caller supplies which objects
      // transformed and the resulting face; no creature type, double-faced
      // relation or "front face" condition is inferred from the wording.
      const results = state.transformResults?.[operation.id];
      if (!results || typeof results !== 'object' || Array.isArray(results)) return null;
      const entries = Object.entries(results);
      if (!entries.length) return null;
      const changes = [];
      for (const [key, face] of entries) {
        const object = findById(state, Number(key));
        if (!object || object.zone !== 'battlefield' || !face
          || typeof face !== 'object' || Array.isArray(face)) return null;
        if (typeof face.name !== 'string' || !face.name.trim()
          || !Array.isArray(face.types) || !face.types.length) return null;
        if (face.power != null && !Number.isFinite(face.power)) return null;
        if (face.toughness != null && !Number.isFinite(face.toughness)) return null;
        if (face.subtypes != null && !Array.isArray(face.subtypes)) return null;
        changes.push({ object, face });
      }
      for (const { object, face } of changes) {
        object.name = face.name.trim();
        object.types = [...face.types];
        if (face.subtypes) object.subtypes = [...face.subtypes];
        if (Number.isFinite(face.power)) object.power = face.power;
        if (Number.isFinite(face.toughness)) object.toughness = face.toughness;
        object.status.transformed = true;
      }
      (state.flags.transformations ??= []).push({
        id: operation.id, objects: changes.map(({ object }) => object.id),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'COLLECT_EVIDENCE': {
      // The player chooses whether to exile graveyard cards, and the state does
      // not record their mana values. The caller supplies the chosen cards and
      // their total; neither the cards nor the total are inferred from the text.
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      const input = state.evidenceCollections?.[operation.id];
      if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
      const value = params.value === 'X' ? state.xPaid : params.value;
      if (!Number.isFinite(value) || value < 0) return null;
      state.flags.collectEvidenceEvents ??= [];
      if (input.declined === true) {
        state.noChoiceIds.add(operation.id);
        state.flags.collectEvidenceEvents.push({
          id: operation.id, player: keys[0], value, declined: true,
          text: String(operation.actionText ?? ''),
        });
        return true;
      }
      if (input.declined != null) return null;
      const cards = normalizeIds(input.cards);
      if (!cards.length || !Number.isFinite(input.total) || input.total < value) return null;
      const exiled = [];
      for (const id of cards) {
        const object = findById(state, id);
        if (!object || object.zone !== 'graveyard' || !keys.includes(object.controller)) return null;
        exiled.push(object);
      }
      for (const object of exiled) object.zone = 'exile';
      state.choices[operation.id] = cards;
      state.flags.collectEvidenceEvents.push({
        id: operation.id, player: keys[0], value, cards, total: input.total, declined: false,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'TIME_TRAVEL': {
      // Suspend, time counters on other permanents and the per-object add or
      // remove choice are not modeled. Record the repetitions without adding
      // or removing any counter and without marking a choice.
      (state.flags.timeTravelEvents ??= []).push({
        id: operation.id,
        count: Number.isFinite(params.count) ? params.count : 1,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'CLAIM_PRIZE': {
      // Attractions and their prize outcomes are not modeled. Record that the
      // claim was completed without choosing or creating a prize.
      state.flags.claimedPrizes ??= [];
      state.flags.claimedPrizes.push({
        id: operation.id, text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'PUT_INTO_BOOSTER_PACK': {
      // Booster packs are not modeled. Record the gated draft instruction
      // without moving a card into a pack or choosing a pack.
      (state.flags.boosterPackInsertions ??= []).push({
        id: operation.id,
        what: String(params.what ?? ''),
        to: String(params.to ?? ''),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'DRAFT': {
      // The optional extra draft is a real decision, but booster packs are not
      // modeled. Record the permission without drafting a card, passing a pack
      // or claiming any later "if you do" result.
      const chosen = params.optional === true ? ctx.choose({
        kind: 'yesNo', prompt: operation.actionText, operation, state,
        candidates: [],
      }) : true;
      if (!chosen) return false;
      (state.flags.draftPermissions ??= []).push({
        id: operation.id,
        what: String(params.what ?? ''),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'DRAFT_FACE_UP': {
      // Drafting is outside this engine. Record the instruction only: no card
      // is drafted, offered or revealed, and no choice is claimed.
      state.flags.draftFaceUpInstructions ??= [];
      state.flags.draftFaceUpInstructions.push({
        id: operation.id,
        face: String(params.face ?? 'up'),
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'TURN_FACE_DOWN': {
      // Draft packs and face-down draft cards are not modeled. Record the
      // instruction and its "then" clause without flipping an object, passing
      // a pack or claiming that a card was drafted from it.
      (state.flags.faceDownTurns ??= []).push({
        id: operation.id,
        what: String(params.what ?? ''),
        then: params.then ? String(params.then) : null,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'TURN_FACE_UP': {
      // Face-down identities and the exiled-card relation are not modeled.
      // Record the instruction only: no object is flipped, no hidden card is
      // revealed and an optional wording does not claim a decision was made.
      state.flags.faceUpTurns ??= [];
      state.flags.faceUpTurns.push({
        id: operation.id,
        what: String(params.what ?? ''),
        optional: params.optional === true,
        text: String(operation.actionText ?? ''),
      });
      return true;
    }
    case 'DESTROY':
    case 'SACRIFICE':
    case 'EXILE':
    case 'MOVE_TO_GRAVEYARD':
    case 'MOVE_TO_HAND':
    case 'RETURN_TO_HAND':
    case 'RETURN_TO_BATTLEFIELD':
    case 'MOVE_TO_BATTLEFIELD':
    case 'MOVE_TO_LIBRARY_ZONE': {
      const zoneMap = {
        DESTROY: 'graveyard', SACRIFICE: 'graveyard', EXILE: 'exile',
        MOVE_TO_GRAVEYARD: 'graveyard', MOVE_TO_HAND: 'hand',
        RETURN_TO_HAND: 'hand', RETURN_TO_BATTLEFIELD: 'battlefield',
        MOVE_TO_BATTLEFIELD: 'battlefield', MOVE_TO_LIBRARY_ZONE: 'library',
      };
      const tailsWording = /whose coin comes up tails/i.test(operation.actionText ?? '');
      const flips = tailsWording ? (state.coinFlips ?? []) : null;
      // A tails clause can only use recorded flips. An unresolved flip, or a
      // tails result without a mapped object, is not enough to name targets.
      if (flips && (!flips.length
        || flips.some((entry) => entry.result == null)
        || flips.some((entry) => entry.result === 'tails' && !Number.isFinite(entry.objectId)))) {
        return null;
      }
      const coinTails = flips
        ? flips
          .filter((entry) => entry.result === 'tails' && Number.isFinite(entry.objectId))
          .map((entry) => entry.objectId)
        : null;
      // All recorded flips came up heads: the resolution is a valid no-op.
      const ids = coinTails ?? resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      if (operation.type === 'SACRIFICE') {
        state.lastSacrificed = findById(state, ids[0]);
      }
      moveObjects(state, ids, zoneMap[operation.type], {
        tapped: Boolean(params.tapped),
      });
      return true;
    }
    case 'CREATE_TOKEN': {
      const description = String(params.token ?? operation.actionText);
      if (/copy of/i.test(description)) {
        // Exceptions, random selection and counted copies need the resulting
        // characteristics supplied by the caller. Without an override they
        // stay `unsupported`; a plain copy still needs only an explicit source.
        const override = state.tokenOverrides?.[operation.id];
        const blocked = /except|random|chosen at random|mana value X|\bX\b|any number|exiled with|as though|that weren't chosen|for each/i.test(operation.actionText);
        if (blocked && !override) return null;
        const reference = state.copySources?.[operation.id];
        const references = Array.isArray(reference) ? reference : [reference];
        const sources = references.map((ref) => resolveCopySource(state, ref)).filter(Boolean);
        if (!sources.length) return null;
        const { count: overrideCount, ...characteristics } = override ?? {};
        const count = Number.isFinite(overrideCount)
          ? overrideCount
          : (Number.isFinite(params.count)
            ? params.count
            : parseCount(String(operation.actionText ?? '')));
        if (!Number.isFinite(count) || count < 1 || count > 100) return null;
        const ids = [];
        for (let index = 0; index < count; index++) {
          const source = sources[index % sources.length];
          const id = Math.max(0, ...state.objects.map((object) => object.id)) + 1;
          const token = createState({
            objects: [{
              ...source,
              ...characteristics,
              id,
              controller: 'you',
              zone: 'battlefield',
              damage: 0,
              counters: {},
              status: {},
              attachedTo: null,
              isToken: true,
              copyOf: source.id ?? source.name,
            }],
          }).objects[0];
          state.objects.push(token);
          ids.push(id);
        }
        state.choices[operation.id] = ids;
        return true;
      }
      const pt = parsePT(description) ?? { power: null, toughness: null };
      const name = description
        .replace(/^\d+\/\d+\s+/, '')
        .replace(/\b(a|an|two|three|four|five|six|seven|eight|nine|ten)\b/gi, '')
        .replace(/\btokens?\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim() || 'token';
      const count = Number.isFinite(params.count)
        ? params.count
        : parseCount(operation.actionText);
      const types = parseTypes(name);
      for (const subtype of [
        'Food', 'Treasure', 'Clue', 'Vampire', 'Devil', 'Spirit', 'Elemental',
      ]) {
        if (new RegExp(`\\b${subtype}\\b`, 'i').test(name)) types.push(subtype.toLowerCase());
      }
      if (/food|treasure|clue/i.test(name) && !types.includes('artifact')) types.push('artifact');
      const colors = [...COLOR_NAMES].filter((color) => new RegExp(`\\b${color}\\b`, 'i').test(name));
      const ids = [];
      for (let index = 0; index < count; index++) {
        const id = Math.max(0, ...state.objects.map((object) => object.id)) + 1;
        state.objects.push(createState({
          objects: [{
            id, name, controller: 'you', zone: 'battlefield',
            types: [...new Set(types)], colors, power: pt.power, toughness: pt.toughness,
          }],
        }).objects[0]);
        ids.push(id);
      }
      state.choices[operation.id] = ids;
      return true;
    }
    case 'SEARCH_LIBRARY': {
      const text = operation.actionText;
      const countText = /up to\s+/i.test(text) ? text.replace(/^.*?up to\s+/i, '') : text;
      const count = parseCount(countText);
      const chosen = requestObjects(ctx, state, operation, 'library', { limit: count });
      if (!chosen.length) return false;
      const toBattlefield = /onto the battlefield|to the battlefield/i.test(text);
      moveObjects(state, chosen, toBattlefield ? 'battlefield' : 'hand', {
        tapped: /battlefield tapped/i.test(text),
      });
      if (/shuffle/i.test(text)) state.flags.shuffled = true;
      state.choices[operation.id] = chosen;
      return true;
    }
    case 'DISCARD': {
      const count = Number.isFinite(params.count)
        ? params.count
        : parseCount(operation.actionText);
      const againstOpponent = /opponent/i.test(String(params.who ?? operation.actionText));
      const chosen = requestObjects(
        ctx, state, operation, againstOpponent ? 'opponent hand' : 'hand', { limit: count },
      );
      if (!chosen.length) return false;
      moveObjects(state, chosen, 'graveyard');
      state.choices[operation.id] = chosen;
      return true;
    }
    case 'FIGHT': {
      const parts = [params.first, params.second]
        .filter((value) => typeof value === 'string' && value.trim());
      let ids = [];
      if (parts.length === 2) {
        const slot = targetSlot(operation.id, 'target', ctx.castId);
        const bound = boundTarget(state, operation.id, 'target', ctx.castId)
          ?? state.statusTargetRefs?.[operation.id]
          ?? state.propertyTargetRefs?.[operation.id]
          ?? state.counterTargetRefs?.[operation.id];
        const boundSecond = bound != null && /(?:^up to\b|^target\b|^another\b)/i.test(parts[1]);
        const eachOther = /\beach other\b/i.test(parts[1]);
        const stash = {
          slot: state.targets?.[slot],
          status: state.statusTargetRefs?.[operation.id],
          property: state.propertyTargetRefs?.[operation.id],
          counter: state.counterTargetRefs?.[operation.id],
          damage: state.damageTargetRefs?.[operation.id],
        };
        const restore = () => {
          if (stash.slot === undefined) delete state.targets?.[slot];
          else { state.targets ??= {}; state.targets[slot] = stash.slot; }
          if (stash.status === undefined) delete state.statusTargetRefs?.[operation.id];
          else state.statusTargetRefs[operation.id] = stash.status;
          if (stash.property === undefined) delete state.propertyTargetRefs?.[operation.id];
          else state.propertyTargetRefs[operation.id] = stash.property;
          if (stash.counter === undefined) delete state.counterTargetRefs?.[operation.id];
          else state.counterTargetRefs[operation.id] = stash.counter;
          if (stash.damage === undefined) delete state.damageTargetRefs?.[operation.id];
          else state.damageTargetRefs[operation.id] = stash.damage;
        };
        const clear = () => {
          delete state.targets?.[slot];
          delete state.statusTargetRefs?.[operation.id];
          delete state.propertyTargetRefs?.[operation.id];
          delete state.counterTargetRefs?.[operation.id];
          delete state.damageTargetRefs?.[operation.id];
        };
        let firstResolved = [];
        let secondResolved = [];
        for (let index = 0; index < parts.length; index += 1) {
          const part = parts[index];
          if (index === 0 && boundSecond) clear();
          else restore();
          if (index === 1 && eachOther) continue;
          let resolved = resolveTargets(state, operation, ctx, part);
          if (index === 1 && !resolved.length && bound != null) {
            resolved = normalizeIds(bound).filter((id) => findById(state, id));
          }
          if (index === 0) firstResolved = resolved;
          else secondResolved = resolved;
        }
        restore();
        if (eachOther) {
          if (firstResolved.length >= 2) ids = firstResolved.slice(0, 2);
          else if (state.lastChosen.length >= 2) ids = [...state.lastChosen];
        } else if (firstResolved.length && secondResolved.length) {
          ids = [firstResolved[0], secondResolved[0]];
        }
      }
      if (ids.length < 2 && state.lastChosen.length >= 2) ids = [...state.lastChosen];
      if (ids.length < 2) ids = resolveTargets(state, operation, ctx);
      if (ids.length < 2) return false;
      const [leftId, rightId] = ids;
      if (leftId == null || rightId == null || leftId === rightId) return false;
      const first = findById(state, leftId);
      const second = findById(state, rightId);
      if (!first || !second) return false;
      first.damage += effectivePT(state, second).power ?? 0;
      second.damage += effectivePT(state, first).power ?? 0;
      state.lastChosen = [first.id, second.id];
      return true;
    }
    case 'ADD_MANA': {
      if (!params.mana) return null;
      state.mana.push(String(params.mana));
      return true;
    }
    case 'INVESTIGATE': {
      const id = Math.max(0, ...state.objects.map((object) => object.id)) + 1;
      state.objects.push(createState({
        objects: [{
          id, name: 'Clue', controller: 'you', zone: 'battlefield',
          types: ['artifact', 'clue'], power: null, toughness: null,
        }],
      }).objects[0]);
      return true;
    }
    case 'END_TURN':
      state.flags.turnEnded = true;
      return true;
    case 'REGENERATE': {
      const ids = resolveTargets(state, operation, ctx);
      if (!ids.length) return false;
      for (const id of ids) {
        const object = findById(state, id);
        if (object) object.status.regenerated = true;
      }
      return true;
    }
    case 'PREVENT_DAMAGE':
      state.flags.preventedDamage ??= [];
      state.flags.preventedDamage.push(operation.actionText);
      return true;
    case 'COUNTER_SPELL': {
      const ids = resolveTargets(state, operation, ctx, 'stack');
      if (!ids.length) return false;
      moveObjects(state, ids, 'exile');
      state.flags.counteredSpells ??= [];
      state.flags.counteredSpells.push(...ids);
      return true;
    }
    case 'LOOK_AT_TOP': {
      const count = parseCount(operation.actionText);
      const ids = takeFromTop(state, 'library', count);
      state.choices[operation.id] = ids;
      return true;
    }
    case 'PLAY_CARD':
    case 'CAST_SPELL':
    case 'CAST_COPY':
      // A permission, not an execution. CAST_SPELL already records the same
      // wording without resolving a cast, so a copy permission follows it.
      state.flags.canPlay ??= [];
      state.flags.canPlay.push(operation.actionText);
      return true;
    case 'CHOOSE_NEW_TARGETS_COPIES': {
      const chosen = ctx.choose({
        kind: 'yesNo', prompt: operation.actionText, operation, state,
        candidates: [],
      });
      state.choices[operation.id] = Boolean(chosen);
      if (!chosen) return false;
      // The permission is recorded only. Rewriting stack targets would need
      // explicit replacements, which the plan does not supply.
      state.flags.canChooseNewTargets ??= [];
      state.flags.canChooseNewTargets.push(operation.actionText);
      return true;
    }
    case 'REVEAL_TOP': {
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      const count = Number.isFinite(params.count) ? params.count : parseCount(operation.actionText, 1);
      state.flags.revealed ??= [];
      for (const key of keys) {
        const ids = peekFromLibrary(state, key, count);
        state.choices[`${operation.id}:${key}`] = ids;
        state.flags.revealed.push(...ids);
      }
      return true;
    }
    case 'REVEAL_HAND': {
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      state.flags.revealedHands ??= {};
      for (const key of keys) {
        const ids = state.objects
          .filter((object) => object.zone === 'hand' && object.controller === key)
          .map((object) => object.id);
        state.choices[`${operation.id}:${key}`] = ids;
        state.flags.revealedHands[key] = ids;
      }
      return true;
    }
    case 'REVEAL_OPENING_HAND': {
      // "You may reveal this card from your opening hand" is a real decision.
      // The caller supplies the card that became visible; the engine never
      // assumes the optional reveal happened.
      const revealed = resolveExplicitList(state, state.revealSources?.[operation.id]);
      if (!revealed || revealed.some((entry) => typeof entry !== 'number')) return null;
      if (revealed.some((id) => findById(state, id)?.zone !== 'hand')) return null;
      state.choices[operation.id] = revealed;
      state.flags.revealed ??= [];
      state.flags.revealed.push(...revealed);
      return true;
    }
    case 'REVEAL_CARD': {
      // "You may reveal it/that card. If you do, ..." is a decision. The caller
      // supplies what became visible; an anaphoric reference is never resolved
      // to a card by the engine and the "if you do" branch is not assumed true.
      const revealed = resolveExplicitList(state, state.revealSources?.[operation.id]);
      if (!revealed) return null;
      state.choices[operation.id] = revealed;
      state.flags.revealed ??= [];
      state.flags.revealed.push(...revealed);
      return true;
    }
    case 'REVEAL': {
      const what = String(params.what ?? operation.actionText ?? '');
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      let ids;
      const explicitSource = resolveExplicitList(state, state.revealSources?.[operation.id]);
      if (explicitSource) {
        // The caller supplies exactly what became visible. Random and
        // anaphoric reveals are outcomes, not player decisions.
        ids = explicitSource;
        if (params.random || /^(?:that|those|it|them|this card|the card)\b/i.test(what)) {
          state.revealOutcomeIds.add(operation.id);
        }
      } else {
        const candidates = revealCandidates(state, what, keys);
        if (candidates === null) return null;
        if (/^the top card\b/i.test(what)) {
          ids = candidates.slice(0, 1);
        } else if (/^the top\b/i.test(what)) {
          const count = parseCount(what, NaN);
          if (!Number.isFinite(count)) return null;
          ids = candidates.slice(0, count);
        } else if (/\b(?:any number|each|all|up to)\b/i.test(what)
          || /^the cards in (?:your|their) library\b/i.test(what)) {
          ids = candidates;
        } else {
          ids = normalizeIds(ctx.choose({
            kind: 'objects', prompt: what, operation, state, candidates,
          }));
          if (!ids.length) return false;
        }
      }
      state.choices[operation.id] = ids;
      state.flags.revealed ??= [];
      state.flags.revealed.push(...ids);
      return true;
    }
    case 'REVEAL_UNTIL': {
      const spec = revealUntilSpec(params.until ?? operation.actionText);
      if (!spec) {
        // The stop condition is not modeled. The caller supplies the whole
        // revealed sequence; no count, qualifier or result is inferred.
        const revealed = resolveExplicitList(state, state.revealUntilSources?.[operation.id]);
        if (!revealed) return null;
        state.choices[operation.id] = revealed;
        (state.flags.revealed ??= []).push(...revealed);
        state.revealOutcomeIds.add(operation.id);
        return true;
      }
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (keys?.length !== 1) return null;
      const library = state.objects
        .filter((object) => object.zone === 'library' && object.controller === keys[0]);
      const revealed = [];
      let matched = 0;
      for (const object of library) {
        revealed.push(object.id);
        if (matchesRevealUntil(object, spec.descriptor)) {
          matched += 1;
          if (matched >= spec.count) break;
        }
      }
      state.choices[operation.id] = revealed;
      state.flags.revealed ??= [];
      state.flags.revealed.push(...revealed);
      return true;
    }
    case 'LOOK_TOP': {
      // "You may look at the top card of your library" grants access to hidden
      // information. Record the permission without claiming a card was seen
      // and without opening a CHOICE_MADE gate.
      (state.flags.lookAtPermissions ??= []).push({
        id: operation.id,
        what: String(params.zone ?? 'top of library'),
        text: String(operation.actionText ?? ''),
      });
      state.lookOutcomeIds.add(operation.id);
      return true;
    }
    case 'LOOK_AT': {
      const what = String(params.what ?? operation.actionText ?? '');
      const text = String(operation.actionText ?? '');
      if (!/\blibrar(?:y|ies)\b/i.test(what)) {
        const explicit = resolveExplicitList(state, state.lookAtSources?.[operation.id]);
        if (explicit) {
          // Hidden information is an outcome supplied by the caller, never
          // reconstructed from the fixture.
          state.choices[operation.id] = explicit;
          (state.flags.lookedAt ??= []).push({ id: operation.id, what, cards: explicit });
          state.lookOutcomeIds.add(operation.id);
          return true;
        }
        if (params.optional === true && /\blook at\b/i.test(text)) {
          // An ongoing "you may look at ..." permission needs no contents:
          // record what is allowed without claiming anything was seen.
          (state.flags.lookAtPermissions ??= []).push({ id: operation.id, what, text });
          state.lookOutcomeIds.add(operation.id);
          return true;
        }
        return null;
      }
      const keys = resolvePlayerKeys(state, operation, ctx, /opponent/i.test(what)
        ? 'target opponent' : 'you');
      if (keys?.length !== 1) return null;
      const count = parseCount(what, 1);
      const ids = peekFromLibrary(state, keys[0], count, /bottom/i.test(what) ? 'bottom' : 'top');
      state.choices[operation.id] = ids;
      return true;
    }
    case 'LOOK_AT_HAND': {
      // A hand is hidden information. The caller supplies its contents and,
      // when the wording uses an anaphoric player, the player reference.
      const text = String(operation.actionText ?? '');
      const match = text.match(/^look at (target opponent|target player|that player)'s hand$/i);
      if (!match) return null;
      const keys = resolvePlayerKeys(state, operation, ctx, match[1]);
      if (keys?.length !== 1) return null;
      const cards = resolveExplicitList(state, state.lookAtSources?.[operation.id]);
      if (!cards || cards.some((card) => typeof card === 'number'
        && findById(state, card)?.zone !== 'hand')) return null;
      state.choices[operation.id] = cards;
      (state.flags.lookedAt ??= []).push({
        id: operation.id, what: 'hand', player: keys[0], cards,
      });
      state.lookOutcomeIds.add(operation.id);
      return true;
    }
    case 'BECOME_MONARCH': {
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (keys?.length !== 1) return null;
      state.flags.monarch = keys[0];
      return true;
    }
    case 'EXTRA_TURN': {
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      const count = Number.isFinite(params.count) ? params.count : 1;
      state.flags.extraTurns ??= [];
      for (const key of keys) {
        for (let index = 0; index < count; index++) state.flags.extraTurns.push(key);
      }
      return true;
    }
    case 'WIN_GAME':
    case 'LOSE_GAME': {
      // A conditional ending needs its condition modeled. The caller supplies
      // the outcome; the engine never derives it from an unmodeled board state.
      const text = `${operation.guard ?? ''} ${operation.actionText ?? ''}`;
      const conditional = /\bif\b/i.test(text) || Boolean(params.condition);
      let met = true;
      if (conditional) {
        const supplied = state.conditionResults?.[operation.id];
        if (typeof supplied !== 'boolean') return null;
        met = supplied;
        state.flags.gameConditions ??= [];
        state.flags.gameConditions.push({
          id: operation.id,
          condition: params.condition ?? null,
          text: String(operation.actionText ?? ''),
          met,
        });
      }
      // Even a false condition needs a resolvable player for the event record.
      const keys = resolvePlayerKeys(state, operation, ctx, params.who ?? 'you');
      if (!keys?.length) return null;
      if (!met) return true;
      state.flags.gameResults ??= [];
      for (const key of keys) {
        state.flags.gameResults.push({
          player: key,
          result: operation.type === 'WIN_GAME' ? 'win' : 'loss',
          conditionId: conditional ? operation.id : null,
        });
      }
      return true;
    }
    default:
      return null;
  }
}

function gateAllows(operation, state, phase) {
  const dependency = operation.dependsOn;
  if (!dependency?.id) return true;
  // THEN and PREVIOUS_NOT_DONE order one-shot actions. Layer application has
  // its own fixed order, so those gates do not block a continuous effect.
  if (phase === 'layer' && /^(THEN|PREVIOUS_NOT_DONE)$/.test(dependency.condition)) {
    return true;
  }
  switch (dependency.condition) {
    case 'CHOICE_MADE':
      return state.resolved.has(dependency.id) && state.choiceMade.has(dependency.id);
    case 'CHOICE_NOT_MADE':
      return state.resolved.has(dependency.id) && !state.choiceMade.has(dependency.id);
    case 'THEN':
      return state.resolved.has(dependency.id);
    case 'PREVIOUS_NOT_DONE':
      return !state.resolved.has(dependency.id);
    default:
      return true;
  }
}

function traceEntry(operation, phase, status, choiceMade, reason) {
  return {
    id: operation.id,
    source: operation.source ?? 'primary',
    type: operation.type,
    phase,
    layer: operation.layer ?? null,
    sublayer: operation.sublayer ?? null,
    actionText: operation.actionText,
    condition: operation.condition ?? null,
    status,
    choiceMade,
    reason: reason ?? null,
  };
}

/**
 * Apply a resolution plan. State is cloned, never mutated in place.
 * Phases are: choice givers, layer operations, then one-shot actions. Targets
 * prebound by announceTargets are read from their stable slots; otherwise the
 * chooser still runs at resolution.
 */
export function applyPlan(plan, state, {
  choose = deterministicChoose,
  castId = state.castId ?? null,
  skip = null,
  stopAfter = Infinity,
} = {}) {
  const next = structuredClone(state);
  next.objects ??= [];
  next.life ??= { you: 40, opponent: 40 };
  next.mana ??= [];
  next.flags ??= {};
  next.choices ??= {};
  next.targets ??= {};
  next.playerTargets ??= {};
  next.castCostIds ??= new Set();
  next.stack ??= [];
  next.castId ??= null;
  next.resolved ??= new Set();
  const skippedIds = skip ?? next.castCostIds;
  next.choiceMade ??= new Set();
  next.noChoiceIds ??= new Set(Object.entries(next.costPayments ?? {})
    .filter(([, paid]) => paid === false)
    .map(([id]) => Number(id)));
  next.lastChosen ??= [];
  next.lastAmount ??= null;
  next.xPaid ??= null;
  next.manaValue ??= null;
  next.copySources ??= {};
  next.transformResults ??= {};
  next.playerRefs ??= {};
  next.characteristicValues ??= {};
  next.amounts ??= {};
  next.counterMoves ??= {};
  next.counterRemovals ??= {};
  next.pileAssignments ??= {};
  next.evidenceCollections ??= {};
  next.damageTargetRefs ??= {};
  next.tokenOverrides ??= {};
  next.coinFlipOutcomes ??= {};
  next.chooseFromSources ??= {};
  next.lookOutcomeIds ??= new Set();
  next.flags.alternateCosts ??= [];
  next.flags.equipPermissions ??= [];
  next.flags.ventures ??= [];
  next.flags.explores ??= [];
  next.flags.clashes ??= [];
  next.flags.manifests ??= [];
  next.flags.restToGraveyard ??= [];
  next.flags.extraCombatPhases ??= [];
  next.flags.damageAssignments ??= [];
  next.flags.repeatedProcesses ??= [];
  next.flags.openedAttractions ??= [];
  next.flags.initiativeEvents ??= [];
  next.flags.targetChangeInstructions ??= [];
  next.flags.chooseBothPermissions ??= [];
  next.flags.copyInstructions ??= [];
  next.flags.doesTheSameInstructions ??= [];
  next.flags.propertyInstructions ??= [];
  next.flags.becomeInstructions ??= [];
  next.flags.roundingInstructions ??= [];
  next.flags.beginGameOnBattlefield ??= [];
  next.flags.skipDrawSteps ??= [];
  next.flags.skippedTurns ??= [];
  next.flags.collectEvidenceEvents ??= [];
  next.flags.faceUpTurns ??= [];
  next.flags.draftFaceUpInstructions ??= [];
  next.flags.passivePT ??= [];
  next.lastActor ??= null;
  next.lastSacrificed ??= null;
  next.lastPlayer ??= null;
  next.coinFlips ??= [];

  const immediate = plan.immediate ?? [];
  const choiceOps = immediate.filter((operation) => CHOICE_TYPES.has(operation.type));
  const actionOps = immediate.filter((operation) => !CHOICE_TYPES.has(operation.type));
  const layerOps = (plan.layers ?? []).flatMap((layer) => layer.operations ?? []);
  const phases = [
    ['choice', choiceOps, false],
    ['layer', layerOps, true],
    ['action', actionOps, false],
  ];

  const ctx = {
    choose,
    castId,
    card: plan.card ?? null,
    source: sourceCharacteristics(next, { castId, card: plan.card ?? null }),
  };
  const trace = [];
  let processed = 0;
  resolution:
  for (const [phase, operations, isLayer] of phases) {
    for (const operation of operations) {
      if (skippedIds.has(operation.id)) continue;
      // A UI can replay a plan one operation at a time. Counting every
      // attempted operation keeps prefixes identical to the full run.
      if (processed >= stopAfter) break resolution;
      processed += 1;
      if (!guardAllows(operation, next)) {
        trace.push(traceEntry(operation, phase, 'skipped', false, 'state guard'));
        continue;
      }
      if (!gateAllows(operation, next, phase)) {
        trace.push(traceEntry(operation, phase, 'skipped', false, 'dependency gate'));
        continue;
      }
      let result;
      try {
        result = isLayer
          ? applyLayerOperation(next, operation, ctx)
          : applyImmediateOperation(next, operation, ctx);
      } catch (error) {
        result = null;
      }
      if (result === null) {
        trace.push(traceEntry(operation, phase, 'unsupported', false, 'no handler for this operation'));
        continue;
      }
      next.resolved.add(operation.id);
      const choiceMade = result === true
        && !NON_CHOICE_TYPES.has(operation.type)
        && !next.noChoiceIds?.has(operation.id)
        && !next.revealOutcomeIds?.has(operation.id)
        && !next.lookOutcomeIds?.has(operation.id);
      if (choiceMade) next.choiceMade.add(operation.id);
      trace.push(traceEntry(operation, phase, 'applied', choiceMade, null));
    }
  }

  return {
    state: next,
    trace,
    summary: {
      applied: trace.filter((entry) => entry.status === 'applied').length,
      skipped: trace.filter((entry) => entry.status === 'skipped').length,
      unsupported: trace.filter((entry) => entry.status === 'unsupported').length,
    },
  };
}

/** Render a trace as readable English text. */
export function formatTrace(trace) {
  return trace.map((entry) => {
    const layer = entry.layer
      ? ` L${entry.layer}${entry.sublayer ? `/${entry.sublayer}` : ''}`
      : '';
    const condition = entry.condition ? ` [${entry.condition}]` : '';
    const reason = entry.reason ? ` (${entry.reason})` : '';
    return `${entry.status.toUpperCase().padEnd(11)} ${entry.phase.padEnd(6)} #${entry.id} ${entry.type}${layer}${condition}${reason}: ${entry.actionText}`;
  }).join('\n');
}
