// Minimal static server for the local resolution viewer.
// Usage: node scripts/serve-app.js  (PORT=4173 by default)
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCard } from '../src/vocabulary.js';
import { buildActivationPlans } from '../src/activation-plans.js';
import { applyPlan } from '../src/apply-resolution.js';
import { CARD_NAMES } from '../app/cards.js';
import {
  BOARD_ID_START, boardObjectFromCard, createDemoState, describeInputs,
  planOperations, serializeState,
} from '../app/fixture.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const corpus = path.join(root, 'data', 'oracle-cards.jsonl.gz');
const port = Number(process.env.PORT) || 4173;

// Keep only what the viewer needs for every English card. The catalog is a
// name index; payloads are built lazily and cached after the first request.
async function loadCatalog() {
  const cards = new Map();
  const rl = createInterface({
    input: createReadStream(corpus).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line) continue;
    const card = JSON.parse(line);
    if (card.lang !== 'en' || !card.name || cards.has(card.name)) continue;
    cards.set(card.name, {
      name: card.name,
      oracle_text: card.oracle_text || '',
      type_line: card.type_line || '',
      power: card.power ?? null,
      toughness: card.toughness ?? null,
      loyalty: card.loyalty ?? null,
      colors: Array.isArray(card.colors) ? [...card.colors] : [],
    });
  }
  return cards;
}

function buildActivation(group, card, overrides = {}) {
  const { plan } = group;
  const operations = planOperations(plan);
  const baseState = createDemoState(plan, card, overrides);
  const warnings = baseState.inputWarnings ?? [];
  delete baseState.inputWarnings;
  const inputs = describeInputs(plan, baseState, card);
  const full = applyPlan(plan, baseState);
  const byId = new Map();
  for (const operation of operations) {
    if (!byId.has(operation.id)) byId.set(operation.id, operation);
  }
  const steps = [];
  for (let count = 0; count <= full.trace.length; count += 1) {
    const result = applyPlan(plan, baseState, { stopAfter: count });
    steps.push({
      state: serializeState(result.state),
      trace: result.trace,
      summary: result.summary,
    });
  }
  return {
    id: group.id,
    key: group.key,
    kind: group.kind,
    label: group.label,
    oracleText: group.effects.map((effect) => effect.raw).join('\n'),
    summary: plan.summary,
    inputs,
    warnings,
    operations: full.trace.map((entry) => ({
      id: entry.id,
      phase: entry.phase,
      type: entry.type,
      layer: entry.layer,
      sublayer: entry.sublayer,
      actionText: entry.actionText,
      condition: entry.condition,
      reason: entry.reason,
      params: byId.get(entry.id)?.params ?? {},
      dependsOn: byId.get(entry.id)?.dependsOn ?? null,
    })),
    steps,
  };
}

function buildPayload(name, card) {
  const analysis = analyzeCard(card.oracle_text || '', card.name);
  const { groups } = buildActivationPlans(analysis);
  return {
    name: card.name,
    oracleText: card.oracle_text || '',
    activations: groups.map((group) => buildActivation(group, card)),
  };
}

const catalog = await loadCatalog();
const missing = CARD_NAMES.filter((name) => !catalog.has(name));
if (missing.length) console.error(`Missing fixture cards: ${missing.join(', ')}`);
const payloads = new Map();

function payloadFor(name) {
  if (!name || !catalog.has(name)) return null;
  if (!payloads.has(name)) payloads.set(name, buildPayload(name, catalog.get(name)));
  return payloads.get(name);
}

function buildBoard(entries) {
  const warnings = [];
  if (!Array.isArray(entries)) return { objects: [], warnings };
  const objects = [];
  for (const [index, entry] of entries.slice(0, 12).entries()) {
    if (!entry || typeof entry.name !== 'string' || !catalog.has(entry.name)) {
      warnings.push(`Board: ${entry?.name ?? 'unnamed'} is not in the catalog`);
      continue;
    }
    const object = boardObjectFromCard(
      catalog.get(entry.name), BOARD_ID_START + index, entry,
    );
    if (!object) {
      warnings.push(`Board: ${entry.name} is not a permanent`);
      continue;
    }
    objects.push(object);
  }
  return { objects, warnings };
}

function resolveActivation(name, index, overrides) {
  if (!name || !catalog.has(name)) return null;
  const card = catalog.get(name);
  const analysis = analyzeCard(card.oracle_text || '', card.name);
  const { groups } = buildActivationPlans(analysis);
  const group = groups[Number(index)];
  if (!group) return null;
  const board = buildBoard(overrides.board);
  return buildActivation(group, card, {
    ...overrides,
    board: board.objects,
    boardWarnings: board.warnings,
  });
}

for (const name of CARD_NAMES) payloadFor(name);

function searchNames(query, limit = 20) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return [...catalog.values()]
    .filter((card) => terms.every((term) => card.name.toLowerCase().includes(term)))
    .sort((a, b) => {
      const lower = query.toLowerCase();
      const aStarts = a.name.toLowerCase().startsWith(lower);
      const bStarts = b.name.toLowerCase().startsWith(lower);
      if (aStarts !== bStarts) return aStarts ? -1 : 1;
      return a.name.localeCompare(b.name);
    })
    .slice(0, limit)
    .map((card) => ({ name: card.name }));
}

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
  if (url.pathname === '/api/cards') {
    sendJson(response, 200, {
      cards: [...payloads.values()].map((payload) => {
        const summaries = payload.activations.map((activation) => activation.steps.at(-1).summary);
        const total = (key) => summaries.reduce((sum, summary) => sum + summary[key], 0);
        return {
          name: payload.name,
          activationCount: payload.activations.length,
          operationCount: payload.activations.reduce(
            (sum, activation) => sum + activation.steps.length - 1, 0,
          ),
          applied: total('applied'),
          skipped: total('skipped'),
          unsupported: total('unsupported'),
        };
      }),
    });
    return;
  }
  if (url.pathname === '/api/search') {
    const query = String(url.searchParams.get('q') ?? '').trim();
    sendJson(response, 200, { cards: query ? searchNames(query) : [] });
    return;
  }
  if (url.pathname === '/api/resolve' && request.method === 'POST') {
    try {
      const body = await readJson(request);
      const activation = resolveActivation(body.name, body.activation, body.inputs ?? {});
      if (!activation) {
        sendJson(response, 404, { error: 'Unknown card or ability' });
        return;
      }
      sendJson(response, 200, activation);
    } catch (error) {
      sendJson(response, 400, { error: String(error.message ?? error) });
    }
    return;
  }
  if (url.pathname === '/api/card') {
    const name = url.searchParams.get('name');
    const payload = payloadFor(name);
    if (!payload) {
      sendJson(response, 404, { error: `Unknown card: ${name ?? ''}` });
      return;
    }
    sendJson(response, 200, payload);
    return;
  }
  const asset = staticFiles.get(url.pathname);
  if (!asset) {
    sendJson(response, 404, { error: 'Not found' });
    return;
  }
  try {
    const body = await readFile(path.join(root, 'app', asset[0]));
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
  console.log(`Resolution viewer: http://localhost:${port}`);
});
