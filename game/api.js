// The game's API, shared by the local Node server (scripts/serve-game.js) and
// the browser build (game/worker.js), so both answer exactly the same way.
// handleApi never touches the network or the file system.
import {
  actInSession, aiStepInSession, debugAddInSession, resetSession, sessionView, undoSession,
} from './session.js';
import { debugCardNames } from './engine.js';
import { checkDeck, sampleSummaries } from './decks.js';

/**
 * One API request. Returns { status, body, changed }: `changed` says whether
 * the game moved (a browser build saves it then). Unknown paths return 404.
 */
export function handleApi(session, catalog, { method = 'GET', path, query = {}, body = {} }) {
  const ok = (value, changed = false) => ({ status: 200, body: value, changed });
  const bad = (error, status = 400) => ({ status, body: { error: String(error?.message ?? error) }, changed: false });
  const post = method === 'POST';
  try {
    if (path === '/api/state') return ok(sessionView(session));
    if (path === '/api/new' && post) {
      resetSession(session, body.players ?? session.seats, {
        decks: body.decks ?? null,
        seed: body.seed ?? null,
        startingLife: body.startingLife ?? null,
        mulligan: body.mulligan,
        ai: Array.isArray(body.ai) ? body.ai : [],
      });
      return ok(sessionView(session), true);
    }
    if (path === '/api/decks') return ok({ samples: sampleSummaries(catalog) });
    if (path === '/api/deck/check' && post) return ok(checkDeck(body.text ?? '', catalog, { format: body.format ?? 'constructed' }));
    // Debug only: card name suggestions, and adding a card to a hand.
    if (path === '/api/debug/card-names') return ok({ names: debugCardNames(catalog, query.q ?? '') });
    if (path === '/api/debug/add-card' && post) {
      const result = debugAddInSession(session, body.player, body.name);
      return ok({ state: sessionView(session), error: result.error }, !result.error);
    }
    // Computer seats: play their next moves (see aiStepInSession).
    if (path === '/api/ai/step' && post) {
      const result = aiStepInSession(session);
      return ok({ state: sessionView(session), applied: result.applied, error: result.error }, result.applied.length > 0);
    }
    if (path === '/api/undo' && post) {
      const undone = undoSession(session);
      return ok({ state: sessionView(session), error: undone ? null : 'Nothing to undo' }, undone);
    }
    if (path === '/api/action' && post) {
      const result = actInSession(session, body.action, {
        checkpoint: body.checkpoint !== false,
        label: body.label ?? null,
      });
      return ok({ state: sessionView(session), error: result.error }, !result.error);
    }
  } catch (error) {
    return bad(error, path === '/api/ai/step' ? 500 : 400);
  }
  return bad('Not found', 404);
}
