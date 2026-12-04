// Engine step 2: minimal vocabulary and effect-graph construction.
//
// No rules are executed here. We only recognize text fragments and build a
// graph: each effect is a node with an id and an optional `dependsOn`
// reference to the previous effect.
//
// Design decisions:
//   - Effects live in a flat list, not nested. The graph is the source of
//     truth. A nested view, if ever needed, is generated later.
//   - "Then," depends on the previous effect (condition THEN).
//   - "If you do," depends on an earlier DECISION (CHOICE_MADE).
//   - "if <state>," is NOT a dependency: it is a guard (state condition).

import { segmentEffects } from './segment-effects.js';

const NUMBERS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  once: 1, twice: 2, thrice: 3,
  x: 'X', y: 'Y',
};

const num = (value) => {
  const v = String(value).toLowerCase();
  return NUMBERS[v] ?? Number(v) ?? null;
};

// Modifiers such as +1, -1/-1, +X or -X. X is kept as a symbol.
const mod = (value) => {
  const text = String(value).trim();
  const sign = text.startsWith('-') ? -1 : 1;
  const base = num(text.replace(/^[+-]/, ''));
  if (typeof base !== 'number') return sign === -1 ? `-${base}` : base;
  return sign * base;
};

// X definitions. Only recognizable forms become markers;
// the original text is always kept in xDefinitionRaw.
const slug = (text) => String(text)
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '_')
  .replace(/^_+|_+$/g, '');

const X_EXPRESSIONS = [
  { re: /^(?:this creature|its|it)(?:'s)? power$/i, marker: () => '[POWER]' },
  { re: /^(.+)'?s power$/i, marker: (m) => `[POWER:${slug(m[1])}]` },
  { re: /^the power of (.+)$/i, marker: (m) => `[POWER:${slug(m[1])}]` },
  { re: /^the greatest power among (.+)$/i, marker: (m) => `[MAX_POWER:${slug(m[1])}]` },
  { re: /^the greatest mana value (?:among|of) (.+)$/i, marker: (m) => `[MAX_MANA_VALUE:${slug(m[1])}]` },
  { re: /^(?:its|that (?:spell|card|creature)|the revealed card|the discarded card)(?:'s)? mana value$/i, marker: () => '[MANA_VALUE]' },
  { re: /^the number of (.+)$/i, marker: (m) => `[COUNT:${slug(m[1])}]` },
  { re: /^the amount of life you gained(?: this turn)?$/i, marker: () => '[LIFE_GAINED]' },
  { re: /^your life total$/i, marker: () => '[LIFE_TOTAL]' },
  { re: /^your devotion to (.+)$/i, marker: (m) => `[DEVOTION:${slug(m[1])}]` },
  { re: /^the amount of mana spent to cast (.+)$/i, marker: (m) => `[MANA_SPENT:${slug(m[1])}]` },
];

function normalizeX(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { expr: null, raw: null };
  for (const rule of X_EXPRESSIONS) {
    const match = raw.match(rule.re);
    if (match) return { expr: rule.marker(match), raw };
  }
  return { expr: raw, raw };
}

const KEYWORDS = [
  'flying', 'first strike', 'double strike', 'deathtouch', 'defender',
  'haste', 'hexproof', 'indestructible', 'lifelink', 'menace', 'reach',
  'shadow', 'skulk', 'trample', 'vigilance', 'ward', 'flash',
  'swampwalk', 'forestwalk', 'islandwalk', 'mountainwalk', 'plainswalk',
  'protection', 'hubris', 'convoke', 'cycling',
  'devoid', 'prowess', 'proliferate', 'changeling',
  'infect', 'fear', 'exalted', 'cascade', 'rebound', 'shroud', 'storm',
  'suspend', 'flanking', 'ascend', 'delve', 'wither', 'horsemanship',
  'persist', 'soulbond', 'improvise', 'exploit', 'undying', 'evolve',
  "doctor's companion", 'spree', 'split second', 'intimidate', 'learn',
  'bargain', 'living weapon', 'myriad', 'mentor', 'job select', 'retrace',
  'connive', 'connives', 'extort', 'assist', 'populate', 'cipher', 'sunburst',
  'umbra armor', 'unleash', 'manifest dread', 'battle cry', 'riot', 'melee',
  'banding', 'for mirrodin',
];

// Keywords with a mana cost: "Unearth {3}{B}", "Plot {2}{B}",
// "Plainscycling {2}". One pattern for the whole family.
const KEYWORDS_WITH_COST = [
  'plot', 'unearth', 'disguise', 'foretell', 'ninjutsu', 'evoke', 'warp',
  'basic landcycling', '[a-z]+ landcycling', '[a-z]+cycling', 'channel', 'dash', 'jump-start',
  'mutate', 'offspring', 'encore', 'transmute', 'reconfigure', 'blitz', 'impending',
  'splice onto arcane', 'sneak',
  'kicker', 'madness', 'entwine', 'buyback', 'echo', 'bestow', 'overload',
  'surge', 'awaken', 'emerge', 'boast', 'reinforce', 'amplify', 'haunt',
  'replicate', 'splice',
];

// Keywords with a numeric value: "Soulshift 2", "Amass Orcs 1",
// "Saddle 3", "Bloodthirst X".
const KEYWORDS_WITH_VALUE = [
  'soulshift', 'adapt', 'backup', 'bloodthirst', 'earthbend', 'saddle',
  'amass', 'outlast', 'renown', 'scavenge', 'unleash', 'monstrosity',
  'toxic', 'bushido', 'modular', 'incubate', 'devour', 'support', 'discover',
  'vanishing', 'bolster', 'fading', 'firebending', 'teamwork', 'fabricate',
  'casualty', 'blight', 'hideaway', 'dredge', 'graft',
];

// A single list for keywords that appear as a whole line. The three lists
// above remain because their patterns capture verified parameters
// (cost/value); this list is the fallback for forms that fit neither:
// plain "Haunt" vs "Haunt" in the cost list, or "Scavenge {6}{B}" (cost)
// vs "Scavenge" in the value list.
const KEYWORD_LINES = [
  ...KEYWORDS,
  ...KEYWORDS_WITH_COST,
  ...KEYWORDS_WITH_VALUE,
  'multikicker', 'miracle', 'mayhem', 'embalm', 'squad', 'cleave', 'enlist',
  'mobilize', 'phasing', 'annihilator', 'ravenous', 'harmonize', 'conspire',
  'tribute', 'training', 'afterlife', 'spectacle', 'freerunning', 'read ahead',
  'web-slinging', 'afflict', 'eternalize', 'prowl', 'dethrone', 'ingest',
  'storied', 'rampage', 'increment', 'provoke', 'compleated', 'escalate',
  'tiered', 'demonstrate', 'recover', 'ripple', 'epic', 'undaunted', 'paradigm',
  'gravestorm', 'desertwalk', 'fortify', 'transfigure', 'decayed',
  'commander ninjutsu', 'aura swap', 'space sculptor', 'nonbasic landwalk',
  'snow landwalk', 'legendary landwalk', 'beam me up', 'recruit', 'forage',
];

const RE_KEYWORD_LINE = new RegExp(
  `^(${KEYWORD_LINES.join('|')})(?:\\s+([a-z][a-z'-]*))?(?:\\s+(\\{[^{}]*\\}(?:\\{[^{}]*\\})*|\\d+|x))?$`,
  'i'
);

/**
 * Patterns in priority order. The first match defines the effect's main
 * `type`. The rest are kept as secondary tokens.
 * The order matters: "Put a -1/-1 counter on target creature." must yield
 * PUT_COUNTER as the main type and TARGET as a secondary selector.
 */
export const PATTERNS = [
  {
    name: 'PUT_COUNTER',
    re: /\bputs?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\d+)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters?\b/i,
    params: (m) => ({ count: num(m[1]), counter: m[2].trim() }),
  },
  {
    name: 'DAMAGE',
    re: /\bdeals?\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+damage\s+to\s+([^.,]+)/i,
    params: (m) => ({ amount: num(m[1]), target: m[2].trim() }),
  },
  {
    name: 'DRAW',
    re: /\bdraws?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\d+)\s+(?:additional\s+)?cards?\b/i,
    params: (m) => ({ count: num(m[1]) }),
  },
  {
    name: 'DRAW',
    re: /\bdraws?\s+that many cards\b/i,
    params: () => ({ count: 'that many' }),
  },
  {
    name: 'DISCARD',
    re: /\bdiscards?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\d+)\s+(?:([^.]{0,40}?)\s+)?cards?\b/i,
    params: (m) => ({ count: num(m[1]), filter: (m[2] ?? '').trim() || null }),
  },
  {
    name: 'DISCARD',
    re: /^(?:you|that player|each player|target opponent)\s+discards?\s+any number of\s+(?:([^.]{0,40}?)\s+)?cards?$/i,
    params: (m) => ({ count: 'any', filter: m[1]?.trim() || null }),
  },
  {
    name: 'COUNTER_SPELL',
    re: /\bcounter\s+target\s+(?:(creature|artifact|enchantment|noncreature|creature or planeswalker|instant or sorcery|sorcery|instant)\s+)?(?:spell|(?:activated or triggered|activated|triggered) ability)\b/i,
    params: (m) => ({ kind: m[1]?.toLowerCase() ?? null }),
  },
  {
    name: 'REMOVE_COUNTER',
    re: /\bremoves?\s+(all|a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\d+)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters?\b/i,
    params: (m) => ({ count: m[1].toLowerCase() === 'all' ? 'all' : num(m[1]), counter: m[2].trim() }),
  },
  {
    name: 'CREATE_TOKEN',
    re: /\bcreates?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\d+)\s+(?:([^.]{0,60}?)\s+)?tokens?\b/i,
    params: (m) => ({ count: num(m[1]), token: (m[2] ?? '').trim() || null }),
  },
  {
    name: 'GAIN_LIFE',
    re: /\bgains?\s+(\d+|x)\s+life\b/i,
    params: (m) => ({ amount: num(m[1]) }),
  },
  {
    // "can't <action>" states a restriction, not an action to resolve. Keep
    // this ahead of DESTROY/EXILE/SACRIFICE so the negation wins over the verb.
    name: 'RESTRICTION',
    re: /^((?:spells|triggered abilities)\b[^.]+?)\s+can't\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim(), what: m[2].trim() }),
  },
  {
    name: 'DESTROY', re: /\bdestroys?\b/i, params: () => ({}),
  },
  {
    name: 'EXILE', re: /\bexiles?\b/i, params: () => ({}),
  },
  {
    name: 'SACRIFICE',
    re: /\bsacrifices?\s+([^.]+)/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'UNTAP', re: /\buntaps?\b/i, params: () => ({}),
  },
  {
    name: 'TAP', re: /\btaps?\b/i, params: () => ({}),
  },
  {
    name: 'MILL', re: /\bmills?\b/i, params: () => ({}),
  },
  {
    name: 'SEARCH_LIBRARY', re: /\bsearch(?:es)?\s+(?:your|their)\s+library\b/i, params: () => ({}),
  },
  {
    name: 'SHUFFLE', re: /\bshuffles?\b/i, params: () => ({}),
  },
  {
    name: 'RETURN_TO_HAND',
    re: /\breturns?\s+([^.]{0,140}?)\s+to\s+(?:your|its owner'?s?|their owners?'?s?|his owner'?s?|her owner'?s?|its|their)\s+hands?\b/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'MOVE_TO_HAND',
    re: /\bput\s+([^.]{0,120}?)\s+(?:into|in)\s+(?:your|their|their owners?'?s?|its owner'?s?)\s+hands?\b/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'GET_COUNTER',
    re: /\byou get\s+([^.(]{1,40})/i,
    params: (m) => ({ counters: m[1].trim() }),
  },
  {
    name: 'ENCHANT',
    re: /^enchant\s+([^.]+)/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'ABILITY_WORD',
    re: /^(?:entwine|kicker|buyback|echo|madness|bestow|overload|surge|awaken|emerge|boast)\b\s*\{?\d*\}?/i,
    params: (m) => ({ word: m[0].trim() }),
  },
  {
    name: 'ALTERNATE_COST',
    re: /\bpay\s+([^.]+?)\s+rather than pay/i,
    params: (m) => ({ alternative: m[1].trim() }),
  },

  // ----- Batch taken from find-patterns.js -----
  // Simple atomic actions.
  {
    name: 'EQUIP',
    re: /^equip\s+((?:\{[^{}]*\})+)$/i,
    params: (m) => ({ cost: m[1] }),
  },
  {
    name: 'EQUIP',
    re: /^equip\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'CREW',
    re: /^crew\s+(\d+)\+?$/i,
    params: (m) => ({ value: Number(m[1]) }),
  },
  {
    name: 'SCRY',
    re: /^(?:(you|each opponent|that player|each player)\s+)?(?:may\s+)?scry(?:s)?\s+(\d+|x)(?:,\s*then\s+(.+))?(?:\s+at the beginning of\s+(.+))?$/i,
    params: (m) => ({
      who: m[1]?.toLowerCase() ?? 'you',
      count: num(m[2]),
      then: m[3]?.trim() ?? null,
      timing: m[4]?.trim() ?? null,
    }),
  },
  {
    name: 'SURVEIL',
    re: /^surveil\s+(\d+|x)$/i,
    params: (m) => ({ count: num(m[1]) }),
  },
  {
    name: 'INVESTIGATE',
    re: /^investigate(?:\s+((?:once|twice|thrice|a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+|x)(?:\s+times?)?))?$/i,
    params: (m) => ({ count: m[1] ? num(m[1].replace(/\s+times?$/i, '')) : 1 }),
  },
  {
    name: 'REGENERATE',
    // Some texts leave a dangling quote after the period ("...creature."").
    re: /^regenerate\s+([^.]+)/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'LOOK_AT_TOP',
    re: /^look at the top\s+((?:card|cards|(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+|x) cards))\s+of (your|target player'?s?|that player'?s?) library/i,
    params: (m) => ({
      count: /\d+|x/i.test(m[1]) ? num(m[1].split(' ')[0]) : 1,
      whose: m[2].toLowerCase(),
    }),
  },
  {
    name: 'ENTERS_WITH_COUNTERS',
    re: /^(?:this (?:creature|permanent|artifact|enchantment|land|aura)|it) enters with\s+(x|\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters? on it$/i,
    params: (m) => ({ count: num(m[1]), counter: m[2].trim() }),
  },
  {
    name: 'ENTERS_WITH_COUNTERS',
    re: /^(?:this (?:creature|permanent|artifact|enchantment|land|aura)|it) enters with\s+(x|\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters? on it\s+if\s+(.+)$/i,
    params: (m) => ({ count: num(m[1]), counter: m[2].trim(), condition: m[3].trim() }),
  },
  {
    name: 'LOSE_LIFE',
    re: /^(.+?)\s+lose(?:s)?\s+(\d+|x)\s+life\b/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), amount: num(m[2]) }),
  },
  {
    name: 'STILL_A_LAND',
    type: 'PROPERTY',
    re: /^it's still a land$/i,
    params: () => ({}),
  },
  {
    name: 'FLASHBACK',
    type: 'KEYWORD',
    re: /^flashback\s+(\{[^{}]*\}(?:\{[^{}]*\})*)$/i,
    params: (m) => ({ cost: m[1] }),
  },
  {
    name: 'LEVEL',
    re: /^level\s+(\d+)\+?$/i,
    params: (m) => ({ level: Number(m[1]) }),
  },

  // Restrictions: they do NOT change state; they limit when/how something activates.
  {
    name: 'RESTRICTION_ACTIVATE_SORCERY',
    type: 'RESTRICTION',
    re: /^activate only as a sorcery$/i,
    params: () => ({}),
  },
  {
    name: 'RESTRICTION_ONCE_EACH_TURN',
    type: 'RESTRICTION',
    re: /^(?:activate|this ability triggers) only once each turn$/i,
    params: (m) => ({ scope: /^activate/i.test(m[0]) ? 'activation' : 'trigger' }),
  },
  {
    name: 'RESTRICTION_UNCOUNTERABLE',
    type: 'RESTRICTION',
    re: /^this spell can't be countered$/i,
    params: () => ({}),
  },
  {
    name: 'RESTRICTION_NEW_TARGETS',
    type: 'RESTRICTION',
    re: /^you may choose new targets for the copy$/i,
    params: () => ({}),
  },

  // Cost modifiers.
  {
    name: 'COST_MODIFIER_LESS',
    type: 'COST_MODIFIER',
    re: /^this spell costs\s+(\{[^{}]*\}|X|\d+)\s+less to cast/i,
    params: (m) => ({ reduction: m[1] }),
  },
  {
    name: 'OPTIONAL_PAY_COST',
    re: /^you may pay\s+(\{[^{}]*\}(?:\{[^{}]*\})*)$/i,
    params: (m) => ({ cost: m[1] }),
  },

  // ----- Batch 2: parameterized keywords and single-parameter actions -----
  {
    name: 'MORPH',
    type: 'KEYWORD',
    re: /^(mega)?morph\s+(\{[^{}]*\}(?:\{[^{}]*\})*)$/i,
    params: (m) => ({ variant: m[1] ? 'megamorph' : 'morph', cost: m[2] }),
  },
  {
    name: 'PARTNER',
    type: 'KEYWORD',
    re: /^partner$/i,
    params: () => ({}),
  },
  {
    name: 'PARTNER_WITH',
    type: 'KEYWORD',
    re: /^partner with\s+(.+)$/i,
    params: (m) => ({ partnerWith: m[1].trim() }),
  },
  {
    name: 'PARTNER_VARIANT',
    type: 'KEYWORD',
    re: /^partner\s*[—-]\s*(.+)$/i,
    params: (m) => ({ variant: m[1].trim() }),
  },
  {
    name: 'STATION',
    type: 'KEYWORD',
    re: /^station$/i,
    params: () => ({}),
  },
  {
    name: 'MILL',
    re: /^(you|target player|target opponent|that player|each player|each opponent|defending player|its controller|their controller|[a-z][a-z' ]{0,25} controller)\s+mills?\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|that many|twice that many|half that many)\s+cards?$/i,
    params: (m) => ({
      who: m[1].trim().toLowerCase(),
      count: /that many/i.test(m[2]) ? m[2].trim().toLowerCase() : num(m[2]),
    }),
  },
  {
    name: 'DISCARD_THAT_CARD',
    type: 'DISCARD',
    re: /^that player discards that card$/i,
    params: () => ({ who: 'that player', count: 1 }),
  },
  {
    name: 'REVEAL_TOP',
    re: /^(?:(you|each player|that player)\s+)?reveals?\s+the top\s+(?:card|cards|(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+|x)\s+cards?)\s+of (?:your|their) library$/i,
    params: (m) => {
      const token = m[0].match(/\b(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+|x)\b/i);
      return { who: m[1]?.toLowerCase() ?? 'you', count: token ? num(token[0]) : 1 };
    },
  },
  {
    name: 'RETURN_TO_BATTLEFIELD',
    re: /^(?:you may\s+)?returns?\s+(it|this card|that card|those cards|the chosen card|the chosen cards|the exiled card|the other exiled cards|all [^.]+?|target [^.]+?)\s+(?:from (?:your|their|its owner'?s?) graveyard\s+)?to the battlefield(?:\s+tapped(?: and attacking)?)?(?:\s+under (?:your|its|their) (?:owner'?s? )?control)?(?:\s+with (?:an?|one|two|three|\d+|x)\s+[a-z][a-z' -]{0,24}?\s+counter on it)?(?:\s+attached to [^.,]+)?(?:\s+at the beginning of the next end step)?$/i,
    params: (m) => ({
      what: m[1].trim(),
      from: /graveyard/i.test(m[0]) ? 'graveyard' : null,
      tapped: /tapped/i.test(m[0]),
      attacking: /tapped and attacking/i.test(m[0]),
      attached: m[0].match(/attached to ([^.,]+)/i)?.[1]?.trim() ?? null,
      counter: m[0].match(/with (?:an?|one|two|three|\d+|x)\s+([a-z][a-z' -]{0,24}?)\s+counter on it/i)?.[1]?.trim() ?? null,
      timing: /beginning of the next end step/i.test(m[0]) ? 'next end step' : null,
    }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^(?:prevent the next\s+(\d+|x)\s+damage that would be dealt to\s+([^.]+?)\s+this turn|prevent all combat damage that would be dealt this turn)$/i,
    params: (m) => m[1]
      ? { amount: num(m[1]), target: m[2].trim(), scope: 'next damage' }
      : { amount: null, target: null, scope: 'all combat damage', duration: 'this turn' },
  },

  // Restrictions from batch 2.
  {
    name: 'RESTRICTION_CANT_BLOCK',
    type: 'RESTRICTION',
    re: /^(this creature|target creature|that creature|it)\s+can't\s+(?:be blocked|block)(?:\s+this turn)?$/i,
    params: (m) => ({ who: m[1].toLowerCase(), passive: /be blocked/i.test(m[0]), duration: /this turn/i.test(m[0]) ? 'this turn' : null }),
  },
  {
    name: 'RESTRICTION_CANT_BE_REGENERATED',
    type: 'RESTRICTION',
    re: /^(?:it|they) can't be regenerated$/i,
    params: () => ({}),
  },
  {
    name: 'RESTRICTION_STATION_SORCERY',
    type: 'RESTRICTION',
    re: /^station only as a sorcery$/i,
    params: () => ({}),
  },
  {
    name: 'RESTRICTION_COMPULSORY_ATTACK',
    type: 'RESTRICTION',
    re: /^this creature attacks each combat if able$/i,
    params: () => ({ compulsory: true }),
  },

  // ----- Batch 3 -----
  // The segmenter splits by line, so stat lines arrive as if they were
  // effects. They are not: they are properties of the permanent.
  {
    name: 'STAT_LINE',
    type: 'PROPERTY',
    re: /^(?:(?:\{[^{}]*\}\s*)+[—-]\s*)?(\d+|X)\/(\d+|X)$/i,
    params: (m) => ({ power: num(m[1]), toughness: num(m[2]) }),
  },
  {
    name: 'LEVEL_RANGE',
    type: 'PROPERTY',
    re: /^level\s+(\d+)\s*-\s*(\d+)$/i,
    params: (m) => ({ from: Number(m[1]), to: Number(m[2]) }),
  },
  {
    name: 'LEVEL_UP',
    type: 'KEYWORD',
    re: /^level up\s+(\{[^{}]*\}(?:\{[^{}]*\})*)$/i,
    params: (m) => ({ cost: m[1] }),
  },
  {
    name: 'CUMULATIVE_UPKEEP',
    type: 'KEYWORD',
    re: /^cumulative upkeep\s+(\{[^{}]*\}(?:\{[^{}]*\})*)$/i,
    params: (m) => ({ cost: m[1] }),
  },
  {
    name: 'START_ENGINES',
    type: 'KEYWORD',
    re: /^start your engines!?$/i,
    params: () => ({}),
  },
  {
    name: 'CHOOSE_COUNT',
    re: /^choose\s+(?:up to\s+)?(one|two|three|four|five|six|seven|eight|nine|ten|x|\d+)(?:\s+[—-])?$/i,
    params: (m) => ({ count: num(m[1]) }),
  },
  {
    name: 'REVEAL_HAND',
    re: /^(target opponent|target player|each opponent|that player|an opponent)\s+reveals?\s+their hand\b/i,
    params: (m) => ({ who: m[1].toLowerCase() }),
  },
  {
    name: 'BECOME_MONARCH',
    re: /^(you|each player|target player)\s+become\s+the monarch$/i,
    params: (m) => ({ who: m[1].toLowerCase() }),
  },
  {
    name: 'LOOK_TOP_ANY_TIME',
    type: 'PROPERTY',
    re: /^you may look at the top card of your library any time$/i,
    params: () => ({ zone: 'top of library' }),
  },
  {
    name: 'ATTACH',
    re: /^(?:you may\s+)?attach\s+(it|this Equipment)\s+to\s+([^.]+)$/i,
    params: (m) => ({ what: m[1].toLowerCase(), to: m[2].trim() }),
  },
  {
    name: 'ATTACH',
    re: /^(?:you may\s+)?attach\s+(.+?)\s+to\s+([^.]+)$/i,
    params: (m) => ({ what: m[1].trim(), to: m[2].trim() }),
  },
  {
    name: 'RING_TEMPTS',
    re: /^the Ring tempts you$/i,
    params: () => ({}),
  },
  {
    name: 'GAIN_CONTROL',
    re: /^gain control of\s+([^.]+?)\s+(until end of turn|for as long as [^.]+)$/i,
    params: (m) => ({ what: m[1].trim(), duration: m[2].trim() }),
  },
  {
    name: 'RESTRICTION_ACTIVATE_WINDOW',
    type: 'RESTRICTION',
    re: /^activate only during\s+(.+)$/i,
    params: (m) => ({ window: m[1].trim() }),
  },
  {
    name: 'RESTRICTION_DO_ONCE',
    type: 'RESTRICTION',
    re: /^do this only once each turn$/i,
    params: () => ({}),
  },
  {
    name: 'MOVE_TO_LIBRARY_ZONE',
    re: /\bputs?\s+([^.]{0,60}?)\s+on\s+(?:the\s+)?(?:top|bottom)\s+of\s+(?:your|their|its owner'?s?)\s+library\b/i,
    params: (m) => ({ what: m[1].trim(), zone: /bottom/i.test(m[0]) ? 'bottom' : 'top' }),
  },
  {
    name: 'ADD_MANA',
    re: /\badds?\s+([^.]+)/i,
    params: (m) => ({ mana: m[1].trim() }),
  },
  {
    // A static group modifier is data, not a one-shot P/T write. Keep it
    // separate from PUMP so effective stats can include it in every layer.
    name: 'PASSIVE_PT',
    re: /^(?:other\s+)?(?!attacking\b|blocking\b|tapped\b|untapped\b|equipped\b|enchanted\b|chosen\b|suspected\b|monstrous\b|face-down\b|white\b|blue\b|black\b|red\b|green\b|colorless\b)([a-z][\w'-]*(?:\s+[a-z][\w'-]*){0,2})\s+you control\s+get\s+([+-]?\d+)\/([+-]?\d+)\.?$/i,
    params: (m) => ({
      scope: `${m[1]} you control`,
      power: mod(m[2]),
      toughness: mod(m[3]),
      excludeSource: /^other\b/i.test(m[0]),
    }),
  },
  {
    name: 'PUMP',
    re: /\bgets?\s+(?:an additional\s+)?([+-]?\d+|[+-]?[XY])\/([+-]?\d+|[+-]?[XY])\b(?:\s+until end of turn)?(?:\s*,\s*where X is\s+([^.,]+))?/i,
    params: (m) => {
      // A keyword clause may sit between the P/T and "where X is ...", so the
      // definition is not always inside the regex match. Read the rest of the
      // same segment instead of inventing a second pattern per wording.
      const tail = m.input.slice(m.index + m[0].length);
      const lateWhere = tail.match(/^\s*[^.]{0,140}?,\s*where X is\s+([^.,]+)/i);
      const definition = normalizeX(m[3] ?? lateWhere?.[1]);
      return {
        power: mod(m[1]),
        toughness: mod(m[2]),
        duration: /until end of turn/i.test(m[0]) ? 'until end of turn' : null,
        xDefinition: definition.expr,
        xDefinitionRaw: definition.raw,
      };
    },
  },
  {
    name: 'ENTERS_TAPPED', re: /\benters?\s+tapped\b/i, params: () => ({}),
  },
  {
    name: 'CHOOSE_MODE',
    re: /\bchoose\s+(?:one|one or more|a|an)\b/i,
    params: () => ({}),
  },
  // ----- Batch 4: parameterized keywords and top atomic actions -----
  {
    name: 'KEYWORD_COST',
    type: 'KEYWORD',
    re: new RegExp(`^(${KEYWORDS_WITH_COST.join('|')})\\s+((?:\\{[^{}]*\\})+)$`, 'i'),
    params: (m) => ({ keyword: m[1].toLowerCase(), cost: m[2] }),
  },
  {
    name: 'KEYWORD_COST',
    type: 'KEYWORD',
    re: new RegExp('^(' + KEYWORDS_WITH_COST.join('|') + ')\\s+([a-z]+|\\d+|x)\\s*[—-]\\s*((?:\\{[^{}]*\\})+)$', 'i'),
    params: (m) => {
      const raw = m[2].trim();
      const value = num(raw);
      return {
        keyword: m[1].toLowerCase(),
        value: Number.isFinite(value) ? value : null,
        subtype: Number.isFinite(value) ? null : raw.toLowerCase(),
        cost: m[3],
      };
    },
  },
  {
    name: 'KEYWORD_VALUE',
    type: 'KEYWORD',
    re: new RegExp(`^(${KEYWORDS_WITH_VALUE.join('|')})(?:\\s+([a-z]+))?\\s+(\\d+|x)\\b$`, 'i'),
    params: (m) => ({
      keyword: m[1].toLowerCase(),
      subtype: m[2]?.toLowerCase() ?? null,
      value: num(m[3]),
    }),
  },
  {
    // Three forms in one pattern: keyword, keyword {mana}, keyword value
    // (with an optional subtype, as in "Amass Orcs 1").
    name: 'KEYWORD_LINE',
    type: 'KEYWORD',
    re: RE_KEYWORD_LINE,
    params: (m) => {
      const keywordWord = m[1].toLowerCase();
      const second = m[2]?.trim();
      const third = m[3]?.trim();
      if (third && /^\{/.test(third)) return { keyword: keywordWord, cost: third };
      if (third) return { keyword: keywordWord, subtype: second?.toLowerCase() ?? null, value: num(third) };
      if (second) return { keyword: keywordWord, detail: second.toLowerCase() };
      return { keyword: keywordWord };
    },
  },
  {
    name: 'GIFT',
    type: 'KEYWORD',
    re: /^gift\s+(?:a|an)\s+(.+)$/i,
    params: (m) => ({ keyword: 'gift', gift: m[1].trim().toLowerCase() }),
  },
  {
    name: 'PROTOTYPE',
    type: 'KEYWORD',
    re: /^prototype\s+((?:\{[^{}]*\})+)(?:\s+[—-]\s+([+-]?\d+\/[+-]?\d+))?$/i,
    params: (m) => ({ keyword: 'prototype', cost: m[1], stats: m[2] ?? null }),
  },
  {
    name: 'EMPOWER',
    type: 'KEYWORD',
    re: /^empower\s+([a-z][a-z' ]*?)\s+(\d+|x)$/i,
    params: (m) => ({ planeswalker: m[1].trim(), value: num(m[2]) }),
  },
  {
    name: 'PLAY_CARD',
    re: /^(?:until the end of your next turn,\s*)?you may play (that card|those cards|the exiled card|it|them)(?: this turn| until end of turn| until the end of your next turn)?$/i,
    params: (m) => ({
      what: m[1].toLowerCase(),
      duration: /until the end of your next turn/i.test(m[0])
        ? 'until end of next turn'
        : /until end of turn/i.test(m[0])
          ? 'until end of turn'
          : /this turn/i.test(m[0]) ? 'this turn' : null,
    }),
  },
  {
    name: 'FLIP_COIN',
    re: /\bflips?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\d+)\s+coins?\b/i,
    params: (m) => ({ count: num(m[1]) }),
  },
  {
    name: 'ROLL_DIE',
    re: /\brolls?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\d+)\s+(d\d+)\b/i,
    params: (m) => ({ count: num(m[1]), die: m[2].toLowerCase() }),
  },
  {
    name: 'EXTRA_TURN',
    re: /^(?:(you|that player|target player|each player)\s+)?takes?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+extra turns? after this one$/i,
    params: (m) => ({ who: m[1]?.toLowerCase() ?? 'you', count: num(m[2]) }),
  },
  {
    name: 'VENTURE', re: /^venture into the dungeon$/i, params: () => ({}),
  },
  {
    name: 'COPY_SPELL',
    re: /^(?:(that player|you)\s+may\s+)?copy\s+(that spell|this spell|that ability|it)(?:\s+and may choose new targets for the copy)?$/i,
    params: (m) => ({
      who: m[1]?.toLowerCase() ?? 'you',
      what: m[2].toLowerCase(),
      newTargets: /new targets/i.test(m[0]),
    }),
  },
  {
    name: 'CAST_COPY',
    re: /^you may cast the copy without paying its mana cost$/i,
    params: () => ({ what: 'the copy', cost: null }),
  },
  {
    name: 'GAIN_LIFE_THAT_MUCH',
    type: 'GAIN_LIFE',
    re: /^(you|that player)\s+gains? that much life$/i,
    params: (m) => ({ who: m[1].toLowerCase(), amount: 'that much' }),
  },
  {
    name: 'GAIN_LIFE_EQUAL',
    type: 'GAIN_LIFE',
    re: /^(?:you|that player)\s+gains? life equal to\s+([^.]+)$/i,
    params: (m) => ({ amount: m[1].trim() }),
  },
  {
    name: 'CAN_BE_COMMANDER',
    type: 'PROPERTY',
    re: /^(.+)\s+can be your commander$/i,
    params: (m) => ({ card: m[1].trim() }),
  },
  {
    name: 'ANY_PLAYER_ACTIVATE',
    re: /^any player may activate this ability$/i,
    params: () => ({ who: 'any player' }),
  },
  {
    name: 'TRIGGER_ADDITIONAL',
    re: /^that ability triggers\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+additional times?$/i,
    params: (m) => ({ count: num(m[1]) }),
  },
  {
    name: 'CONTROL_ENCHANTED',
    type: 'GAIN_CONTROL',
    re: /^you control enchanted creature$/i,
    params: () => ({ what: 'enchanted creature' }),
  },
  {
    name: 'CLASH',
    re: /^clash with (?:an|the) opponent$/i,
    params: () => ({}),
  },
  {
    name: 'EXERT',
    re: /^you may exert this creature as it attacks$/i,
    params: () => ({}),
  },
  {
    name: 'NO_MAX_HAND_SIZE',
    type: 'PROPERTY',
    re: /^you have no maximum hand size$/i,
    params: () => ({}),
  },
  {
    name: 'PUT_REST_TO_GRAVEYARD',
    re: /^put the rest into your graveyard$/i,
    params: () => ({}),
  },
  {
    name: 'RESTRICTION_BLOCK_POWER',
    type: 'RESTRICTION',
    re: /^(?:this creature|it) can't be blocked by creatures with power\s+(\d+|x)\s+or less$/i,
    params: (m) => ({ maxPower: num(m[1]) }),
  },
  {
    name: 'RESTRICTION_ATTACK_UNLESS',
    type: 'RESTRICTION',
    re: /^(?:this creature|it) can't attack unless defending player controls (?:an?|\d+)\s+([a-z]+)$/i,
    params: (m) => ({ needed: m[1].toLowerCase() }),
  },
  {
    name: 'LOSE_GAME',
    re: /^(you|that player|each opponent|each player|target opponent)\s+lose(?:s)? the game$/i,
    params: (m) => ({ who: m[1].toLowerCase() }),
  },
  {
    name: 'CHOOSE_NEW_TARGETS_COPIES',
    re: /^you may choose new targets for the copies$/i,
    params: () => ({ what: 'the copies' }),
  },
  {
    name: 'CHOOSE_SAME_MODE',
    re: /^you may choose the same mode more than once$/i,
    params: () => ({ repeatable: true }),
  },
  {
    name: 'RESTRICTION_ENCHANTED_CANT_ATTACK_BLOCK',
    type: 'RESTRICTION',
    re: /^enchanted creature can't attack or block$/i,
    params: () => ({}),
  },
  {
    name: 'EXTRA_COMBAT_PHASE',
    re: /^after this phase, there is\s+(?:(a|an|one|two|three|four|\d+)\s+)?additional combat phases?$/i,
    params: (m) => ({ count: m[1] ? num(m[1]) : 1 }),
  },
  {
    name: 'TAKE_INITIATIVE',
    re: /^(you|each player|that player)\s+take the initiative$/i,
    params: (m) => ({ who: m[1].toLowerCase() }),
  },

  // Parameterized keywords. They come before KEYWORD so the value/domain
  // is not lost: "Toxic 3" must not end up as a plain keyword.
  {
    name: 'BUSHIDO',
    type: 'KEYWORD',
    re: /\bbushido\s+(\d+|x)\b/i,
    params: (m) => ({ value: num(m[1]) }),
  },
  {
    name: 'MONSTROSITY',
    type: 'KEYWORD',
    re: /\bmonstrosity\s+(\d+|x)\b/i,
    params: (m) => ({ value: num(m[1]) }),
  },
  {
    name: 'TOXIC',
    type: 'KEYWORD',
    re: /\btoxic\s+(\d+|x)\b/i,
    params: (m) => ({ value: num(m[1]) }),
  },
  {
    name: 'AFFINITY',
    type: 'KEYWORD',
    re: /\baffinity for\s+([^.,]+)/i,
    params: (m) => ({ domain: m[1].trim() }),
  },
  {
    name: 'SUSPEND',
    type: 'KEYWORD',
    re: /\bsuspend\s+(\d+|x)\s*[—-]\s*(\{[^{}]*\}(?:\{[^{}]*\})*)/i,
    params: (m) => ({ turns: num(m[1]), cost: m[2] }),
  },
  // ----- Batch 5B: generic families with frames extracted -----
  {
    name: 'MOVE_TO_BATTLEFIELD',
    re: /\bputs?\s+([^.,]{1,80}?)\s+(?:from\s+([^.,]{1,60}?)\s+)?onto\s+the\s+battlefield(?:\s+tapped)?(?:\s+under\s+(?:your|their|its owner'?s?)\s+control)?(?:\s+at\s+the\s+beginning\s+of\s+the\s+next\s+end\s+step)?/i,
    params: (m) => ({
      what: m[1].trim(),
      from: m[2]?.trim() ?? null,
      to: 'battlefield',
      tapped: /tapped/i.test(m[0]),
      under: m[0].match(/under\s+([^,]+?)\s+control/i)?.[1]?.trim() ?? null,
      timing: /beginning of the next end step/i.test(m[0]) ? 'next end step' : null,
    }),
  },
  {
    name: 'CHOOSE_TARGET',
    re: /^chooses?\s+target\s+([^.]{1,120})$/i,
    params: (m) => ({ what: m[1].trim(), count: (m[0].match(/\btarget\b/gi) ?? []).length }),
  },
  {
    name: 'CHOOSE_OPTION',
    re: /^chooses?\s+([a-z]+(?:\s+or\s+[a-z]+)+)$/i,
    params: (m) => ({ options: m[1].split(/\s+or\s+/i) }),
  },
  {
    name: 'CHOOSE_OPTION',
    re: /^chooses?\s+(both|all|neither|none)\s+instead$/i,
    params: (m) => ({ options: [m[1].toLowerCase()], instead: true }),
  },
  {
    name: 'CHOOSE_FROM',
    re: /^(an opponent|a player|target opponent|each opponent|you|that player)\s+chooses?\s+(any number of|a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+|x)\s+(?:of\s+)?(?:those\s+|the\s+)?([^.]+)$/i,
    params: (m) => ({
      who: m[1].toLowerCase(),
      count: /any number/i.test(m[2]) ? 'any' : num(m[2]),
      choices: m[3].trim(),
    }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^prevent that damage$/i,
    params: () => ({ amount: 'that', target: null, scope: 'that damage' }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^the next time\s+([^,]{1,100}?)\s+would deal damage to\s+([^,]{1,80}?)\s*,\s*prevent that damage$/i,
    params: (m) => ({
      amount: 1, scope: 'next damage', source: m[1].trim(), target: m[2].trim(),
    }),
  },
  {
    name: 'SPEND_MANA',
    type: 'RESTRICTION',
    re: /^(?:you\s+may\s+)?spends?\s+(?:this\s+)?mana\s+(?:only\s+)?(?:as though it were mana of any color|to\s+(.+))$/i,
    params: (m) => ({
      purpose: m[1]?.trim() ?? null,
      anyColor: /as though/i.test(m[0]),
      only: /only/i.test(m[0]),
    }),
  },
  {
    name: 'SPEND_MANA',
    type: 'RESTRICTION',
    re: /^spends?\s+only\s+([a-z]+)\s+mana\s+on\s+(.+)$/i,
    params: (m) => ({ color: m[1].toLowerCase(), purpose: m[2].trim(), only: true }),
  },
  {
    name: 'ACTIVATE_ONLY',
    type: 'RESTRICTION',
    re: /^activates?\s+only\s+(.+)$/i,
    params: (m) => ({
      condition: m[1].trim(),
      once: /once/i.test(m[1]),
      timing: /as a sorcery/i.test(m[1]) ? 'sorcery' : null,
    }),
  },
  {
    name: 'CAST_ONLY',
    type: 'RESTRICTION',
    re: /^casts?\s+this spell only\s+(.+)$/i,
    params: (m) => ({ condition: m[1].trim() }),
  },
  {
    name: 'PLAY_LAND',
    re: /^(you|each player)\s+may\s+play\s+(?:up to\s+)?(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+additional\s+lands?(?:\s+on each of (?:your|their) turns|\s+this turn)?$/i,
    params: (m) => ({
      who: m[1].toLowerCase(),
      count: num(m[2]),
      duration: /each of/i.test(m[0]) ? 'each turn' : /this turn/i.test(m[0]) ? 'this turn' : null,
    }),
  },
  {
    name: 'PLAY_LAND',
    re: /^(?:you|each player)\s+may\s+play\s+(lands?|land cards?)\s+from\s+(?:your|their|its owner'?s?)\s+(graveyard|exile)(?:\s+this turn)?$/i,
    params: (m) => ({
      who: /each player/i.test(m[0]) ? 'each player' : 'you',
      what: m[1].toLowerCase(),
      zone: m[2].toLowerCase(),
      duration: /this turn/i.test(m[0]) ? 'this turn' : null,
    }),
  },
  {
    name: 'CAST_SPELL',
    re: /^you may cast\s+([^,]{1,80}?)\s+without paying its mana cost$/i,
    params: (m) => ({ what: m[1].trim(), cost: null }),
  },
  {
    name: 'CAST_SPELL',
    re: /^you may cast\s+(this card|that card|the copy|it)\s+from\s+([^,]{1,80})$/i,
    params: (m) => ({ what: m[1].toLowerCase(), from: m[2].trim() }),
  },
  {
    name: 'CAST_SPELL',
    re: /^you may cast\s+([^,]{1,80})$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'COST_MODIFIER',
    type: 'PROPERTY',
    re: /^this (spell|ability) costs\s+((?:\{[^{}]*\})+)\s+(more|less)\s+to\s+(cast|activate)(?:\s+for each\s+(.+))?$/i,
    params: (m) => ({
      kind: m[1].toLowerCase(),
      cost: m[2],
      direction: m[3].toLowerCase(),
      action: m[4].toLowerCase(),
      forEach: m[5]?.trim() ?? null,
    }),
  },
  {
    name: 'OPEN_ATTRACTION',
    re: /\bopens?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+attractions?\b/i,
    params: (m) => ({ count: num(m[1]) }),
  },
  {
    name: 'EXPLORE', re: /^(?:it|this creature)\s+explores$/i, params: () => ({}),
  },
  {
    name: 'CHOOSE_BOTH',
    re: /^you may choose both instead$/i,
    params: () => ({ options: 'both' }),
  },
  {
    name: 'RESTRICTION_BLOCK_POWER_TARGET',
    type: 'RESTRICTION',
    re: /^target creature with power\s+(\d+|x)\s+or less can't be blocked(?: this turn)?$/i,
    params: (m) => ({ maxPower: num(m[1]) }),
  },
  {
    name: 'MANA_NOT_LOST',
    re: /^you don't lose this mana as steps and phases end$/i,
    params: () => ({ duration: 'until end of turn' }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^prevents?\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+of that damage$/i,
    params: (m) => ({ amount: num(m[1]), scope: 'part of that damage' }),
  },
  {
    name: 'PAY_LIFE',
    re: /^you may pay\s+(\d+|x)\s+life$/i,
    params: (m) => ({ who: 'you', amount: num(m[1]) }),
  },
  {
    name: 'X_CANT_BE',
    type: 'RESTRICTION',
    re: /^(x|\d+)\s+can't be\s+(\d+|x)$/i,
    params: (m) => ({ variable: m[1].toUpperCase(), forbidden: num(m[2]) }),
  },
  {
    name: 'BEGIN_GAME_ON_BATTLEFIELD',
    re: /^you may begin the game with it on the battlefield$/i,
    params: () => ({ what: 'it', zone: 'battlefield' }),
  },
  {
    name: 'RESTRICTION_BLOCK_COUNT',
    type: 'RESTRICTION',
    re: /^(?:this creature|it)\s+can't be blocked by more than\s+(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+creatures?$/i,
    params: (m) => ({ maxCreatures: num(m[1]) }),
  },
  // ----- Batch 6: nodes that break dependency chains -----
  {
    name: 'ASSIGNS_NO_DAMAGE',
    type: 'RESTRICTION',
    re: /^(?:this creature|it|the first creature)\s+assigns? no combat damage(?: this turn)?$/i,
    params: (m) => ({
      who: m[0].match(/^(this creature|it|the first creature)/i)[0].toLowerCase(),
      duration: /this turn/i.test(m[0]) ? 'this turn' : null,
    }),
  },
  {
    name: 'MOVE_TO_GRAVEYARD',
    re: /^(?:you may\s+)?puts?\s+([^.]{1,100}?)\s+into\s+(?:its owner's|your|their)\s+graveyard$/i,
    params: (m) => ({
      what: m[1].trim(),
      to: m[0].match(/into\s+([^,]+?)\s+graveyard/i)?.[1]?.trim() ?? null,
    }),
  },
  {
    name: 'PLAY_CARD',
    re: /^you may play\s+(the exiled card|that card|those cards|it)\s+without paying its mana cost$/i,
    params: (m) => ({ what: m[1].toLowerCase(), cost: null }),
  },
  {
    name: 'FIGHT',
    re: /^(?:you may\s+)?([^.]{1,80}?)\s+fights?\s+([^.]{1,100})$/i,
    params: (m) => ({ first: m[1].trim(), second: m[2].trim() }),
  },
  {
    name: 'COPY_ABILITY',
    re: /^copy that ability$/i,
    params: () => ({ what: 'that ability' }),
  },
  {
    name: 'COPY_SPELL',
    re: /^copy that spell and you may choose new targets for the copy$/i,
    params: () => ({ what: 'that spell', newTargets: true }),
  },
  {
    name: 'WIN_GAME',
    re: /^(you|that player|each opponent)\s+win(?:s)? the game(?: if (.+))?$/i,
    params: (m) => ({ who: m[1].toLowerCase(), condition: m[2]?.trim() ?? null }),
  },
  {
    name: 'REVEAL_UNTIL',
    re: /^reveals? cards? from the top of your library until you reveal\s+([^.]+)$/i,
    params: (m) => ({ until: m[1].trim() }),
  },
  {
    name: 'REVEAL_CHOICES',
    re: /^those (numbers|choices) are revealed$/i,
    params: (m) => ({ what: m[1].toLowerCase() }),
  },
  {
    name: 'DAMAGE',
    re: /^(?:it|that creature|this creature)\s+deals? damage equal to its power to\s+(.+)$/i,
    params: (m) => ({
      amount: '[POWER]',
      attacker: m[0].match(/^(it|that creature|this creature)/i)[0].toLowerCase(),
      target: m[1].trim(),
    }),
  },
  {
    name: 'SUSPECT',
    re: /^suspect\s+(it|that creature|target creature)$/i,
    params: (m) => ({ what: m[1].toLowerCase() }),
  },
  {
    name: 'PAY_MANA',
    re: /^(.+?)\s+may pay\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), cost: m[2].trim() }),
  },
  {
    name: 'DOUBLE_COUNTERS',
    re: /^(?:[^,]{1,30},\s+or\s+[^,]{1,30},\s+)?double the number of\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters? on\s+(.+)$/i,
    params: (m) => ({ counter: m[1].trim(), where: m[2].trim() }),
  },
  {
    name: 'PUT_COUNTER',
    re: /^puts?\s+(that many|a number of)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters? on\s+([^.,]+?)(?:\s+equal to\s+([^.]+))?$/i,
    params: (m) => ({
      count: m[1].toLowerCase() === 'that many' ? 'that many' : 'a number of',
      counter: m[2].trim(),
      on: m[3].trim(),
      equalTo: m[4]?.trim() ?? null,
    }),
  },
  {
    name: 'PUT_COUNTER',
    re: /^puts? another\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters? on\s+([^.]+)$/i,
    params: (m) => ({ count: 1, counter: m[1].trim(), on: m[2].trim() }),
  },
  {
    name: 'REPEAT_PROCESS',
    re: /^repeat this process(?:\s+(?:once|((?:\d+|x)\s+more times)|for\s+(.+)))?$/i,
    params: (m) => ({
      what: 'this process',
      times: m[1] ? num(m[1].split(/\s+/)[0]) : /once/i.test(m[0]) ? 1 : null,
      for: m[2]?.trim() ?? null,
    }),
  },
  {
    name: 'DISCARD',
    re: /^(?:you may\s+)?discards? your hand$/i,
    params: () => ({ count: 'all', what: 'your hand' }),
  },
  {
    name: 'DISCARD',
    re: /^discards? that many cards$/i,
    params: () => ({ count: 'that many' }),
  },
  {
    name: 'LOSE_LIFE',
    re: /^(.+?)\s+lose(?:s)? life equal to\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), amount: m[2].trim() }),
  },
  {
    name: 'CAST_SPELL',
    re: /^(.+?)\s+casts?\s+(it|that card)\s+without paying its mana cost(?: if able)?$/i,
    params: (m) => ({
      who: m[1].trim().toLowerCase(), what: m[2].toLowerCase(), cost: null,
    }),
  },
  {
    name: 'ROLL_MODIFIER',
    re: /^(increase|decrease)(?:\s+or\s+(increase|decrease))?\s+the result by\s+(\d+|x)$/i,
    params: (m) => ({
      directions: [m[1].toLowerCase(), m[2]?.toLowerCase()].filter(Boolean),
      amount: num(m[3]),
    }),
  },
  {
    name: 'PLAY_TOP_REVEALED',
    type: 'PROPERTY',
    re: /^(?:you\s+)?play with the top card of your library revealed$/i,
    params: () => ({ zone: 'top of library' }),
  },
  {
    name: 'DRAFT_FACE_UP',
    re: /^draft this card face up$/i,
    params: () => ({ face: 'up' }),
  },
  {
    name: 'LOOK_TOP',
    re: /^(?:you may\s+)?look at the top card of your library$/i,
    params: () => ({ zone: 'top of library' }),
  },
  {
    name: 'DRAW',
    re: /^draws? cards? equal to\s+(.+)$/i,
    params: (m) => ({ count: `equal to ${m[1].trim()}` }),
  },
  {
    name: 'GAIN_CONTROL',
    re: /^(.+?)\s+gains? control of\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), what: m[2].trim() }),
  },
  {
    name: 'LOSE_LIFE',
    re: /^(.+?)\s+lose(?:s)? that much life$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), amount: 'that much' }),
  },
  {
    name: 'COPY_CARDS',
    re: /^(?:(that player|you)\s+)?cop(?:y|ies) each\s+(.+)$/i,
    params: (m) => ({ who: m[1]?.toLowerCase() ?? 'you', what: m[2].trim() }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^prevent all damage that would be dealt by\s+(.+)$/i,
    params: (m) => ({ amount: 'all', scope: 'all damage', source: m[1].trim() }),
  },
  // ----- Batch 7: cards one effect away from being complete -----
  {
    name: 'SKIP_DRAW',
    re: /^(?:you\s+)?skip your draw step(?:\s+this turn)?$/i,
    params: (m) => ({ step: 'draw', thisTurn: /this turn/i.test(m[0]) }),
  },
  {
    name: 'EFFECT_PERSISTS',
    type: 'PROPERTY',
    re: /^this effect doesn't remove this (Aura|Equipment|creature)$/i,
    params: (m) => ({ what: m[1].toLowerCase() }),
  },
  {
    name: 'MUST_BLOCK',
    type: 'RESTRICTION',
    re: /^(.+?)\s+must be blocked(?:\s+this turn)?(?:\s+if able)?$/i,
    params: (m) => ({
      who: m[1].trim().toLowerCase(),
      ifAble: /if able/i.test(m[0]),
      thisTurn: /this turn/i.test(m[0]),
    }),
  },
  {
    name: 'BLOCK_ADDITIONAL',
    type: 'PROPERTY',
    re: /^(.+?)\s+can block\s+(an?|\d+|x)\s+additional creature(?:s)?(?:\s+(?:this turn|each combat))?$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), count: num(m[2]) }),
  },
  {
    name: 'BLOCK_ANY_NUMBER',
    type: 'PROPERTY',
    re: /^(.+?)\s+can block\s+(any number of|a number of)\s+creatures?$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), count: /any number/i.test(m[2]) ? 'any' : 'a number of' }),
  },
  {
    name: 'SWITCH_PT',
    re: /^switch\s+(.+?'s power and toughness|their power and toughness)\s+until end of turn$/i,
    params: (m) => ({ what: m[1].trim(), duration: 'until end of turn' }),
  },
  {
    name: 'MANIFEST',
    re: /^manifest\s+(the top card of your library|the top two cards of your library|[a-z][^.]+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'REVEAL_CARD',
    re: /^you may reveal\s+(it|that card|those cards)$/i,
    params: (m) => ({ what: m[1].toLowerCase() }),
  },
  {
    name: 'GAIN_LIFE',
    re: /^you gain that much life(?: plus (\d+))? instead$/i,
    params: (m) => ({ who: 'you', amount: 'that much', plus: m[1] ? Number(m[1]) : 0 }),
  },
  {
    name: 'PUT_COUNTER',
    re: /^(that many(?: plus (?:one|two|three|four|five|six|seven|eight|nine|ten|\d+))?)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters?\s+are put on\s+([^.,]+?)(?:\s+instead)?$/i,
    params: (m) => ({ count: m[1].trim(), counter: m[2].trim(), on: m[3].trim() }),
  },
  {
    name: 'COST_MODIFIER',
    type: 'PROPERTY',
    re: /^(.+?)\s+costs?\s+((?:\{[^{}]*\})+)\s+(more|less)\s+to\s+(cast|activate)(?:\s+for each\s+(.+))?$/i,
    params: (m) => ({
      what: m[1].trim(),
      cost: m[2],
      direction: m[3].toLowerCase(),
      action: m[4].toLowerCase(),
      forEach: m[5]?.trim() ?? null,
    }),
  },
  {
    // Generic and late: it captures "Enchanted creature can't attack or
    // block, ..." and "up to two target creatures can't block this turn"
    // without one regex per wording. Specific patterns above still win.
    name: 'RESTRICTION',
    re: /^(.+?)\s+can't\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim(), what: m[2].trim() }),
  },
  // ----- Batch 7B: same idea, on the remainder left by batch 7 -----
  {
    name: 'BASE_PT',
    type: 'PROPERTY',
    re: /^(.+?)\s+ha(?:s|ve) base power and toughness\s+([+-]?\d+)\/([+-]?\d+)\s+until end of turn$/i,
    params: (m) => ({
      who: m[1].trim(),
      power: Number(m[2]),
      toughness: Number(m[3]),
      duration: 'until end of turn',
    }),
  },
  {
    name: 'COPY_SPELL',
    re: /^copy target\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'DECK_ANY_NUMBER',
    type: 'PROPERTY',
    re: /^a deck can have any number of cards named\s+(.+)$/i,
    params: (m) => ({ name: m[1].trim() }),
  },
  {
    name: 'LOOK_AT_HAND',
    re: /^look at\s+(?:target player|target opponent|target creature's controller|that player|an opponent)'?s? hand$/i,
    params: (m) => ({ what: 'hand' }),
  },
  {
    name: 'GOAD',
    re: /^goad\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'PHASE_OUT',
    re: /^(.+?)\s+phases? out$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'FORCE_BLOCK',
    type: 'RESTRICTION',
    re: /^all creatures able to block\s+(.+?)\s+do so$/i,
    params: (m) => ({ blocker: 'all creatures able', what: m[1].trim() }),
  },
  {
    name: 'BLOCK_IF_ABLE',
    type: 'RESTRICTION',
    re: /^(.+?)\s+blocks?\s+(.+?)(?:\s+this turn)?\s+if able$/i,
    params: (m) => ({ who: m[1].trim(), what: m[2].trim() }),
  },
  {
    name: 'ASSIGN_AS_UNBLOCKED',
    re: /^you may have\s+(.+?)\s+assign its combat damage as though it weren't blocked$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'ROLL_DIE',
    re: /^roll\s+((?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d+|x))\s+((?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d+))-sided (?:die|dice)$/i,
    params: (m) => ({
      count: num(m[1]),
      sides: num(m[2]),
      die: `d${num(m[2])}`,
    }),
  },
  {
    name: 'LOSE_LIFE',
    re: /^(.+?)\s+loses? half (?:their|its|your) life(?:, rounded (up|down))?$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), amount: 'half life', rounding: m[2]?.toLowerCase() ?? null }),
  },
  {
    name: 'GAIN_LIFE',
    re: /^you gain twice that much life(?: instead)?$/i,
    params: () => ({ who: 'you', amount: 'twice that much' }),
  },
  {
    name: 'STILL_LANDS',
    type: 'PROPERTY',
    re: /^they're still lands$/i,
    params: () => ({ what: 'lands' }),
  },
  {
    name: 'MOVE_COUNTERS',
    re: /^put\s+(its|all|that many)\s+counters on\s+(.+)$/i,
    params: (m) => ({ from: m[1].toLowerCase(), on: m[2].trim() }),
  },
  {
    name: 'MOVE_TO_LIBRARY_ZONE',
    re: /^(.+?)\s+puts? it on their choice of the top or bottom of (?:their|its owner'?s?) library$/i,
    params: (m) => ({ who: m[1].trim(), zone: 'choice of top or bottom' }),
  },
  {
    name: 'ADDITIONAL_COST',
    type: 'PROPERTY',
    re: /^as an additional cost to cast this spell,?\s+(.+)$/i,
    params: (m) => ({ cost: m[1].trim() }),
  },
  {
    name: 'KEYWORD',
    re: /^you may blight\s+(\d+|x)$/i,
    params: (m) => ({ keyword: 'blight', value: num(m[1]) }),
  },
  {
    name: 'REVEAL_OPENING_HAND',
    re: /^you may reveal this card from your opening hand$/i,
    params: () => ({ what: 'this card', zone: 'opening hand' }),
  },
  {
    name: 'DAMAGE',
    re: /^(?:you may have\s+)?(.+?)\s+(?:deals?|deal)\s+(that much damage(?: plus \d+)?|damage equal to its power)\s+to\s+(.+?)(?:\s+instead)?$/i,
    params: (m) => ({
      attacker: m[1].trim().toLowerCase(),
      amount: m[2].trim(),
      target: m[3].trim(),
    }),
  },
  // ----- Batch 8: compositional families found in the residual -----
  {
    name: 'DAMAGE',
    re: /^(.+?)\s+deals?\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+damage\s+divided as you choose among any number of targets$/i,
    params: (m) => ({
      attacker: m[1].trim(),
      amount: num(m[2]),
      target: 'any number of targets',
      divided: true,
    }),
  },
  {
    name: 'DAMAGE',
    re: /^(.+?)\s+deals?\s+damage\s+equal to\s+(.+?)\s+to\s+(.+)$/i,
    params: (m) => ({ attacker: m[1].trim(), amount: m[2].trim(), target: m[3].trim() }),
  },
  {
    name: 'DAMAGE',
    re: /^(.+?)\s+deals?\s+damage\s+to\s+(.+?)\s+equal to\s+(.+)$/i,
    params: (m) => ({ attacker: m[1].trim(), target: m[2].trim(), amount: m[3].trim() }),
  },
  {
    name: 'DAMAGE',
    re: /^(.+?)\s+deals?\s+(\d+|x|that much(?: plus \d+)?)\s+damage\s+instead$/i,
    params: (m) => ({
      attacker: m[1].trim(),
      amount: /^\d+$|^x$/i.test(m[2]) ? num(m[2]) : m[2].trim(),
      target: null,
      instead: true,
    }),
  },
  {
    name: 'CARD_PT',
    type: 'PROPERTY',
    re: /^(.+?)'s\s+(power(?: and toughness)?)\s+(?:is|are)(?:\s+each)?\s+equal to\s+(.+)$/i,
    params: (m) => {
      const normalized = normalizeX(m[3].trim());
      return {
        what: m[1].trim(),
        characteristic: m[2].toLowerCase(),
        value: normalized.expr,
        valueRaw: normalized.raw,
      };
    },
  },
  {
    name: 'COST_EQUAL',
    type: 'PROPERTY',
    re: /^the\s+(.+?)\s+cost is equal to\s+(.+)$/i,
    params: (m) => {
      const normalized = normalizeX(m[2].trim());
      return { kind: m[1].toLowerCase(), value: normalized.expr, valueRaw: normalized.raw };
    },
  },
  {
    name: 'X_DEFINITION',
    re: /^(.+?),\s+where X is\s+(.+)$/i,
    params: (m) => {
      const normalized = normalizeX(m[2].trim());
      return {
        action: m[1].trim(),
        xDefinition: normalized.expr,
        xDefinitionRaw: normalized.raw,
      };
    },
  },
  {
    name: 'END_TURN',
    re: /^end the turn$/i,
    params: () => ({}),
  },
  {
    name: 'SKIP_TURN',
    re: /^you skip your next turn$/i,
    params: () => ({ who: 'you' }),
  },
  {
    name: 'MAX_HAND_SIZE',
    re: /^your maximum hand size is\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)$/i,
    params: (m) => ({ who: 'you', size: num(m[1]) }),
  },
  {
    name: 'NO_LOSS',
    re: /^you don'?t lose the game for having\s+(\d+|x)\s+or less life$/i,
    params: (m) => ({ threshold: num(m[1]) }),
  },
  {
    name: 'GAIN_CONTROL',
    re: /^gain control of\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim(), duration: null }),
  },
  {
    name: 'CONTROL_PROPERTY',
    type: 'PROPERTY',
    re: /^you control\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'CHANGE_TARGET',
    re: /^change the target of\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'DETAIN',
    re: /^detains?\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'COLLECT_EVIDENCE',
    re: /^(?:(you|that player)\s+may\s+)?collect evidence\s+(\d+|x)$/i,
    params: (m) => ({ who: m[1]?.toLowerCase() ?? 'you', value: num(m[2]) }),
  },
  {
    name: 'KEYWORD',
    re: /^((?:it|that creature|this creature))\s+endures?\s+(\d+|x)$/i,
    params: (m) => ({ keyword: 'endure', who: m[1].toLowerCase(), value: num(m[2]) }),
  },
  {
    name: 'KEYWORD',
    re: /^champion\s+(?:an?|one)\s+([a-z][a-z' -]{1,30})$/i,
    params: (m) => ({ keyword: 'champion', subtype: m[1].trim().toLowerCase() }),
  },
  {
    name: 'INVESTIGATE',
    re: /^(.+?)\s+investigates?$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), count: 1 }),
  },
  {
    name: 'PAY_MANA',
    re: /^pay any amount of mana$/i,
    params: () => ({ amount: 'any' }),
  },
  {
    name: 'COUNTER_SPELL',
    re: /^counter\s+(all other spells|each spell|that spell|it)$/i,
    params: (m) => ({ what: m[1].trim().toLowerCase() }),
  },
  {
    name: 'PUT_STICKER',
    re: /^you may put\s+(?:(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+)?(?:(.+?)\s+)?sticker on\s+(.+)$/i,
    params: (m) => ({
      count: m[1] ? num(m[1]) : 1,
      kind: m[2]?.trim().toLowerCase() ?? null,
      what: m[3].trim(),
    }),
  },
  {
    name: 'FORCED_ATTACK',
    type: 'RESTRICTION',
    re: /^(.+?)\s+attacks?\s+(?:(?:this|each)\s+turn\s+)?if able$/i,
    params: (m) => ({
      who: m[1].trim(),
      ifAble: true,
      duration: /each turn/i.test(m[0]) ? 'each turn' : /this turn/i.test(m[0]) ? 'this turn' : null,
    }),
  },
  {
    name: 'EXTRA_PHASE',
    type: 'PROPERTY',
    re: /^after this main phase,?\s+there is\s+(an?|one|two|three|\d+|x)\s+additional\s+(combat|main) phase\s+followed by\s+(an?|one|two|three|\d+|x)\s+additional\s+(main|combat) phase$/i,
    params: (m) => ({
      first: { count: num(m[1]), phase: m[2].toLowerCase() },
      second: { count: num(m[3]), phase: m[4].toLowerCase() },
    }),
  },
  {
    name: 'REDIRECT_DAMAGE',
    re: /^the next\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+damage that would be dealt to\s+(.+?)(?:\s+this turn)?\s+is dealt to\s+(.+?)\s+instead$/i,
    params: (m) => ({
      amount: num(m[1]),
      source: m[2].trim(),
      target: m[3].trim(),
      timing: /this turn/i.test(m[0]) ? 'this turn' : null,
    }),
  },
  {
    name: 'HAS_TEXT',
    re: /^(.+?)\s+has\s+"(.+)"$/i,
    params: (m) => ({ what: m[1].trim().toLowerCase(), ability: m[2].trim() }),
  },
  {
    name: 'CREATE_TOKEN',
    re: /^(twice|half|that many|\d+|x)(?:\s+(that many))?\s+of those tokens are created(?:\s+instead)?$/i,
    params: (m) => ({
      count: m[1].toLowerCase(),
      multiplier: m[2]?.toLowerCase() ?? null,
      instead: /instead/i.test(m[0]),
    }),
  },
  {
    name: 'SEPARATE_PILES',
    re: /^(.+?)\s+separates?\s+(.+?)\s+into\s+(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+piles?$/i,
    params: (m) => ({ who: m[1].trim(), what: m[2].trim(), piles: num(m[3]) }),
  },
  {
    name: 'ASSIGN_DAMAGE',
    re: /^(.+?)\s+assigns?\s+combat damage\s+equal to\s+(.+?)\s+rather than\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim(), amount: m[2].trim(), ratherThan: m[3].trim() }),
  },
  {
    name: 'COPY_CARD',
    re: /^(?:you may\s+)?cop(?:y|ies)\s+(it|them|that card|those cards|the exiled card|the chosen card)$/i,
    params: (m) => ({ what: m[1].toLowerCase(), optional: /you may/i.test(m[0]) }),
  },
  {
    name: 'COPY_CARDS',
    re: /^copy\s+(each|all)\s+(.+)$/i,
    params: (m) => ({ scope: m[1].toLowerCase(), what: m[2].trim() }),
  },
  {
    name: 'TIME_TRAVEL',
    re: /^time travel(?:\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten|once|twice|thrice)(?:\s+times?)?)?$/i,
    params: (m) => ({ count: m[1] ? num(m[1].replace(/\s+times?$/i, '')) : 1 }),
  },
  {
    name: 'REMOVE',
    re: /^remove\s+(them(?: all)?|it|all of them)$/i,
    params: (m) => ({ what: m[1].toLowerCase() }),
  },
  {
    // Generic and late: it covers "Enchanted land is a Swamp",
    // "Nonbasic lands are Mountains" and "They're an artifact" without
    // one pattern per wording. Specific property patterns above still win.
    name: 'IS_PROPERTY',
    type: 'PROPERTY',
    re: /^(.+?)(?:\s+(?:is|are)|'s|'re)\s+(?:an?\s+)?([a-z][a-z' -]{1,40})$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), value: m[2].trim().toLowerCase() }),
  },
  // ----- Batch 9: broken dependency nodes, grouped by action family -----
  {
    name: 'RETURN_TO_BATTLEFIELD',
    re: /^(?:(you|each player|that player)\s+)?(?:may\s+)?returns?\s+(.+?)\s+to the battlefield(.*)$/i,
    params: (m) => ({
      who: m[1]?.toLowerCase() ?? 'you',
      what: m[2].trim(),
      from: /graveyard/i.test(m[0]) ? 'graveyard' : /exile/i.test(m[0]) ? 'exile' : null,
      tapped: /tapped/i.test(m[0]),
      attacking: /attacking/i.test(m[0]),
      attached: m[0].match(/attached to ([^.,]+)/i)?.[1]?.trim() ?? null,
      counter: m[0].match(/with (?:an?|one|two|three|\d+|x)\s+([a-z][a-z' -]{0,24}?)\s+counters?/i)?.[1]?.trim() ?? null,
      timing: m[0].match(/at the beginning of ([^.,]+)/i)?.[1]?.trim() ?? null,
      modifiers: m[3]?.trim() || null,
    }),
  },
  {
    name: 'RETURN_TO_BATTLEFIELD',
    re: /^(?:you may\s+)?returns?\s+(.+?)\s+under your control(?: with\s+(.+))?$/i,
    params: (m) => ({ what: m[1].trim(), control: 'you', with: m[2]?.trim() ?? null }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^prevent all\s+(combat\s+)?damage that would be dealt to and dealt by\s+(.+?)(?:\s+this turn)?$/i,
    params: (m) => ({ amount: 'all', scope: m[1] ? 'all combat damage' : 'all damage', target: m[2].trim(), source: m[2].trim(), duration: 'this turn' }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^prevent all\s+(combat\s+)?damage that would be dealt (?:to|by)\s+(.+?)(?:\s+this turn)?$/i,
    params: (m) => ({
      amount: 'all',
      scope: m[1] ? 'all combat damage' : 'all damage',
      target: /would be dealt to/i.test(m[0]) ? m[2].trim() : null,
      source: /would be dealt by/i.test(m[0]) ? m[2].trim() : null,
      duration: 'this turn',
    }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^prevent all\s+(combat\s+)?damage\s+(.+?)\s+would deal(?:\s+this turn)?$/i,
    params: (m) => ({ amount: 'all', scope: m[1] ? 'all combat damage' : 'all damage', source: m[2].trim(), duration: 'this turn' }),
  },
  {
    name: 'MOVE_COUNTERS',
    re: /^move\s+((?:any number of|a number of|all|that many|\d+|x)\s+)?counters? from\s+(.+?)\s+onto\s+(.+)$/i,
    params: (m) => ({ count: m[1]?.trim() ?? 'all', from: m[2].trim(), on: m[3].trim() }),
  },
  {
    name: 'PUT_COUNTER',
    re: /^(?:you may\s+)?puts?\s+((?:up to\s+|twice\s+|half\s+)?(?:that many|a number of|x|\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten))\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters? on\s+([^.]+)$/i,
    params: (m) => ({ count: m[1].trim(), counter: m[2].trim(), on: m[3].trim() }),
  },
  {
    name: 'PUT_COUNTER',
    re: /^(.+?)\s+gets?\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters?$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), count: num(m[2]), counter: m[3].trim() }),
  },
  {
    name: 'DISTRIBUTE_COUNTERS',
    re: /^distribute\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters? among\s+(.+)$/i,
    params: (m) => ({ count: num(m[1]), counter: m[2].trim(), among: m[3].trim() }),
  },
  {
    name: 'ESCAPES_WITH_COUNTERS',
    re: /^(?:this (?:creature|permanent)|it) escapes with\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters? on it$/i,
    params: (m) => ({ count: num(m[1]), counter: m[2].trim() }),
  },
  {
    name: 'DRAW',
    re: /^draws?\s+half\s+(\d+|x)\s+cards?(?:,\s*rounded (up|down))?$/i,
    params: (m) => ({ count: `half ${m[1]}`, rounding: m[2]?.toLowerCase() ?? null }),
  },
  {
    name: 'GAIN_KEYWORD',
    re: new RegExp('^(.+?)\\s+gains?\\s+(' + KEYWORDS.join('|') + '|flashback|decayed)(?:\\s+until end of turn)?$', 'i'),
    params: (m) => ({ who: m[1].trim().toLowerCase(), keyword: m[2].toLowerCase(), duration: /until end of turn/i.test(m[0]) ? 'until end of turn' : null }),
  },
  {
    // Secondary only: "gets +1/+0 and gains indestructible" keeps PUMP as the
    // main type but still exposes the layer-6 part of the same effect.
    name: 'GAIN_KEYWORD',
    primary: false,
    re: new RegExp('\\bgains?\\s+(' + KEYWORDS.join('|') + '|flashback|decayed)\\b', 'i'),
    params: (m) => ({
      keyword: m[1].toLowerCase(),
      duration: /until end of turn/i.test(m[0]) ? 'until end of turn' : null,
    }),
  },
  {
    name: 'KEYWORD_COST',
    type: 'KEYWORD',
    re: /^flashback\s*[—-]\s*((?:\{[^{}]*\})+),\s*pay\s+(\d+|x)\s+life$/i,
    params: (m) => ({ keyword: 'flashback', cost: m[1], life: num(m[2]) }),
  },
  {
    name: 'REVEAL',
    re: /^(?:(you|each player|that player|target opponent|they)\s+)?(?:may\s+)?reveals?\s+(.+)$/i,
    params: (m) => ({ who: m[1]?.toLowerCase() ?? 'you', what: m[2].trim(), random: /at random/i.test(m[0]) }),
  },
  {
    name: 'LOOK_AT',
    re: /^(?:you may\s+)?look at\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim(), optional: /you may/i.test(m[0]) }),
  },
  {
    name: 'ACTIVATE_LIMIT',
    type: 'RESTRICTION',
    re: /^activate no more than\s+(\d+|once|twice|thrice)(?:\s+times?)?\s+(?:each|this) turn$/i,
    params: (m) => ({ limit: num(m[1]), window: /each turn/i.test(m[0]) ? 'each turn' : 'this turn' }),
  },
  {
    name: 'ACTIVATE_LIMIT',
    type: 'RESTRICTION',
    re: /^(?:you may\s+)?activates?\s+(.+?)\s+(\d+|once|twice|thrice)(?:\s+times?)?\s+(?:this|each) turn(?:\s+rather than only once)?$/i,
    params: (m) => ({
      what: m[1].trim(),
      limit: num(m[2]),
      window: /each turn/i.test(m[0]) ? 'each turn' : 'this turn',
      ratherThanOnce: /rather than only once/i.test(m[0]),
    }),
  },
  {
    name: 'COUNTER_SPELL',
    re: /^counter\s+that spell if\s+(.+)$/i,
    params: (m) => ({ what: 'that spell', condition: m[1].trim() }),
  },
  {
    name: 'COUNTER_SPELL',
    re: /^counter\s+(up to\s+)?(a|an|one|two|\d+)\s+target spell unless\s+(.+)$/i,
    params: (m) => ({ what: 'target spell', count: num(m[2]), upTo: Boolean(m[1]), unless: m[3].trim() }),
  },
  {
    name: 'CHOOSE_GENERIC',
    re: /^(?:you may\s+)?(secretly\s+)?(?:([a-z][a-z' ]{0,25})\s+)?chooses?\s+(.+)$/i,
    params: (m) => ({
      who: m[2]?.trim().toLowerCase() ?? 'you',
      what: m[3].trim(),
      secretly: Boolean(m[1]),
      optional: /you may/i.test(m[0]),
    }),
  },
  {
    name: 'PLAY_LAND',
    re: /^(?:you|each player)\s+may\s+play\s+(lands?(?:\s+and cast spells)?|them)\s+from the top of (?:your|their) library(?:\s+this turn)?$/i,
    params: (m) => ({
      who: /each player/i.test(m[0]) ? 'each player' : 'you',
      what: m[1].toLowerCase(),
      zone: 'top of library',
      duration: /this turn/i.test(m[0]) ? 'this turn' : null,
    }),
  },
  {
    name: 'DOES_THE_SAME',
    re: /^(.+?)\s+does the same$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), what: 'the same' }),
  },
  {
    name: 'MODE_TARGET',
    type: 'RESTRICTION',
    re: /^each mode must target\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'ROLL_DIE',
    re: /^roll the planar die$/i,
    params: () => ({ die: 'planar' }),
  },
  {
    name: 'DOUBLE_LIFE',
    re: /^double your life total$/i,
    params: () => ({ who: 'you' }),
  },
  {
    name: 'TURN_FACE_UP',
    re: /^(?:you may\s+)?turn\s+(.+?)\s+face up$/i,
    params: (m) => ({ what: m[1].trim(), optional: /you may/i.test(m[0]) }),
  },
  {
    name: 'NOTE_LIFE',
    re: /^note your life total$/i,
    params: () => ({ what: 'your life total' }),
  },
  {
    name: 'PLAY_WITH_HAND_REVEALED',
    type: 'PROPERTY',
    re: /^play with your hand revealed$/i,
    params: () => ({ who: 'you' }),
  },
  {
    name: 'TRANSFORM',
    re: /^transform\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'ENTER_UNTAPPED',
    type: 'PROPERTY',
    re: /^(.+?)\s+enter(?:s)?\s+untapped$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'ROUND_UP',
    re: /^round up each time$/i,
    params: () => ({ rounding: 'up' }),
  },
  {
    name: 'END_PHASE',
    re: /^end the combat phase$/i,
    params: () => ({ phase: 'combat' }),
  },
  {
    name: 'HAS_NO_EFFECT',
    type: 'PROPERTY',
    re: /^(.+?)\s+has no effect$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'KEYWORD',
    re: /^([a-z][a-z' -]{1,24})\s+offering$/i,
    params: (m) => ({ keyword: 'offering', subtype: m[1].toLowerCase() }),
  },
  {
    name: 'KEYWORD',
    re: /^(?:you may\s+)?forage$/i,
    params: () => ({ keyword: 'forage' }),
  },
  // ----- Batch 9b: short follow-up on the residual -----
  {
    name: 'DAMAGE',
    re: /^(.+?)\s+deals?\s+(double|half)\s+that damage(?:\s+to\s+(.+?))?\s+instead$/i,
    params: (m) => ({
      attacker: m[1].trim().toLowerCase(),
      amount: `${m[2].toLowerCase()} that damage`,
      target: m[3]?.trim() ?? null,
      instead: true,
    }),
  },
  {
    name: 'DAMAGE',
    re: /^(.+?)\s+deals?\s+that much damage plus\s+(\d+|x)\s+(?:to\s+(.+?)\s+)?instead$/i,
    params: (m) => ({
      attacker: m[1].trim().toLowerCase(),
      amount: `that much plus ${m[2]}`,
      target: m[3]?.trim() ?? null,
      instead: true,
    }),
  },
  {
    name: 'ENTERS_WITH_COUNTERS',
    re: /^(.+?)\s+enters?\s+with\s+(?:(an?|one|two|three|four|five|six|seven|eight|nine|ten|that many|twice that many|half that many|\d+|x)\s+)?(?:additional\s+)?((?:[+-]?\d+\/[+-]?\d+)|[a-z][a-z' -]{0,24}?)\s+counters?\s+on it(?:\s+if\s+(.+))?$/i,
    params: (m) => ({
      what: m[1].trim(),
      count: m[2]?.trim().toLowerCase() ?? 'additional',
      counter: m[3].trim(),
      condition: m[4]?.trim() ?? null,
    }),
  },
  {
    name: 'NO_MAX_HAND_SIZE',
    type: 'PROPERTY',
    re: /^(.+?)\s+have no maximum hand size$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), size: null }),
  },
  {
    name: 'FORCED_ATTACK',
    type: 'RESTRICTION',
    re: /^(.+?)\s+attacks?\s+(.+?)\s+if able$/i,
    params: (m) => ({ who: m[1].trim(), target: m[2].trim(), ifAble: true }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^prevent the next\s+(\d+|x)\s+damage that would be dealt\s+this turn\s+to\s+(.+?)(?:\s*,\s*divided as you choose)?$/i,
    params: (m) => ({
      amount: num(m[1]),
      target: m[2].trim(),
      duration: 'this turn',
      divided: /divided as you choose/i.test(m[0]),
    }),
  },
  {
    name: 'PREVENT_DAMAGE',
    re: /^prevent the next\s+(\d+|x)\s+damage that would be dealt to\s+(.+?)(?:\s*,\s*divided as you choose)?$/i,
    params: (m) => ({
      amount: num(m[1]),
      target: m[2].trim(),
      duration: /this turn/i.test(m[0]) ? 'this turn' : null,
      divided: /divided as you choose/i.test(m[0]),
    }),
  },
  {
    name: 'CREATE_TOKEN',
    re: /^(?:you may\s+)?creates?\s+(that many|twice that many|half that many)\s+(.+?)\s+tokens?$/i,
    params: (m) => ({ count: m[1].trim().toLowerCase(), token: m[2].trim() }),
  },
  {
    name: 'CREATE_TOKEN',
    re: /^(?:then\s+)?for each opponent with\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+or more poison counters,?\s+you create another one of those tokens$/i,
    params: (m) => ({ count: num(m[1]), token: 'those tokens', per: 'opponent with poison counters' }),
  },
  {
    name: 'DISCARD',
    re: /^(.+?)\s+discards?\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), count: null, what: m[2].trim() }),
  },
  {
    name: 'COUNTER_SPELL',
    re: /^counter\s+(that spell or ability|that ability|it)$/i,
    params: (m) => ({ what: m[1].toLowerCase() }),
  },
  {
    name: 'COUNTER_SPELL',
    re: /^counter\s+(that spell or ability|that spell)\s+unless\s+(.+)$/i,
    params: (m) => ({ what: m[1].toLowerCase(), unless: m[2].trim() }),
  },
  {
    name: 'IS_PROPERTY',
    type: 'PROPERTY',
    re: /^(.+?)\s+isn'?t\s+(?:an?\s+)?([a-z][a-z' -]{1,40})$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), value: m[2].trim().toLowerCase(), negated: true }),
  },
  {
    name: 'KEYWORD_COST',
    type: 'KEYWORD',
    re: /^cumulative upkeep\s*[—-]\s*pay\s+(\d+|x)\s+life$/i,
    params: (m) => ({ keyword: 'cumulative upkeep', cost: `pay ${m[1]} life` }),
  },
  {
    name: 'KEYWORD_COST',
    type: 'KEYWORD',
    re: /^cumulative upkeep\s+((?:\{[^}]+\})(?:\s+or\s+(?:\{[^}]+\}))*)$/i,
    params: (m) => ({ keyword: 'cumulative upkeep', cost: m[1].trim() }),
  },
  {
    name: 'RESTRICTION',
    re: /^(?:any player|you)\s+may\s+activate\s+(.+?)\s+but only\s+(.+)$/i,
    params: (m) => ({
      who: /any player/i.test(m[0]) ? 'any player' : 'you',
      what: m[1].trim(),
      only: m[2].trim(),
    }),
  },
  // ----- Batch 10: the remaining broken dependency nodes -----
  {
    name: 'X_DEFINITION',
    re: /^x is\s+(.+)$/i,
    params: (m) => {
      const normalized = normalizeX(m[1].trim());
      return { xDefinition: normalized.expr, xDefinitionRaw: normalized.raw };
    },
  },
  {
    name: 'DRAFT',
    re: /^(?:of\s+)?drafting\s+(?:a card from a booster pack,?\s+)?you may draft\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim(), optional: /you may/i.test(m[0]) }),
  },
  {
    name: 'DRAFT',
    re: /^as you draft a card,\s*you may draft\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim(), optional: true }),
  },
  {
    name: 'REMOVE',
    re: /^remove them all and\s+(.+)$/i,
    params: (m) => ({ what: 'them all', then: m[1].trim() }),
  },
  {
    name: 'CLAIM_PRIZE',
    re: /^claim the prize!?$/i,
    params: () => ({}),
  },
  {
    name: 'ENTER_AS_COPY',
    re: /^(.+?)\s+enters? as a copy of\s+(.+?)(?:\s+with\s+(.+))?$/i,
    params: (m) => ({ what: m[1].trim(), copyOf: m[2].trim(), with: m[3]?.trim() ?? null }),
  },
  {
    name: 'CAST_SPELL',
    re: /^you may cast\s+(.+?)\s+until end of turn and mana of any type can be spent to cast (?:that spell|it)$/i,
    params: (m) => ({ what: m[1].trim(), duration: 'until end of turn', anyMana: true }),
  },
  {
    name: 'CAST_SPELL',
    re: /^you may cast\s+(.+?)\s+without paying its mana cost(?: if\s+(.+))?$/i,
    params: (m) => ({ what: m[1].trim(), cost: null, condition: m[2]?.trim() ?? null }),
  },
  {
    name: 'CAST_SPELL',
    re: /^you may cast\s+(.+?)\s+from your hand without paying its mana cost$/i,
    params: (m) => ({ what: m[1].trim(), from: 'your hand', cost: null }),
  },
  {
    name: 'REMOVE_COUNTER',
    re: /^(?:you may\s+)?remove\s+(?:up to\s+)?(any number of|all|\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+([a-z][a-z' -]{0,24}?)\s+counters? from among\s+(.+)$/i,
    params: (m) => ({
      count: /^(?:any number of|all)$/i.test(m[1]) ? m[1].trim().toLowerCase() : num(m[1]),
      counter: m[2].trim(),
      from: m[3].trim(),
    }),
  },
  {
    name: 'GUESS_NUMBER',
    re: /^(.+?)\s+guesses?\s+(.+?),\s*then\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim(), guess: m[2].trim(), then: m[3].trim() }),
  },
  {
    name: 'TURN_FACE_DOWN',
    re: /^(?:you may\s+)?turn this card face down(?:,\s*then\s+(.+))?$/i,
    params: (m) => ({ what: 'this card', then: m[1]?.trim() ?? null }),
  },
  {
    name: 'EXCHANGE_CONTROL',
    re: /^(.+?)\s+exchange control of\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim(), what: m[2].trim() }),
  },
  {
    name: 'EXCHANGE_CONTROL',
    re: /^exchange control of\s+(.+?)\s+the same way$/i,
    params: (m) => ({ who: null, what: m[1].trim(), sameWay: true }),
  },
  {
    name: 'BASE_PT',
    type: 'PROPERTY',
    re: /^(.+?)\s+has base power and base toughness each equal to\s+(.+)$/i,
    params: (m) => ({ who: m[1].trim(), value: m[2].trim() }),
  },
  {
    name: 'ENTERS_WITH_COUNTERS',
    re: /^(.+?)\s+enters? with additional counters on it equal to\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim(), count: 'additional', equalTo: m[2].trim() }),
  },
  {
    name: 'ENTERS_ATTACHED',
    re: /^(.+?)\s+enters? attached to\s+(.+)$/i,
    params: (m) => ({ what: m[1].trim(), attachedTo: m[2].trim() }),
  },
  {
    name: 'REMOVE_FROM_COMBAT',
    re: /^remove\s+(.+?)\s+from combat$/i,
    params: (m) => ({ what: m[1].trim() }),
  },
  {
    name: 'UNATTACH',
    re: /^unattach\s+(.+?)(?:\s+at the beginning of\s+(.+))?$/i,
    params: (m) => ({ what: m[1].trim(), timing: m[2]?.trim() ?? null }),
  },
  {
    name: 'PLAY_CARD',
    re: /^you may play the exiled card this turn,\s*and mana of any type can be spent to cast it$/i,
    params: () => ({ what: 'the exiled card', duration: 'this turn', anyMana: true }),
  },
  {
    name: 'DRAW',
    re: /^(.+?)\s+draws? up to\s+(\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+cards?$/i,
    params: (m) => ({ who: m[1].trim().toLowerCase(), upTo: num(m[2]) }),
  },
  {
    name: 'MOVE_TO_LIBRARY_ZONE',
    re: /^put the rest on top of\s+(.+?)\s+in any order$/i,
    params: (m) => ({ what: 'the rest', zone: 'top', library: m[1].trim(), order: 'any' }),
  },
  {
    name: 'PUT_INTO_BOOSTER_PACK',
    re: /^put this card into that booster pack$/i,
    params: () => ({ what: 'this card', to: 'that booster pack' }),
  },
  {
    name: 'CHOOSE_FROM',
    re: /^starting with the next opponent in turn order,\s+each opponent chooses\s+(.+)$/i,
    params: (m) => ({ who: 'each opponent', what: m[1].trim() }),
  },
  {
    // Deliberately late: in "Whenever this creature becomes tapped, ...
    // gets +X/+X", the main effect must be PUMP, not BECOME.
    name: 'BECOME',
    re: /\bbecomes?\s+([^.,;]+?)(?:\s+(until end of turn|for as long as [^.,;]+))?(?=\s*(?:[.,;]|$))/i,
    params: (m) => ({ into: m[1].trim(), duration: m[2]?.trim() ?? null }),
  },
  {
    name: 'KEYWORD',
    re: new RegExp(`\\b(${KEYWORDS.join('|')})\\b`, 'i'),
    params: (m) => ({ keyword: m[1].toLowerCase() }),
  },
  // Selectors and modifiers: never the main type, but useful for
  // building parameters.
  {
    name: 'TARGET',
    re: /\btarget\s+([^.,;]+)/i,
    params: (m) => ({ filter: m[1].trim() }),
    primary: false,
  },
  {
    name: 'OPTIONAL',
    re: /\byou may\b|\bmay\b/i,
    params: () => ({}),
    primary: false,
  },
];

// Leading markers that imply a DEPENDENCY.
// Note: the comma is required. "If you don't control a legendary creature,"
// is a guard, not a decision dependency.
const MARKERS = [
  { type: 'THEN', re: /^then,?\s*/i },
  { type: 'IF_YOU_DO', re: /^if you do,\s*/i },
  { type: 'IF_YOU_DID', re: /^if you did,\s*/i },
  { type: 'IF_YOU_DONT', re: /^if you don'?t,\s*/i },
  { type: 'IF_YOU_DIDNT', re: /^if you didn'?t,\s*/i },
  { type: 'OTHERWISE', re: /^otherwise,?\s*/i },
  { type: 'INSTEAD', re: /^instead,?\s*/i },
];

const DEPENDENCIES = {
  THEN: 'THEN',
  IF_YOU_DO: 'CHOICE_MADE',
  IF_YOU_DID: 'CHOICE_MADE',
  IF_YOU_DONT: 'CHOICE_NOT_MADE',
  IF_YOU_DIDNT: 'CHOICE_NOT_MADE',
  OTHERWISE: 'PREVIOUS_NOT_DONE',
  INSTEAD: 'REPLACEMENT',
};

function takeMarker(text) {
  for (const m of MARKERS) {
    const match = text.match(m.re);
    if (match) return { type: m.type, raw: match[0].trim(), rest: text.slice(match[0].length) };
  }
  return null;
}

function takeGuard(text) {
  const match = text.match(/^if\s+([^,]+),\s*/i);
  if (!match) return null;
  return { guard: match[1].trim(), rest: text.slice(match[0].length) };
}

// Some abilities have a title before the trigger:
// "Landfall — Whenever a land you control enters, ..."
// "Corrupted — When this creature enters, ..."
function takeNamedAbility(text) {
  const match = text.match(/^([A-Z][A-Za-z' -]{1,30})\s+—\s*/);
  if (!match) return null;
  return { abilityWord: match[1].trim(), rest: text.slice(match[0].length) };
}

function takeTrigger(text) {
  const match = text.match(/^(when|whenever|at)\s+([^,]+),\s*/i);
  if (!match) return null;
  return { trigger: match[0].replace(/,\s*$/, '').trim(), rest: text.slice(match[0].length) };
}

function takeActivation(text) {
  const match = text.match(/^([^:]{1,120}?):\s*/);
  if (!match) return null;
  if (!/(\{|\bsacrifice\b|\bpay\b|\bdiscard\b|\btap\b|\buntap\b|\b[+-]?\d+)/i.test(match[1])) return null;
  return { activation: match[1].trim(), rest: text.slice(match[0].length) };
}

// Batch 5A: separate the FRAME from the ACTION. The frame is metadata;
// the effect's main type is still the action. Prefixes and suffixes because
// in English "for as long as ..." trails and "for each ...," leads.
const FRAMES = [
  { kind: 'FOR_EACH', re: /^for each\s+([^,]{1,100}?)\s*,\s*/i },
  { kind: 'FOR_AS_LONG_AS', re: /^for as long as\s+([^,]{1,120}?)\s*,\s*/i },
  { kind: 'AS_LONG_AS', re: /^as long as\s+([^,]{1,120}?)\s*,\s*/i },
  { kind: 'UNTIL', re: /^until\s+([^,]{1,120}?)\s*,\s*/i },
  { kind: 'IF', re: /^if\s+([^,]{1,120}?)\s*,\s*/i },
  { kind: 'AS_ENTERS', re: /^as\s+(?:this|that)\s+([^,]+?)\s+enters,?\s*/i },
  { kind: 'FOR_EACH', re: /,?\s+for each\s+(.+)$/i, suffix: true },
  { kind: 'FOR_AS_LONG_AS', re: /\s+for as long as\s+(.+)$/i, suffix: true },
  { kind: 'AS_LONG_AS', re: /\s+as long as\s+(.+)$/i, suffix: true },
  { kind: 'INSTEAD', re: /,\s*instead$/i, suffix: true },
];

function takeFrames(text) {
  const frames = [];
  let rest = text;
  for (let i = 0; i < 4; i++) {
    let applied = false;
    for (const frame of FRAMES) {
      const match = rest.match(frame.re);
      if (!match) continue;
      const nextText = frame.suffix
        ? rest.slice(0, match.index).trim()
        : rest.slice(match[0].length);
      if (!nextText) continue;
      frames.push({
        kind: frame.kind,
        raw: match[0].trim(),
        detail: match[1]?.trim() ?? null,
        position: frame.suffix ? 'suffix' : 'prefix',
      });
      rest = nextText;
      applied = true;
      break;
    }
    if (!applied) break;
  }
  return frames.length ? { frames, rest } : null;
}

function matchPatterns(text) {
  return PATTERNS.map((pattern) => {
    const match = pattern.re.exec(text);
    if (!match) return null;
    return {
      name: pattern.name,
      type: pattern.type ?? pattern.name,
      raw: match[0],
      params: pattern.params ? pattern.params(match) : {},
      primary: pattern.primary !== false,
    };
  }).filter(Boolean);
}

function buildDependency(markerType, previousEffects) {
  if (!markerType) return null;
  const previous = previousEffects.length ? previousEffects[previousEffects.length - 1].id : null;
  const condition = DEPENDENCIES[markerType] ?? markerType;
  if (!previous) {
    return {
      id: null,
      condition: condition,
      note: 'Leading marker found but there is no previous effect in this card.',
    };
  }
  return { id: previous, condition: condition };
}

/** Parse an already separated segment and return a graph node. */
export function parseSegment(segment, previousEffects) {
  // The final period is a separator, not part of the effect. Remove it
  // BEFORE matching, so $-anchored regexes still work.
  let text = segment.clean.replace(/\.$/, '');

  // A segment made only of reminder text is not an effect.
  if (!text.trim()) {
    return {
      id: previousEffects.length + 1,
      raw: segment.raw,
      separator: segment.separator,
      actionText: '',
      type: 'REMINDER',
      params: {},
      tokens: [],
      frames: [],
      optional: false,
      guard: null,
      abilityWord: null,
      trigger: null,
      activation: null,
      dependsOn: null,
      notes: ['Reminder text only. Not an effect; excluded from coverage.'],
    };
  }

  const marker = takeMarker(text);
  if (marker) text = marker.rest;
  const guard = takeGuard(text);
  if (guard) text = guard.rest;
  const namedAbility = takeNamedAbility(text);
  // "Choose one —" has no action after the dash: we keep it.
  if (namedAbility && namedAbility.rest.trim()) text = namedAbility.rest;
  const trigger = takeTrigger(text);
  if (trigger) text = trigger.rest;
  const activation = takeActivation(text);
  if (activation) text = activation.rest;

  // Try the text as-is first: this keeps the main type of already recognized
  // effects stable. Only when there is no action do we strip the frame and
  // try again on the remaining text.
  let tokens = matchPatterns(text);
  let primary = tokens.find((token) => token.primary) ?? null;
  let frames = [];
  if (!primary) {
    const withFrames = takeFrames(text);
    if (withFrames) {
      const frameTokens = matchPatterns(withFrames.rest);
      const framePrimary = frameTokens.find((token) => token.primary) ?? null;
      if (framePrimary) {
        frames = withFrames.frames;
        tokens = [...tokens, ...frameTokens.filter(
          (token) => !tokens.some((otherToken) => otherToken.name === token.name)
        )];
        primary = framePrimary;
      }
    }
  }
  const notes = [];

  if (marker?.type === 'THEN') {
    notes.push(
      'THEN: the previous effect must have resolved; an empty-library draw still counts as resolved.'
    );
  }
  if (marker && !DEPENDENCIES[marker.type]) {
    notes.push(`Unhandled leading marker: ${marker.type}`);
  }
  if (!primary) {
    notes.push('No vocabulary pattern matched this effect.');
  }
  if (guard) {
    notes.push('State guard detected. It is not a dependency on the previous effect.');
  }

  return {
    id: previousEffects.length + 1,
    raw: segment.raw,
    separator: segment.separator,
    actionText: text.trim().replace(/\.$/, ''),
    type: primary?.type ?? 'UNKNOWN',
    params: primary?.params ?? {},
    tokens: tokens.map(({ name, type, raw, params }) => ({ name, type, raw, params })),
    frames,
    optional: /\byou may\b|\bmay\b/i.test(text),
    guard: guard?.guard ?? null,
    abilityWord: namedAbility && namedAbility.rest.trim() ? namedAbility.abilityWord : null,
    trigger: trigger?.trigger ?? null,
    activation: activation?.activation ?? null,
    dependsOn: buildDependency(marker?.type, previousEffects),
    notes: notes,
  };
}

/** Analyze a complete card and return its effect graph. */
export function analyzeCard(oracleText, cardName = '') {
  const segments = segmentEffects(oracleText);
  const allNodes = [];
  for (const segment of segments) {
    allNodes.push(parseSegment(segment, allNodes));
  }
  const effects = allNodes.filter((e) => e.type !== 'REMINDER');
  const recognized = effects.filter((e) => e.type !== 'UNKNOWN').length;
  return {
    card: cardName,
    totalEffects: effects.length,
    ignoredSegments: allNodes.length - effects.length,
    recognized: recognized,
    coverage: effects.length ? Number(((recognized / effects.length) * 100).toFixed(1)) : 0,
    effects: effects,
  };
}
