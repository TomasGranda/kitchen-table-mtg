// Measure how many Commander cards can be handled with deterministic
// templates, without AI. Reads the file downloaded by fetch-scryfall.js.
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const input = path.join(root, 'data', 'oracle-cards.jsonl.gz');
const outputDir = path.join(root, 'data');

const KEYWORDS = [
  'flying', 'first strike', 'double strike', 'deathtouch', 'defender', 'haste',
  'hexproof', 'indestructible', 'lifelink', 'menace', 'reach', 'shadow',
  'skulk', 'trample', 'vigilance', 'ward', 'flash', 'protection', 'hubris',
];

// Remove parenthesized reminder text. It is an explanation, not a rule.
function stripReminder(text) {
  let result = text;
  let previous;
  do {
    previous = result;
    result = result.replace(/\([^()]*\)/g, '');
  } while (result !== previous);
  return result;
}

// Canonical form: lowercase, proper names and numbers replaced by markers.
// Cards with the same rule but different names/numbers land in one template.
function normalize(text, name) {
  let t = stripReminder(text).toLowerCase();
  const nameLower = name.toLowerCase().split(' // ')[0];
  if (nameLower.length > 3) {
    t = t.split(nameLower).join('@card');
  }
  t = t.replace(/\{[^{}]*\}/g, '@mana');
  t = t.replace(/\b\d+\b/g, '@n');
  t = t.replace(/[^\p{L}\p{N}@\s]/gu, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

// Sorted word signature: detects templates even when the order shifts a bit.
function signature(normalizedText) {
  return normalizedText.split(' ').sort().join(' ');
}

try {
  await stat(input);
} catch {
  console.error('Data file not found. Run first: npm run fetch');
  process.exit(1);
}
await mkdir(outputDir, { recursive: true });

let total = 0;
let commanderLegal = 0;
let empty = 0;
let keywordOnly = 0;
const signatures = new Map();

const rl = createInterface({
  input: createReadStream(input).pipe(createGunzip()),
  crlfDelay: Infinity,
});

for await (const line of rl) {
  total++;
  if (!line) continue;
  let card;
  try {
    card = JSON.parse(line);
  } catch {
    continue;
  }
  if (card.lang !== 'en') continue;
  if (card.legalities?.commander !== 'legal') continue;
  commanderLegal++;

  const text = card.oracle_text || '';
  const withoutReminder = stripReminder(text).toLowerCase().trim();

  if (!withoutReminder) {
    empty++;
    continue;
  }

  // Is it only a group of keywords, with no other rule?
  let remaining = withoutReminder;
  let found = 0;
  for (const keyword of KEYWORDS) {
    const regex = new RegExp(`\\b${keyword}\\b`, 'g');
    if (regex.test(remaining)) {
      found++;
      remaining = remaining.replace(regex, ' ');
    }
  }
  remaining = remaining.replace(/[,.;:\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!remaining && found > 0) {
    keywordOnly++;
    continue;
  }

  const norm = normalize(text, card.name || '');
  const key = signature(norm);
  if (!signatures.has(key)) {
    signatures.set(key, { canonical: norm, count: 0, examples: [] });
  }
  const group = signatures.get(key);
  group.count++;
  if (group.examples.length < 5) group.examples.push(card.name);
}

const groups = [...signatures.values()].sort((a, b) => b.count - a.count);
const reused = groups.filter((g) => g.count >= 2).reduce((s, g) => s + g.count, 0);
const unique = groups.filter((g) => g.count === 1).reduce((s, g) => s + g.count, 0);
const covered = empty + keywordOnly + reused;
const pct = (n) => commanderLegal ? ((n / commanderLegal) * 100).toFixed(1) + '%' : '0%';

const summary = {
  date: new Date().toISOString(),
  rowsInFile: total,
  commanderLegalCards: commanderLegal,
  cardsWithoutRulesText: { count: empty, percentage: pct(empty) },
  keywordOnlyCards: { count: keywordOnly, percentage: pct(keywordOnly) },
  reusedTemplates: {
    groupCount: groups.filter((g) => g.count >= 2).length,
    cardCount: reused,
    percentage: pct(reused),
  },
  cardsWithUniqueText: { count: unique, percentage: pct(unique) },
  totalDeterministicCoverage: { count: covered, percentage: pct(covered) },
  top20Templates: groups.slice(0, 20),
};

const jsonPath = path.join(outputDir, 'report.json');
await writeFile(jsonPath, JSON.stringify(summary, null, 2), 'utf8');

const lines = [
  '# Deterministic template analysis for Commander',
  '',
  `Date: ${summary.date}`,
  '',
  `- Commander-legal cards: **${commanderLegal}**`,
  `- Without rules text: **${empty}** (${pct(empty)})`,
  `- Keyword-only: **${keywordOnly}** (${pct(keywordOnly)})`,
  `- Resolved by reused templates: **${reused}** (${pct(reused)})`,
  `- Unique text (needs manual work): **${unique}** (${pct(unique)})`,
  `- **Total deterministic coverage: ${covered} (${pct(covered)})**`,
  '',
  '## Most common templates',
  '',
];
for (const g of groups.slice(0, 20)) {
  lines.push(`- **${g.count} cards**: \`${g.canonical.slice(0, 180)}\``);
  lines.push(`  Examples: ${g.examples.join(', ')}`);
}
lines.push('', `Full data in \`${jsonPath}\`.`, '');
const mdPath = path.join(outputDir, 'report.md');
await writeFile(mdPath, lines.join('\n'), 'utf8');

console.log(lines.join('\n'));
