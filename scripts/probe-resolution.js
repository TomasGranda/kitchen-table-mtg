// Inspect the conceptual resolution plan for real Scryfall cards.
// This only classifies and orders effects. It does not resolve the game.
//
// Usage:
//   node scripts/probe-resolution.js                  -> global layer summary
//   node scripts/probe-resolution.js "Blizzard Brawl" -> exact card plan
//   node scripts/probe-resolution.js "Counterbalance"  -> every matching card
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCard } from '../src/vocabulary.js';
import { buildResolutionPlan, formatResolutionPlan, LAYERS } from '../src/resolution.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data', 'oracle-cards.jsonl.gz');
const filter = process.argv[2]?.toLowerCase() ?? null;

const rl = createInterface({
  input: createReadStream(file).pipe(createGunzip()),
  crlfDelay: Infinity,
});

const summary = {
  cards: 0,
  layerOperations: 0,
  immediateActions: 0,
  staticText: 0,
  definitions: 0,
  replacements: 0,
  excluded: 0,
  crossLayerDependencies: 0,
  byLayer: new Map(LAYERS.map((layer) => [layer.number, 0])),
  examples: [],
};

for await (const line of rl) {
  if (!line) continue;
  const card = JSON.parse(line);
  if (card.lang !== 'en' || card.legalities?.commander !== 'legal') continue;
  if (filter && !card.name.toLowerCase().includes(filter)) continue;

  const analysis = analyzeCard(card.oracle_text || '', card.name);
  const plan = buildResolutionPlan(analysis);
  summary.cards++;
  summary.layerOperations += plan.summary.layerOperations;
  summary.immediateActions += plan.summary.immediateActions;
  summary.staticText += plan.summary.staticText;
  summary.definitions += plan.summary.definitions;
  summary.replacements += plan.summary.replacements;
  summary.excluded += plan.summary.excluded;
  summary.crossLayerDependencies += plan.summary.crossLayerDependencies;
  for (const layer of plan.layers) {
    summary.byLayer.set(layer.number, summary.byLayer.get(layer.number) + layer.operations.length);
  }
  if (filter) summary.examples.push(plan);
}

if (!filter) {
  console.log('\n=== RESOLUTION PLAN SUMMARY ===');
  console.log(`Cards analyzed:              ${summary.cards}`);
  console.log(`Layer operations:            ${summary.layerOperations}`);
  console.log(`Immediate actions:           ${summary.immediateActions}`);
  console.log(`Static text entries:         ${summary.staticText}`);
  console.log(`Definitions:                 ${summary.definitions}`);
  console.log(`Deferred replacements:       ${summary.replacements}`);
  console.log(`Excluded effects:            ${summary.excluded}`);
  console.log(`Cross-layer dependencies:    ${summary.crossLayerDependencies}`);
  console.log('\nOperations by layer:');
  for (const layer of LAYERS) {
    console.log(`  ${layer.number} ${layer.name.padEnd(22)} ${summary.byLayer.get(layer.number)}`);
  }
} else {
  console.log(`\nMatching cards: ${summary.examples.length}`);
  for (const plan of summary.examples.slice(0, 12)) {
    console.log(`\n${formatResolutionPlan(plan)}`);
  }
}
