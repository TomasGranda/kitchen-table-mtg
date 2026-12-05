// Browser build only: the whole game (rules engine, computer players, undo)
// runs here, in a Web Worker, so nothing needs a server and a computer
// player's thinking never freezes the page. The page sends the same requests
// it sends the local Node server; game/api.js answers both.
//
// The card catalog is a static file (catalog.json, written by
// scripts/build-static.js). The game in progress is saved in this browser
// (IndexedDB) and restored on the next visit.
import { createSession } from './session.js';
import { handleApi } from './api.js';

const DB_NAME = 'kitchen-table';
const STORE = 'saves';
// One save per tab (the page passes the tab's id), so two tabs never
// overwrite each other's game; a reload finds its own tab's game. A new tab
// takes up the latest game as its own copy. Saves from before tabs had keys
// were all under 'current'.
const TAB = new URL(self.location.href).searchParams.get('tab') || 'current';
const SAVE_KEY = `tab:${TAB}`;
/** Saves kept (the newest), one per tab that played. */
const SAVES_KEPT = 6;
/** Undo steps kept across a reload (each is a whole game state). */
const SAVED_HISTORY = 20;
const SAVE_DELAY_MS = 600;

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Every save, as [key, record]. */
function allSaves(db) {
  return new Promise((resolve, reject) => {
    const saves = [];
    const request = db.transaction(STORE).objectStore(STORE).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve(saves);
      saves.push([cursor.key, cursor.value]);
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
}

/** This tab's game, or else the latest game saved by any tab. */
async function readSave() {
  try {
    const db = await openDb();
    const saves = await allSaves(db);
    const own = saves.find(([key]) => key === SAVE_KEY);
    if (own) return own[1];
    saves.sort((a, b) => (b[1]?.savedAt ?? 0) - (a[1]?.savedAt ?? 0));
    return saves[0]?.[1] ?? null;
  } catch {
    // Private browsing or storage blocked: start fresh.
    return null;
  }
}

let saveTimer = null;
function scheduleSave(session) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const db = await openDb();
      const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
      store.put({
        version: 1,
        savedAt: Date.now(),
        seats: session.seats,
        setup: session.setup,
        ai: session.ai,
        started: session.started,
        state: session.state,
        history: session.history.slice(-SAVED_HISTORY),
      }, SAVE_KEY);
      // Old tabs' games beyond the newest few go.
      const saves = await allSaves(db);
      saves.sort((a, b) => (b[1]?.savedAt ?? 0) - (a[1]?.savedAt ?? 0));
      const stale = saves.slice(SAVES_KEPT).map(([key]) => key);
      if (stale.length) {
        const sweep = db.transaction(STORE, 'readwrite').objectStore(STORE);
        for (const key of stale) sweep.delete(key);
      }
    } catch {
      // Not saved; the game goes on.
    }
  }, SAVE_DELAY_MS);
}

const ready = (async () => {
  const response = await fetch(new URL('../catalog.json', import.meta.url));
  if (!response.ok) throw new Error(`Card catalog: ${response.status}`);
  const cards = await response.json();
  const catalog = new Map(cards.map((card) => [card.name, card]));
  const session = createSession({ catalog });
  const saved = await readSave();
  if (saved?.version === 1 && saved.state) {
    Object.assign(session, {
      seats: saved.seats, setup: saved.setup, ai: saved.ai ?? [], state: saved.state, history: saved.history ?? [], aiQueue: null,
      // Saves from before the welcome existed are games in progress.
      started: saved.started ?? true,
    });
  }
  return { session, catalog };
})();

self.onmessage = async ({ data }) => {
  const { id, method, path, query, body } = data;
  try {
    const { session, catalog } = await ready;
    const result = handleApi(session, catalog, { method, path, query, body });
    if (result.changed) scheduleSave(session);
    self.postMessage({ id, status: result.status, body: result.body });
  } catch (error) {
    self.postMessage({ id, status: 500, body: { error: String(error?.message ?? error) } });
  }
};
