// Deck lists for the game loop: sample decks built only from cards measured to
// resolve correctly in this engine, and a parser for pasted lists in the usual
// export format ("4 Lightning Bolt", one card per line).
import { cardSupport } from './engine.js';
import { decksFor } from './cards.js';

const BASIC_LANDS = new Set(['Plains', 'Island', 'Swamp', 'Mountain', 'Forest', 'Wastes']);

/**
 * Every non-land card here was cast in the engine against a Grizzly Bears and
 * its effect checked (damage, life loss, pump, destroy, draw) before being
 * listed. Creatures use only modelled keywords (flying, haste, vigilance,
 * deathtouch, defender) or no text.
 *
 * The two Commander decks are singleton, so their 63-64 other cards were
 * selected from the catalog by strict filters (creatures whose text is only
 * modelled keywords; instants and sorceries whose whole text is "deals N damage
 * to any target / target creature / target player or planeswalker" or "Target
 * creature gets +N/+N until end of turn"), then every one was cast in the
 * engine and its result checked the same way.
 */
export const SAMPLE_DECKS = [
  {
    id: 'test',
    name: 'Test deck (20 cards)',
    description: 'The fixed development deck: one of each test card, in order.',
    list: null,
  },
  {
    id: 'red-burn',
    name: 'Mono-Red Burn',
    description: 'Hasty goblins and direct damage to any target.',
    list: `22 Mountain
4 Raging Goblin
4 Goblin Piker
4 Gray Ogre
4 Talruum Minotaur
2 Volcanic Dragon
4 Lightning Bolt
4 Shock
4 Searing Spear
4 Lava Spike
4 Lava Axe`,
  },
  {
    id: 'green-stompy',
    name: 'Green Stompy',
    description: 'Elves for mana, big creatures and pump spells.',
    list: `22 Forest
4 Llanowar Elves
4 Grizzly Bears
4 Centaur Courser
4 Trained Armodon
4 Spined Wurm
4 Panther Warriors
2 Craw Wurm
4 Giant Growth
4 Titanic Growth
4 Hornet Sting`,
  },
  {
    id: 'ub-fliers',
    name: 'Blue-Black Fliers',
    description: 'Flying creatures, removal and card draw.',
    list: `11 Island
11 Swamp
4 Typhoid Rats
4 Bog Imp
4 Coral Merfolk
4 Wind Drake
3 Air Elemental
4 Fugitive Wizard
4 Doom Blade
4 Murder
4 Divination
3 Inspiration`,
  },
  {
    id: 'rg-test',
    name: 'Red-Green Test (60)',
    description: 'The test cards as a 60-card deck, Sol Ring and Ancient Tomb included.',
    list: `11 Forest
11 Mountain
1 Ancient Tomb
1 Sol Ring
4 Llanowar Elves
4 Grizzly Bears
4 Raging Goblin
4 Gray Ogre
4 Centaur Courser
4 Lightning Bolt
4 Scorching Spear
4 Giant Growth
4 Shock`,
  },
  {
    id: 'cmdr-rorix',
    name: 'Commander: Rorix Bladewing',
    format: 'commander',
    description: 'Mono-red, 100 cards. Rorix Bladewing (6/5 flying, haste) leads hasty creatures and burn.',
    list: `Commander
1 Rorix Bladewing

Deck
36 Mountain
1 Defense Force Aggressor
1 Mountain Bandit
1 Capital Guard
1 Deranged Whelp
1 Goblin Assailant
1 Goblin Striker
1 Leopard-Spotted Jiao
1 Satyr Rambler
1 Balduvian Barbarians
1 Brazen Scourge
1 Fire Nation Soldier
1 Goblin Chariot
1 Goblin Sky Raider
1 Hulking Bugbear
1 Nimble Birdsticker
1 Pyromantic Pilgrim
1 Regathan Firecat
1 Viashino Spearhunter
1 Anaba Bodyguard
1 Canyon Minotaur
1 Desert Drake
1 Havoc Devils
1 Hostile Minotaur
1 Incurable Ogre
1 Lightning Elemental
1 Lowland Giant
1 Needlepeak Spider
1 Orazca Raptor
1 Russet Wolves
1 Summit Prowler
1 Tor Giant
1 Vulshok Berserker
1 Bonebreaker Giant
1 Fire Elemental
1 Gerrard's Irregulars
1 Ogre Berserker
1 Rearing Embermare
1 Sabertooth Wyvern
1 Thundering Giant
1 Axegrinder Giant
1 Tenement Crasher
1 Brute Force
1 Flame Slash
1 Infuriate
1 Lightning Bolt
1 Scorching Spear
1 Shock
1 Antagonize
1 Breath of Fire
1 Fire Ambush
1 Lightning Strike
1 Scorching Shot
1 Volcanic Hammer
1 Bathe in Dragonfire
1 Direct Hit
1 Open Fire
1 Concentrated Fire
1 Electrify
1 Flame Lash
1 Lightning Blast
1 Command the Storm
1 Lava Axe
1 Unfriendly Fire`,
  },
  {
    id: 'cmdr-partners',
    name: 'Commander: Rograkh + Halana (Partner)',
    format: 'commander',
    description: 'Red-green, 100 cards, two partner commanders. Halana\'s enter trigger is not modelled.',
    list: `Commander
1 Rograkh, Son of Rohgahh
1 Halana, Kessig Ranger

Deck
17 Mountain
17 Forest
1 Ankle Biter
1 Mons's Goblin Raiders
1 Tajuru Blightblade
1 Balduvian Bears
1 Deadly Recluse
1 Falkenrath Reaver
1 Goblin Bully
1 Grizzly Bears
1 Pygmy Razorback
1 Swab Goblin
1 Warship Flight Crew
1 Breakneck Berserker
1 Fire Nation Soldier
1 Goblin Hero
1 Gray Ogre
1 Land Leeches
1 Nimble Birdsticker
1 Regathan Firecat
1 Tajuru Snarecaster
1 Woodland Patrol
1 Broodhunter Wurm
1 Dragon Moose
1 Grazing Whiptail
1 Hulking Devil
1 Lightning Hounds
1 Needlepeak Spider
1 Ordinary Bear
1 Russet Wolves
1 Tangle Mantis
1 Vulshok Berserker
1 Bitterbow Sharpshooters
1 Earth Elemental
1 Garruk's Gorehorn
1 Ironroot Treefolk
1 Nema Siltlurker
1 Quaketusk Boar
1 Rotted Hystrix
1 Stampeding Rhino
1 Vigilant Baloth
1 Brambleweft Behemoth
1 Flameborn Viron
1 Ripscale Predator
1 Volcanic Dragon
1 Enormous Baloth
1 Brute Force
1 Giant Growth
1 Hornet Sting
1 Lightning Bolt
1 Scorching Spear
1 Zuko's Offense
1 Breath of Fire
1 Feral Roar
1 Lightning Strike
1 Ragefire
1 Searing Spear
1 Volcanic Hammer
1 Bathe in Dragonfire
1 Direct Hit
1 Bee Sting
1 Electrify
1 Flame Lash
1 Unyaro Bee Sting
1 Command the Storm
1 Sarkhan's Catharsis`,
  },
  {
    id: 'cmdr-blyte',
    name: 'Commander: Auntie Blyte (your list)',
    format: 'commander',
    // A player's own list, kept as given: not every card is modelled; the deck
    // check in the new-game dialog lists which ones and why.
    reference: true,
    description: 'Mono-red Auntie Blyte, 100 cards, as pasted. Some cards are not modelled yet; the check below lists them.',
    list: `Commander
1 Auntie Blyte, Bad Influence

1 Ancient Tomb
1 Barbarian Ring
1 City of Brass
1 Fogwell's Gym
1 Forgotten Cave
1 Ghost Quarter
1 Grand Coliseum
25 Mountain
1 Rogue's Passage
1 Spinerock Knoll
1 Tarnished Citadel
1 War Room
1 Witch's Clinic
1 Basilisk Collar
1 Faithless Looting
1 Mana Vault
1 Primordial Ooze
1 Shadowspear
1 Shattering Spree
1 Spectrum Sentinel
1 Abrade
1 Brotherhood Regalia
1 Daredevil's Billy Club
1 Demand Answers
1 Enchanter's Bane
1 Humble Defector
1 Liquimetal Torque
1 Pumpkin Bombs
1 Return the Favor
1 Ruby Medallion
1 Spectacular Showdown
1 Stick, Fearless Mentor
1 T-45 Power Armor
1 Thrill of Possibility
1 Tibalt's Trickery
1 Untimely Malfunction
1 Voltaic Visionary // Volt-Charged Berserker
1 Way of the Pyromancer
1 Audacious Reshapers
1 Chaos Warp
1 Count on Luck
1 Deflecting Swat
1 Descent into Avernus
1 Jeska's Will
1 Laughing Mad
1 Loxodon Warhammer
1 Pristine Talisman
1 Scytheclaw Raptor
1 Spicy Oatmeal Pizza
1 The Rollercrusher Ride
1 Valakut Awakening // Valakut Stoneforge
1 Wheel of Misfortune
1 Aftershock
1 Big Score
1 Cursed Recording
1 Goldnight Castigator
1 Madcap Experiment
1 Manabarbs
1 Pyrohemia
1 Unexpected Windfall
1 Visions of Phyrexia
1 Volcano Hellion
1 Alhammarret's Archive
1 Angelheart Vial
1 Dissection Tools
1 Fortune Thief
1 Heartless Hidetsugu
1 Kaboom!
1 Virtue of Courage // Embereth Blaze
1 Incite Rebellion
1 Improvisation Capstone
1 Call Forth the Tempest
1 City on Fire
1 Blasphemous Act
1 Greater Gargadon`,
  },
];

const MAX_LINES = 400;

/** Lowercase name index; double-faced cards also answer to their front face. */
const indexes = new WeakMap();
function nameIndex(catalog) {
  if (indexes.has(catalog)) return indexes.get(catalog);
  const index = new Map();
  for (const name of catalog.keys()) {
    index.set(name.toLowerCase(), name);
    const front = name.split(' // ')[0];
    if (front !== name && !index.has(front.toLowerCase())) index.set(front.toLowerCase(), name);
  }
  indexes.set(catalog, index);
  return index;
}

/**
 * Parses "4 Lightning Bolt", "4x Lightning Bolt", "Lightning Bolt" and the
 * Arena/MTGO forms with a set and collector number ("4 Lightning Bolt (M10) 146").
 * A "Commander" header marks the lines below it, up to the next header or
 * blank line, as commanders; so does a "*CMDR*" or "[Commander]" marker on a
 * line. Other headers ("Deck") are skipped; "Sideboard" or "Maybeboard" ends
 * the main deck.
 */
export function parseDeckList(text) {
  const lines = String(text ?? '').split(/\r?\n/).slice(0, MAX_LINES);
  const entries = [];
  const errors = [];
  let inCommander = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\s+\/\/.*$/, '').trim();
    if (!line) {
      inCommander = false;
      continue;
    }
    if (line.startsWith('//') || line.startsWith('#')) continue;
    if (/^(?:sideboard|maybeboard|considering)\b/i.test(line)) break;
    if (/^commanders?:?$/i.test(line)) {
      inCommander = true;
      continue;
    }
    if (/^(?:deck|main ?deck|mainboard|companion|about|name\b.*):?$/i.test(line)) {
      inCommander = false;
      continue;
    }
    const marked = /\*CMDR\*|\[commander[^\]]*\]/i.test(line);
    const clean = line.replace(/\*CMDR\*|\[[^\]]*\]/gi, '').trim();
    const match = /^(?:(\d+)\s*x?\s+)?(.+?)(?:\s+\([A-Za-z0-9]{2,6}\)(?:\s+\S+)?)?(?:\s+\*[A-Z]+\*)*$/.exec(clean);
    const count = match?.[1] ? Number(match[1]) : 1;
    const name = match?.[2]?.trim();
    if (!name || !Number.isInteger(count) || count < 1 || count > 250) {
      errors.push(`Line ${index + 1}: can't read "${raw.trim()}"`);
      continue;
    }
    entries.push({ name, count, ...(inCommander || marked ? { commander: true } : {}) });
  }
  return { entries, errors };
}

// ---------------------------------------------------------------- commanders

const rulesText = (card) => String(card.oracle_text || card.faces_text || '');
const lineList = (card) => rulesText(card).split('\n').map((line) => line.replace(/\s*\([^)]*\)/g, '').trim());

/**
 * 903.3: a commander is "a legendary card ... either (a) a creature card, (b) a
 * Vehicle card, or (c) a Spacecraft card with one or more power/toughness
 * boxes"; 903.3a: or a card whose text says it can be your commander.
 * 702.124k: a legendary Background enchantment only next to "Choose a Background".
 */
function commanderEligibility(card) {
  const type = card.type_line ?? '';
  if (/can be your commander/i.test(rulesText(card))) return 'commander';
  if (!/\bLegendary\b/.test(type)) return null;
  if (/\bCreature\b/.test(type) || /\bVehicle\b/.test(type)) return 'commander';
  if (/\bSpacecraft\b/.test(type) && card.power != null) return 'commander';
  if (/\bEnchantment\b/.test(type) && /\bBackground\b/.test(type)) return 'background';
  return null;
}

/** The partner abilities of 702.124a found on a card, by kind. */
function partnerAbilities(card) {
  const found = [];
  for (const line of lineList(card)) {
    if (/^partner$/i.test(line)) found.push({ kind: 'partner' });
    const text = /^partner\s*(?:—|--|-)\s*(.+)$/i.exec(line);
    if (text) found.push({ kind: 'partner-text', text: text[1].trim().toLowerCase() });
    if (/^friends forever$/i.test(line)) found.push({ kind: 'partner-text', text: 'friends forever' });
    const withName = /^partner with (.+)$/i.exec(line);
    if (withName) found.push({ kind: 'partner-with', name: withName[1].trim().toLowerCase() });
    if (/^choose a background$/i.test(line)) found.push({ kind: 'background' });
    if (/^doctor's companion$/i.test(line)) found.push({ kind: 'doctors-companion' });
  }
  return found;
}

const isTimeLordDoctor = (card) => (
  /\bLegendary\b.*\bCreature\b/.test(card.type_line ?? '')
  && /—\s*Time Lord Doctor\s*$/.test(card.type_line ?? '')
);

/** 702.124h–m: can these two cards be designated together? Returns null or a reason. */
function partnerProblem(first, second) {
  const a = partnerAbilities(first);
  const b = partnerAbilities(second);
  const pairs = [[first, a, second, b], [second, b, first, a]];
  for (const [one, mine, other, theirs] of pairs) {
    if (mine.some((p) => p.kind === 'partner') && theirs.some((p) => p.kind === 'partner')) return null;
    for (const p of mine.filter((entry) => entry.kind === 'partner-text')) {
      if (theirs.some((q) => q.kind === 'partner-text' && q.text === p.text)) return null;
    }
    const named = mine.find((p) => p.kind === 'partner-with' && p.name === other.name.toLowerCase());
    if (named && theirs.some((q) => q.kind === 'partner-with' && q.name === one.name.toLowerCase())) return null;
    if (mine.some((p) => p.kind === 'background') && commanderEligibility(other) === 'background') return null;
    if (mine.some((p) => p.kind === 'doctors-companion') && isTimeLordDoctor(other)) return null;
  }
  return `${first.name} and ${second.name} don't share a partner ability (702.124)`;
}

/**
 * Checks the designated commanders of a Commander deck. Returns errors (the
 * game can't be set up this way) and the combined color identity (702.124c).
 */
function checkCommanders(commanders) {
  const errors = [];
  if (commanders.length > 2) errors.push(`At most two commanders (702.124a); this list names ${commanders.length}`);
  for (const card of commanders) {
    const kind = commanderEligibility(card);
    if (!kind) errors.push(`${card.name} can't be a commander: it must be a legendary creature (903.3)`);
    if (kind === 'background' && !commanders.some((other) => other !== card
      && partnerAbilities(other).some((p) => p.kind === 'background'))) {
      errors.push(`${card.name} is a Background: it needs a commander with "Choose a Background" (702.124k)`);
    }
  }
  if (commanders.length === 2 && !errors.length) {
    const problem = partnerProblem(commanders[0], commanders[1]);
    if (problem) errors.push(problem);
  }
  const identity = [...new Set(commanders.flatMap((card) => card.color_identity ?? []))];
  return { errors, identity };
}

/**
 * Resolves names against the catalog and reports how the engine plays each
 * card. `format` is 'constructed' (100.2a: at least 60 cards, at most four of a
 * non-basic name) or 'commander' (903.5a: exactly 100; 903.5b: one of each
 * non-basic name). Size and copy limits are warnings, not errors.
 */
export function checkDeck(text, catalog, { format = 'constructed' } = {}) {
  const parsed = parseDeckList(text);
  const index = nameIndex(catalog);
  const merged = new Map();
  const errors = [...parsed.errors];
  const warnings = [];
  const commanderNames = new Set();
  for (const entry of parsed.entries) {
    const name = index.get(entry.name.toLowerCase());
    if (!name) {
      errors.push(`Unknown card: ${entry.name}`);
      continue;
    }
    merged.set(name, (merged.get(name) ?? 0) + entry.count);
    if (entry.commander) commanderNames.add(name);
  }
  if (commanderNames.size && format !== 'commander') {
    warnings.push('Commanders only count in a Commander game (starting life 40); they are played as normal cards here');
    commanderNames.clear();
  }
  const entries = [...merged].map(([name, count]) => ({
    name, count, ...(commanderNames.has(name) ? { commander: true } : {}),
  }));
  for (const entry of entries.filter((item) => item.commander && item.count > 1)) {
    errors.push(`A commander is a single card; ${entry.name} is listed ${entry.count} times`);
  }
  let identity = null;
  if (format === 'commander') {
    const commanders = entries.filter((entry) => entry.commander).map((entry) => catalog.get(entry.name));
    if (!commanders.length) {
      warnings.push('No commander designated: put it under a "Commander" line. The game has no command zone without one');
    } else {
      const check = checkCommanders(commanders);
      errors.push(...check.errors);
      identity = check.identity;
      // 903.5c: "every color in its color identity is also found in the color
      // identity of the deck's commander."
      const outside = entries.filter((entry) => !entry.commander && (catalog.get(entry.name).color_identity ?? [])
        .some((color) => !identity.includes(color)));
      for (const entry of outside) {
        warnings.push(`${entry.name} is outside the commander's color identity {${identity.join('}{') || 'C'}} (903.5c)`);
      }
    }
  }
  const size = entries.reduce((sum, entry) => sum + entry.count, 0);
  const unsupported = [];
  const notes = [];
  for (const entry of entries) {
    const support = cardSupport(catalog.get(entry.name));
    if (!support.playable) unsupported.push({ name: entry.name, count: entry.count, reason: support.reason });
    for (const note of support.notes ?? []) notes.push({ name: entry.name, note });
  }
  const limit = format === 'commander' ? 1 : 4;
  // The deck's size leads the warnings, and the page shows it unfolded: a short
  // deck runs out of cards to draw, which no other warning does.
  const left = (count) => (count > 7 ? `: after the opening hand, ${count - 7} card${count - 7 === 1 ? '' : 's'} left to draw` : '');
  let sizeWarning = null;
  if (format === 'commander' && size !== 100) sizeWarning = `Commander decks have exactly 100 cards, commanders included (903.5a); this one has ${size}${size < 100 ? left(size) : ''}`;
  if (format !== 'commander' && size < 60) sizeWarning = `Constructed decks have at least 60 cards (100.2a); this one has ${size}${left(size)}`;
  if (sizeWarning && size >= 8) warnings.unshift(sizeWarning);
  for (const entry of entries) {
    if (entry.count > limit && !BASIC_LANDS.has(entry.name)) {
      warnings.push(`${entry.count} copies of ${entry.name} (limit ${limit})`);
    }
  }
  if (size && size < 8) errors.push('A deck needs at least 8 cards to draw an opening hand and a card');
  if (!size && !errors.length) errors.push('The list is empty');
  return {
    entries, size, errors, warnings, unsupported, notes,
    sizeWarning: sizeWarning && size >= 8 ? sizeWarning : null,
    commanders: entries.filter((entry) => entry.commander).map((entry) => entry.name),
    // The list marks a commander (a "Commander" line or *CMDR*), whatever the format checked.
    listsCommander: parsed.entries.some((entry) => entry.commander),
    identity,
  };
}

export function sampleDeck(id) {
  return SAMPLE_DECKS.find((deck) => deck.id === id) ?? null;
}

/** Entries for one seat from { sample } or { text }; throws with the problems found. */
export function deckFromChoice(choice, catalog, options) {
  if (!choice || choice.sample === 'test') return decksFor(['you']).you;
  const text = choice.sample ? sampleDeck(choice.sample)?.list : choice.text;
  if (text == null) throw new Error(`Unknown sample deck: ${choice.sample}`);
  const report = checkDeck(text, catalog, options);
  if (report.errors.length) throw new Error(report.errors.slice(0, 8).join('; '));
  return report.entries;
}

export function sampleSummaries(catalog) {
  return SAMPLE_DECKS.map((deck) => {
    const report = deck.list ? checkDeck(deck.list, catalog, { format: deck.format ?? 'constructed' }) : null;
    return {
      id: deck.id,
      name: deck.name,
      format: deck.format ?? 'constructed',
      commanders: report?.commanders ?? [],
      description: deck.description,
      size: report ? report.size : decksFor(['you']).you.length,
      unsupported: report ? report.unsupported.length : 0,
      list: deck.list,
    };
  });
}
