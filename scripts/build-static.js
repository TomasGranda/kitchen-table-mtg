// Builds the game as a static site in dist/ (for Cloudflare Pages or any
// static host): no server, the game runs in the browser (game/worker.js).
// Usage: node scripts/build-static.js
//
// dist/
//   index.html          the page, marked data-mode="static"
//   app.js, styles.css
//   catalog.json        the card fields the game uses (from data/oracle-cards.jsonl.gz)
//   game/*.js           rules engine, computer player, session, API, worker
//   src/*.js            the resolution core the engine imports
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../src/catalog.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist');
const MAX_FILE = 25 * 1024 * 1024; // Cloudflare Pages: 25 MiB per asset

await rm(out, { recursive: true, force: true });
await mkdir(path.join(out, 'game'), { recursive: true });
await mkdir(path.join(out, 'src'), { recursive: true });

// The page: the same files the local server serves, switched to the in-browser game.
const html = await readFile(path.join(root, 'game', 'index.html'), 'utf8');
if (!html.includes('<html lang="en">')) throw new Error('index.html: <html lang="en"> not found');
await writeFile(path.join(out, 'index.html'), html.replace('<html lang="en">', '<html lang="en" data-mode="static">'));
await cp(path.join(root, 'game', 'app.js'), path.join(out, 'app.js'));
await cp(path.join(root, 'game', 'styles.css'), path.join(out, 'styles.css'));

// Game modules (the page itself, app.js, is at the root).
for (const file of await readdir(path.join(root, 'game'))) {
  if (file.endsWith('.js') && file !== 'app.js') await cp(path.join(root, 'game', file), path.join(out, 'game', file));
}
// The resolution core; catalog.js reads files with Node and stays out.
for (const file of await readdir(path.join(root, 'src'))) {
  if (file.endsWith('.js') && file !== 'catalog.js') await cp(path.join(root, 'src', file), path.join(out, 'src', file));
}

const catalog = await loadCatalog(path.join(root, 'data', 'oracle-cards.jsonl.gz'));
await writeFile(path.join(out, 'catalog.json'), JSON.stringify([...catalog.values()]));

// Report, and check the host's per-file limit.
let files = 0;
let total = 0;
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full);
    else {
      const { size } = await stat(full);
      if (size > MAX_FILE) throw new Error(`${path.relative(out, full)} is ${(size / 1048576).toFixed(1)} MiB (over 25 MiB)`);
      files += 1;
      total += size;
    }
  }
}
await walk(out);
console.log(`dist/: ${files} files, ${(total / 1048576).toFixed(1)} MiB, ${catalog.size} cards`);
