// Find repeated shapes among the effects the vocabulary does NOT recognize.
//
// Usage:
//   node scripts/find-patterns.js                          -> top 40 shapes
//   node scripts/find-patterns.js --prefix 4               -> group by first 4 words
//   node scripts/find-patterns.js --grep "exile"           -> filter effects by text
//   node scripts/find-patterns.js --shape "target creature" -> cards for one shape
//   node scripts/find-patterns.js --top 80 --min 10        -> more results, min 10 hits
//   node scripts/find-patterns.js --out data/patterns.json
//
// The suggested regex is a STARTING POINT. Always review it by hand.

import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCard } from '../src/vocabulary.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data', 'oracle-cards.jsonl.gz');

const argv = process.argv.slice(2);
const value = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const has = (flag) => argv.includes(flag);

const prefixMode = has('--prefix');
const prefixCount = prefixMode ? Number(value('--prefix', 4)) : null;
const topCount = Number(value('--top', 40));
const minCount = Number(value('--min', 2));
const textFilter = value('--grep', '').toLowerCase();
const shapeFilter = value('--shape', '').toLowerCase();
const outputFile = value('--out', null);

const NUMBER_WORDS = 'a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|x';

function normalize(raw, cardName) {
  let t = String(raw).toLowerCase();
  t = t.replace(/"[^"]*"/g, ' @q ');
  const name = String(cardName).toLowerCase().split(' // ')[0];
  if (name.length > 3) t = t.split(name).join(' @c ');
  t = t.replace(/\{[^{}]*\}/g, ' @m ');
  t = t.replace(new RegExp(`\\b(?:${NUMBER_WORDS}|\\d+)\\b`, 'g'), ' @n ');
  t = t.replace(/[^\p{L}\p{N}@\s]/gu, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

function suggestedRegex(shape) {
  const parts = shape.split(' ').filter(Boolean).map((token) => {
    if (token === '@n') return String.raw`(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten)`;
    if (token === '@m') return String.raw`\{[^{}]*\}`;
    if (token === '@c') return String.raw`[\w' ,-]+`;
    if (token === '@q') return String.raw`"[^"]*"`;
    return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return `/${parts.join(String.raw`\s+`)}/i`;
}

const groups = new Map();
let unknownEffects = 0;
let totalEffects = 0;

const rl = createInterface({
  input: createReadStream(file).pipe(createGunzip()),
  crlfDelay: Infinity,
});

for await (const line of rl) {
  if (!line) continue;
  const card = JSON.parse(line);
  if (card.lang !== 'en' || card.legalities?.commander !== 'legal') continue;
  const analysis = analyzeCard(card.oracle_text || '', card.name);
  totalEffects += analysis.totalEffects;

  for (const effect of analysis.effects) {
    if (effect.type !== 'UNKNOWN') continue;
    unknownEffects++;
    const raw = effect.raw;
    // actionText already has no reminder text: it is what the parser sees.
    // Reminder-only segments are filtered out in analyzeCard.
    const text = effect.actionText;
    if (textFilter && !text.toLowerCase().includes(textFilter)) continue;

    const shape = normalize(text, card.name);
    if (shapeFilter) {
      if (!shape.includes(shapeFilter)) continue;
      console.log(`${card.name.padEnd(36)} | ${raw}`);
      continue;
    }

    const key = prefixMode ? shape.split(' ').slice(0, prefixCount).join(' ') : shape;
    if (!groups.has(key)) {
      groups.set(key, { shape: key, count: 0, examples: [], tokenTypes: new Set() });
    }
    const g = groups.get(key);
    g.count++;
    if (g.examples.length < 4) {
      g.examples.push({ card: card.name, raw, text });
    }
    for (const token of effect.tokens) g.tokenTypes.add(token.name);
  }
}

if (shapeFilter) process.exit(0);

const sorted = [...groups.values()]
  .filter((g) => g.count >= minCount)
  .sort((a, b) => b.count - a.count);

console.log('\n=== PATTERNS AMONG UNRECOGNIZED EFFECTS ===');
console.log(`Total effects:              ${totalEffects}`);
console.log(`UNKNOWN effects:            ${unknownEffects}`);
console.log(`Groups with >= ${minCount} hits: ${sorted.length}`);
console.log(prefixMode ? `Grouped by first ${prefixCount} words.` : 'Grouped by complete normalized shape.');

for (const g of sorted.slice(0, topCount)) {
  console.log(`\n[${g.count}] ${g.shape}`);
  console.log(`  regex: ${suggestedRegex(g.shape)}`);
  if (g.tokenTypes.size) console.log(`  secondary tokens: ${[...g.tokenTypes].join(', ')}`);
  for (const e of g.examples) {
    console.log(`  - ${e.card}: "${e.text}"`);
  }
}

if (outputFile) {
  const payload = sorted.map((g) => ({
    count: g.count,
    shape: g.shape,
    suggestedRegex: suggestedRegex(g.shape),
    secondaryTokens: [...g.tokenTypes],
    examples: g.examples,
  }));
  const outputPath = path.isAbsolute(outputFile) ? outputFile : path.join(root, outputFile);
  await writeFile(outputPath, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`\nSaved to: ${outputPath}`);
}
