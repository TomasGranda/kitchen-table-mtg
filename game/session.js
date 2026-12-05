// One game plus its undo history. The engine never mutates a state it was
// given (applyAction clones first), so history entries are plain references.
import { applyAction, createGame, debugAddToHand, serializeGame } from './engine.js';
import { SEATS, STARTING_LIFE } from './cards.js';
import { deckFromChoice } from './decks.js';
import { actorOf, autoPayTaps, decide, fallback, payableActions, untappedMana } from './ai.js';

const HISTORY_LIMIT = 500;

export function createSession({ catalog, seats = 2 }) {
  const session = {
    catalog, seats: 2, state: null, history: [], setup: null,
    // Seats played by the computer, and the rest of its current plan.
    ai: [], aiQueue: null,
    // False until a game is set up or played: the page shows its welcome.
    started: false,
  };
  resetSession(session, seats);
  session.started = false;
  return session;
}

/**
 * Starts a new game. Without `options.decks` every seat gets the fixed test
 * deck in order (no shuffle, no mulligan), as before. With decks chosen,
 * libraries are shuffled from `seed` (a random one when omitted) and the
 * London mulligan runs unless `mulligan` is false.
 *
 * options: { decks: { [seat]: { sample } | { text } }, seed, startingLife, mulligan, ai: [seat] }
 */
export function resetSession(session, seats = session.seats, options = {}) {
  const count = Number(seats);
  if (!SEATS[count]) throw new Error(`Unsupported player count: ${seats}`);
  const players = SEATS[count];
  const startingLife = options.startingLife == null ? STARTING_LIFE : Number(options.startingLife);
  if (![20, 30, 40].includes(startingLife)) throw new Error(`Unsupported starting life: ${options.startingLife}`);
  const format = startingLife === 40 ? 'commander' : 'constructed';
  let decks;
  let seed = null;
  let mulligan = false;
  if (options.decks) {
    decks = {};
    for (const player of players) {
      try {
        decks[player] = deckFromChoice(options.decks[player], session.catalog, { format });
      } catch (error) {
        throw new Error(`${player}: ${error.message}`);
      }
    }
    seed = options.seed != null && String(options.seed).trim()
      ? String(options.seed).trim().slice(0, 40)
      : Math.random().toString(36).slice(2, 10);
    mulligan = options.mulligan !== false;
  }
  session.state = createGame({
    catalog: session.catalog, players, decks, seed, startingLife, mulligan,
  });
  const ai = [...new Set(options.ai ?? [])];
  const unknown = ai.find((seat) => !players.includes(seat));
  if (unknown) throw new Error(`No seat named ${unknown}`);
  session.seats = count;
  session.ai = ai;
  session.aiQueue = null;
  session.started = true;
  session.setup = options.decks
    ? { decks: options.decks, seed, startingLife, mulligan, ai }
    : (ai.length ? { ai } : null);
  session.history = [];
  return session;
}

/** How a computer move reads in its toast: combat choices say what was chosen. */
function moveLabel(state, action) {
  const name = (id) => state.objects.find((object) => object.id === Number(id))?.name ?? `#${id}`;
  if (action.type === 'declareAttackers') {
    const ids = action.attackers ?? [];
    return ids.length ? `Attacks with ${ids.map(name).join(', ')}` : 'No attack';
  }
  if (action.type === 'declareBlockers') {
    const pairs = Object.entries(action.blocks ?? {}).filter(([, ids]) => ids.length);
    return pairs.length ? `Blocks: ${pairs.map(([attacker, ids]) => `${ids.map(name).join(' + ')} on ${name(attacker)}`).join('; ')}` : 'No blocks';
  }
  if (action.type === 'answerChoice') {
    const value = Array.isArray(action.value) ? action.value.map((entry) => (typeof entry === 'number' ? name(entry) : entry)).join(', ')
      : typeof action.value === 'boolean' ? (action.value ? 'yes' : 'no') : typeof action.value === 'number' && action.kind === 'objects' ? name(action.value) : String(action.value);
    return `${action.prompt ?? action.label}: ${value}`;
  }
  // Targets by name: objects, players, or spells on the stack.
  const targets = Object.values(action.targets ?? {}).flat().filter((value) => value != null)
    .map((value) => (typeof value === 'number' ? name(value) : state.stack.find((item) => item.id === value)?.name ?? value));
  const label = action.type === 'putTrigger' ? `${name(action.objectId)}'s triggered ability` : (action.label ?? action.type);
  return targets.length ? `${label} → ${targets.join(', ')}` : label;
}

/**
 * Let the computer play while one of its seats is to act. Its moves are not
 * undo points: undo returns to the human's last move (and the AI replans).
 * Mana abilities run straight into the play they pay for; the call returns
 * after a play, after something resolves, or when a human must act, so the
 * table can show each step.
 */
export function aiStepInSession(session, { limit = 60 } = {}) {
  const applied = [];
  for (let count = 0; count < limit; count += 1) {
    const before = session.state;
    const actor = before.game.result ? null : actorOf(before);
    if (!actor || !session.ai.includes(actor)) break;
    let action;
    if (session.aiQueue?.player === actor && session.aiQueue.actions.length) {
      action = session.aiQueue.actions.shift();
    } else {
      const plan = decide(before, actor) ?? [];
      action = plan[0];
      session.aiQueue = { player: actor, actions: plan.slice(1) };
    }
    let result = action ? actInSession(session, action, { checkpoint: false }) : { error: 'No move' };
    if (result.error) {
      // A plan that no longer fits: drop it and make the plain legal move.
      session.aiQueue = null;
      action = fallback(before);
      result = action ? actInSession(session, action, { checkpoint: false }) : { error: 'No legal move' };
      if (result.error) return { applied, error: `${actor}: ${result.error}` };
    }
    applied.push({ player: actor, type: action.type, label: moveLabel(before, action) });
    const after = session.state;
    if (after.game.result) break;
    if (action.mana) continue;
    if (action.type !== 'pass' || after.stack.length < before.stack.length) break;
  }
  return { applied, error: null };
}

/**
 * Apply one action. `checkpoint` marks the first action of a user gesture
 * (a click, a drop, a "Continue" that passes several times): undo returns to
 * the state just before it.
 */
export function actInSession(session, action, { checkpoint = true, label = null } = {}) {
  const before = session.state;
  let result = applyAction(before, action);
  // A play offered as payable (`autoPay`), or "you may pay {X}" answered
  // yes, without the mana in the pool yet: tap for it, then play it, as one step.
  const payment = action?.type === 'answerChoice' && action.value === true && before.game.pendingChoice?.request?.payment;
  if (result.error && (action?.autoPay || payment)) {
    const taps = autoPayTaps(before, action.player, action);
    let paid = taps ? before : null;
    for (const tap of taps ?? []) {
      const step = applyAction(paid, tap);
      paid = step.error ? null : step.state;
      if (!paid) break;
    }
    const played = paid ? applyAction(paid, action) : null;
    if (played && !played.error) result = played;
    else if (action.autoPay) result = { error: `Not enough untapped mana to pay for ${action.label?.replace(/^Cast /, '') ?? 'that'}` };
  }
  if (result.error) return { error: result.error };
  session.started = true;
  if (checkpoint || !session.history.length) {
    const name = typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : null;
    session.history.push({ state: before, label: name ?? action?.label ?? action?.type ?? 'action' });
    if (session.history.length > HISTORY_LIMIT) session.history.shift();
  }
  session.state = result.state;
  return { error: null };
}

/** Debug only: add a card to a player's hand, undoable like any action. */
export function debugAddInSession(session, player, name) {
  const before = session.state;
  const result = debugAddToHand(before, session.catalog, player, name);
  if (result.error) return { error: result.error };
  session.history.push({ state: before, label: `Debug: add ${String(name).trim()} to ${player}'s hand` });
  if (session.history.length > HISTORY_LIMIT) session.history.shift();
  session.state = result.state;
  session.aiQueue = null;
  session.started = true;
  return { error: null };
}

export function undoSession(session) {
  const entry = session.history.pop();
  if (!entry) return false;
  session.state = entry.state;
  session.aiQueue = null;
  return true;
}

export function sessionView(session) {
  const view = serializeGame(session.state);
  const last = session.history.at(-1);
  view.undo = { available: Boolean(last), label: last?.label ?? null, depth: session.history.length };
  view.seats = session.seats;
  view.setup = session.setup;
  view.ai = [...session.ai];
  // For a person to act: plays they can pay for by tapping mana (the page
  // offers them; actInSession taps), and whether they have anything to do
  // besides passing (the page's auto-pass).
  const actor = view.legalActions[0]?.player ?? null;
  const human = actor && !session.ai.includes(actor) && !session.state.game.result;
  view.payable = human ? payableActions(session.state, actor) : [];
  view.canAct = human
    ? view.payable.length > 0 || view.legalActions.some((action) => action.player === actor && !action.mana && action.type !== 'pass')
    : false;
  // The person's untapped mana, for the page's mana line and its "can't cast"
  // reasons: how much at most, and which colors (W U B R G C) it can make.
  view.manaAvailable = null;
  if (human) {
    const sources = untappedMana(session.state, actor);
    const pool = session.state.game.pools[actor] ?? [];
    const colorOf = (symbol) => /^\{([WUBRGC])/.exec(symbol)?.[1] ?? null;
    view.manaAvailable = {
      player: actor,
      total: pool.length + sources.reduce((sum, source) => sum + Math.max(...source.options.map((gives) => gives.length)), 0),
      colors: [...new Set([...pool, ...sources.flatMap((source) => source.options.flat())].map(colorOf).filter(Boolean))]
        .sort((a, b) => 'WUBRGC'.indexOf(a) - 'WUBRGC'.indexOf(b)),
    };
  }
  // "You may pay {4}" that can't be paid even by tapping every untapped
  // source: the page offers only No, and says why (Yes would just fail).
  if (human) {
    for (const action of view.legalActions) {
      if (action.type !== 'answerChoice' || action.kind !== 'yesNo') continue;
      if (!session.state.game.pendingChoice?.request?.payment) continue;
      action.cantPay = !paymentAffordable(session.state, action);
    }
  }
  // No game played yet in this session: the page shows its welcome.
  view.welcome = !session.started;
  return view;
}

/** Whether "yes" to a "you may pay" question can be paid, from the pool or by tapping. */
function paymentAffordable(state, action) {
  const yes = { ...action, value: true };
  if (!applyAction(state, yes).error) return true;
  // The same taps actInSession would make, then the answer.
  let paid = state;
  for (const tap of autoPayTaps(state, action.player, yes) ?? []) {
    const step = applyAction(paid, tap);
    if (step.error) return false;
    paid = step.state;
  }
  return paid !== state && !applyAction(paid, yes).error;
}
