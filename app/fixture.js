import {
  bindTarget, boundTarget, candidateObjectIds, createState, effectivePT,
} from '../src/apply-resolution.js';
import {
  canTargetPlayer, isTargetKeywordPhrase, playerKeywordsFrom,
  playerKeywordsInState, targetKeywordsFrom, targetSource, targetSourceFromCard,
} from '../src/target-legality.js';

// A fixed board used by the demo app. Every explicit input below is supplied
// by the caller; none of it is inferred from the card text.
const baseObjects = [
  {
    id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
    types: ['creature'], subtypes: ['human'], colors: ['blue'],
    power: 2, toughness: 3, counters: { '+1/+1': 2 },
  },
  {
    id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
    types: ['land'], subtypes: ['forest'],
  },
  {
    id: 3, name: 'Charlie', controller: 'you', zone: 'battlefield',
    types: ['enchantment'],
  },
  {
    id: 4, name: 'Delta', controller: 'you', zone: 'hand', types: ['instant'],
  },
  {
    id: 5, name: 'Echo', controller: 'opponent', zone: 'hand',
    types: ['creature'], power: 1, toughness: 1,
  },
  {
    id: 6, name: 'Foxtrot', controller: 'you', zone: 'library',
    types: ['creature'], power: 4, toughness: 4,
  },
  {
    id: 7, name: 'Golf', controller: 'you', zone: 'graveyard',
    types: ['creature'], power: 3, toughness: 3,
  },
  {
    id: 8, name: 'Hotel', controller: 'you', zone: 'exile', types: ['artifact'],
  },
  {
    id: 9, name: 'Rest Source', controller: 'you', zone: 'library',
    types: ['land'],
  },
  {
    id: 12, name: 'Opponent Bruiser', controller: 'opponent', zone: 'battlefield',
    types: ['creature'], subtypes: ['goblin'], colors: ['red'],
    power: 2, toughness: 2,
  },
];

// Only add the Equipment when a plan needs it. An extra "this Equipment"
// object would otherwise change target resolution for unrelated cards.
const enteringEquipment = {
  id: 10, name: 'Entering Equipment', controller: 'you', zone: 'battlefield',
  types: ['equipment'],
};

// A copy needs a second creature to copy from. Like the Equipment, it is only
// added for plans that actually ask for one.
const copySourceCreature = {
  id: 11, name: 'Copy Source', controller: 'you', zone: 'battlefield',
  types: ['creature'], subtypes: ['bear'], colors: ['green'],
  power: 4, toughness: 4,
};

// A few demo cards act on themselves. Those need the card itself on the
// board; otherwise "this land" or "it" would resolve to an unrelated object.
const SUBJECTS = new Map([
  ['Crawling Barrens', {
    id: 13, name: 'Crawling Barrens', controller: 'you', zone: 'battlefield',
    types: ['land'],
  }],
]);

// A static group modifier needs matching creatures on both sides so the viewer
// can show that "Other Dwarves you control" excludes the source and opponents.
const EXTRA_OBJECTS = new Map([
  ['Magda, Brazen Outlaw', [
    {
      id: 13, name: 'Magda, Brazen Outlaw', controller: 'you', zone: 'battlefield',
      types: ['creature'], subtypes: ['dwarf'], power: 2, toughness: 2,
    },
    {
      id: 14, name: 'Dwarf Token', controller: 'you', zone: 'battlefield',
      types: ['creature'], subtypes: ['dwarf'], power: 1, toughness: 1,
    },
    {
      id: 15, name: 'Opponent Dwarf', controller: 'opponent', zone: 'battlefield',
      types: ['creature'], subtypes: ['dwarf'], power: 1, toughness: 1,
    },
  ]],
]);

// Added board objects use a separate id range so they never collide with the
// fixed fixture objects or the dynamic source id.
export const BOARD_ID_START = 200;

const CHOICE_TYPES = new Set([
  'CHOOSE_TARGET', 'CHOOSE_GENERIC', 'CHOOSE_MODE', 'CHOOSE_COUNT',
  'OPTIONAL_PAY_COST', 'PAY_MANA', 'ROLL_DIE', 'REVEAL_CARD',
  'REVEAL_OPENING_HAND', 'DRAFT',
]);

const PERMANENT_TYPES = [
  'creature', 'land', 'artifact', 'enchantment', 'planeswalker', 'battle',
];
const SELF_TYPE = new RegExp(`\\bthis (permanent|${PERMANENT_TYPES.join('|')})\\b`, 'i');

function numeric(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Build the viewed card as a real permanent on the board. Values come only
// from Scryfall's card data; nothing here invents a missing P/T or reference.
function sourceFromCard(card) {
  if (!card?.name) return null;
  const typeLine = String(card.type_line ?? '');
  const prefix = typeLine.split('—')[0].trim();
  const types = PERMANENT_TYPES.filter((type) => (
    new RegExp(`\\b${type}s?\\b`, 'i').test(prefix)
  ));
  if (!types.length) return null;
  const source = {
    id: 100,
    name: card.name,
    controller: 'you',
    zone: 'battlefield',
    tapped: false,
    types,
    subtypes: typeLine.includes('—')
      ? typeLine.split('—')[1].trim().toLowerCase().split(/\s+/).filter(Boolean)
      : [],
    colors: Array.isArray(card.colors) ? [...card.colors] : [],
    abilities: targetKeywordsFrom(card.oracle_text),
  };
  const power = numeric(card.power);
  if (power != null) source.power = power;
  const toughness = numeric(card.toughness);
  if (toughness != null) source.toughness = toughness;
  const loyalty = numeric(card.loyalty);
  if (loyalty != null) source.loyalty = loyalty;
  return source;
}

/** Build one caller-added board permanent from Scryfall card data. */
export function boardObjectFromCard(card, id, patch = {}) {
  const base = sourceFromCard(card);
  if (!base || !Number.isInteger(id)) return null;
  const object = {
    ...base,
    id,
    controller: patch.controller === 'opponent' ? 'opponent' : 'you',
  };
  if (PERMANENT_ZONES.includes(patch.zone)) object.zone = patch.zone;
  if (patch.tapped != null) {
    object.status = { ...(object.status ?? {}), tapped: Boolean(patch.tapped) };
  }
  for (const key of ['power', 'toughness']) {
    if (patch[key] !== undefined) {
      const value = numeric(patch[key]);
      if (value == null) delete object[key];
      else object[key] = value;
    }
  }
  if (patch.loyalty !== undefined) {
    const loyalty = numeric(patch.loyalty);
    if (loyalty == null) delete object.loyalty;
    else object.loyalty = loyalty;
  }
  const counters = parseCounters(patch.counters);
  if (counters) object.counters = counters;
  else delete object.counters;
  return object;
}

export function sourceIdForCard(card) {
  if (!card?.name) return null;
  const subject = SUBJECTS.get(card.name);
  if (subject) return subject.id;
  const extra = (EXTRA_OBJECTS.get(card.name) ?? [])
    .find((object) => object.name === card.name);
  return extra?.id ?? (sourceFromCard(card) ? 100 : null);
}

// "this creature", "this land", etc. are explicit references to the viewed
// card. A card that names itself is already found by name; do not add refs for
// name mentions such as "search for a card named <this card>".
function selfReferenceTypes(operation) {
  const texts = [operation.actionText, ...Object.values(operation.params ?? {})]
    .filter((value) => typeof value === 'string' && value.trim());
  const found = new Set();
  for (const text of texts) {
    for (const match of text.matchAll(new RegExp(SELF_TYPE.source, 'gi'))) {
      found.add(match[1].toLowerCase());
    }
  }
  return found;
}

// Counter patches are entered as "+1/+1:2, charge:1". Names may contain
// slashes and plus signs; only the final colon separates count from name.
function parseCounters(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value)
      .map(([name, count]) => [name.trim(), numeric(count)])
      .filter(([, count]) => count != null && count > 0));
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const counters = {};
  for (const part of value.split(',')) {
    const index = part.lastIndexOf(':');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const count = numeric(part.slice(index + 1).trim());
    if (name && count != null && count > 0) counters[name] = count;
  }
  return Object.keys(counters).length ? counters : null;
}

const PERMANENT_ZONES = [
  'battlefield', 'hand', 'library', 'graveyard', 'exile',
];

function patchSource(source, patch) {
  if (!source || !patch || typeof patch !== 'object') return source;
  const next = { ...source };
  if (PERMANENT_ZONES.includes(patch.zone)) next.zone = patch.zone;
  if (patch.tapped != null) {
    next.status = { ...(next.status ?? {}), tapped: Boolean(patch.tapped) };
  }
  if (patch.power !== undefined) next.power = numeric(patch.power);
  if (patch.toughness !== undefined) next.toughness = numeric(patch.toughness);
  if (patch.loyalty !== undefined) next.loyalty = numeric(patch.loyalty);
  const counters = parseCounters(patch.counters);
  if (counters) next.counters = counters;
  return next;
}

function firstRef(value) {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Use the target wording, not the whole sentence: capitalized card names would
// otherwise be read as subtype filters by the engine's candidate matcher.
function candidateText(operation, card) {
  const params = operation.params ?? {};
  const wording = operation.type === 'DAMAGE' ? params.target
    : operation.type === 'FIGHT' ? params.second
      : null;
  const text = String(wording ?? operation.actionText ?? '');
  return card?.name ? text.replace(new RegExp(escapeRegExp(card.name), 'gi'), ' ') : text;
}

function targetCandidates(state, operation, card, sourceId = null) {
  const text = candidateText(operation, card);
  const refs = selfReferenceTypes({ actionText: text, params: {} });
  const selfMatch = sourceId != null
    && (refs.has('permanent')
      || PERMANENT_TYPES.some((type) => refs.has(type)
        && findObject(state, sourceId)?.types?.includes(type)));
  if (selfMatch) return [sourceId];
  const source = targetSource(findObject(state, sourceId))
    ?? targetSourceFromCard(card);
  return candidateObjectIds(state, text, null, operation.type === 'DAMAGE', source);
}

function playerCandidates(state, card, source) {
  const textKeywords = playerKeywordsFrom(card?.oracle_text);
  return Object.keys(state.life ?? {}).filter((player) => canTargetPlayer(
    player, source, [...textKeywords, ...playerKeywordsInState(state, player)],
  ));
}

// A user-supplied target is explicit. Write it to every resolver that may
// read this operation; open wording such as "any target" keeps its own slot.
function setTargetOverride(state, operation, id) {
  bindTarget(state, operation.id, [id], 'target');
  state.statusTargetRefs[operation.id] = [id];
  state.propertyTargetRefs[operation.id] = [id];
  state.counterTargetRefs[operation.id] = [id];
  if (operation.type === 'DAMAGE') state.damageTargetRefs[operation.id] = [id];
}

export function planOperations(plan) {
  return [
    ...(plan.immediate ?? []),
    ...(plan.layers ?? []).flatMap((layer) => layer.operations ?? []),
  ];
}

const SESSION_ID_KEYS = ['targetRefs', 'statusTargetRefs', 'propertyTargetRefs', 'counterTargetRefs', 'damageTargetRefs', 'stickerTargetRefs', 'counterDistribution', 'counterMoves', 'counterRemovals', 'enterAttachments', 'pileAssignments', 'evidenceCollections', 'playerRefs', 'copySources', 'transformResults', 'characteristicValues', 'amounts', 'tokenOverrides', 'coinFlipOutcomes', 'chooseFromSources', 'revealSources', 'revealUntilSources', 'lookAtSources', 'costPayments', 'conditionResults'];
const SESSION_PLAYER_KEYS = ['playerRefs', 'playerTargets'];
const SESSION_SCALAR_KEYS = ['life', 'mana', 'lastChosen', 'lastActor', 'lastPlayer', 'lastActivatedAbility', 'xPaid', 'manaValue', 'activatedAbilityTypes', 'attachedAbilities', 'attachedStaticAbilities', 'notRememberedAbilities', 'removedAbilitySources', 'effectSources', 'damageSources', 'turnEffects', 'registeredDummies', 'targets'];
const SESSION_FLAG_KEYS = ['alternateCosts', 'equipPermissions', 'ventures', 'explores', 'clashes', 'manifests', 'restToGraveyard', 'extraCombatPhases', 'damageAssignments', 'repeatedProcesses', 'openedAttractions', 'initiativeEvents', 'targetChangeInstructions', 'chooseBothPermissions', 'copyInstructions', 'doesTheSameInstructions', 'propertyInstructions', 'becomeInstructions', 'roundingInstructions', 'beginGameOnBattlefield', 'skipDrawSteps', 'skippedTurns', 'collectEvidenceEvents', 'faceUpTurns', 'draftFaceUpInstructions', 'passivePT', 'turnEnded', 'preventedDamage', 'counteredSpells', 'shuffled'];

function remapId(value, map) {
  if (Array.isArray(value)) return value.map((entry) => remapId(entry, map));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      const mappedKey = /^\d+$/.test(key) && map.has(Number(key)) ? String(map.get(Number(key))) : key;
      out[mappedKey] = remapId(entry, map);
    }
    return out;
  }
  if (Number.isInteger(value) && map.has(value)) return map.get(value);
  if (typeof value === 'string' && /^\d+$/.test(value) && map.has(Number(value))) return String(map.get(Number(value)));
  return value;
}

function mergeSessionState(state, session, overrides = {}) {
  if (!session || typeof session !== 'object') return;
  const byId = new Map(state.objects.map((object) => [object.id, object]));
  for (const raw of session.objects ?? []) {
    if (!raw || !Number.isInteger(raw.id)) continue;
    const target = byId.get(raw.id);
    if (target) {
      target.zone = raw.zone ?? target.zone;
      target.controller = raw.controller ?? target.controller;
      target.types = Array.isArray(raw.types) ? [...raw.types] : target.types;
      target.subtypes = Array.isArray(raw.subtypes) ? [...raw.subtypes] : target.subtypes;
      target.colors = Array.isArray(raw.colors) ? [...raw.colors] : target.colors;
      target.abilities = Array.isArray(raw.abilities) ? [...raw.abilities] : target.abilities;
      target.stickers = Array.isArray(raw.stickers) ? [...raw.stickers] : target.stickers;
      target.power = raw.power ?? null;
      target.toughness = raw.toughness ?? null;
      target.damage = Number.isFinite(raw.damage) ? raw.damage : 0;
      target.counters = raw.counters ? { ...raw.counters } : {};
      target.status = { tapped: false, attacking: false, blocking: false, ...(raw.status ?? {}) };
      target.attachedTo = raw.attachedTo ?? null;
      target.isToken = Boolean(raw.isToken);
      target.copyOf = raw.copyOf ?? null;
      if (raw.loyalty != null) target.loyalty = raw.loyalty;
      else delete target.loyalty;
      continue;
    }
    state.objects.push({
      ...JSON.parse(JSON.stringify(raw)),
      counters: { ...(raw.counters ?? {}) },
      status: { tapped: false, attacking: false, blocking: false, ...(raw.status ?? {}) },
      types: [...(raw.types ?? [])],
      subtypes: [...(raw.subtypes ?? [])],
      colors: [...(raw.colors ?? [])],
      abilities: [...(raw.abilities ?? [])],
      stickers: [...(raw.stickers ?? [])],
    });
  }
  const hasLifeOverride = overrides.life?.you !== undefined || overrides.life?.opponent !== undefined;
  if (!hasLifeOverride && session.life && typeof session.life === 'object') {
    for (const key of ['you', 'opponent']) {
      const value = Number(session.life[key]);
      if (Number.isFinite(value)) state.life[key] = value;
    }
  }
  if (Array.isArray(session.mana) && !Array.isArray(overrides.mana)) state.mana = [...session.mana];
  if (session.flags && typeof session.flags === 'object') {
    state.flags = { ...(state.flags ?? {}), ...JSON.parse(JSON.stringify(session.flags)) };
  }
  // Session carries board state; operation bindings are recomputed below for the
  // selected plan.
}

export function createDemoState(plan, card = null, overrides = {}) {
  const ops = planOperations(plan);
  const subject = SUBJECTS.get(card?.name ?? '') ?? null;
  const extras = EXTRA_OBJECTS.get(card?.name ?? '') ?? [];
  const curatedSource = subject
    ?? extras.find((object) => object.name === card?.name)
    ?? null;
  const dynamicSource = curatedSource ? null : sourceFromCard(card);
  const source = patchSource(curatedSource ?? dynamicSource, overrides.source);
  const sourceId = source?.id ?? null;
  const patchedSubject = source && subject?.id === source.id ? source : subject;
  const patchedExtras = source && curatedSource !== subject
    ? extras.map((object) => (object.id === source.id ? source : object))
    : extras;
  const needsEquipment = ops.some((op) => op.type === 'ENTERS_ATTACHED');
  const needsCopySource = ops.some((op) => op.type === 'BECOME'
    && /copy/i.test(String(op.params?.into ?? '')));
  const board = (Array.isArray(overrides.board) ? overrides.board : [])
    .filter((object) => object && Number.isInteger(object.id));
  let objects = [
    ...baseObjects,
    ...(needsEquipment ? [enteringEquipment] : []),
    ...(needsCopySource ? [copySourceCreature] : []),
    ...(patchedSubject ? [patchedSubject] : []),
    ...(dynamicSource && source && curatedSource === null ? [source] : []),
    ...patchedExtras,
    ...board,
  ];
  if (overrides.session?.objects) {
    const sessionObjects = JSON.parse(JSON.stringify(overrides.session.objects));
    const sourceName = source?.name ?? card?.name ?? null;
    let matchedSource = false;
    objects = sessionObjects.map((object) => {
      if (!matchedSource && sourceName && object.name === sourceName) {
        matchedSource = true;
        return {
          ...object,
          id: source?.id ?? object.id,
          zone: source?.zone ?? object.zone,
          status: { ...(object.status ?? {}), ...(source?.status ?? {}) },
          power: source?.power ?? object.power,
          toughness: source?.toughness ?? object.toughness,
          loyalty: source?.loyalty ?? object.loyalty,
          counters: source?.counters ?? object.counters,
        };
      }
      return object;
    });
    if (source && !objects.some((object) => object.id === source.id)) objects.push(source);
    for (const extra of [needsEquipment ? enteringEquipment : null, needsCopySource ? copySourceCreature : null]) {
      if (extra && !objects.some((object) => object.id === extra.id)) objects.push(extra);
    }
  }
  // createState normalizes known fields; loyalty is viewer data and must be
  // restored on every permanent that carries it.
  const loyaltyById = new Map(objects
    .filter((object) => object.loyalty != null)
    .map((object) => [object.id, object.loyalty]));
  const per = (value) => Object.fromEntries(ops.map((op) => [op.id, value]));
  // These two wordings need a caller decision. Everything else resolves from
  // the board and the card text.
  const playerRefs = Object.fromEntries(ops
    .filter((op) => /that spell's controller/i.test(String(op.actionText)))
    .map((op) => [op.id, 'opponent']));
  const damageTargetRefs = Object.fromEntries(ops
    .filter((op) => op.type === 'DAMAGE' && /any target/i.test(String(op.actionText)))
    .map((op) => [op.id, [12]]));
  const life = Object.fromEntries(['you', 'opponent'].map((key) => {
    const value = overrides.life?.[key] ?? 20;
    return [key, Number.isFinite(Number(value)) ? Number(value) : 20];
  }));
  const xPaid = overrides.xPaid === undefined ? 3 : numeric(overrides.xPaid);
  const manaValue = overrides.manaValue === undefined ? 3 : numeric(overrides.manaValue);
  const state = createState({
    objects,
    life,
    xPaid,
    manaValue,
    // Printed amounts resolve from the card text. Only "that many" has no
    // resolvable source in this demo board, so that one value is supplied.
    amounts: Object.fromEntries(ops
      .filter((op) => /that many/i.test(String(op.actionText)))
      .map((op) => [op.id, 2])),
    costPayments: per(true),
    conditionResults: per(true),
    coinFlipOutcomes: per(['heads']),
    playerRefs,
    copySources: per({ id: 'source', name: 'Source Spell' }),
    transformResults: per({ 1: { name: 'Transformed Alpha', types: ['creature'], power: 3, toughness: 3 } }),
    tokenOverrides: per({ name: 'Token', types: ['creature'], power: 1, toughness: 1, count: 1 }),
    characteristicValues: per({ objectId: 1, power: 2, toughness: 3 }),
    chooseFromSources: per([1, 2, 3]),
    revealSources: Object.fromEntries(ops.map((op) => [op.id,
      op.type === 'REVEAL_OPENING_HAND' ? [4] : [6, 'label']])),
    revealUntilSources: per([6, 'label']),
    lookAtSources: per([5, 'hidden']),
    statusTargetRefs: per([1]),
    propertyTargetRefs: per([1, 3]),
    stickerTargetRefs: per([1]),
    stickerValues: per('Named'),
    // Only anaphoric counter removals need a supplied object. A wording such
    // as "put two +1/+1 counters on this land" should resolve from the text.
    counterTargetRefs: Object.fromEntries(ops.map((op) => [op.id,
      ['REMOVE', 'REMOVE_COUNTER', 'DOUBLE_COUNTERS'].includes(op.type) ? [1] : undefined])),
    counterDistribution: per({ 1: 2 }),
    // "each creature and each player" resolves from the wording; only the
    // free-form "any target" is given a concrete object by the caller.
    damageTargetRefs,
    restSources: per([9]),
    evidenceCollections: Object.fromEntries(ops.map((op) => [op.id,
      op.type === 'COLLECT_EVIDENCE'
        ? { cards: [7], total: Math.max(3, Number(op.params?.value) || 3) }
        : { declined: true }])),
    counterMoves: per({ from: 'its', to: 2, counters: { '+1/+1': 2 } }),
    counterRemovals: per({ counter: '+1/+1', all: true }),
    enterAttachments: per({ objectId: 10, hostId: 1 }),
    pileAssignments: Object.fromEntries(ops.map((op) => [op.id, {
      you: Array.from(
        { length: Number.isInteger(op.params?.piles) ? op.params.piles : 2 },
        (_, index) => [index + 1],
      ),
    }])),
  });
  for (const [id, loyalty] of loyaltyById) {
    const object = state.objects.find((entry) => entry.id === id);
    if (object) object.loyalty = loyalty;
  }
  mergeSessionState(state, overrides.session, overrides);
  if (overrides.session) {
    const operationRefs = ['statusTargetRefs', 'propertyTargetRefs', 'counterTargetRefs', 'damageTargetRefs', 'stickerTargetRefs', 'playerRefs', 'amounts', 'coinFlipOutcomes', 'revealSources', 'conditionResults', 'costPayments'];
    for (const key of operationRefs) state[key] = {};
    state.targets = {};
    state.playerTargets = {};
    state.choices = {};
    state.lastChosen = [];
    state.lastActor = null;
    state.lastPlayer = null;
    for (const op of ops) {
      const text = String(op.actionText ?? '');
      if (/that spell's controller/i.test(text)) state.playerRefs[op.id] = 'opponent';
      if (op.type === 'DAMAGE' && /any target/i.test(text)) state.damageTargetRefs[op.id] = [12];
      if (/that many/i.test(text)) state.amounts[op.id] = 2;
      state.costPayments[op.id] = true;
      state.conditionResults[op.id] = true;
      state.coinFlipOutcomes[op.id] = ['heads'];
    }
  }
  for (const op of ops) {
    const text = String(op.actionText ?? '');
    if (subject && /this land/i.test(text)) {
      bindTarget(state, op.id, [subject.id], 'target');
    }
    if (dynamicSource) {
      const refs = selfReferenceTypes(op);
      const isSelf = refs.has('permanent')
        || PERMANENT_TYPES.some((type) => refs.has(type) && dynamicSource.types.includes(type));
      if (isSelf) {
        const id = dynamicSource.id;
        bindTarget(state, op.id, [id], 'target');
        bindTarget(state, op.id, [id], 'source');
        state.statusTargetRefs[op.id] = [id];
        state.propertyTargetRefs[op.id] = [id];
        if (['PUT_COUNTER', 'REMOVE', 'REMOVE_COUNTER', 'DOUBLE_COUNTERS'].includes(op.type)) {
          state.counterTargetRefs[op.id] = [id];
        }
        state.choices[op.id] = [id];
      } else if (CHOICE_TYPES.has(op.type)) {
        state.choices[op.id] = [1];
      }
    } else if (subject) {
      state.choices[op.id] = [subject.id];
    } else if (CHOICE_TYPES.has(op.type)) {
      state.choices[op.id] = [1];
    }
  }
  const warnings = [...(Array.isArray(overrides.boardWarnings) ? overrides.boardWarnings : [])];
  const byId = new Map(ops.map((op) => [op.id, op]));
  const validIds = new Set(state.objects.map((object) => object.id));
  for (const [key, patch] of Object.entries(overrides.operations ?? {})) {
    const op = byId.get(Number(key));
    if (!op || !patch || typeof patch !== 'object') continue;
    if (patch.amount !== undefined && patch.amount !== '') {
      const amount = numeric(patch.amount);
      if (amount != null) state.amounts[op.id] = amount;
      else warnings.push(`Operation ${op.id}: invalid amount`);
    }
    if (patch.targetRef !== undefined && patch.targetRef !== '') {
      const id = Number(patch.targetRef);
      const candidates = targetCandidates(state, op, card, sourceId);
      if (validIds.has(id) && candidates.includes(id)) {
        setTargetOverride(state, op, id);
      } else {
        warnings.push(`Operation ${op.id}: target ${patch.targetRef} is not a legal candidate`);
      }
    }
    if (patch.playerRef !== undefined && patch.playerRef !== '') {
      if (!Object.hasOwn(state.life, patch.playerRef)) {
        warnings.push(`Operation ${op.id}: unknown player ${patch.playerRef}`);
      } else {
        const source = targetSource(findObject(state, sourceId))
          ?? targetSourceFromCard(card);
        const candidates = playerCandidates(state, card, source);
        if (candidates.includes(patch.playerRef)) state.playerRefs[op.id] = patch.playerRef;
        else warnings.push(`Operation ${op.id}: player ${patch.playerRef} is not a legal candidate`);
      }
    }
    if (patch.coin !== undefined && patch.coin !== '') {
      if (patch.coin === 'heads' || patch.coin === 'tails') {
        state.coinFlipOutcomes[op.id] = [patch.coin];
      } else {
        warnings.push(`Operation ${op.id}: coin must be heads or tails`);
      }
    }
    if (patch.revealRef !== undefined && patch.revealRef !== '') {
      const refs = Array.isArray(patch.revealRef) ? patch.revealRef : [patch.revealRef];
      const cleaned = refs.filter((entry) => (
        (typeof entry === 'string' && entry.trim()) || validIds.has(Number(entry))
      ));
      if (cleaned.length) state.revealSources[op.id] = cleaned;
      else warnings.push(`Operation ${op.id}: invalid reveal source`);
    }
    if (patch.condition !== undefined) state.conditionResults[op.id] = Boolean(patch.condition);
    if (patch.costPaid !== undefined) state.costPayments[op.id] = Boolean(patch.costPaid);
  }
  state.inputWarnings = warnings;
  return state;
}

export function serializeState(state) {
  const plain = JSON.parse(JSON.stringify(state, (_key, value) => (
    value instanceof Set ? [...value] : value
  )));
  for (const object of plain.objects ?? []) {
    // Target keywords are parsed from card data for legality checks only. They
    // are not part of the viewer's serialized state payload.
    object.abilities = (object.abilities ?? [])
      .filter((ability) => !isTargetKeywordPhrase(ability));
    const effective = effectivePT(state, findObject(state, object.id));
    object.effectivePower = effective.power;
    object.effectiveToughness = effective.toughness;
  }
  return plain;
}

function findObject(state, id) {
  return state.objects?.find((object) => object.id === id) ?? null;
}

const TARGET_TYPES = new Set([
  'DAMAGE', 'DESTROY', 'EXILE', 'SACRIFICE', 'UNTAP', 'TAP', 'PUMP',
  'PROPERTY', 'PUT_COUNTER', 'REMOVE', 'REMOVE_COUNTER', 'DOUBLE_COUNTERS',
  'ATTACH', 'FIGHT', 'BOUNCE', 'REGENERATE',
]);
const TARGET_WORDING = /\b(?:any target|target (?:creature|player|permanent|object|opponent)|that (?:creature|permanent|player)|controller)\b/i;
const PLAYER_WORDING = /\b(?:target player|that player|controller)\b/i;

function countersToText(counters) {
  return Object.entries(counters ?? {})
    .map(([name, count]) => `${name}:${count}`)
    .join(', ');
}

/** Describe the caller-supplied values that can change a plan's result. */
export function describeInputs(plan, state, card) {
  const sourceId = sourceIdForCard(card);
  const source = findObject(state, sourceId);
  const objects = state.objects.map((object) => ({
    id: object.id,
    name: object.name,
    controller: object.controller,
    zone: object.zone,
    types: [...(object.types ?? [])],
  }));
  const board = state.objects
    .filter((object) => object.id >= BOARD_ID_START)
    .map((object) => ({
      id: object.id,
      name: object.name,
      controller: object.controller,
      zone: object.zone,
      tapped: Boolean(object.status?.tapped),
      power: object.power ?? null,
      toughness: object.toughness ?? null,
      loyalty: object.loyalty ?? null,
      counters: countersToText(object.counters),
    }));
  const operations = planOperations(plan).map((op) => {
    const text = String(op.actionText ?? '');
    const fields = [];
    if (/\bX\b|that many/i.test(text) || state.amounts?.[op.id] != null) {
      fields.push({ key: 'amount', label: 'Amount', value: state.amounts?.[op.id] ?? null });
    }
    if (TARGET_TYPES.has(op.type) || TARGET_WORDING.test(text)) {
      const candidates = targetCandidates(state, op, card, sourceId);
      const stored = op.type === 'DAMAGE'
        ? firstRef(state.damageTargetRefs?.[op.id])
        : ['PUT_COUNTER', 'REMOVE', 'REMOVE_COUNTER', 'DOUBLE_COUNTERS'].includes(op.type)
          ? firstRef(state.counterTargetRefs?.[op.id])
          : firstRef(state.statusTargetRefs?.[op.id])
            ?? firstRef(state.propertyTargetRefs?.[op.id])
            ?? firstRef(boundTarget(state, op.id, 'target'));
      const value = candidates.includes(stored) ? stored : candidates[0] ?? null;
      fields.push({ key: 'targetRef', label: 'Target object', value, candidates });
    }
    if (PLAYER_WORDING.test(text) || state.playerRefs?.[op.id] != null) {
      fields.push({
        key: 'playerRef', label: 'Player', value: state.playerRefs?.[op.id] ?? null,
      });
    }
    if (op.type === 'FLIP_COIN') {
      fields.push({
        key: 'coin', label: 'Coin', value: firstRef(state.coinFlipOutcomes?.[op.id]) ?? null,
      });
    }
    if (/^REVEAL/.test(op.type) || ['LOOK_AT', 'DRAFT'].includes(op.type)) {
      fields.push({
        key: 'revealRef', label: 'Reveal source', value: state.revealSources?.[op.id] ?? null,
      });
    }
    if (op.condition) {
      fields.push({
        key: 'condition', label: 'Condition true',
        value: state.conditionResults?.[op.id] ?? true,
      });
    }
    if (state.costPayments?.[op.id] === false) {
      fields.push({ key: 'costPaid', label: 'Cost paid', value: false });
    }
    return { id: op.id, type: op.type, actionText: text, fields };
  }).filter((operation) => operation.fields.length);
  return {
    life: { ...state.life },
    xPaid: state.xPaid ?? null,
    manaValue: state.manaValue ?? null,
    source: source ? {
      id: source.id,
      name: source.name,
      zone: source.zone,
      tapped: Boolean(source.status?.tapped),
      power: source.power ?? null,
      toughness: source.toughness ?? null,
      loyalty: source.loyalty ?? null,
      counters: countersToText(source.counters),
    } : null,
    ...(board.length ? { board } : {}),
    objects,
    operations,
  };
}
