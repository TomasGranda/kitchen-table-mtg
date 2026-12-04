// Measure where to work next: cards that are one effect away from being fully
// recognized. find-patterns.js looks at global frequency; here the unit is the
// card, which is what matters when automating a whole card.
//
// Usage:
//   node scripts/incomplete-cards.js
//   node scripts/incomplete-cards.js --keywords
//   node scripts/incomplete-cards.js --top 40

import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { analyzeCard } from '../src/vocabulary.js';

const args = process.argv.slice(2);
const valueOf = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i === -1 || !args[i + 1] ? fallback : Number(args[i + 1]);
};
const top = valueOf('--top', 30);
const keywordMode = args.includes('--keywords');

const normalize = (text) => String(text)
  .toLowerCase()
  .replace(/"[^"]*"/g, ' @q ')
  .replace(/\{[^{}]*\}/g, ' @m ')
  .replace(/\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|x|\d+)\b/g, ' @n ')
  .replace(/[^\p{L}\p{N}@\s]/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim();

// Lines that look like keywords: capitalized, short, no obvious main verb.
// This is a heuristic filter, not a rule.
const KEYWORD_LINE = /^[A-Z][A-Za-z' -]{2,28}(?:\s+(?:\d+|x|\{[^{}]*\}(?:\{[^{}]*\})*|[A-Z][a-z]+))?$/;

const byCount = new Map();
const oneUnknownShapes = new Map();
const oneUnknownExamples = new Map();
const brokenShapes = new Map();
const brokenExamples = new Map();
const keywordShapes = new Map();
const keywordExamples = new Map();
let keywordsInSingleUnknownCards = 0;

const rl = createInterface({
  input: createReadStream('data/oracle-cards.jsonl.gz').pipe(createGunzip()),
  crlfDelay: Infinity,
});
for await (const line of rl) {
  if (!line) continue;
  const card = JSON.parse(line);
  if (card.lang !== 'en' || card.legalities?.commander !== 'legal') continue;
  const analysis = analyzeCard(card.oracle_text || '', card.name);
  const unknownEffects = analysis.effects.filter((e) => e.type === 'UNKNOWN');
  byCount.set(unknownEffects.length, (byCount.get(unknownEffects.length) ?? 0) + 1);
  for (const effect of unknownEffects) {
    const shape = normalize(effect.actionText);
    if (unknownEffects.length === 1) {
      oneUnknownShapes.set(shape, (oneUnknownShapes.get(shape) ?? 0) + 1);
      if (!oneUnknownExamples.has(shape)) oneUnknownExamples.set(shape, `${card.name}: "${effect.actionText}"`);
    }
    if (effect.dependsOn) {
      brokenShapes.set(shape, (brokenShapes.get(shape) ?? 0) + 1);
      if (!brokenExamples.has(shape)) brokenExamples.set(shape, `${card.name}: "${effect.actionText}"`);
    }
    const text = effect.actionText;
    if (KEYWORD_LINE.test(text) && !/\b(you|this|that|target|each|it|when|whenever|until|if|then)\b/i.test(text)) {
      if (unknownEffects.length === 1) keywordsInSingleUnknownCards++;
      const key = text.replace(/\s+(?:\d+|x|\{[^{}]*\}(?:\{[^{}]*\})*).*$/, '').toLowerCase();
      keywordShapes.set(key, (keywordShapes.get(key) ?? 0) + 1);
      if (!keywordExamples.has(key)) keywordExamples.set(key, `${card.name}: "${text}"`);
    }
  }
}

if (keywordMode) {
  console.log('=== LINES THAT LOOK LIKE KEYWORDS (shape -> hits) ===');
  for (const [shape, n] of [...keywordShapes.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  [${String(n).padStart(3)}] ${shape}`);
  }
  process.exit(0);
}

console.log('=== CARDS BY NUMBER OF UNKNOWNS ===');
for (const [n, cards] of [...byCount.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(`  ${String(n).padStart(2)} UNKNOWN: ${String(cards).padStart(5)} cards`);
}

console.log(`\n=== TOP ${top} SHAPES IN CARDS WITH A SINGLE UNKNOWN ===`);
for (const [shape, n] of [...oneUnknownShapes.entries()].sort((a, b) => b[1] - a[1]).slice(0, top)) {
  console.log(`  [${String(n).padStart(3)}] ${shape}`);
  console.log(`        ${oneUnknownExamples.get(shape)}`);
}

console.log(`\n=== TOP ${top} SHAPES WITH dependsOn (BROKEN CHAINS) ===`);
for (const [shape, n] of [...brokenShapes.entries()].sort((a, b) => b[1] - a[1]).slice(0, top)) {
  console.log(`  [${String(n).padStart(3)}] ${shape}  -> ${brokenExamples.get(shape)}`);
}

console.log('\n=== KEYWORD SUMMARY ===');
console.log(`  Lines that look like keywords: ${[...keywordShapes.values()].reduce((a, b) => a + b, 0)}`);
console.log(`  Of those in cards with a single UNKNOWN: ${keywordsInSingleUnknownCards}`);
console.log(`  Distinct shapes: ${keywordShapes.size}`);
