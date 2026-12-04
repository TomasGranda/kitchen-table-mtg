// Local server for the game-loop slice. Separate from the resolution viewer:
// the viewer's /api/card and applyPlan defaults stay untouched.
// Usage: node scripts/serve-game.js  (PORT=4174 by default)
// The API itself lives in game/api.js (the browser build runs the same code).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../src/catalog.js';
import { createSession } from '../game/session.js';
import { handleApi } from '../game/api.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const corpus = path.join(root, 'data', 'oracle-cards.jsonl.gz');
const port = Number(process.env.PORT) || 4174;

const catalog = await loadCatalog(corpus);
const session = createSession({ catalog });

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://localhost:${port}`);
  if (url.pathname.startsWith('/api/')) {
    let body = {};
    if (request.method === 'POST') {
      try {
        body = await readJson(request);
      } catch (error) {
        sendJson(response, 400, { error: String(error.message ?? error) });
        return;
      }
    }
    const result = handleApi(session, catalog, {
      method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body,
    });
    sendJson(response, result.status, result.body);
    return;
  }
  const asset = staticFiles.get(url.pathname);
  if (!asset) {
    sendJson(response, 404, { error: 'Not found' });
    return;
  }
  try {
    const body = await readFile(path.join(root, 'game', asset[0]));
    response.writeHead(200, {
      'Content-Type': asset[1],
      'Content-Length': body.length,
    });
    response.end(body);
  } catch (error) {
    sendJson(response, 500, { error: error.message });
  }
});

server.listen(port, () => {
  console.log(`Game loop: http://localhost:${port}`);
});
