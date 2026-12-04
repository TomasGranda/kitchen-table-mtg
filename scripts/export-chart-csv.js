// Export one row per Commander-legal card for a packed bubble chart.
// Usage: node scripts/export-chart-csv.js
// Output: data/cards-status.csv
//
// Suggested RawGraphs mapping: Size = effects (or unsupported_ops),
// Color/Group = execution_status, Label = name.
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCard } from '../src/vocabulary.js';
import { buildResolutionPlan } from '../src/resolution.js';
import { applyPlan, createState } from '../src/apply-resolution.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cardsFile = path.join(root, 'data', 'oracle-cards.jsonl.gz');
const yearsFile = path.join(root, 'data', 'first-print-year.json');
const outputFile = path.join(root, 'data', 'cards-status.csv');

const firstPrintYear = JSON.parse(readFileSync(yearsFile, 'utf8'));
const MAIN_TYPES = [
  'Battle', 'Creature', 'Planeswalker', 'Instant', 'Sorcery',
  'Artifact', 'Enchantment', 'Land', 'Tribal',
];
const PERMANENT_TYPES = new Set([
  'battle', 'creature', 'planeswalker', 'artifact', 'enchantment', 'land',
]);

function mainType(typeLine) {
  const text = String(typeLine ?? '');
  return MAIN_TYPES.find((type) => new RegExp(`\\b${type}\\b`, 'i').test(text)) ?? 'Other';
}

function cardTypes(typeLine) {
  return String(typeLine ?? '').split('—')[0].toLowerCase()
    .split(/\s+/)
    .filter((word) => /^[a-z]+$/.test(word)
      && !['legendary', 'basic', 'snow', 'token'].includes(word));
}

function stateForCard(card) {
  const types = cardTypes(card.type_line);
  const zone = types.some((type) => PERMANENT_TYPES.has(type)) ? 'battlefield' : 'hand';
  const power = Number(card.power);
  const toughness = Number(card.toughness);
  return createState({
    objects: [
      {
        id: 5, name: card.name, controller: 'you', zone, types,
        colors: card.colors ?? [],
        power: Number.isFinite(power) ? power : 1,
        toughness: Number.isFinite(toughness) ? toughness : 1,
      },
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
      { id: 3, name: 'Charlie', controller: 'you', zone: 'library',
        types: ['creature'], power: 1, toughness: 1 },
      { id: 4, name: 'Delta', controller: 'you', zone: 'hand', types: ['instant'] },
    ],
  });
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const header = [
  'name', 'oracle_id', 'main_type', 'color_identity', 'color_count',
  'mana_value', 'rarity', 'keyword_count', 'first_print_year',
  'first_print_decade', 'representative_year',
  'effects', 'recognized', 'unknown', 'coverage',
  'execution_status', 'recognition_status',
  'layer_ops', 'immediate_ops', 'static_text', 'definitions',
  'replacements', 'excluded',
  'applied', 'skipped', 'unsupported_ops', 'size',
];

const rows = [header.join(',')];
const rl = createInterface({
  input: createReadStream(cardsFile).pipe(createGunzip()),
  crlfDelay: Infinity,
});

for await (const line of rl) {
  if (!line) continue;
  const card = JSON.parse(line);
  if (card.lang !== 'en' || card.legalities?.commander !== 'legal') continue;

  const analysis = analyzeCard(card.oracle_text || '', card.name);
  const plan = buildResolutionPlan(analysis);
  const layerOps = plan.layers.flatMap((layer) => layer.operations ?? []);
  const immediateOps = plan.immediate ?? [];
  const { trace } = applyPlan(plan, stateForCard(card));
  const counts = { applied: 0, skipped: 0, unsupported: 0 };
  for (const entry of trace) counts[entry.status]++;

  const effects = analysis.totalEffects ?? 0;
  const unknown = analysis.effects.filter((effect) => effect.type === 'UNKNOWN').length;
  const executable = layerOps.length + immediateOps.length;
  let executionStatus;
  if (!effects) executionStatus = 'no_effects';
  else if (!executable) executionStatus = 'no_executable_operation';
  else if (counts.unsupported && counts.applied) executionStatus = 'partial';
  else if (counts.unsupported) executionStatus = 'unsupported';
  else if (counts.applied) executionStatus = 'resolved';
  else executionStatus = 'gated';

  let recognitionStatus;
  if (!effects) recognitionStatus = 'no_effects';
  else if (!unknown) recognitionStatus = 'fully_recognized';
  else if (unknown === effects) recognitionStatus = 'unrecognized';
  else recognitionStatus = 'partially_recognized';

  const identity = card.color_identity ?? [];
  const firstYear = firstPrintYear[card.oracle_id]
    ?? Number(String(card.released_at ?? '').slice(0, 4))
    ?? '';
  const row = {
    name: card.name,
    oracle_id: card.oracle_id,
    main_type: mainType(card.type_line),
    color_identity: identity.length ? identity.join('') : 'C',
    color_count: identity.length,
    mana_value: card.cmc,
    rarity: card.rarity,
    keyword_count: (card.keywords ?? []).length,
    first_print_year: firstYear,
    first_print_decade: firstYear ? `${Math.floor(Number(firstYear) / 10) * 10}s` : '',
    representative_year: String(card.released_at ?? '').slice(0, 4),
    effects,
    recognized: analysis.recognized ?? 0,
    unknown,
    coverage: effects ? ((analysis.recognized / effects) * 100).toFixed(1) : '100.0',
    execution_status: executionStatus,
    recognition_status: recognitionStatus,
    layer_ops: layerOps.length,
    immediate_ops: immediateOps.length,
    static_text: (plan.staticText ?? []).length,
    definitions: (plan.definitions ?? []).length,
    replacements: (plan.replacements ?? []).length,
    excluded: (plan.excluded ?? []).length,
    applied: counts.applied,
    skipped: counts.skipped,
    unsupported_ops: counts.unsupported,
    size: effects,
  };
  rows.push(header.map((key) => csvCell(row[key])).join(','));
}

writeFileSync(outputFile, `${rows.join('\n')}\n`, 'utf8');
console.log(`Wrote ${rows.length - 1} cards to ${path.relative(root, outputFile)}`);
