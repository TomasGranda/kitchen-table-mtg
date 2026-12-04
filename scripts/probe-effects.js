// Try the vocabulary engine against real Scryfall cards.
//
// Usage:
//   node scripts/probe-effects.js                 -> global statistics
//   node scripts/probe-effects.js "Keldon Raider" -> one card's graph
//   node scripts/probe-effects.js "Keldon"        -> every matching card
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCard } from '../src/vocabulary.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data', 'oracle-cards.jsonl.gz');
const filter = process.argv[2]?.toLowerCase() ?? null;

const rl = createInterface({
  input: createReadStream(file).pipe(createGunzip()),
  crlfDelay: Infinity,
});

const stats = {
  cards: 0,
  effects: 0,
  recognized: 0,
  graphsWithDependency: 0,
  typeCounts: new Map(),
  dependenciesByCondition: new Map(),
  examples: [],
};

for await (const line of rl) {
  if (!line) continue;
  const card = JSON.parse(line);
  if (card.lang !== 'en' || card.legalities?.commander !== 'legal') continue;
  if (filter && !card.name.toLowerCase().includes(filter)) continue;

  const analysis = analyzeCard(card.oracle_text || '', card.name);
  stats.cards++;
  stats.effects += analysis.totalEffects;
  stats.recognized += analysis.recognized;

  let hasDependency = false;
  for (const effect of analysis.effects) {
    stats.typeCounts.set(effect.type, (stats.typeCounts.get(effect.type) ?? 0) + 1);
    if (effect.dependsOn) {
      hasDependency = true;
      const condition = effect.dependsOn.condition;
      stats.dependenciesByCondition.set(condition, (stats.dependenciesByCondition.get(condition) ?? 0) + 1);
    }
  }
  if (hasDependency) stats.graphsWithDependency++;

  if (filter) {
    stats.examples.push(analysis);
  } else if (stats.examples.length < 3 && analysis.effects.length > 1) {
    stats.examples.push(analysis);
  }
}

const pct = (n) => stats.effects ? ((n / stats.effects) * 100).toFixed(1) + '%' : '0%';
console.log('\n=== SEGMENTATION STATISTICS ===');
console.log(`Cards analyzed:          ${stats.cards}`);
console.log(`Effects separated:       ${stats.effects}`);
console.log(`Effects recognized:      ${stats.recognized} (${pct(stats.recognized)})`);
console.log(`Graphs with dependency:  ${stats.graphsWithDependency}`);
console.log('\nDependencies by condition:');
for (const [condition, n] of [...stats.dependenciesByCondition].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${condition.padEnd(20)} ${n}`);
}
console.log('\nMain types (top 20):');
for (const [type, n] of [...stats.typeCounts].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
  console.log(`  ${type.padEnd(24)} ${n}`);
}

console.log('\n=== GRAPH EXAMPLES ===');
for (const analysis of stats.examples.slice(0, 4)) {
  console.log(`\n--- ${analysis.card} (${analysis.totalEffects} effects, ${analysis.coverage}% recognized) ---`);
  console.log(JSON.stringify(analysis, null, 2));
}
