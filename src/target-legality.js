// Targeting legality derived from measured keyword wordings.
//
// Object keywords are parsed from plain lines: `hexproof`, `shroud`,
// `hexproof from ...` and `protection from ...`. Player keywords come only from
// the measured exact lines `you have hexproof` and `you have shroud`; other
// granted or conditional wordings stay unsupported.

const COLOR_QUALITIES = {
  white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G',
};

const TYPE_QUALITIES = {
  artifacts: 'artifact', artifact: 'artifact',
  creatures: 'creature', creature: 'creature',
  enchantments: 'enchantment', enchantment: 'enchantment',
  instants: 'instant', instant: 'instant',
  sorceries: 'sorcery', sorcery: 'sorcery',
  lands: 'land', land: 'land',
  planeswalkers: 'planeswalker', planeswalker: 'planeswalker',
  battles: 'battle', battle: 'battle',
  permanents: 'permanent', permanent: 'permanent',
};

const PERMANENT_TYPES = [
  'creature', 'land', 'artifact', 'enchantment', 'planeswalker', 'battle',
];

// Subtype wordings measured in the corpus. A quality not in this set cannot be
// evaluated from the modeled source characteristics, so it stays conservative.
const SUBTYPE_QUALITIES = new Set([
  'robots', 'vampires', 'werewolves', 'goblins', 'dragons', 'wizards',
  'elk', 'zombies', 'clerics', 'kavu', 'spirits', 'elves', 'humans',
  'beasts', 'assassins',
]);

const SUBTYPE_SINGULARS = {
  werewolves: 'werewolf',
  elves: 'elf',
  zombies: 'zombie',
};

const NON_QUALITY_WORDS = new Set([
  'flying', 'first strike', 'double strike', 'deathtouch', 'defender',
  'haste', 'indestructible', 'lifelink', 'menace', 'reach', 'trample',
  'vigilance', 'banding', 'hexproof', 'shroud', 'protection',
]);

const GRANT_WORDING = /\b(?:gains?|gets|has|have|loses?|gives?)\b/i;
const FROM_PHRASE = /^(?:(?:protection|hexproof) from)\s+/i;

const PLAYER_HEXPROOF = 'you have hexproof';
const PLAYER_SHROUD = 'you have shroud';

// Measured from the English corpus: 14 cards grant these keywords to a player.
// Names are kept here so the read-only viewer can validate player targets
// without adding oracle text or new fields to its /api/card payload.
const PLAYER_KEYWORD_CARDS = new Map([
  ['Aegis of the Gods', PLAYER_HEXPROOF],
  ['Crystal Barricade', PLAYER_HEXPROOF],
  ['Form of the Squirrel', PLAYER_SHROUD],
  ['Imperial Mask', PLAYER_HEXPROOF],
  ['Ivory Mask', PLAYER_SHROUD],
  ['Keen-Eared Sentry', PLAYER_HEXPROOF],
  ['Leyline of Sanctity', PLAYER_HEXPROOF],
  ['Metropolis Reformer', PLAYER_HEXPROOF],
  ['Orbs of Warding', PLAYER_HEXPROOF],
  ['Solitary Confinement', PLAYER_SHROUD],
  ['Spirit of the Hearth', PLAYER_HEXPROOF],
  ['Teyo, the Shieldmage', PLAYER_HEXPROOF],
  ['True Believer', PLAYER_SHROUD],
  ['Witchbane Orb', PLAYER_HEXPROOF],
]);

function withoutReminders(text) {
  return String(text ?? '').replace(/\([^)]*\)/g, ' ');
}

function normalizeLine(line) {
  return String(line ?? '').replace(/[.;]/g, '').trim().toLowerCase();
}

function singularize(word) {
  if (SUBTYPE_SINGULARS[word]) return SUBTYPE_SINGULARS[word];
  if (/ss$/.test(word)) return word;
  if (/ies$/.test(word)) return word.replace(/ies$/, 'y');
  return word.replace(/s$/, '');
}

function qualityParts(phrase) {
  const tail = String(phrase ?? '').replace(FROM_PHRASE, '');
  return tail
    .split(/,\s*|\s+and\s+|\s*;\s*/)
    .map((part) => part.replace(/^(?:and\s+)?from\s+/, '').trim().toLowerCase())
    .filter(Boolean)
    .filter((part) => !NON_QUALITY_WORDS.has(part));
}

function isPermanentSource(source) {
  return PERMANENT_TYPES.some((type) => source.types?.includes(type));
}

function qualityMatchesSource(quality, source) {
  if (quality === 'everything') return true;
  if (COLOR_QUALITIES[quality]) {
    return (source.colors ?? []).includes(COLOR_QUALITIES[quality]);
  }
  if (quality === 'multicolored') return (source.colors ?? []).length > 1;
  if (quality === 'monocolored') return (source.colors ?? []).length === 1;
  if (TYPE_QUALITIES[quality] === 'permanent') return isPermanentSource(source);
  if (TYPE_QUALITIES[quality]) return (source.types ?? []).includes(TYPE_QUALITIES[quality]);
  if (quality === 'non-spirit creatures') {
    return (source.types ?? []).includes('creature')
      && !(source.subtypes ?? []).includes('spirit');
  }
  if (quality === 'creatures with two or more creature types') {
    return (source.types ?? []).includes('creature') && (source.subtypes ?? []).length >= 2;
  }
  if (quality === 'permanents with corruption counters on them') {
    return isPermanentSource(source) && Number(source.counters?.corruption ?? 0) > 0;
  }
  if (SUBTYPE_QUALITIES.has(quality)) {
    return (source.subtypes ?? []).includes(singularize(quality));
  }
  // An unmeasured quality cannot be proven not to apply. Excluding the object
  // is conservative: it never offers an illegal target.
  return true;
}

/** True for the keyword phrases this module stores on objects. */
export function isTargetKeywordPhrase(phrase) {
  const value = String(phrase ?? '').trim().toLowerCase();
  return value === 'hexproof' || value === 'shroud'
    || /^(?:hexproof|protection) from\b/.test(value);
}

/** Plain keyword lines that affect targeting, read from Oracle text. */
export function targetKeywordsFrom(text) {
  const phrases = [];
  for (const raw of withoutReminders(text).split(/\r?\n/)) {
    const line = normalizeLine(raw);
    if (!line || GRANT_WORDING.test(line)) continue;
    for (const marker of ['protection from', 'hexproof from']) {
      const index = line.indexOf(marker);
      if (index >= 0) phrases.push(`${marker} ${line.slice(index + marker.length).trim()}`);
    }
    for (const part of line.split(/[,;]\s*/)) {
      const keyword = part.trim();
      if (keyword === 'hexproof' || keyword === 'shroud') phrases.push(keyword);
    }
  }
  return [...new Set(phrases)];
}

/** Source characteristics needed by the target legality filter. */
export function targetSource(object, controller = null) {
  if (!object) return null;
  return {
    controller: controller ?? object.controller ?? null,
    colors: [...(object.colors ?? [])],
    types: [...(object.types ?? [])],
    subtypes: [...(object.subtypes ?? [])],
    counters: { ...(object.counters ?? {}) },
  };
}

/** Source characteristics for a card that is not represented by a state object. */
export function targetSourceFromCard(card, controller = 'you') {
  if (!card) return null;
  const typeLine = String(card.type_line ?? '');
  const prefix = typeLine.split('—')[0].trim();
  const types = [
    ...PERMANENT_TYPES, 'instant', 'sorcery', 'equipment', 'aura',
  ].filter((type) => new RegExp(`\\b${type}s?\\b`, 'i').test(prefix));
  const subtypes = typeLine.includes('—')
    ? typeLine.split('—')[1].trim().toLowerCase().split(/\s+/).filter(Boolean)
    : [];
  return {
    controller,
    colors: Array.isArray(card.colors) ? [...card.colors] : [],
    types,
    subtypes,
    counters: {},
  };
}

/** Exact player-keyword lines measured in the English corpus. */
export function playerKeywordsFrom(text) {
  return withoutReminders(text)
    .split(/\r?\n/)
    .map(normalizeLine)
    .filter((line) => line === PLAYER_HEXPROOF || line === PLAYER_SHROUD);
}

/** Measured player keyword for a named permanent, without reading card text. */
export function playerKeywordsFromName(name) {
  const phrase = PLAYER_KEYWORD_CARDS.get(String(name ?? ''));
  return phrase ? [phrase] : [];
}

/** Player keywords currently granted by a player's measured battlefield cards. */
export function playerKeywordsInState(state, player) {
  const phrases = new Set();
  for (const object of state?.objects ?? []) {
    if (object.zone !== 'battlefield' || object.controller !== player) continue;
    for (const phrase of playerKeywordsFromName(object.name)) phrases.add(phrase);
    for (const raw of object.abilities ?? []) {
      const phrase = String(raw ?? '').trim().toLowerCase();
      if (phrase === PLAYER_HEXPROOF || phrase === PLAYER_SHROUD) phrases.add(phrase);
    }
  }
  return [...phrases];
}

/** Rule 702.11c and 702.18a targeting check for one player under a source. */
export function canTargetPlayer(player, source, keywords = []) {
  if (!player) return true;
  const phrases = new Set([
    ...keywords,
    ...(Array.isArray(source?.playerKeywords) ? source.playerKeywords : []),
  ]);
  if (phrases.has(PLAYER_SHROUD)) return false;
  if (!phrases.has(PLAYER_HEXPROOF)) return true;
  // A player may target themselves; opponents may not.
  const controller = source?.controller ?? null;
  return controller !== null && controller === player;
}

/** Rule 702.11/702.16 targeting check for one object under a known source. */
export function canTargetObject(object, source) {
  if (!object || !source) return true;
  for (const raw of object.abilities ?? []) {
    const phrase = String(raw ?? '').trim().toLowerCase();
    if (!isTargetKeywordPhrase(phrase)) continue;
    if (phrase === 'shroud') return false;
    if (phrase === 'hexproof') {
      const controller = source.controller ?? null;
      if (controller === null || controller !== object.controller) return false;
      continue;
    }
    const qualities = qualityParts(phrase);
    if (!qualities.length || qualities.some((quality) => qualityMatchesSource(quality, source))) {
      return false;
    }
  }
  return true;
}
