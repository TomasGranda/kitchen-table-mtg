// Find cards by approximate text to spot equivalent effects worded differently.
// Usage: node scripts/find-examples.js "draw a card" [limit]
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data', 'oracle-cards.jsonl.gz');
const term = (process.argv[2] || 'draw a card').toLowerCase();
const limit = Number(process.argv[3] || 12);
const rl = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
let count = 0;
for await (const line of rl) {
  if (!line) continue;
  const card = JSON.parse(line);
  if (card.lang !== 'en' || card.legalities?.commander !== 'legal') continue;
  const text = (card.oracle_text || '').toLowerCase();
  if (!text.includes(term)) continue;
  console.log(`\n${card.name} [${card.set.toUpperCase()}] ${card.type_line}`);
  console.log(`  ${card.oracle_text.replace(/\n/g, ' | ')}`);
  if (++count >= limit) break;
}
