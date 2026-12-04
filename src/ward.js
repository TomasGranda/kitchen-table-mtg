// Ward cost wordings measured from the English Scryfall corpus.
//
// Rule 702.21a: "Ward is a triggered ability. Ward [cost] means 'Whenever this
// permanent becomes the target of a spell or ability an opponent controls,
// counter that spell or ability unless that player pays [cost].'"
//
// Only plain keyword segments such as `Ward {2}`, `Flying, ward {3}` and the
// measured `Ward—Pay N life` / `Ward—{N}` / `Ward—Discard a card` /
// `Ward—Sacrifice a creature` shapes are parsed. Granted, conditional and
// other non-mana costs stay unsupported.

const PLAIN_MANA = /^ward \{([1-9]\d*)\}$/i;
const DASH_COST = /^ward\s*[—–-]\s*(.+)$/i;
const MANA_COST = /^\{([1-9]\d*)\}$/;
const LIFE_COST = /^pay ([1-9]\d*) life$/i;
const DISCARD_COST = /^discard a card$/i;
const DISCARD_ENCHANTMENT_INSTANT_SORCERY = /^discard an enchantment, instant, or sorcery card$/i;
const SACRIFICE_CREATURE = /^sacrifice a creature$/i;
const SACRIFICE_FOOD = /^sacrifice a food$/i;
const SACRIFICE_BLOOD_ARTIFACT = /^sacrifice a blood artifact$/i;
const SACRIFICE_PERMANENT_MV1 = /^sacrifice a permanent with mana value 1 or greater$/i;
const SACRIFICE_LEGENDARY_ARTIFACT_OR_CREATURE = /^sacrifice a legendary artifact or legendary creature$/i;
const LIFE_EQUAL_POWER = /^pay life equal to (?:this creature|.+)'s power$/i;

function withoutReminders(text) {
  return String(text ?? '').replace(/\([^)]*\)/g, ' ');
}

function isKnownWardCost(value) {
  const segment = String(value ?? '').trim();
  if (PLAIN_MANA.test(segment)) return true;
  const dash = DASH_COST.exec(segment);
  if (!dash) return false;
  const cost = dash[1].trim();
  return MANA_COST.test(cost)
    || LIFE_COST.test(cost)
    || DISCARD_COST.test(cost)
    || DISCARD_ENCHANTMENT_INSTANT_SORCERY.test(cost)
    || SACRIFICE_CREATURE.test(cost)
    || SACRIFICE_FOOD.test(cost)
    || SACRIFICE_BLOOD_ARTIFACT.test(cost)
    || SACRIFICE_PERMANENT_MV1.test(cost)
    || SACRIFICE_LEGENDARY_ARTIFACT_OR_CREATURE.test(cost)
    || LIFE_EQUAL_POWER.test(cost);
}

function isCompleteWardSegment(value) {
  const segment = String(value ?? '').trim();
  if (!/^ward\b/i.test(segment)) return false;
  if (isKnownWardCost(segment)) return true;
  const dash = DASH_COST.exec(segment);
  return Boolean(dash);
}

function costSegments(text) {
  const segments = [];
  for (const raw of withoutReminders(text).split(/\r?\n/)) {
    const parts = raw.split(/[,;]\s*/).map((part) => part.replace(/[.]/g, '').trim()).filter(Boolean);
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (!/^ward\b/i.test(part)) continue;
      let value = part;
      while (!isKnownWardCost(value) && index + 1 < parts.length) {
        const next = parts[index + 1];
        if (/^ward\b/i.test(next)) break;
        index += 1;
        value = `${value}, ${next}`;
        if (isKnownWardCost(value)) break;
      }
      if (/^ward\b/i.test(value)) segments.push(value);
    }
  }
  return segments;
}

/** Supported ward costs, measured from exact keyword segments. */
export function wardCostsFrom(text) {
  const costs = [];
  const seen = new Set();
  const add = (cost) => {
    const key = `${cost.kind}:${cost.symbol ?? cost.amount ?? cost.label ?? ''}:${(cost.cardTypes ?? []).join(',')}:${cost.subtype ?? ''}:${cost.minManaValue ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    costs.push(cost);
  };
  for (const segment of costSegments(text)) {
    const plain = PLAIN_MANA.exec(segment);
    if (plain) {
      add({ kind: 'mana', symbol: `{${plain[1]}}`, label: `{${plain[1]}}` });
      continue;
    }
    const dash = DASH_COST.exec(segment);
    if (!dash) continue;
    const mana = MANA_COST.exec(dash[1].trim());
    if (mana) {
      add({ kind: 'mana', symbol: `{${mana[1]}}`, label: `{${mana[1]}}` });
      continue;
    }
    const life = LIFE_COST.exec(dash[1].trim());
    if (life) {
      add({ kind: 'life', amount: Number(life[1]), label: `${life[1]} life` });
      continue;
    }
    if (DISCARD_COST.test(dash[1].trim())) {
      add({ kind: 'discard', label: 'Discard a card' });
      continue;
    }
    if (DISCARD_ENCHANTMENT_INSTANT_SORCERY.test(dash[1].trim())) {
      add({
        kind: 'discard',
        cardTypes: ['enchantment', 'instant', 'sorcery'],
        label: 'Discard an enchantment, instant, or sorcery card',
      });
      continue;
    }
    const sacrifice = dash[1].trim();
    if (SACRIFICE_CREATURE.test(sacrifice)) {
      add({ kind: 'sacrifice', what: 'creature', label: 'Sacrifice a creature' });
      continue;
    }
    if (SACRIFICE_FOOD.test(sacrifice)) {
      add({
        kind: 'sacrifice', what: 'permanent', subtype: 'food', label: 'Sacrifice a Food',
      });
      continue;
    }
    if (SACRIFICE_BLOOD_ARTIFACT.test(sacrifice)) {
      add({
        kind: 'sacrifice',
        what: 'artifact',
        subtype: 'blood',
        label: 'Sacrifice a Blood artifact',
      });
      continue;
    }
    if (SACRIFICE_PERMANENT_MV1.test(sacrifice)) {
      add({
        kind: 'sacrifice',
        what: 'permanent',
        minManaValue: 1,
        label: 'Sacrifice a permanent with mana value 1 or greater',
      });
      continue;
    }
    if (SACRIFICE_LEGENDARY_ARTIFACT_OR_CREATURE.test(sacrifice)) {
      add({
        kind: 'sacrifice',
        what: 'permanent',
        anyOf: [
          { supertype: 'legendary', type: 'artifact' },
          { supertype: 'legendary', type: 'creature' },
        ],
        label: 'Sacrifice a legendary artifact or legendary creature',
      });
      continue;
    }
    if (LIFE_EQUAL_POWER.test(dash[1].trim())) {
      add({
        kind: 'lifeEqualPower',
        label: "Pay life equal to this creature's power",
      });
    }
  }
  return costs;
}

/** Generic mana symbols from measured plain or dashed ward segments. */
export function wardCostFrom(text) {
  return wardCostsFrom(text)
    .filter((cost) => cost.kind === 'mana')
    .map((cost) => cost.symbol);
}
