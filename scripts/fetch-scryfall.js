// Download Scryfall's "Oracle Cards" bulk file (compressed JSONL).
// It has one entry per unique card by Oracle ID, with the latest rules text.
// The data is free and public.
import { mkdir, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.join(root, 'data');
const outFile = path.join(dataDir, 'oracle-cards.jsonl.gz');
const metaUrl = 'https://api.scryfall.com/bulk-data';
const USER_AGENT = 'MTGTemplateMiner/0.1 (local analysis project)';

await mkdir(dataDir, { recursive: true });

// 1. Ask for the current file URL (it changes with every Scryfall update).
console.log('Fetching Scryfall metadata...');
const metaResponse = await fetch(metaUrl, { headers: { 'User-Agent': USER_AGENT } });
if (!metaResponse.ok) throw new Error(`Failed to fetch metadata: ${metaResponse.status}`);
const meta = await metaResponse.json();
const oracle = meta.data.find((item) => item.type === 'oracle_cards');
if (!oracle) throw new Error('Oracle Cards bulk file not found');
console.log(`File: ${oracle.jsonl_download_uri}`);
console.log(`Compressed size: ${(oracle.compressed_size / 1024 / 1024).toFixed(1)} MB`);
console.log(`Updated: ${oracle.updated_at}`);

// 2. Download to disk, showing progress.
const response = await fetch(oracle.jsonl_download_uri, { headers: { 'User-Agent': USER_AGENT } });
if (!response.ok) throw new Error(`Download failed: ${response.status}`);
const total = Number(response.headers.get('content-length')) || oracle.compressed_size;
let downloaded = 0;

const progress = new TransformStream({
  transform(chunk, controller) {
    downloaded += chunk.byteLength;
    process.stdout.write(`\rDownloading: ${(downloaded / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB`);
    controller.enqueue(chunk);
  },
});

await pipeline(Readable.fromWeb(response.body.pipeThrough(progress)), createWriteStream(outFile));
console.log('\nDownload complete.');
const { size } = await stat(outFile);
console.log(`Saved to: ${outFile} (${(size / 1024 / 1024).toFixed(1)} MB)`);
