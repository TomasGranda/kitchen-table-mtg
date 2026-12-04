// Engine step 3: conceptual resolution plan.
//
// This module does not run a game. It takes the effect graph produced by
// vocabulary.js and groups recognized effects into:
//   - layers: continuous effects that change copy/control/type/color/abilities/P-T,
//   - actions: one-shot state changes, ordered by the dependency graph,
//   - definitions: text that defines X for other effects,
//   - staticText: keyword lines, properties and restrictions,
//   - replacements: deferred replacement effects,
//   - excluded: UNKNOWN effects.
//
// There is no state mutation, no choice resolution and no rules enforcement.
// The goal is to make the shape of a card visible before implementing layers.

export const LAYERS = [
  { number: 1, name: 'copy' },
  { number: 2, name: 'control' },
  { number: 3, name: 'text' },
  { number: 4, name: 'type' },
  { number: 5, name: 'color' },
  { number: 6, name: 'ability' },
  { number: 7, name: 'power and toughness' },
  { number: 8, name: 'other continuous effects' },
];

const SUBLAYER_ORDER = { '7a': 1, '7b': 2, '7c': 3, '7d': 4, '7e': 5 };

const COLOR_WORDS = new Set([
  'white', 'blue', 'black', 'red', 'green', 'colorless',
]);

const LAYER_BY_TYPE = new Map(Object.entries({
  COPY_CARD: 1,
  COPY_CARDS: 1,
  ENTER_AS_COPY: 1,
  GAIN_CONTROL: 2,
  EXCHANGE_CONTROL: 2,
  GAIN_KEYWORD: 6,
  HAS_TEXT: 6,
  TRIGGER_ADDITIONAL: 6,
  BASE_PT: 7,
  PUMP: 7,
  SWITCH_PT: 7,
  PLAY_LAND: 8,
  MAX_HAND_SIZE: 8,
  NO_LOSS: 8,
  MANA_NOT_LOST: 8,
}).map(([type, layer]) => [type, layer]));

const SUBLAYER_BY_TYPE = new Map(Object.entries({
  BASE_PT: '7b',
  PUMP: '7c',
  SWITCH_PT: '7e',
}).map(([type, sublayer]) => [type, sublayer]));

const COUNTER_TYPES = new Set([
  'PUT_COUNTER', 'REMOVE_COUNTER', 'MOVE_COUNTERS', 'DISTRIBUTE_COUNTERS',
  'ENTERS_WITH_COUNTERS', 'ESCAPES_WITH_COUNTERS', 'DOUBLE_COUNTERS',
]);

// Only counters that change power or toughness belong to sublayer 7d.
// Point counters, charge counters, lore counters, etc. are immediate actions.
function counterAffectsPT(effect) {
  const text = `${effect.params?.counter ?? ''} ${effect.actionText ?? ''}`;
  return /[+-]?\d+\/[+-]?\d+|power and toughness|power or toughness/i.test(text);
}

const STATIC_TYPES = new Set([
  'KEYWORD',
  'ABILITY_WORD',
  'RESTRICTION',
  'DECK_ANY_NUMBER',
  'LEVEL',
  // Keyword lines: "Crew 2" and "This spell costs {3} less to cast" do not
  // resolve as one-shot actions.
  'CREW',
  'COST_MODIFIER',
]);

const DEFINITION_TYPES = new Set(['X_DEFINITION']);

// One effect can change characteristics in several layers at once. Only
// high-signal secondary tokens are expanded; generic KEYWORD tokens are too
// noisy because they also match keyword costs and reminder text.
const EXPANDABLE_TOKEN_TYPES = new Set(['PUMP', 'GAIN_KEYWORD']);

function additionalOperations(effect) {
  const operations = [];
  const seen = new Set();

  if (effect.type === 'BECOME') {
    const into = String(effect.params?.into ?? '');
    const pt = into.match(/([+-]?\d+)\/([+-]?\d+)/);
    if (pt && !/\bcopy\b/i.test(into)) {
      operations.push({
        classification: {
          layer: 7, sublayer: '7b', note: 'base P/T from the type change',
        },
        type: 'BASE_PT',
        params: { power: Number(pt[1]), toughness: Number(pt[2]) },
        actionText: into,
        source: 'become-pt',
      });
      seen.add('become-pt');
    }
  }

  for (const token of effect.tokens ?? []) {
    if (!EXPANDABLE_TOKEN_TYPES.has(token.type) || token.type === effect.type) continue;
    const key = `token:${token.type}:${token.params?.keyword ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    operations.push({
      classification: {
        layer: LAYER_BY_TYPE.get(token.type),
        sublayer: SUBLAYER_BY_TYPE.get(token.type) ?? null,
        note: `secondary ${token.type} token`,
      },
      type: token.type,
      params: token.params ?? {},
      actionText: token.raw,
      source: `token:${token.type}`,
    });
  }
  return operations;
}

function propertyClassification(effect) {
  const params = effect.params ?? {};
  const value = String(params.value ?? '').toLowerCase();
  if (params.characteristic || /equal to/i.test(value)) {
    return { layer: 7, sublayer: '7a', note: 'characteristic-defining ability' };
  }
  if (COLOR_WORDS.has(value)) {
    return { layer: 5, note: 'color characteristic' };
  }
  if (params.cost && params.direction) {
    return { layer: 8, note: 'cost modifier' };
  }
  return { bucket: 'static', note: 'static property' };
}

function specialClassification(effect) {
  const type = effect.type;
  if (DEFINITION_TYPES.has(type)) {
    return { bucket: 'definition', note: 'defines X for other effects' };
  }
  if (type === 'BECOME') {
    const into = String(effect.params?.into ?? '');
    if (/\b(tapped|untapped|attacking|blocking)\b/i.test(into)) {
      return { bucket: 'immediate', note: 'status change, not a layer operation' };
    }
    if (/\bcopy\b/i.test(into)) {
      return { layer: 1, note: 'copy effect' };
    }
    return { layer: 4, note: 'type or characteristic change' };
  }
  if (type === 'BASE_PT' && /equal to/i.test(String(effect.params?.value ?? ''))) {
    return { layer: 7, sublayer: '7a', note: 'characteristic-defining ability' };
  }
  if (COUNTER_TYPES.has(type)) {
    return counterAffectsPT(effect)
      ? { layer: 7, sublayer: '7d' }
      : { bucket: 'immediate', note: 'counter without a P/T change' };
  }
  if (type === 'OPTIONAL_PAY_COST' || type === 'ALTERNATE_COST') {
    return { bucket: 'immediate', note: 'cost payment, not a continuous effect' };
  }
  if (type === 'COPY_SPELL') {
    return { bucket: 'immediate', note: 'one-shot copy on the stack' };
  }
  if (type === 'ENCHANT' || (type === 'EQUIP' && effect.params?.cost)) {
    return { bucket: 'static', note: 'keyword line, not a one-shot action' };
  }
  if (type === 'PROPERTY') return propertyClassification(effect);
  if (STATIC_TYPES.has(type)) {
    return { bucket: 'static', note: 'keyword line, property or restriction' };
  }
  if (LAYER_BY_TYPE.has(type)) {
    return {
      layer: LAYER_BY_TYPE.get(type),
      sublayer: SUBLAYER_BY_TYPE.get(type) ?? null,
    };
  }
  return { bucket: 'immediate' };
}

// Redirection and prevention wording describes an event that modifies another
// event. It is not a one-shot action the engine can execute on its own. Some
// effects only *mention* such wording inside a cost or a quoted ability, so the
// check is limited to the types whose own operation can be a replacement.
const REPLACEMENT_TYPES = new Set(['PREVENT_DAMAGE', 'REDIRECT_DAMAGE']);
const REPLACEMENT_ACTION_TYPES = new Set([
  'ADD_MANA', 'BECOME', 'CHOOSE_MODE', 'CREATE_TOKEN', 'DAMAGE', 'DESTROY',
  'DRAW', 'EXILE', 'GAIN_CONTROL', 'KEYWORD', 'MOVE_TO_LIBRARY_ZONE',
  'PROPERTY', 'REMOVE_COUNTER', 'X_DEFINITION',
]);

function isReplacementWording(effect) {
  if (REPLACEMENT_TYPES.has(effect.type)) return true;
  if (!REPLACEMENT_ACTION_TYPES.has(effect.type)) return false;
  const guard = String(effect.guard ?? '');
  let text = String(effect.actionText ?? '');
  // A token's quoted abilities are not the replacement that creates the token.
  if (effect.type === 'CREATE_TOKEN') text = text.replace(/"[^"]*"/g, ' ');
  const all = `${guard} ${text}`;
  if (/\bwould\b[^.?!]*\binstead\b/i.test(all)) return true;
  if (/\bwould\b[^.?!]*\bprevent\b/i.test(all)) return true;
  if (guard && /\bwould\b/i.test(guard) && /\binstead\b/i.test(text)) return true;
  const lead = text.trim()
    .replace(/^as long as [^,]+,\s*/i, '')
    .replace(/^(?:until end of turn|until your next turn),?\s*/i, '');
  return /^prevent\b/i.test(lead);
}

/** Assign one effect to a bucket and, when applicable, a layer/sublayer. */
export function classifyEffect(effect) {
  if (effect.type === 'UNKNOWN' || effect.type === 'REMINDER') {
    return { bucket: 'excluded', layer: null, sublayer: null, note: 'unrecognized effect' };
  }
  if (effect.dependsOn?.condition === 'REPLACEMENT') {
    return { bucket: 'replacement', layer: null, sublayer: null, note: 'deferred by design' };
  }
  if (isReplacementWording(effect)) {
    return { bucket: 'replacement', layer: null, sublayer: null, note: 'replacement wording' };
  }
  const classification = specialClassification(effect);
  const condition = effect.dependsOn?.condition ?? null;
  return {
    bucket: classification.bucket ?? 'layer',
    layer: classification.layer ?? null,
    sublayer: classification.sublayer ?? null,
    note: classification.note ?? null,
    requiresChoice: Boolean(condition && /^CHOICE_/.test(condition)),
  };
}

function dependencyDepth(effect, byId) {
  let depth = 0;
  const seen = new Set();
  let current = effect;
  while (current?.dependsOn && byId.has(current.dependsOn.id) && !seen.has(current.id)) {
    seen.add(current.id);
    depth++;
    current = byId.get(current.dependsOn.id);
  }
  return depth;
}

function toOperation(entry) {
  const { effect, classification, depth } = entry;
  return {
    id: effect.id,
    type: entry.type ?? effect.type,
    actionText: entry.actionText ?? effect.actionText,
    raw: entry.raw ?? effect.raw,
    params: entry.params ?? effect.params,
    source: entry.source ?? 'primary',
    dependsOn: effect.dependsOn ?? null,
    condition: effect.dependsOn?.condition ?? null,
    requiresChoice: Boolean(classification.requiresChoice),
    layer: classification.layer,
    sublayer: classification.sublayer,
    note: classification.note,
    depth,
  };
}

function sublayerOrder(sublayer) {
  return SUBLAYER_ORDER[sublayer] ?? 0;
}

function compareLayerEntries(a, b) {
  // A "Then" chain is sequential: keep the written order when the chain is a
  // counter placement followed by a type/base-P/T change. Other chains keep
  // the normal layer order, which the rest of the corpus relies on.
  const root = a.classification.thenRoot;
  if (root != null && root === b.classification.thenRoot) {
    return a.effect.id - b.effect.id || a.index - b.index;
  }
  return (a.classification.layer ?? 99) - (b.classification.layer ?? 99)
    || sublayerOrder(a.classification.sublayer) - sublayerOrder(b.classification.sublayer)
    || a.depth - b.depth
    || a.effect.id - b.effect.id;
}

function compareByDependency(a, b) {
  return a.depth - b.depth || a.effect.id - b.effect.id;
}

function findCrossLayerDependencies(entries) {
  const byId = new Map();
  for (const entry of entries) {
    if (!byId.has(entry.effect.id)) byId.set(entry.effect.id, entry);
  }
  const result = [];
  const seen = new Set();
  for (const entry of entries) {
    if (entry.classification.bucket !== 'layer') continue;
    const parentId = entry.effect.dependsOn?.id;
    if (!parentId) continue;
    const parent = byId.get(parentId);
    if (!parent || parent.classification.bucket !== 'layer') continue;
    if (parent.classification.layer === entry.classification.layer) continue;
    const key = `${parentId}:${entry.effect.id}:${parent.classification.layer}:${entry.classification.layer}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      from: parentId,
      to: entry.effect.id,
      fromLayer: parent.classification.layer,
      toLayer: entry.classification.layer,
      condition: entry.effect.dependsOn.condition,
    });
  }
  return result;
}

/** Build a read-only plan from analyzeCard() output or a raw effect list. */
export function buildResolutionPlan(input) {
  const effects = Array.isArray(input) ? input : input?.effects ?? [];
  const card = Array.isArray(input) ? null : input?.card ?? null;
  const byId = new Map(effects.map((effect) => [effect.id, effect]));
  const entries = effects.flatMap((effect) => {
    const classification = classifyEffect(effect);
    const depth = dependencyDepth(effect, byId);
    const primary = {
      effect,
      classification,
      depth,
      type: effect.type,
      actionText: effect.actionText,
      raw: effect.raw,
      params: effect.params,
      source: 'primary',
    };
    if (classification.bucket !== 'layer') return [primary];
    const extra = additionalOperations(effect).map((operation) => ({
      effect,
      depth,
      ...operation,
      classification: {
        bucket: 'layer',
        ...operation.classification,
        requiresChoice: classification.requiresChoice,
      },
    }));
    return [primary, ...extra];
  });
  entries.forEach((entry, index) => { entry.index = index; });
  const thenRoots = new Map();
  const thenRootOf = (effect) => {
    if (thenRoots.has(effect.id)) return thenRoots.get(effect.id);
    let current = effect;
    while (current?.dependsOn?.condition === 'THEN' && byId.has(current.dependsOn.id)) {
      current = byId.get(current.dependsOn.id);
    }
    const root = current?.id ?? effect.id;
    thenRoots.set(effect.id, root);
    return root;
  };
  const sequencedChains = new Set();
  for (const entry of entries) {
    if (entry.classification.bucket !== 'layer') continue;
    const root = thenRootOf(entry.effect);
    const chain = entries.filter((candidate) => thenRootOf(candidate.effect) === root);
    const parent = chain.find((candidate) => candidate.effect.id === root
      && candidate.classification.bucket === 'layer');
    if (!parent || parent.type !== 'PUT_COUNTER') continue;
    if (!chain.some((candidate) => ['BECOME', 'BASE_PT'].includes(candidate.type))) continue;
    sequencedChains.add(root);
  }
  for (const entry of entries) {
    if (entry.classification.bucket !== 'layer') continue;
    const root = thenRootOf(entry.effect);
    if (!sequencedChains.has(root)) continue;
    const parent = entries.find((candidate) => candidate.effect.id === root
      && candidate.classification.bucket === 'layer');
    if (!parent) continue;
    entry.classification = {
      ...entry.classification,
      layer: parent.classification.layer,
      sublayer: parent.classification.sublayer,
      thenRoot: root,
    };
  }
  const select = (bucket) => entries.filter((entry) => entry.classification.bucket === bucket);

  const layers = LAYERS.map((layer) => ({
    ...layer,
    operations: select('layer')
      .filter((entry) => entry.classification.layer === layer.number)
      .sort(compareLayerEntries)
      .map(toOperation),
  }));
  const immediate = select('immediate').sort(compareByDependency).map(toOperation);
  const definitions = select('definition').sort(compareByDependency).map(toOperation);
  const staticText = select('static').sort(compareByDependency).map(toOperation);
  const replacements = select('replacement').sort(compareByDependency).map(toOperation);
  const excluded = select('excluded').sort(compareByDependency).map(toOperation);
  const crossLayerDependencies = findCrossLayerDependencies(entries);

  return {
    card,
    summary: {
      totalEffects: effects.length,
      layerOperations: layers.reduce((total, layer) => total + layer.operations.length, 0),
      immediateActions: immediate.length,
      definitions: definitions.length,
      staticText: staticText.length,
      replacements: replacements.length,
      excluded: excluded.length,
      crossLayerDependencies: crossLayerDependencies.length,
    },
    layers,
    immediate,
    definitions,
    staticText,
    replacements,
    excluded,
    crossLayerDependencies,
  };
}

function formatOperations(title, operations) {
  if (!operations.length) return [];
  const lines = [title];
  for (const operation of operations) {
    const dependency = operation.dependsOn
      ? ` [after #${operation.dependsOn.id}: ${operation.condition}]`
      : '';
    const choice = operation.requiresChoice ? ' (choice-gated)' : '';
    const sublayer = operation.sublayer ? ` ${operation.sublayer}` : '';
    const note = operation.note ? ` (${operation.note})` : '';
    const source = operation.source === 'primary' ? '' : ` [${operation.source}]`;
    lines.push(`  #${operation.id}${source} ${operation.type}${sublayer}${choice}${note}: ${operation.actionText}${dependency}`);
  }
  return lines;
}

/** Render a plan as readable English text. */
export function formatResolutionPlan(plan) {
  const lines = [`=== Resolution plan: ${plan.card ?? 'unnamed card'} ===`];
  lines.push(
    `Effects: ${plan.summary.totalEffects} | layer operations: ${plan.summary.layerOperations}`
    + ` | immediate actions: ${plan.summary.immediateActions}`
    + ` | static text: ${plan.summary.staticText}`
    + ` | definitions: ${plan.summary.definitions}`
    + ` | replacements: ${plan.summary.replacements}`
    + ` | excluded: ${plan.summary.excluded}`,
  );
  lines.push('');
  for (const layer of plan.layers) {
    lines.push(...formatOperations(`Layer ${layer.number} — ${layer.name}`, layer.operations));
  }
  lines.push(...formatOperations('Immediate actions (dependency order)', plan.immediate));
  lines.push(...formatOperations('Definitions', plan.definitions));
  lines.push(...formatOperations('Static text', plan.staticText));
  lines.push(...formatOperations('Deferred replacements', plan.replacements));
  lines.push(...formatOperations('Excluded', plan.excluded));
  if (plan.crossLayerDependencies.length) {
    lines.push('Cross-layer dependencies (reported only):');
    for (const link of plan.crossLayerDependencies) {
      lines.push(
        `  #${link.from} layer ${link.fromLayer} -> #${link.to} layer ${link.toLayer} (${link.condition})`,
      );
    }
  }
  return lines.join('\n');
}
