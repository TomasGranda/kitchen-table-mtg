import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCard } from '../src/vocabulary.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data', 'oracle-cards.jsonl.gz');

const BY_YEAR = new Map();
const EXAMPLES = [];

const bucket = (year) => {
  if (year <= 1999) return '<= 1999';
  if (year <= 2009) return '2000-2009';
  if (year <= 2014) return '2010-2014';
  if (year <= 2019) return '2015-2019';
  if (year <= 2024) return '2020-2024';
  return '2025+';
};

const row = () => ({
  cards: 0,
  cardsWithUnknown: 0,
  effects: 0,
  unknown: 0,
  reprints: 0,
});

const rl = createInterface({
  input: createReadStream(file).pipe(createGunzip()),
  crlfDelay: Infinity,
});

for await (const line of rl) {
  if (!line) continue;
  const card = JSON.parse(line);
  if (card.lang !== 'en' || card.legalities?.commander !== 'legal') continue;

  const analysis = analyzeCard(card.oracle_text || '', card.name);
  const unknown = analysis.effects.filter((e) => e.type === 'UNKNOWN').length;
  if (!analysis.totalEffects && !unknown) continue;

  const year = Number(String(card.released_at ?? '').slice(0, 4)) || 0;
  const keys = [year, bucket(year)];
  for (const key of keys) {
    if (!BY_YEAR.has(key)) BY_YEAR.set(key, row());
    const r = BY_YEAR.get(key);
    r.cards++;
    r.effects += analysis.totalEffects;
    r.unknown += unknown;
    if (unknown) r.cardsWithUnknown++;
    if (card.reprint) r.reprints++;
  }

  if (unknown >= 3) {
    EXAMPLES.push({
      name: card.name,
      year,
      reprint: Boolean(card.reprint),
      unknown,
      texts: analysis.effects.filter((e) => e.type === 'UNKNOWN').map((e) => e.actionText),
    });
  }
}

const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : '0.0');

console.log('\n=== YEAR OF THE REPRESENTATIVE PRINT IN oracle_cards ===');
console.log('(released_at is NOT necessarily the year of the first print)');
console.log('\nYear     Cards  w/UNKNOWN  %cards  Effects  UNKNOWN  %recogn.  %reprint');
for (const year of [...BY_YEAR.keys()].filter((k) => typeof k === 'number').sort((a, b) => a - b)) {
  const r = BY_YEAR.get(year);
  console.log(
    `${String(year).padStart(5)}  ${String(r.cards).padStart(7)}  ${String(r.cardsWithUnknown).padStart(9)}  ` +
    `${pct(r.cardsWithUnknown, r.cards).padStart(6)}%  ${String(r.effects).padStart(7)}  ` +
    `${String(r.unknown).padStart(7)}  ${pct(r.effects - r.unknown, r.effects).padStart(6)}%  ` +
    `${pct(r.reprints, r.cards).padStart(7)}%`
  );
}

console.log('\n=== GROUPED ===');
console.log('Period     Cards  w/UNKNOWN  %cards  Effects  UNKNOWN  %recogn.  %reprint');
for (const key of ['<= 1999', '2000-2009', '2010-2014', '2015-2019', '2020-2024', '2025+']) {
  const r = BY_YEAR.get(key);
  if (!r) continue;
  console.log(
    `${key.padEnd(10)}  ${String(r.cards).padStart(6)}  ${String(r.cardsWithUnknown).padStart(9)}  ` +
    `${pct(r.cardsWithUnknown, r.cards).padStart(6)}%  ${String(r.effects).padStart(7)}  ` +
    `${String(r.unknown).padStart(7)}  ${pct(r.effects - r.unknown, r.effects).padStart(6)}%  ` +
    `${pct(r.reprints, r.cards).padStart(7)}%`
  );
}

console.log('\n=== OLD CARDS WITH THE MOST UNKNOWN EFFECTS (<= 2009) ===');
for (const c of EXAMPLES.filter((c) => c.year <= 2009).sort((a, b) => b.unknown - a.unknown).slice(0, 12)) {
  console.log(`\n${c.name} (${c.year}${c.reprint ? ', reprint' : ''}) — ${c.unknown} UNKNOWN`);
  for (const t of c.texts.slice(0, 4)) console.log(`  - "${t}"`);
}
