// Compare UNKNOWN effects against the year of each card's FIRST print.
// oracle_cards carries one representative print, sometimes a modern reprint.
// all_cards carries EVERY print; it gives the real origin year. The bulk file
// is streamed and never saved to disk.
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCard } from '../src/vocabulary.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const oracleFile = path.join(root, 'data', 'oracle-cards.jsonl.gz');
const cacheFile = path.join(root, 'data', 'first-print-year.json');
const refresh = process.argv.includes('--refresh');
const UA = { 'User-Agent': 'MTGTemplateMiner/0.1 (local analysis project)' };

const bucket = (year) => {
  if (year <= 1999) return '<= 1999';
  if (year <= 2009) return '2000-2009';
  if (year <= 2014) return '2010-2014';
  if (year <= 2019) return '2015-2019';
  if (year <= 2024) return '2020-2024';
  return '2025+';
};
const ORDERED_BUCKETS = ['<= 1999', '2000-2009', '2010-2014', '2015-2019', '2020-2024', '2025+'];
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : '0.0');
const row = () => ({ cards: 0, cardsWithUnknown: 0, effects: 0, unknown: 0 });
const yearOf = (card) => Number(String(card.released_at ?? '').slice(0, 4)) || null;

// 1. Oracle IDs we care about (Commander-legal, English).
const targetIds = new Set();
{
  const rl = createInterface({
    input: createReadStream(oracleFile).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line) continue;
    const c = JSON.parse(line);
    if (c.lang === 'en' && c.legalities?.commander === 'legal' && c.oracle_id) {
      targetIds.add(c.oracle_id);
    }
  }
}
console.log(`Relevant Oracle IDs: ${targetIds.size}`);

// 2. First print year. Cached in data/first-print-year.json so we do not
//    download the whole bulk file on every run.
const firstYears = new Map();
if (!refresh) {
  try {
    const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
    for (const [id, year] of Object.entries(cached)) firstYears.set(id, year);
  } catch {
    // No cache: computed below.
  }
}

if (refresh || [...targetIds].some((id) => !firstYears.has(id))) {
  console.log('Fetching Scryfall metadata...');
  const meta = await (await fetch('https://api.scryfall.com/bulk-data', { headers: UA })).json();
  const bulk = meta.data.find((d) => d.type === 'all_cards');
  if (!bulk) throw new Error('all_cards bulk file not found');
  console.log(`Streaming all_cards (${(bulk.compressed_size / 1048576).toFixed(0)} MB)...`);

  let response = null;
  for (let attempt = 1; attempt <= 3 && !response; attempt++) {
    try {
      const r = await fetch(bulk.jsonl_download_uri, { headers: UA });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      response = r;
    } catch (error) {
      console.log(`  attempt ${attempt} failed: ${error.message}`);
    }
  }
  if (!response) throw new Error('Could not download all_cards');

  const total = Number(response.headers.get('content-length')) || bulk.compressed_size;
  let downloaded = 0;
  let lastReport = 0;
  const progress = new TransformStream({
    transform(chunk, controller) {
      downloaded += chunk.byteLength;
      if (downloaded - lastReport > 50 * 1048576) {
        lastReport = downloaded;
        process.stdout.write(`\r  ${(downloaded / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB`);
      }
      controller.enqueue(chunk);
    },
  });

  firstYears.clear();
  let printCount = 0;
  const reader = createInterface({
    input: Readable.fromWeb(response.body.pipeThrough(progress)).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of reader) {
    if (!line) continue;
    const c = JSON.parse(line);
    if (c.lang !== 'en' || !targetIds.has(c.oracle_id)) continue;
    printCount++;
    const year = yearOf(c);
    if (!year) continue;
    const previous = firstYears.get(c.oracle_id);
    if (!previous || year < previous) firstYears.set(c.oracle_id, year);
  }
  console.log(`\nRelevant English prints: ${printCount}`);
  await writeFile(cacheFile, JSON.stringify(Object.fromEntries(firstYears)));
} else {
  console.log(`First-year cache: ${cacheFile}`);
}
console.log(`Oracle IDs with a known first year: ${firstYears.size}`);

// 3. Statistics by first-print year.
const BY_YEAR = new Map();
const BY_BUCKET = new Map();
const CROSS = new Map();
const MOVEMENT = new Map();
const EXAMPLES = [];
let missingFirstYear = 0;

const rl3 = createInterface({
  input: createReadStream(oracleFile).pipe(createGunzip()),
  crlfDelay: Infinity,
});
for await (const line of rl3) {
  if (!line) continue;
  const c = JSON.parse(line);
  if (c.lang !== 'en' || c.legalities?.commander !== 'legal') continue;
  const analysis = analyzeCard(c.oracle_text || '', c.name);
  const unknown = analysis.effects.filter((e) => e.type === 'UNKNOWN').length;
  const representativeYear = yearOf(c);
  const firstYear = firstYears.get(c.oracle_id);
  if (!firstYear) missingFirstYear++;

  for (const [map, key] of [
    [BY_YEAR, firstYear ?? representativeYear],
    [BY_BUCKET, bucket(firstYear ?? representativeYear)],
  ]) {
    if (!key) continue;
    if (!map.has(key)) map.set(key, row());
    const r = map.get(key);
    r.cards++;
    r.effects += analysis.totalEffects;
    r.unknown += unknown;
    if (unknown) r.cardsWithUnknown++;
  }

  if (firstYear && representativeYear) {
    const crossRow = bucket(firstYear);
    const crossCol = bucket(representativeYear);
    if (!CROSS.has(crossRow)) CROSS.set(crossRow, new Map());
    const m = CROSS.get(crossRow);
    m.set(crossCol, (m.get(crossCol) ?? 0) + 1);

    const status = crossRow === crossCol ? 'same period' : 'later reprint';
    const movementKey = `${crossRow} | ${status}`;
    if (!MOVEMENT.has(movementKey)) MOVEMENT.set(movementKey, row());
    const mr = MOVEMENT.get(movementKey);
    mr.cards++;
    mr.effects += analysis.totalEffects;
    mr.unknown += unknown;
    if (unknown) mr.cardsWithUnknown++;
  }

  if (unknown >= 3 && firstYear && firstYear <= 2009) {
    EXAMPLES.push({
      name: c.name,
      year: firstYear,
      unknown,
      texts: analysis.effects.filter((e) => e.type === 'UNKNOWN').map((e) => e.actionText),
    });
  }
}

console.log(`\nCards without a first print year (using released_at): ${missingFirstYear}`);

console.log('\n=== FIRST PRINT YEAR ===');
console.log('Year     Cards  w/UNKNOWN  %cards  Effects  UNKNOWN  %recogn.');
for (const year of [...BY_YEAR.keys()].filter((k) => typeof k === 'number').sort((a, b) => a - b)) {
  const r = BY_YEAR.get(year);
  console.log(
    `${String(year).padStart(5)}  ${String(r.cards).padStart(7)}  ${String(r.cardsWithUnknown).padStart(9)}  ` +
    `${pct(r.cardsWithUnknown, r.cards).padStart(6)}%  ${String(r.effects).padStart(7)}  ` +
    `${String(r.unknown).padStart(7)}  ${pct(r.effects - r.unknown, r.effects).padStart(6)}%`
  );
}

console.log('\n=== GROUPED BY FIRST PRINT ===');
console.log('Period     Cards  w/UNKNOWN  %cards  Effects  UNKNOWN  %recogn.');
for (const key of ORDERED_BUCKETS) {
  const r = BY_BUCKET.get(key);
  if (!r) continue;
  console.log(
    `${key.padEnd(10)}  ${String(r.cards).padStart(6)}  ${String(r.cardsWithUnknown).padStart(9)}  ` +
    `${pct(r.cardsWithUnknown, r.cards).padStart(6)}%  ${String(r.effects).padStart(7)}  ` +
    `${String(r.unknown).padStart(7)}  ${pct(r.effects - r.unknown, r.effects).padStart(6)}%`
  );
}

console.log('\n=== CROSS TAB: first print (rows) vs representative print (columns) ===');
console.log('                 ' + ORDERED_BUCKETS.map((b) => b.padStart(10)).join(''));
for (const crossRow of ORDERED_BUCKETS) {
  const m = CROSS.get(crossRow) ?? new Map();
  console.log(
    crossRow.padEnd(16) + ORDERED_BUCKETS.map((col) => String(m.get(col) ?? 0).padStart(10)).join('')
  );
}

console.log('\n=== MODERN REPRINT? (same period = representative print stays in its era) ===');
console.log('Period     Status                     Cards  Effects  UNKNOWN  %recogn.');
for (const period of ORDERED_BUCKETS) {
  for (const status of ['same period', 'later reprint']) {
    const r = MOVEMENT.get(`${period} | ${status}`);
    if (!r) continue;
    console.log(
      `${period.padEnd(10)}  ${status.padEnd(26)}  ${String(r.cards).padStart(6)}  ` +
      `${String(r.effects).padStart(7)}  ${String(r.unknown).padStart(7)}  ` +
      `${pct(r.effects - r.unknown, r.effects).padStart(6)}%`
    );
  }
}

console.log('\n=== OLD CARDS (first print <= 2009) WITH THE MOST UNKNOWN ===');
for (const c of EXAMPLES.sort((a, b) => b.unknown - a.unknown).slice(0, 12)) {
  console.log(`\n${c.name} (${c.year}) — ${c.unknown} UNKNOWN`);
  for (const t of c.texts.slice(0, 3)) console.log(`  - "${t}"`);
}
