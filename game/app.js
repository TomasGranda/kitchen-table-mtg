// Kitchen-table UI for the game loop. The server owns every rule: this file
// only renders `state` and sends one of `state.legalActions` back, filled in
// with explicit choices made on the board (by clicking or by dragging).

const $ = (id) => document.getElementById(id);
const els = {
  table: $('table'),
  hand: $('hand'),
  handLabel: $('hand-label'),
  phases: $('phases'),
  spotlight: $('spotlight'),
  combat: $('combat'),
  prompt: $('prompt'),
  controls: $('controls'),
  undo: $('undo'),
  drawer: $('drawer'),
  drawerToggle: $('drawer-toggle'),
  drawerBody: $('drawer-body'),
  preview: $('preview'),
  menu: $('menu'),
  banner: $('turn-banner'),
  toasts: $('toasts'),
  arrow: $('arrow'),
  arrowLine: $('arrow-line'),
  targetPaths: $('target-paths'),
  ghost: $('ghost'),
};

const PLAYER_NAME = {
  you: 'You', opponent: 'Opponent', left: 'Left', across: 'Across', right: 'Right',
};
/**
 * Where each seat sits around the table, by player count. Four players sit at
 * the corners of a square; turn order runs clockwise from your corner.
 */
const POSITIONS = {
  2: { you: 'bottom', opponent: 'top' },
  4: { you: 'bl', left: 'tl', across: 'tr', right: 'br' },
};
const TOP_POSITIONS = new Set(['top', 'tl', 'tr']);
/** Which half of the table a seat faces from: creatures step toward the centre line. */
const sideOf = (player) => (TOP_POSITIONS.has(positionOf(player)) ? 'top' : 'bottom');
const STEP_NAME = {
  untap: 'Untap',
  upkeep: 'Upkeep',
  draw: 'Draw',
  main1: 'Main 1',
  beginCombat: 'Beginning of combat',
  declareAttackers: 'Declare attackers',
  declareBlockers: 'Declare blockers',
  assignDamage: 'Damage order',
  combatDamageFirst: 'First-strike damage',
  combatDamage: 'Combat damage',
  endCombat: 'End of combat',
  main2: 'Main 2',
  end: 'End step',
  cleanup: 'Cleanup',
};
const PHASES = [
  { label: 'Beginning', steps: ['untap', 'upkeep', 'draw'] },
  { label: 'Main 1', steps: ['main1'] },
  {
    label: 'Combat',
    steps: ['beginCombat', 'declareAttackers', 'declareBlockers', 'assignDamage',
      'combatDamageFirst', 'combatDamage', 'endCombat'],
  },
  { label: 'Main 2', steps: ['main2'] },
  { label: 'End', steps: ['end', 'cleanup'] },
];
const COMBAT_GATES = ['declareAttackers', 'declareBlockers', 'assignDamage'];
const HAND_ACTIONS = ['playLand', 'cast'];
const DRAG_THRESHOLD = 6;

let state = null;
let previousState = null;
/** A legal action being filled in on the board (targets, X, combat choices). */
let pending = null;
let busy = false;
/** True until the first action of a user gesture is sent; that action is the undo checkpoint. */
let gestureFresh = false;
let gestureLabel = null;
/**
 * True only for the render that follows a new server state. Other renders
 * (choosing a target, hovering a choice) rebuild the same cards and must not
 * replay their enter/hit animations.
 */
let animateChanges = false;
let lastError = '';
let drawerTab = 'log';
let drag = null;
let suppressClickUntil = 0;

// ---------------------------------------------------------------- helpers

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== '') node.textContent = String(text);
  return node;
}

// Names people give their seats in "New game…" (hot-seat), kept on this
// device; a computer seat keeps its seat name.
const SEAT_NAMES_KEY = 'kitchen-table-seat-names';
let seatNames = (() => { try { return JSON.parse(localStorage.getItem(SEAT_NAMES_KEY)) ?? {}; } catch { return {}; } })();
// With two or more people at one screen, "You" and "Left" say nothing about
// who is who: an unnamed person's seat is "Player 1…4" (in turn order).
const hotSeat = () => players().filter((player) => !isAI(player)).length > 1;
function nameOf(player) {
  // Names tell people apart at one screen: a game against the computer says
  // "You", whatever name a hot-seat game left on this device.
  const named = !isAI(player) && hotSeat() && String(seatNames[player] ?? '').trim();
  if (named) return named;
  if (state?.game && !isAI(player) && PLAYER_NAME[player] && hotSeat()) return `Player ${players().indexOf(player) + 1}`;
  return PLAYER_NAME[player] ?? player;
}
const players = () => state?.game?.players ?? ['you', 'opponent'];
const isOut = (player) => (state?.game?.eliminated ?? []).includes(player);
const positionOf = (player) => (POSITIONS[players().length] ?? POSITIONS[2])[player] ?? 'top';
const objectsIn = (zone, player) => (state?.objects ?? [])
  .filter((object) => object.zone === zone && object.controller === player);
const cardOf = (id) => state?.game?.cards?.[id] ?? {};
const objectById = (id) => (state?.objects ?? []).find((object) => object.id === Number(id));
const actionsFor = (id) => (state?.legalActions ?? []).filter((action) => action.objectId === id);
const isCreature = (object) => (object.types ?? []).includes('creature');
const isLand = (object) => (object.types ?? []).includes('land');

// Free card placement was tried and removed; drop the positions it stored.
try { localStorage.removeItem('kitchen-table-placement'); } catch { /* storage blocked */ }

/** Seats played by the computer (chosen in "New game…"). */
const isAI = (player) => (state?.ai ?? []).includes(player);
/** The computer seat the game is waiting on, or null when a person must act. */
let aiActor = null;
/** The last person who acted: their hand stays at the bottom while the computer plays. */
let lastHuman = null;

/**
 * Hot-seat: the hand at the bottom edge belongs to whoever must act now. A
 * computer seat's hand is never shown while a person plays: the bottom keeps
 * the last person's hand (with only computer seats, the one acting).
 */
function handOwner() {
  const priority = state?.game?.freeCast?.player ?? state?.game?.priority;
  const humans = players().filter((player) => !isAI(player) && !isOut(player));
  if (priority && !isOut(priority) && !isAI(priority)) return priority;
  if (!humans.length) return priority && !isOut(priority) ? priority : 'you';
  return humans.includes(lastHuman) ? lastHuman : humans[0];
}

/**
 * A new state from the server. While a computer seat must act, its legal
 * actions are not offered on the table (nobody can play for it); the page
 * asks the server for its moves instead.
 */
function receive(next) {
  const actor = next.legalActions?.[0]?.player ?? null;
  aiActor = !next.game?.result && actor && (next.ai ?? []).includes(actor) ? actor : null;
  // The computer starts acting: remember the table as the person left it, for
  // the recap (and start its move line afresh).
  if (aiActor && !recapBase && state?.game && !state.game.result) {
    recapBase = state;
    lastAIMove = null;
  }
  if (aiActor) next.legalActions = [];
  else if (actor) {
    lastHuman = actor;
    // Plays payable by tapping mana join the table's actions; the server taps for them.
    next.legalActions = [...(next.legalActions ?? []), ...(next.payable ?? [])];
  }
  return next;
}

// ---------------------------------------------------------------- auto-pass
// A person with nothing to do passes priority by themselves, so a turn doesn't
// take a click per step. It stops where a decision makes sense:
//   - something of another player's on the stack that they can respond to
//     (their own spell or ability just resolves);
//   - their own main phases, when they have a play;
//   - another player's turn: their end step and their combat once attackers
//     are declared, when they have an instant-speed play.
// Decisions the rules require (attackers, blockers, answers, targets) always
// wait for them. "Has a play" comes from the server (`canAct`): an action
// besides passing, or a spell that becomes castable once they tap their mana.

const AUTO_PASS_KEY = 'kitchen-table-auto-pass';
const AUTO_PASS_MS = 140;
let autoPassOn = (() => { try { return localStorage.getItem(AUTO_PASS_KEY) !== 'off'; } catch { return true; } })();
let autoPassTimer = null;
/** After an undo, wait for the person to act before passing again. */
let autoPassHeld = false;
/** The turn the person asked to end with `End turn`: no more stops in it but answers to the stack. */
let endingTurn = null;
const endingMyTurn = (view, me) => endingTurn === view.game.turn && view.game.active === me;
/** The turn whose "nothing left to play" notice was shown. */
let autoPassNoticeTurn = null;

// Plays the person said not to stop for, this game ("Don't stop for Auntie
// Blyte's ability"): an ability always available is no reason to stop at
// every step of every other turn. Keyed by object and action type; a new game
// (a new seed) starts with none.
let ignoredStops = { seed: null, keys: new Set() };
function ignoredPlays() {
  const seed = state?.setup?.seed ?? null;
  if (ignoredStops.seed !== seed) ignoredStops = { seed, keys: new Set() };
  return ignoredStops.keys;
}
const stopKey = (action) => `${action.objectId}:${action.type}`;

/** What the person to act could do besides passing, grouped by what the prompt calls it. */
function playEntries(view = state) {
  const me = (view.legalActions ?? []).find((action) => action.type === 'pass')?.player;
  const ignored = ignoredPlays();
  const entries = [];
  for (const action of view.legalActions ?? []) {
    if (action.player !== me || action.mana || action.type === 'pass') continue;
    const name = objectById(action.objectId)?.name;
    if (!name || ignored.has(stopKey(action))) continue;
    const label = action.type === 'activate' || action.type === 'loyalty' ? `${name}'s ability` : name;
    const entry = entries.find((item) => item.label === label) ?? (entries.push({ label, keys: new Set() }), entries.at(-1));
    entry.keys.add(stopKey(action));
  }
  return entries;
}

// "Stops: when it matters": on other players' turns, auto-pass stops only
// when the person is attacked, or a spell or ability of someone else's targets
// them or something they control. Spells without targets (a sweeper) and the
// end step pass by. Remembered on this device.
const STOPS_KEY = 'kitchen-table-stops';
// "When it matters" unless the person chose every stop: the noisier mode was
// the default and both reviews counted it as the main source of clicks.
let fewerStops = (() => { try { return localStorage.getItem(STOPS_KEY) !== 'all'; } catch { return true; } })();

/** Whether `item` (a stack item) targets `me` or something `me` controls. */
const targetsMe = (item, me) => Object.values(item?.targets ?? {}).flat()
  .some((value) => value === me || (typeof value === 'number' && objectById(value)?.controller === me));

/** Whether any attacker attacks `me` (or a planeswalker of `me`'s). */
function attackedMe(game, me) {
  const targets = game.combat?.attackTargets ?? {};
  return (game.combat?.attackers ?? []).some((id) => {
    const target = targets[id];
    return target == null ? players().filter((player) => !isOut(player)).length === 2 && game.active !== me
      : target === me || (typeof target === 'number' && objectById(target)?.controller === me);
  });
}

function renderStops() {
  const button = $('stops');
  button.textContent = fewerStops ? 'Stops: when it matters' : 'Stops: all';
  button.setAttribute('aria-pressed', String(fewerStops));
  button.title = fewerStops
    ? 'On other players\' turns, auto-pass stops only when you are attacked or a spell or ability targets you or your permanents. Click for every stop.'
    : 'On other players\' turns, auto-pass stops whenever you could play something. Click to stop only when it matters to you.';
}

renderStops();

$('stops').addEventListener('click', () => {
  fewerStops = !fewerStops;
  try { localStorage.setItem(STOPS_KEY, fewerStops ? 'matters' : 'all'); } catch { /* storage blocked */ }
  renderStops();
  if (state) {
    render();
    scheduleAutoPass();
  }
});

// Remembered answers, this game: "Always No for Mana Vault", "Always Yes for
// Angelheart Vial". A yes/no a card asks every turn is answered by itself
// from then on (a "may pay" Yes that can't be paid is answered No). Keyed by
// seat, the asking card's name and the question; a new seed starts empty.
// Kept for the tab's session, so a reload keeps them.
const ANSWERS_KEY = 'kitchen-table-answers';
let rememberedAnswers = { seed: undefined, answers: new Map() };
function answersBook() {
  const seed = state?.setup?.seed ?? null;
  if (rememberedAnswers.seed !== seed) {
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(ANSWERS_KEY)); } catch { /* storage blocked */ }
    rememberedAnswers = { seed, answers: new Map(saved?.seed === seed ? saved.answers : []) };
  }
  return rememberedAnswers.answers;
}
function saveAnswers() {
  try { sessionStorage.setItem(ANSWERS_KEY, JSON.stringify({ seed: rememberedAnswers.seed, answers: [...rememberedAnswers.answers] })); } catch { /* storage blocked */ }
}
const answerKey = (action) => `${action.player}|${action.source}|${action.prompt}`;

/** The yes/no answer to send by itself for the question on screen, or null. */
function rememberedAnswer() {
  const ask = (state?.legalActions ?? []).find((action) => action.type === 'answerChoice' && action.kind === 'yesNo');
  if (!ask) return null;
  const value = answersBook().get(answerKey(ask));
  if (value == null) return null;
  return { ...ask, value: value && !ask.cantPay };
}

/** Whether the person to act should get to decide here (see above). */
function autoPassStops(view) {
  const me = (view.legalActions ?? []).find((action) => action.type === 'pass')?.player;
  const { game } = view;
  const top = view.stack?.at(-1);
  // On another player's turn (or their spell on the stack), plays the person
  // said not to stop for don't count.
  const people = players().filter((player) => !isAI(player) && !isOut(player));
  // Hot-seat, while this person's hand is behind the panel: whether they stop
  // must not depend on what they could play, or the "may respond" panel would
  // tell the others they hold an instant (and its absence that they don't).
  // Once they have the screen, nothing is given away.
  const covered = people.length > 1 && people.includes(me) && shownHand.seat !== me;
  const others = (view.canAct && playEntries(view).length > 0) || covered;
  // "Stops: when it matters": only someone else's spell or ability aimed at the person or theirs.
  if (top) return top.controller !== me && others && (!fewerStops || targetsMe(top, me));
  // Hot-seat: a person's own turn never passes unseen. Their first main phase
  // waits for them to take the screen and see what they drew.
  if (covered && game.active === me && game.step === 'main1') return true;
  if ((!view.canAct && !(covered && game.active !== me)) || endingMyTurn(view, me)) return false;
  if (game.active === me) return game.step === 'main1' || game.step === 'main2';
  if (!others) return false;
  // Combat only matters when someone attacks: "declares 0 attackers" is no reason to stop.
  const attacking = (game.combat?.attackers?.length ?? 0) > 0;
  // "Stops: when it matters": only an attack on the person (no end step).
  if (fewerStops) {
    return attackedMe(game, me) && (game.step === 'declareBlockers'
      || (game.step === 'declareAttackers' && Boolean(game.combat?.attackersDeclared)));
  }
  return game.step === 'end'
    || (game.step === 'declareBlockers' && attacking)
    || (game.step === 'declareAttackers' && Boolean(game.combat?.attackersDeclared) && attacking);
}

/** What the person could do right now besides passing, by card name (for the prompt). */
function availablePlays() {
  return playEntries().map((entry) => entry.label);
}

/** A stop on someone else's turn or spell, which the person may choose to skip from now on. */
function othersStop() {
  if (!state || pending || aiActor || !autoPassOn || state.game.result) return false;
  const me = (state.legalActions ?? []).find((action) => action.type === 'pass')?.player;
  if (!me || (state.legalActions ?? []).some((action) => COMBAT_GATES.includes(action.type))) return false;
  const top = state.stack?.at(-1);
  return top ? top.controller !== me : state.game.active !== me;
}

/** "You can play: Lightning Bolt, Auntie Blyte's ability." for a stop the person didn't ask for. */
function playsNote() {
  const names = availablePlays();
  if (!names.length) return '';
  const shown = names.slice(0, 3).join(', ');
  return ` You can play: ${shown}${names.length > 3 ? ` and ${names.length - 3} more` : ''}.`;
}

/** The pass to make for the person to act now, or null when they decide. */
function autoPassAction() {
  // A question the person said to always answer the same way (any setting of
  // auto-pass). In hot-seat only for the person who has the screen; this must
  // not call handView, which itself asks autoPassAction (no recursion).
  const screenHolder = !hotSeat() || handOwner() === shownHand.seat;
  if (state && !aiActor && !state.game.result && !autoPassHeld && screenHolder) {
    const remembered = rememberedAnswer();
    if (remembered) return remembered;
  }
  if (!autoPassOn || autoPassHeld || !state || aiActor || pending || state.game.result) return null;
  // Never pass without knowing: a server older than auto-pass sends no `canAct`.
  if (typeof state.canAct !== 'boolean') return null;
  // The welcome is up: nothing is being played yet.
  if (state.welcome) return null;
  const actions = state.legalActions ?? [];
  // A combat declaration with nothing to choose (no creature can attack or block).
  const gate = actions.find((action) => COMBAT_GATES.includes(action.type));
  if (gate) {
    if (!actionNeedsInput(gate)) return defaultPayload(gate);
    // `End turn` declares no attackers (unless one must attack, 508.1d).
    const forced = (gate.candidates ?? []).some((candidate) => candidate.mustAttack);
    return gate.type === 'declareAttackers' && !forced && endingMyTurn(state, gate.player) ? defaultPayload(gate) : null;
  }
  const pass = actions.find((action) => action.type === 'pass');
  // Only plain priority: any other required decision has no pass.
  if (!pass || actions.some((action) => ['answerChoice', 'putTrigger', 'declineFreeCast', 'declineWard', 'keepHand', 'bottomCards'].includes(action.type))) return null;
  return autoPassStops(state) ? null : pass;
}

/** Whether a pass is already waiting to be sent (see render's check). */
let autoPassQueued = false;
/**
 * Leaving the person's own main phase is not instant: a short beat, with a
 * `Stay` button, so they see what they just did and can keep the phase (to
 * attack, or to hold mana) without reaching for Undo.
 */
const AUTO_PASS_BEAT_MS = 1400;
let autoPassBeat = false;

/** The pass about to leave the person's own main phase (nothing left to play there). */
function leavingOwnMain(view, pass) {
  const { game } = view;
  return Boolean(pass) && pass.type === 'pass' && game.active === pass.player && !view.stack?.length
    && (game.step === 'main1' || game.step === 'main2') && !endingMyTurn(view, pass.player);
}

/**
 * Cards `player` may play from exile this turn (Jeska's Will, impulse draw)
 * that are still in exile: leaving the main phase loses them, so the beat is
 * longer and names them.
 */
function exiledToPlay(player) {
  return Object.entries(state.game.playFromExile ?? {})
    .filter(([id, permit]) => permit.player === player && objectById(Number(id))?.zone === 'exile')
    .map(([id]) => objectById(Number(id))?.name)
    .filter(Boolean);
}
const AUTO_PASS_EXILE_BEAT_MS = 4000;

/** `Move on now`: skip the rest of the beat. */
let beatSkipped = false;
function moveOnNow() {
  beatSkipped = true;
  scheduleAutoPass();
  if (state) renderControls();
}

/** `Stay`: keep this main phase; auto-pass waits until the person acts. */
function stayInPhase() {
  window.clearTimeout(autoPassTimer);
  autoPassQueued = false;
  autoPassBeat = false;
  autoPassHeld = true;
  render();
}

function scheduleAutoPass() {
  window.clearTimeout(autoPassTimer);
  autoPassQueued = false;
  autoPassBeat = false;
  const next = autoPassAction();
  if (!next) return;
  autoPassQueued = true;
  autoPassBeat = leavingOwnMain(state, next) && !beatSkipped;
  beatSkipped = false;
  // Exiled cards still playable this turn: a longer beat that names them.
  const exiled = autoPassBeat ? exiledToPlay(next.player) : [];
  if (exiled.length) showHint(`In exile, playable this turn but not right now (mana, or a land already played): ${exiled.join(', ')}. Stay to keep the phase.`);
  const delay = exiled.length ? AUTO_PASS_EXILE_BEAT_MS : autoPassBeat ? AUTO_PASS_BEAT_MS : AUTO_PASS_MS;
  if (autoPassBeat && state) renderControls();
  autoPassTimer = window.setTimeout(async () => {
    autoPassQueued = false;
    autoPassBeat = false;
    // A click, a drag or a dialog in progress: try again shortly.
    if (busy || drag?.active || document.querySelector('dialog[open]')) {
      scheduleAutoPass();
      return;
    }
    const pass = autoPassAction();
    if (!pass) return;
    // Leaving the person's own main phase because nothing is left to play:
    // say so, and keep an undo point there so they can go back to it.
    const { game } = state;
    const leavingMain = leavingOwnMain(state, pass);
    // Once per turn: leaving main 1 already says the turn is moving on.
    if (leavingMain && autoPassNoticeTurn !== game.turn) {
      autoPassNoticeTurn = game.turn;
      showHint(game.step === 'main2'
        ? 'Nothing left to play: your turn ends. Undo to stay in your main phase.'
        : 'Nothing left to play: on to combat. Undo to go back to your main phase.');
    }
    busy = true;
    aiShowedMove = false;
    // A remembered answer replaces the question's own selection, and says so.
    if (pass.type === 'answerChoice') {
      pending = null;
      showHint(`${String(pass.source).split(/[,:]/)[0]}: answered ${pass.value ? 'Yes' : 'No'} by itself (a saved answer). To change it: Log › Saved answers.`);
    }
    try {
      const result = await api('/api/action', leavingMain
        ? { action: pass, checkpoint: true, label: `Auto-pass (${game.step === 'main2' ? 'end of turn' : 'leave main phase'})` }
        : { action: pass, checkpoint: false });
      adopt(result.state, result.error);
    } catch (error) {
      lastError = error.message;
    } finally {
      busy = false;
      if (state) renderControls();
    }
  }, delay);
}

function renderAutoPass() {
  const button = $('auto-pass');
  const unsupported = state && typeof state.canAct !== 'boolean';
  button.textContent = unsupported ? 'Auto-pass: restart the server' : `Auto-pass: ${autoPassOn ? 'on' : 'off'}`;
  button.title = unsupported
    ? 'This server is older than auto-pass: restart node scripts\\serve-game.js'
    : 'Pass priority by yourself when you have nothing to do';
  button.setAttribute('aria-pressed', String(autoPassOn && !unsupported));
}

$('auto-pass').addEventListener('click', () => {
  autoPassOn = !autoPassOn;
  try { localStorage.setItem(AUTO_PASS_KEY, autoPassOn ? 'on' : 'off'); } catch { /* storage blocked */ }
  renderAutoPass();
  scheduleAutoPass();
});

// ---------------------------------------------------------------- computer seats

/**
 * "While you waited": the table as the person left it when the computer
 * started acting, the computer's moves since, and the lines shown once the
 * person has a real decision again (until they act or close it).
 */
let recapBase = null;
let recapMoves = [];
let recap = null;

/** Log messages added between two states (the log keeps only its last 300; `logSeq` counts them all). */
function newLogEntries(before, after) {
  const added = (after.game.logSeq ?? 0) - (before.game.logSeq ?? 0);
  const log = after.game.log ?? [];
  if (!(added > 0)) return [];
  return log.slice(-Math.min(added, log.length)).map((entry) => entry.text ?? entry);
}

/**
 * One log message as a recap line in the players' own words, or null for the
 * mechanics nobody needs (priority passes, mana, resolutions). Attacks come
 * from the computer's move, which names the attackers.
 */
function recapLine(text, me, attacks) {
  const seat = (key) => (PLAYER_NAME[key] ? nameOf(key) : null);
  const target = (key) => (key === me ? 'you' : seat(key) ?? key);
  let match;
  if ((match = /^(\w+) casts (.+?)(?: from the command zone.*| with flashback| from exile)?$/.exec(text)) && seat(match[1])) {
    return `${seat(match[1])} cast ${match[2]}.`;
  }
  if ((match = /^(\w+) declares (\d+) attackers?$/.exec(text)) && seat(match[1]) && Number(match[2]) > 0) {
    const move = attacks.find((entry) => entry.player === match[1] && entry.type === 'declareAttackers');
    attacks.splice(attacks.indexOf(move), 1);
    return move ? `${seat(match[1])}: ${move.label}.` : `${seat(match[1])} attacked with ${match[2]}.`;
  }
  if ((match = /^(.+) (?:deals|tramples) (\d+) combat damage to (.+)$/.exec(text))) return `${match[1]} hit ${target(match[3])} for ${match[2]}.`;
  if ((match = /^(.+) deals (\d+) damage to (.+)$/.exec(text))) return `${match[1]} dealt ${match[2]} damage to ${target(match[3])}.`;
  if ((match = /^(.+) dies with /.exec(text))) return `${match[1]} died.`;
  if ((match = /^(\w+) sacrifices (.+?)(?: for .+)?$/.exec(text)) && seat(match[1])) return `${seat(match[1])} sacrificed ${match[2]}.`;
  if ((match = /^(\w+) discards (.+?)(?: for .+)?$/.exec(text)) && seat(match[1])) return `${seat(match[1])} discarded ${match[2]}.`;
  return null;
}

/**
 * What changed for the person since their last move: life totals first, then
 * what happened in order and why (casts, attacks, damage and its source,
 * deaths), then any of their permanents that left in a way the log didn't say.
 */
function buildRecap(before, after, moves, me = lastHuman ?? 'you') {
  const life = players()
    .filter((player) => before.life?.[player] != null && before.life[player] !== after.life?.[player])
    .map((player) => `${nameOf(player)} ${before.life[player]} → ${after.life[player]}`);
  const attacks = moves.filter((move) => move.type === 'declareAttackers');
  const events = newLogEntries(before, after).map((text) => recapLine(text, me, attacks)).filter(Boolean);
  const where = {
    graveyard: 'went to the graveyard', exile: 'was exiled', hand: 'returned to the hand',
    library: 'went into a library', command: 'went to the command zone',
  };
  for (const object of before.objects ?? []) {
    if (object.zone !== 'battlefield' || object.controller !== me) continue;
    const now = after.objects?.find((entry) => entry.id === object.id);
    if (now?.zone === 'battlefield' && now.controller === me) continue;
    if (events.some((line) => line.startsWith(`${object.name} died`) || line.includes(`sacrificed ${object.name}`))) continue;
    const fate = !now ? 'is gone'
      : now.zone === 'battlefield' ? `is now controlled by ${nameOf(now.controller)}`
        : where[now.zone] ?? `went to the ${now.zone}`;
    events.push(`Your ${object.name} ${fate}.`);
  }
  if (!life.length && !events.length) return null;
  return { life: life.length ? `Life: ${life.join(' · ')}` : null, events, expanded: false, turn: after.game.turn, viewer: me };
}

/** Once the person has a real decision again, turn what the computer did into the recap. */
function settleRecap() {
  if (!recapBase || aiActor || (!state.game.result && autoPassAction())) return;
  // Nothing new since: the recap on screen stays (an empty one used to replace it).
  const next = buildRecap(recapBase, state, recapMoves);
  if (next) recap = next;
  recapBase = null;
  recapMoves = [];
}

/** A pause after a computer move worth watching (a play, an attack); passes need none. */
const AI_DELAY_MS = 650;
const AI_PASS_DELAY_MS = 60;
let aiTimer = null;
let aiInFlight = false;
/** Whether the computer's last batch had something to see (not only passes and mana). */
let aiShowedMove = false;

function scheduleAI(delay = aiShowedMove ? AI_DELAY_MS : AI_PASS_DELAY_MS) {
  window.clearTimeout(aiTimer);
  if (!aiActor) return;
  aiTimer = window.setTimeout(stepAI, delay);
}

/** One batch of computer moves (its mana, then one play; or passes until something resolves). */
async function stepAI() {
  if (!aiActor || aiInFlight) return;
  // Wait for a dialog, a drag or a click in progress.
  if (busy || drag?.active || document.querySelector('dialog[open]')) {
    scheduleAI(400);
    return;
  }
  aiInFlight = true;
  let result = null;
  try {
    result = await api('/api/ai/step', {});
  } catch (error) {
    lastError = `Computer player: ${error.message}`;
    renderPrompt();
  } finally {
    aiInFlight = false;
  }
  if (!result) return;
  aiShowedMove = (result.applied ?? []).some((move) => move.type !== 'pass' && !/: Add\b|→ \{/.test(move.label ?? ''));
  announceAIMoves(result.applied ?? []);
  adopt(result.state, result.error ? `Computer player: ${result.error}` : '');
}

/** A toast for each computer move worth seeing (not passes or mana). */
/** The computer's latest move worth seeing, for the centre line while it plays. */
let lastAIMove = null;

function announceAIMoves(applied) {
  for (const move of applied) {
    if (move.type === 'pass' || /: Add\b|→ \{/.test(move.label ?? '')) continue;
    recapMoves.push(move);
    lastAIMove = { player: move.player, label: move.label };
    const toast = el('div', `toast ai seat-${move.player}`);
    toast.append(el('strong', '', `${nameOf(move.player)} (AI)`), el('span', '', move.label));
    els.toasts.append(toast);
    window.setTimeout(() => toast.remove(), 2600);
  }
}

// ---------------------------------------------------------------- network

/**
 * Browser build (scripts/build-static.js marks the page `data-mode="static"`):
 * the game runs in a Web Worker in this tab, answering the same requests the
 * local server answers. Null when a server runs the game.
 */
const TAB_KEY = 'kitchen-table-tab';

/**
 * This tab's id, for its own save (see game/worker.js). It lives in
 * sessionStorage, so a reload keeps it; a duplicated tab copies
 * sessionStorage, so each tab also holds a lock named after its id, and a tab
 * that finds the lock taken picks a new id.
 */
async function claimTab() {
  const fresh = () => Math.random().toString(36).slice(2, 10);
  let id = null;
  try { id = sessionStorage.getItem(TAB_KEY); } catch { /* storage blocked */ }
  for (let tries = 0; tries < 3; tries++) {
    id ||= fresh();
    if (!navigator.locks) break;
    const held = await new Promise((resolve) => {
      navigator.locks.request(`kitchen-table-tab:${id}`, { ifAvailable: true }, (lock) => {
        resolve(Boolean(lock));
        // Held for as long as the tab is open.
        return lock ? new Promise(() => {}) : undefined;
      });
    });
    if (held) break;
    id = null;
  }
  id ||= fresh();
  try { sessionStorage.setItem(TAB_KEY, id); } catch { /* storage blocked */ }
  return id;
}

const localGame = document.documentElement.dataset.mode === 'static' ? (() => {
  const worker = claimTab().then((tab) => {
    const started = new Worker(`/game/worker.js?tab=${encodeURIComponent(tab)}`, { type: 'module' });
    started.addEventListener('message', onMessage);
    started.addEventListener('error', onError);
    return started;
  });
  const waiting = new Map();
  let next = 0;
  function onMessage({ data }) {
    const entry = waiting.get(data.id);
    waiting.delete(data.id);
    entry?.(data);
  }
  function onError(event) {
    for (const resolve of waiting.values()) resolve({ status: 500, body: { error: event.message || 'The game could not start' } });
    waiting.clear();
  }
  return (url, body) => new Promise((resolve) => {
    const parsed = new URL(url, location.href);
    const id = next++;
    waiting.set(id, resolve);
    worker.then((started) => started.postMessage({
      id,
      method: body === undefined ? 'GET' : 'POST',
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams),
      body: body ?? {},
    }));
  });
})() : null;

async function api(url, body) {
  if (localGame) {
    const { status, body: data } = await localGame(url, body);
    if (status >= 400) throw new Error(data?.error ?? `${status} ${url}`);
    return data;
  }
  const init = body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  const response = await fetch(url, init);
  let data = null;
  try { data = await response.json(); } catch { /* empty body */ }
  if (!response.ok) throw new Error(data?.error ?? `${response.status} ${url}`);
  return data;
}

function adopt(next, error = '', { quiet = false } = {}) {
  previousState = quiet ? null : state;
  // A new game or an undo starts over: no recap of the old table.
  if (quiet) {
    recapBase = null;
    recapMoves = [];
    recap = null;
  }
  state = receive(next);
  settleRecap();
  lastError = error ?? '';
  if (!quiet) announceChanges();
  const boxes = quiet ? null : captureBoxes();
  const shot = quiet ? null : captureShot();
  animateChanges = !quiet;
  render();
  animateChanges = false;
  // A resolving spell fires at its targets first, then burns or flies away.
  const volley = runMissiles(shot);
  runFlights(boxes, { burnDelay: volley });
  // Decisions the rules require right now open by themselves: the mulligan's
  // bottom cards, a question while something resolves, a trigger's targets.
  const required = (state.legalActions ?? []).find((a) => ['bottomCards', 'answerChoice', 'putTrigger'].includes(a.type));
  if (required && !pending) startPending(required);
  // A free cast from exile (cascade, Tibalt's Trickery): show the exiled cards.
  const free = state.game.freeCast;
  if (free && !aiActor && !(zoneView?.zone === 'exile' && zoneView.player === free.player)) openZoneView('exile', free.player);
  scheduleAI();
  scheduleAutoPass();
}

/** Send one action; resolves to true when the server accepted it. */
async function post(action) {
  const checkpoint = gestureFresh;
  gestureFresh = false;
  const label = checkpoint ? (gestureLabel ?? action.label) : undefined;
  aiShowedMove = false;
  const result = await api('/api/action', { action, checkpoint, label });
  adopt(result.state, result.error);
  return !result.error;
}

/**
 * Wrap a user gesture: one request chain at a time, errors shown, never
 * thrown. `label` names the gesture in the undo button; a function receives
 * the current state so labels like "Resolve Lightning Bolt" stay exact.
 */
function guarded(fn, label = null) {
  return async (...args) => {
    if (busy) return;
    busy = true;
    gestureFresh = true;
    // The person acted: auto-pass may pass for them again (and any other click replaces `End turn`).
    autoPassHeld = false;
    endingTurn = null;
    // The recap stays through the person's own clicks (answering a trigger
    // used to wipe what the computer did); it goes when the turn changes
    // (see renderRecap) or with its ×.
    window.clearTimeout(autoPassTimer);
    gestureLabel = typeof label === 'function' ? label(state) : label;
    hideMenu();
    renderControls();
    try {
      await fn(...args);
    } catch (error) {
      lastError = error.message;
    } finally {
      busy = false;
      gestureFresh = false;
      gestureLabel = null;
      // A rejected play never takes off: drop the held copy.
      releaseGhost();
      launchFrom = null;
      // The board was already drawn by each response; redrawing it here would
      // restart the cards' enter/hit animations. Only buttons and messages change.
      if (state && !drag?.active) {
        renderPrompt();
        renderControls();
        renderDrawer();
      }
    }
  };
}

// ---------------------------------------------------------------- action flow

/** Explicit "no choice" payloads: no attackers, no blockers, printed blocker order. */
function defaultPayload(action) {
  if (action.type === 'declareAttackers') return { ...action, attackers: [] };
  if (action.type === 'declareBlockers') {
    return {
      ...action,
      blocks: Object.fromEntries((action.attackers ?? []).map((a) => [String(a.id), []])),
    };
  }
  if (action.type === 'assignDamage') {
    return {
      ...action,
      order: Object.fromEntries((action.attackers ?? []).map((a) => [
        String(a.id), (a.blockers ?? []).map((b) => b.id),
      ])),
    };
  }
  return { ...action };
}

/** A chosen target, by name: a seat ("Ana (yourself)" for the caster), a permanent, or a spell on the stack. */
function targetName(action, value) {
  if (typeof value === 'string' && PLAYER_NAME[value]) return value === action.player ? `${nameOf(value)} (yourself)` : nameOf(value);
  if (typeof value === 'number') return objectById(value)?.name ?? `#${value}`;
  const option = (action.fields ?? []).flatMap((field) => field.options ?? []).find((entry) => entry.value === value);
  return option?.label ?? String(value);
}

function actionNeedsInput(action) {
  if (!action) return false;
  if (action.type === 'declareAttackers') return (action.candidates?.length ?? 0) > 0;
  if (action.type === 'declareBlockers') {
    return (action.attackers ?? []).some((a) => (a.candidates?.length ?? 0) > 0);
  }
  if (action.type === 'assignDamage') {
    return (action.attackers ?? []).some((a) => (a.blockers?.length ?? 0) > 1);
  }
  if (action.xPaid != null) return true;
  if (['answerChoice', 'putTrigger'].includes(action.type)) return true;
  // Non-mana costs (discard, sacrifice, X counters) are picked on the board.
  if ((action.costChoices ?? []).some((choice) => choice.kind === 'x' || (choice.options?.length ?? 0) > choice.min)) return true;
  // A spell or ability with a target always shows it before it goes: with a
  // single legal one it is chosen already, and the button names it (one click
  // on Tibalt's Trickery must not counter the only spell on the stack unseen).
  return (action.fields ?? []).length > 0;
}

function startPending(action, targets = {}) {
  pending = {
    action: { ...action },
    targets: { ...targets },
    attackers: new Set(),
    attackTargets: {},
    defender: action.defenders?.[0] ?? null,
    blocks: Object.fromEntries((action.attackers ?? []).map((a) => [String(a.id), []])),
    order: Object.fromEntries((action.attackers ?? []).map((a) => [
      String(a.id), (a.blockers ?? []).map((b) => b.id),
    ])),
    selectedBlocker: null,
    bottom: new Set(),
    // Picks for non-mana costs, keyed like action.costChoices[].key.
    costs: {},
    // The answer being built for an answerChoice action.
    answer: action.type === 'answerChoice' && ['objects', 'options', 'multiple'].includes(action.kind) ? [] : null,
  };
  // 508.1d: creatures that attack each combat if able start declared.
  for (const candidate of action.candidates ?? []) {
    if (candidate.mustAttack && action.type === 'declareAttackers') {
      pending.attackers.add(candidate.id);
      pending.attackTargets[candidate.id] = pending.defender;
    }
  }
  // Single-option fields are not a choice; fill them so only real decisions remain.
  for (const field of action.fields ?? []) {
    if (field.multiple) pending.targets[field.opId] ??= [];
    else if (field.options?.length === 1 && pending.targets[field.opId] == null) {
      pending.targets[field.opId] = field.options[0].value;
    }
  }
  // A cost whose every option must be used (discard your only card) isn't a choice either.
  for (const choice of action.costChoices ?? []) {
    if (choice.kind !== 'x' && choice.options.length === choice.min) {
      pending.costs[choice.key] = choice.options.map((option) => option.value);
    }
  }
  lastError = '';
  render();
  // A card dropped on the table that still needs a target flies up to the spotlight to wait.
  if (launchFrom?.id === action.objectId && !reducedMotion.matches) {
    const landing = document.querySelector(`#spotlight [data-spot-id="${action.objectId}"]`);
    const to = boxOf(landing);
    const image = cardOf(action.objectId).image;
    if (to && image) {
      els.spotlight.classList.remove('enter');
      flyCard(image, launchFrom.box, to, landing);
    }
    launchFrom = null;
  }
  releaseGhost();
}

function cancelPending() {
  // These are required by the rules; there is nothing to cancel back to.
  if (['bottomCards', 'answerChoice', 'putTrigger'].includes(pending?.action.type)) return;
  pending = null;
  lastError = '';
  render();
}

/** The first single target still to choose. */
function openSingleField() {
  if (!pending) return null;
  return (pending.action.fields ?? []).find((field) => !field.multiple && pending.targets[field.opId] == null) ?? null;
}

/**
 * The target field being chosen: a single one still empty, else an "up to N"
 * field (it stays open so picks can be toggled until the action is sent).
 */
function pendingField() {
  if (!pending) return null;
  return openSingleField() ?? (pending.action.fields ?? []).find((field) => field.multiple) ?? null;
}

/** Every target chosen: singles filled, "up to N" picks within min..max. */
function targetsChosen() {
  if (!pending) return false;
  return !openSingleField() && (pending.action.fields ?? []).filter((field) => field.multiple)
    .every((field) => {
      const count = pending.targets[field.opId]?.length ?? 0;
      return count >= field.min && count <= field.max;
    });
}

/** The first non-mana cost still to choose (after every target is chosen, 601.2c then 601.2h). */
function pendingCost() {
  if (!pending || !targetsChosen()) return null;
  return (pending.action.costChoices ?? []).find((choice) => {
    const picked = pending.costs[choice.key];
    if (choice.kind === 'x') return !Number.isInteger(picked);
    return (picked?.length ?? 0) < choice.min;
  }) ?? null;
}

function answerComplete() {
  const { action } = pending;
  if (['objects', 'options', 'multiple'].includes(action.kind)) {
    return pending.answer.length >= action.min && pending.answer.length <= action.max;
  }
  return pending.answer != null;
}

function pendingComplete() {
  if (!pending) return false;
  if (COMBAT_GATES.includes(pending.action.type)) return true;
  if (pending.action.type === 'bottomCards') return pending.bottom.size === pending.action.count;
  if (pending.action.type === 'answerChoice') return answerComplete();
  return targetsChosen() && !pendingCost();
}

/** Toggle one pick in a list capped at `max` (a single pick replaces the previous one). */
function togglePick(list, value, max) {
  if (list.includes(value)) return list.filter((entry) => entry !== value);
  if (max === 1) return [value];
  return list.length < max ? [...list, value] : list;
}

/** Answer a resolution question at once (yes/no) or after the picks are complete. */
function sendAnswer(value) {
  if (pending?.action.type !== 'answerChoice') return;
  const action = { ...pending.action, value };
  pending = null;
  sendAction(action);
}

const submitPending = guarded(async () => {
  if (!pending || !pendingComplete()) return;
  const action = { ...pending.action };
  if (action.type === 'answerChoice') action.value = pending.answer;
  if ((action.costChoices ?? []).length) action.costs = { ...pending.costs };
  if (action.xPaid != null) action.xPaid = Number(pending.targets.__x ?? action.xPaid ?? 0);
  if ((action.fields ?? []).length) {
    action.targets = Object.fromEntries(Object.entries(pending.targets).filter(([key]) => key !== '__x'));
  }
  if (action.type === 'declareAttackers') {
    action.attackers = [...pending.attackers];
    action.attackTargets = Object.fromEntries(action.attackers.map((id) => [id, pending.attackTargets[id]]));
  }
  if (action.type === 'declareBlockers') action.blocks = { ...pending.blocks };
  if (action.type === 'assignDamage') action.order = { ...pending.order };
  if (action.type === 'bottomCards') action.cards = [...pending.bottom];
  pending = null;
  await post(action);
});

/** Targets and X are asked on the board; anything already determined is sent at once. */
const runAction = guarded(async (action, targets = {}) => {
  if (pending) return;
  const filled = { ...targets };
  for (const field of action.fields ?? []) {
    if (filled[field.opId] == null && field.options?.length === 1 && !field.multiple) filled[field.opId] = field.options[0].value;
  }
  const open = (action.fields ?? []).some((field) => filled[field.opId] == null);
  const costs = {};
  let costOpen = false;
  for (const choice of action.costChoices ?? []) {
    if (choice.kind !== 'x' && choice.options.length === choice.min) costs[choice.key] = choice.options.map((o) => o.value);
    else costOpen = true;
  }
  // Targets filled in by themselves (a single legal one) are shown before the
  // spell goes: the button names it ("Cast Giant Growth → Grizzly Bears").
  const unseen = (action.fields ?? []).some((field) => targets[field.opId] == null);
  if (action.xPaid != null || open || costOpen || unseen) {
    startPending(action, filled);
    return;
  }
  const payload = defaultPayload(action);
  if ((action.fields ?? []).length) payload.targets = filled;
  if ((action.costChoices ?? []).length) payload.costs = costs;
  await post(payload);
});

function pickTarget(value) {
  const field = pendingField();
  if (!field) return;
  if (field.multiple) {
    // "up to N": toggle picks; sent with the action's button.
    pending.targets[field.opId] = togglePick(pending.targets[field.opId] ?? [], value, field.max);
    render();
    return;
  }
  pending.targets[field.opId] = value;
  // Aimed at the caster: not sent on the click, the button says "→ Ana
  // (yourself)" and waits (a misclick on one's own seat is easy to make).
  const atSelf = value === pending.action.player;
  if (pendingComplete() && pending.action.xPaid == null && !atSelf) submitPending();
  else render();
}

function validObjectIds() {
  if (!pending) return new Set();
  const { action } = pending;
  if (action.type === 'declareAttackers') return new Set((action.candidates ?? []).map((c) => c.id));
  if (action.type === 'bottomCards') return new Set((action.options ?? []).map((o) => o.value));
  if (action.type === 'answerChoice') {
    return action.kind === 'objects' ? new Set(action.options.map((o) => o.value)) : new Set();
  }
  const cost = pendingCost() ?? (!pendingField()
    ? (action.costChoices ?? []).find((choice) => choice.kind !== 'x' && (pending.costs[choice.key]?.length ?? 0) < choice.max)
    : null);
  if (cost && cost.kind !== 'x') return new Set(cost.options.map((o) => o.value));
  if (action.type === 'declareBlockers') {
    const ids = new Set();
    for (const attacker of action.attackers ?? []) {
      if (pending.selectedBlocker != null) ids.add(attacker.id);
      for (const candidate of attacker.candidates ?? []) ids.add(candidate.id);
    }
    return ids;
  }
  const field = pendingField();
  return new Set((field?.options ?? []).filter((o) => typeof o.value === 'number').map((o) => o.value));
}

function validPlayers() {
  if (pending?.action.type === 'declareAttackers') return new Set(pending.action.defenders ?? []);
  const field = pendingField();
  return new Set((field?.options ?? []).filter((o) => typeof o.value === 'string').map((o) => o.value));
}

function chosenObjectIds() {
  const ids = new Set();
  if (!pending) return ids;
  for (const [key, value] of Object.entries(pending.targets)) {
    if (key === '__x') continue;
    for (const entry of [value].flat()) if (typeof entry === 'number') ids.add(entry);
  }
  if (pending.action.type === 'declareAttackers') for (const id of pending.attackers) ids.add(id);
  if (pending.action.type === 'bottomCards') for (const id of pending.bottom) ids.add(id);
  if (pending.action.type === 'answerChoice' && Array.isArray(pending.answer)) {
    for (const id of pending.answer) if (typeof id === 'number') ids.add(id);
  }
  for (const picked of Object.values(pending.costs ?? {})) {
    if (Array.isArray(picked)) for (const id of picked) ids.add(id);
  }
  if (pending.action.type === 'declareBlockers') {
    for (const [attackerId, list] of Object.entries(pending.blocks)) {
      for (const id of list) ids.add(id);
      if (list.length) ids.add(Number(attackerId));
    }
    if (pending.selectedBlocker != null) ids.add(pending.selectedBlocker);
  }
  return ids;
}

function blockedAttackerOf(blockerId) {
  if (!pending) return null;
  const entry = Object.entries(pending.blocks).find(([, ids]) => ids.includes(blockerId));
  return entry ? Number(entry[0]) : null;
}

function setAttack(id, defender) {
  const required = (pending.action.candidates ?? []).find((candidate) => candidate.id === id)?.mustAttack;
  if (defender == null && required) {
    lastError = `${objectById(id)?.name} attacks each combat if able.`;
    render();
    return;
  }
  if (defender == null) {
    pending.attackers.delete(id);
    delete pending.attackTargets[id];
  } else {
    pending.attackers.add(id);
    pending.attackTargets[id] = defender;
  }
  render();
}

function assignBlock(blockerId, attackerId) {
  const attacker = (pending.action.attackers ?? []).find((a) => a.id === attackerId);
  if (!attacker) return;
  if (!(attacker.candidates ?? []).some((c) => c.id === blockerId)) {
    lastError = `${objectById(blockerId)?.name} can't block ${attacker.name}.`;
    render();
    return;
  }
  for (const key of Object.keys(pending.blocks)) {
    pending.blocks[key] = pending.blocks[key].filter((id) => id !== blockerId);
  }
  pending.blocks[String(attackerId)] = [...pending.blocks[String(attackerId)], blockerId];
  pending.selectedBlocker = null;
  lastError = '';
  render();
}

/** A click on a highlighted object while an action is being filled in. */
function pickObject(object) {
  const { action } = pending;
  if (action.type === 'declareAttackers') {
    // Attacking something else than the chosen player or planeswalker: switch it there; otherwise toggle.
    const current = pending.attackTargets[object.id];
    const switching = pending.attackers.has(object.id) && current !== pending.defender;
    setAttack(object.id, switching || !pending.attackers.has(object.id) ? pending.defender : null);
    return;
  }
  if (action.type === 'bottomCards') {
    if (pending.bottom.has(object.id)) pending.bottom.delete(object.id);
    else if (pending.bottom.size < action.count) pending.bottom.add(object.id);
    render();
    return;
  }
  if (action.type === 'answerChoice') {
    pending.answer = togglePick(pending.answer ?? [], object.id, action.max);
    render();
    return;
  }
  // A cost pick: the open cost, or one already full that the player changes.
  if (!pendingField()) {
    const cost = (action.costChoices ?? []).find((choice) => choice.kind !== 'x'
      && choice.options.some((option) => option.value === object.id));
    if (cost) {
      pending.costs[cost.key] = togglePick(pending.costs[cost.key] ?? [], object.id, cost.max);
      render();
      return;
    }
  }
  if (action.type === 'declareBlockers') {
    const isAttacker = (action.attackers ?? []).some((a) => a.id === object.id);
    if (!isAttacker) {
      const current = blockedAttackerOf(object.id);
      if (current != null) {
        pending.blocks[String(current)] = pending.blocks[String(current)].filter((id) => id !== object.id);
        pending.selectedBlocker = null;
      } else {
        pending.selectedBlocker = pending.selectedBlocker === object.id ? null : object.id;
      }
      render();
      return;
    }
    if (pending.selectedBlocker != null) assignBlock(pending.selectedBlocker, object.id);
    return;
  }
  pickTarget(object.id);
}

function pickPlayer(player) {
  if (pending?.action.type === 'declareAttackers') {
    if ((pending.action.defenders ?? []).includes(player)) {
      pending.defender = player;
      render();
    }
    return;
  }
  pickTarget(player);
}

// ---------------------------------------------------------------- turn flow

const livePlayerCount = () => players().filter((player) => !isOut(player)).length;

/**
 * Hot-seat: a button one person clicked never passes for another person.
 * Priority that reaches someone else stops the loop; auto-pass passes for
 * them if they have nothing to do, otherwise they decide (or say "passes").
 */
const someoneElse = (pass, starter) => Boolean(pass && starter && pass.player !== starter && !isAI(pass.player) && hotSeat());

/** Every player still in the game passes once, so the top item resolves or the step ends. */
async function passRound() {
  let passes = 0;
  const starter = (state?.legalActions ?? []).find((action) => action.type === 'pass')?.player;
  for (let guard = 0; guard < 12 && passes < livePlayerCount(); guard += 1) {
    const actions = state?.legalActions ?? [];
    const pass = actions.find((action) => action.type === 'pass');
    if (someoneElse(pass, starter)) return;
    if (pass) {
      if (!(await post(pass))) return;
      passes += 1;
      continue;
    }
    const gate = actions.find((action) => COMBAT_GATES.includes(action.type));
    if (!gate) return;
    if (someoneElse(gate, starter) && actionNeedsInput(gate)) return;
    if (actionNeedsInput(gate)) {
      startPending(gate);
      return;
    }
    if (!(await post(defaultPayload(gate)))) return;
  }
}

/**
 * Pass priority until `stop` says so. It halts early for every real decision:
 * a combat declaration with choices, a ward payment, a new stack item or the
 * end of the game.
 */
async function advanceUntil(stop, { skipCombat = false } = {}) {
  const start = { turn: state.game.turn, step: state.game.step };
  const starter = (state.legalActions ?? []).find((a) => a.type === 'pass')?.player;
  for (let guard = 0; guard < 200; guard += 1) {
    if (state.game.result || pending) return;
    const actions = state.legalActions ?? [];
    if (actions.some((a) => a.type === 'payWard' || a.type === 'declineWard')) return;
    const gate = actions.find((a) => COMBAT_GATES.includes(a.type));
    // Another person's blockers are theirs to declare, on their screen.
    if (gate && someoneElse(gate, starter) && actionNeedsInput(gate)) return;
    if (gate) {
      const forced = gate.type === 'declareAttackers' && (gate.candidates ?? []).some((candidate) => candidate.mustAttack);
      if (forced || (actionNeedsInput(gate) && !(skipCombat && gate.type === 'declareAttackers'))) {
        startPending(gate);
        return;
      }
      if (!(await post(defaultPayload(gate)))) return;
      continue;
    }
    if (state.stack.length && guard > 0) return;
    const pass = actions.find((a) => a.type === 'pass');
    if (someoneElse(pass, starter)) return;
    if (!pass || !(await post(pass))) return;
    const moved = state.game.turn !== start.turn || state.game.step !== start.step;
    if (moved && stop(state, start)) return;
  }
}

const atMain = (s) => s.game.step === 'main1' || s.game.step === 'main2';
const nextTurnMain = (s, start) => s.game.turn !== start.turn && s.game.step === 'main1';

const continueGame = guarded(() => advanceUntil(atMain), 'Continue');
const goToCombat = guarded(() => advanceUntil((s) => s.game.step === 'main2'), 'Go to combat');
const endTurn = guarded(() => {
  // Auto-pass carries this on whenever another player's priority stops the loop.
  endingTurn = state.game.turn;
  return advanceUntil(nextTurnMain, { skipCombat: true });
}, 'End turn');
const nextStep = guarded(passRound, 'Next step');
const resolveTop = guarded(passRound, (s) => `Resolve ${s.stack.at(-1)?.name ?? ''}`.trim());
const sendDefault = guarded((action) => post(defaultPayload(action)));
const sendAction = guarded((action) => post(action));

const undo = guarded(async () => {
  // Ctrl+Z too: no undo while the screen is being passed (see renderControls).
  if (state && handView(handOwner()).covered) return;
  pending = null;
  // Back where the person was deciding: don't pass it away again by itself.
  autoPassHeld = true;
  const result = await api('/api/undo', {});
  adopt(result.state, result.error, { quiet: true });
});

// ---------------------------------------------------------------- feedback

function announceChanges() {
  if (!previousState || !state) return;
  for (const item of previousState.stack ?? []) {
    if ((state.stack ?? []).some((current) => current.id === item.id)) continue;
    const toast = el('div', 'toast');
    toast.append(el('strong', '', item.name), el('span', '', 'resolved'));
    els.toasts.append(toast);
    window.setTimeout(() => toast.remove(), 2200);
  }
  for (const player of state.game.eliminated ?? []) {
    if ((previousState.game?.eliminated ?? []).includes(player)) continue;
    const toast = el('div', 'toast out');
    toast.append(el('strong', '', nameOf(player)), el('span', '', 'lost the game'));
    els.toasts.append(toast);
    window.setTimeout(() => toast.remove(), 3200);
  }
  if (previousState.game?.turn !== state.game?.turn) {
    const active = state.game.active;
    els.banner.replaceChildren(
      el('span', 'banner-turn', `Turn ${state.game.turn}`),
      // With people sharing the screen, "Your" is wrong for someone: names instead.
      el('strong', '', active === 'you' && !hotSeat() ? 'Your turn' : `${nameOf(active)}'s turn`),
    );
    els.banner.className = `turn-banner show seat-${active}`;
    window.setTimeout(() => { els.banner.className = 'turn-banner'; }, 1500);
  }
}

function objectChangeClasses(object) {
  if (!previousState || !animateChanges) return [];
  const before = previousState.objects?.find((entry) => entry.id === object.id);
  if (!before) return [];
  const classes = [];
  if (before.zone !== object.zone) classes.push('entered');
  if ((object.damage ?? 0) > (before.damage ?? 0)) classes.push('hit');
  if ((object.effectivePower ?? object.power) !== (before.effectivePower ?? before.power)
    || (object.effectiveToughness ?? object.toughness) !== (before.effectiveToughness ?? before.toughness)) {
    classes.push('pumped');
  }
  return classes;
}

// ---------------------------------------------------------------- card flights
// When a card changes zone it flies from where it was to where it is now:
// hand → spotlight (cast), spotlight → its spot on the mat or the graveyard
// (resolve), library → hand (draw), battlefield → graveyard (dies). Positions
// are captured before each new state is drawn; the real card stays hidden
// until its flying copy lands. Nothing here touches game state.

const FLIGHT_MS = 480;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
/** A drop point overrides the hand position: the card leaves from under the cursor. */
let launchFrom = null;
let flightsActive = 0;

function boxOf(node) {
  if (!node) return null;
  const rect = node.getBoundingClientRect();
  if (!rect.width) return null;
  // Layout size, not the rotated bounding box: a tapped card is 90° turned.
  const w = node.offsetWidth || rect.width;
  const h = node.offsetHeight || rect.height;
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    w,
    h,
    rot: node.classList.contains('tapped') ? 90 : 0,
  };
}

/** Where every visible card and pile is right now, keyed for lookup after the next render. */
function captureBoxes() {
  const boxes = new Map();
  for (const node of document.querySelectorAll('.table [data-object-id], .hand [data-object-id]')) {
    boxes.set(`obj:${node.dataset.objectId}`, boxOf(node));
  }
  for (const node of document.querySelectorAll('#spotlight [data-spot-id]')) {
    if (!boxes.has(`spot:${node.dataset.spotId}`)) boxes.set(`spot:${node.dataset.spotId}`, boxOf(node));
    // A spell whose targets were being chosen is already held up in the spotlight.
    if (node.closest('.spot-lead')) boxes.set(`shown:${node.dataset.spotId}`, true);
  }
  for (const node of document.querySelectorAll('[data-pile]')) {
    boxes.set(`pile:${node.dataset.pile}`, boxOf(node.querySelector('.pile') ?? node));
  }
  return boxes;
}

/** The element a card occupies in its new zone, if it is visible there. */
function landingNode(object) {
  if (object.zone === 'stack') {
    return document.querySelector(`#spotlight .spot-lead [data-spot-id="${object.id}"]`)
      ?? document.querySelector(`#spotlight [data-spot-id="${object.id}"]`);
  }
  if (object.zone === 'battlefield' || object.zone === 'hand') {
    return document.querySelector(`[data-object-id="${object.id}"]`);
  }
  if (object.zone === 'graveyard') {
    const pile = document.querySelector(`[data-pile="graveyard:${object.controller}"]`);
    return pile?.querySelector('.pile') ?? pile;
  }
  return null;
}

function takeoffBox(boxes, before, launched) {
  if (launched?.id === before.id) return launched.box;
  if (before.zone === 'stack') return boxes.get(`spot:${before.id}`) ?? null;
  if (before.zone === 'library' || before.zone === 'graveyard') {
    return boxes.get(`pile:${before.zone}:${before.controller}`) ?? null;
  }
  return boxes.get(`obj:${before.id}`) ?? null;
}

function flyCard(image, from, to, landing, delay = 0) {
  const node = el('img', 'flight');
  node.src = image;
  node.alt = '';
  Object.assign(node.style, {
    width: `${from.w}px`,
    height: `${from.h}px`,
    left: `${from.x - from.w / 2}px`,
    top: `${from.y - from.h / 2}px`,
  });
  document.body.append(node);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const scale = to.w / from.w;
  const distance = Math.hypot(dx, dy);
  // A short arc: the card lifts a little and swells slightly at mid-flight.
  const lift = Math.min(60, distance * 0.12);
  const animation = node.animate([
    { transform: `translate(0, 0) rotate(${from.rot}deg) scale(1)`, boxShadow: '0 8px 18px rgb(0 0 0 / 0.5)' },
    {
      transform: `translate(${dx * 0.55}px, ${dy * 0.55 - lift}px) rotate(${(from.rot + to.rot) / 2 - 4}deg) scale(${((1 + scale) / 2) * 1.06})`,
      boxShadow: '0 30px 50px rgb(0 0 0 / 0.6)',
      offset: 0.55,
    },
    { transform: `translate(${dx}px, ${dy}px) rotate(${to.rot}deg) scale(${scale})`, boxShadow: '0 6px 14px rgb(0 0 0 / 0.45)' },
  ], { duration: FLIGHT_MS, delay, easing: 'cubic-bezier(0.2, 0, 0, 1)', fill: 'backwards' });
  if (landing) landing.style.visibility = 'hidden';
  flightsActive += 1;
  const done = () => {
    node.remove();
    if (landing) landing.style.visibility = '';
    flightsActive -= 1;
  };
  animation.finished.then(done, done);
}

/** The dragged copy stays where it was released until its flight takes off. */
function releaseGhost() {
  for (const node of document.querySelectorAll('.drag-source')) node.classList.remove('drag-source');
  if (!els.ghost.classList.contains('show')) return;
  // Hide instantly: a fade here would show two cards at the take-off point.
  els.ghost.style.transition = 'none';
  els.ghost.classList.remove('show', 'held');
  els.ghost.style.width = '';
  void els.ghost.offsetWidth;
  els.ghost.style.transition = '';
}

function runFlights(boxes, { burnDelay = 0 } = {}) {
  const launched = launchFrom;
  launchFrom = null;
  // The flight copy replaces the held ghost in the same frame: no gap, no jump.
  releaseGhost();
  if (!boxes || !previousState || reducedMotion.matches) return;
  const before = new Map((previousState.objects ?? []).map((object) => [object.id, object]));
  for (const object of state.objects ?? []) {
    const old = before.get(object.id);
    if (!old || old.zone === object.zone) continue;
    if (object.zone === 'stack' && boxes.get(`shown:${object.id}`)) continue;
    const image = cardOf(object.id).image;
    if (!image) continue;
    const from = takeoffBox(boxes, old, launched);
    const landing = landingNode(object);
    // From the stack straight to the graveyard: the spell is used up, so it burns.
    if (old.zone === 'stack' && object.zone === 'graveyard' && from) {
      burnCard(image, from, landing, burnDelay);
      continue;
    }
    const to = boxOf(landing);
    if (!from || !to) continue;
    // The flight is the entrance; skip the card's own fade-in and the spotlight slide.
    landing.classList?.remove('entered');
    if (object.zone === 'stack') els.spotlight.classList.remove('enter');
    // A creature killed by a missile stays put until the shot lands.
    const delay = old.zone === 'battlefield' && object.zone === 'graveyard' ? burnDelay : 0;
    flyCard(image, from, to, landing, delay);
  }
}

// ---------------------------------------------------------------- target arrows
// The card in use (top of the stack, or the spell whose targets are being
// chosen) points at each of its targets. A target chosen several times gets
// one arrow labelled ×N.

const SVG_NS = 'http://www.w3.org/2000/svg';
let arrowKey = '';

function svg(tag, attributes = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

/** The card in use and its targets grouped with a count, or null. */
function targeting() {
  if (pending && ['cast', 'activate'].includes(pending.action.type)) {
    const values = Object.entries(pending.targets)
      .filter(([key, value]) => key !== '__x' && value != null && value !== '')
      .flatMap(([, value]) => value);
    return { sourceId: pending.action.objectId, values };
  }
  const top = state?.stack?.at(-1);
  if (!top || top.sourceId == null) return null;
  return { sourceId: top.sourceId, values: Object.values(top.targets ?? {}).flat().filter((v) => v != null && v !== '') };
}

function targetNode(value) {
  if (typeof value === 'number') return document.querySelector(`.table [data-object-id="${value}"]`);
  return document.querySelector(`.mat[data-player="${value}"] .seat`);
}

/** Centre of an element and its size, for arrow ends. */
function anchorOf(node) {
  const rect = node.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, size: Math.min(rect.width, rect.height) };
}

/** The spell or ability in use points from the spotlight card at each target. */
function targetArrows() {
  const info = targeting();
  const source = info && document.querySelector(`#spotlight .spot-lead [data-spot-id="${info.sourceId}"]`);
  if (!source) return [];
  const counts = new Map();
  for (const value of info.values) counts.set(value, (counts.get(value) ?? 0) + 1);
  const from = source.getBoundingClientRect();
  const arrows = [];
  for (const [value, count] of counts) {
    const target = targetNode(value);
    if (!target) continue;
    target.classList.add('targeted');
    const to = anchorOf(target);
    arrows.push({
      kind: 'target', value, count,
      sx: from.left + 6, sy: from.top + from.height * 0.42, startInset: 0,
      tx: to.x, ty: to.y, endInset: 18,
    });
  }
  return arrows;
}

const COMBAT_ARROW_STEPS = new Set([
  'declareAttackers', 'declareBlockers', 'assignDamage', 'combatDamageFirst', 'combatDamage',
]);

/**
 * Attack arrows run from each attacker to the player it attacks; block arrows
 * from each blocker to the attacker it blocks. While attackers or blockers are
 * being chosen, the choices so far are drawn the same way.
 */
function combatArrows() {
  const game = state?.game;
  // A finished game shows its result, not the last combat.
  if (!game || game.result || !COMBAT_ARROW_STEPS.has(game.step)) return [];
  const combat = game.combat ?? {};
  const opponents = players().filter((player) => player !== game.active && !isOut(player));
  const attacks = new Map();
  if (pending?.action.type === 'declareAttackers') {
    for (const id of pending.attackers) attacks.set(id, pending.attackTargets[id]);
  } else if (combat.attackersDeclared) {
    for (const id of combat.attackers ?? []) {
      attacks.set(id, combat.attackTargets?.[id] ?? (opponents.length === 1 ? opponents[0] : null));
    }
  }
  const blocks = { ...(combat.blocks ?? {}) };
  if (pending?.action.type === 'declareBlockers') Object.assign(blocks, pending.blocks);

  const arrows = [];
  const cardNodeOf = (id) => document.querySelector(`.table [data-object-id="${id}"]`);
  for (const [id, defender] of attacks) {
    const attacker = cardNodeOf(id);
    // A planeswalker (508.1b) is attacked at its card; a player at their seat.
    const seat = typeof defender === 'number'
      ? cardNodeOf(defender)
      : defender && document.querySelector(`.mat[data-player="${defender}"] .seat`);
    if (!attacker || !seat) continue;
    const from = anchorOf(attacker);
    const to = anchorOf(seat);
    arrows.push({
      kind: 'attack', value: `${id}>${defender}`, count: 1,
      sx: from.x, sy: from.y, startInset: from.size * 0.3,
      tx: to.x, ty: to.y, endInset: to.size * 0.35,
    });
  }
  for (const [attackerId, blockerIds] of Object.entries(blocks)) {
    const attacker = cardNodeOf(attackerId);
    if (!attacker) continue;
    const to = anchorOf(attacker);
    for (const blockerId of blockerIds ?? []) {
      const blocker = cardNodeOf(blockerId);
      if (!blocker) continue;
      const from = anchorOf(blocker);
      arrows.push({
        kind: 'block', value: `${blockerId}>${attackerId}`, count: 1,
        sx: from.x, sy: from.y, startInset: from.size * 0.3,
        tx: to.x, ty: to.y, endInset: to.size * 0.3,
      });
    }
  }
  return arrows;
}

/** A gentle quadratic curve, bowed away from the table's middle, trimmed at both ends. */
function arrowCurve(arrow) {
  const dx = arrow.tx - arrow.sx;
  const dy = arrow.ty - arrow.sy;
  const distance = Math.hypot(dx, dy) || 1;
  const ux = dx / distance;
  const uy = dy / distance;
  const sx = arrow.sx + ux * arrow.startInset;
  const sy = arrow.sy + uy * arrow.startInset;
  const ex = arrow.tx - ux * arrow.endInset;
  const ey = arrow.ty - uy * arrow.endInset;
  // Perpendicular bow, always to the upper side so arrows read as thrown.
  let nx = -uy;
  let ny = ux;
  if (ny > 0 || (ny === 0 && nx > 0)) {
    nx = -nx;
    ny = -ny;
  }
  const bow = Math.min(90, distance * 0.18);
  return { sx, sy, ex, ey, cx: (sx + ex) / 2 + nx * bow, cy: (sy + ey) / 2 + ny * bow };
}

let arrowTimer = null;
let arrowIdentity = '';
let arrowFollowUp = null;

function renderTargetArrows({ settled = false } = {}) {
  // While a card is still flying to (or sliding into) the spotlight, its final
  // position isn't known yet: draw once it has settled.
  const moving = flightsActive > 0 || els.spotlight.classList.contains('enter');
  if (!settled && moving) {
    // What is drawn belongs to the previous state; clear it while things settle.
    els.targetPaths.replaceChildren();
    arrowKey = '';
    for (const node of document.querySelectorAll('.targeted')) node.classList.remove('targeted');
    window.clearTimeout(arrowTimer);
    const wait = () => {
      // A flight may start right after this render; keep waiting until all land.
      if (flightsActive > 0) {
        arrowTimer = window.setTimeout(wait, 80);
        return;
      }
      arrowKey = '';
      renderTargetArrows({ settled: true });
    };
    arrowTimer = window.setTimeout(wait, 420);
    return;
  }
  for (const node of document.querySelectorAll('.targeted')) node.classList.remove('targeted');
  const arrows = drag?.active ? [] : [...targetArrows(), ...combatArrows()];
  // With arrows on the table, the prompt and buttons sit above them on their own backing.
  document.body.classList.toggle('arrows-on', arrows.length > 0);
  // Rebuild only when something moved, so the draw-in animation plays once.
  const key = arrows.map((a) => `${a.kind}:${a.value}:${a.count}:${Math.round(a.sx)},${Math.round(a.sy)}>${Math.round(a.tx)},${Math.round(a.ty)}`).join('|');
  if (key === arrowKey) return;
  arrowKey = key;
  // Same arrows, new positions (a card finished moving): no second draw-in.
  const identity = arrows.map((a) => `${a.kind}:${a.value}:${a.count}`).join('|');
  const redrawOnly = identity === arrowIdentity;
  arrowIdentity = identity;
  els.targetPaths.replaceChildren();
  for (const arrow of arrows) {
    const { sx, sy, cx, cy, ex, ey } = arrowCurve(arrow);
    const group = svg('g', { class: `${arrow.kind}-arrow${redrawOnly ? ' settled' : ''}` });
    group.append(svg('path', {
      d: `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`,
      'marker-end': `url(#${arrow.kind}-head)`,
      pathLength: 100,
    }));
    if (arrow.count > 1) {
      // Label sits on the curve near the head (t = 0.8 on the quadratic Bézier).
      const t = 0.8;
      const lx = (1 - t) ** 2 * sx + 2 * (1 - t) * t * cx + t ** 2 * ex;
      const ly = (1 - t) ** 2 * sy + 2 * (1 - t) * t * cy + t ** 2 * ey;
      const label = svg('g', { class: 'target-count', transform: `translate(${lx} ${ly})` });
      label.append(svg('circle', { r: 13 }));
      const text = svg('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
      text.textContent = `×${arrow.count}`;
      label.append(text);
      group.append(label);
    }
    els.targetPaths.append(group);
  }
}

window.addEventListener('resize', () => {
  arrowKey = '';
  renderTargetArrows();
});

// ---------------------------------------------------------------- burning
// A card that goes from the stack to the graveyard (an instant or sorcery
// after it resolves, or a countered spell) burns away where it was shown
// instead of flying: a glowing edge climbs from the bottom, the card chars
// and vanishes behind it, embers rise, then the graveyard pulses.

const BURN_MS = 950;

function burnCard(image, from, graveyard, delay = 0) {
  const node = el('div', 'burn');
  Object.assign(node.style, {
    width: `${from.w}px`,
    height: `${from.h}px`,
    left: `${from.x - from.w / 2}px`,
    top: `${from.y - from.h / 2}px`,
  });
  const picture = el('img');
  picture.src = image;
  picture.alt = '';
  const edge = el('span', 'burn-edge');
  node.append(picture, edge);
  for (let index = 0; index < 9; index += 1) {
    const ember = el('span', 'ember');
    ember.style.left = `${8 + ((index * 37) % 84)}%`;
    ember.style.animationDelay = `${delay + 120 + index * 70}ms`;
    ember.style.setProperty('--drift', `${((index % 3) - 1) * 14}px`);
    node.append(ember);
  }
  document.body.append(node);
  // `fill: both` holds the intact card in place while a missile is still flying.
  const timing = { duration: BURN_MS, delay, easing: 'cubic-bezier(0.4, 0, 0.6, 1)', fill: 'both' };
  // The mask is a tall gradient (opaque top, clear bottom); sliding it up eats the card from below.
  node.animate([{ maskPosition: '0 0%' }, { maskPosition: '0 100%' }], timing);
  picture.animate([
    { filter: 'none' },
    { filter: 'sepia(0.7) saturate(1.6) brightness(0.85)', offset: 0.35 },
    { filter: 'sepia(1) brightness(0.45) contrast(1.3)' },
  ], timing);
  edge.animate([{ top: '105%', opacity: 1 }, { top: '-8%', opacity: 0.85 }], timing);
  if (graveyard) graveyard.style.visibility = 'hidden';
  const done = () => {
    node.remove();
    if (!graveyard) return;
    graveyard.style.visibility = '';
    graveyard.animate([
      { transform: 'scale(1)', filter: 'brightness(1)' },
      { transform: 'scale(1.18)', filter: 'brightness(1.6) drop-shadow(0 0 8px rgb(255 140 60 / 0.8))' },
      { transform: 'scale(1)', filter: 'brightness(1)' },
    ], { duration: 420, easing: 'ease-out' });
  };
  window.setTimeout(done, delay + BURN_MS + 80);
}

// ---------------------------------------------------------------- damage missiles
// When a spell or ability with targets resolves and a target actually takes
// damage (a player loses life, a creature is dealt damage or dies), a fiery
// projectile flies from the card in the spotlight to that target and bursts on
// impact. Noncombat damage without a target ("each creature", "each player",
// "you") flies the same way, from the source to each player or permanent the
// engine reports as dealt damage (state.game.damageFeed). The target's hit
// (life roll, card shake) is held until it lands.

const MISSILE_MS = 420;
const MISSILE_STAGGER = 110;

/**
 * Before a new state is drawn: the top of the stack the screen still shows
 * (previousState), where its card is, and its targets.
 */
function captureShot() {
  const top = previousState?.stack?.at(-1);
  const spotlight = top?.sourceId != null
    ? boxOf(document.querySelector(`#spotlight .spot-lead [data-spot-id="${top.sourceId}"]`))
    : null;
  const shots = [];
  const seen = previousState?.game?.damageSeq ?? 0;
  const fresh = (state?.game?.damageFeed ?? []).filter((entry) => entry.seq > seen);
  const damaged = new Set(fresh.map((entry) => String(entry.target)));
  // Targets of the resolving item. One the engine reports as dealt damage is
  // hurt for sure (even if that damage killed it); the others are checked
  // after the new state is drawn.
  if (spotlight) {
    const values = [...new Set(Object.values(top.targets ?? {}).flat().filter((v) => v != null && v !== ''))];
    for (const value of values) {
      shots.push({ from: spotlight, value, box: boxOf(targetNode(value)), checkHurt: !damaged.has(String(value)), itemId: top.id });
    }
  }
  // Noncombat damage dealt since the last state, targeted or not.
  for (const entry of fresh) {
    if (entry.seq <= seen || shots.some((shot) => String(shot.value) === String(entry.target))) continue;
    const from = (top?.sourceId === entry.sourceId ? spotlight : null)
      ?? boxOf(document.querySelector(`.table [data-object-id="${entry.sourceId}"]`))
      ?? boxOf(document.querySelector(`#spotlight .spot-lead [data-spot-id="${entry.sourceId}"]`));
    if (!from) continue;
    shots.push({ from, value: entry.target, box: boxOf(targetNode(entry.target)), checkHurt: false });
  }
  return shots.length ? { itemId: top?.id ?? null, shots } : null;
}

/**
 * A chosen target that really took damage: a player who lost life, a permanent
 * with more damage marked. A permanent that merely left the battlefield
 * (sacrificed, destroyed, exiled) isn't hurt: measured, a sacrifice to
 * Enchanter's Bane drew a missile at the enchantment. A creature killed by the
 * damage is in the engine's damage feed (recorded before it died), so it still
 * gets its missile from there.
 */
function wasHurt(value) {
  if (typeof value !== 'number') {
    return (state.life?.[value] ?? 0) < (previousState.life?.[value] ?? 0);
  }
  const before = previousState.objects?.find((object) => object.id === value);
  const after = state.objects?.find((object) => object.id === value);
  if (!before || !after || after.zone !== 'battlefield') return false;
  return (after.damage ?? 0) > (before.damage ?? 0);
}

/** Hide a target's hit feedback now; return a function that replays it on impact. */
function holdHit(value) {
  const node = targetNode(value);
  if (!node) return () => {};
  if (typeof value === 'number') {
    if (!node.classList.contains('hit')) return () => {};
    node.classList.remove('hit');
    return () => {
      void node.offsetWidth;
      node.classList.add('hit');
    };
  }
  const die = node.querySelector('.die');
  const valueNode = die?.querySelector('.die-value');
  const float = die?.querySelector('.life-float');
  if (!die || !valueNode) return () => {};
  const shown = valueNode.textContent;
  const hadRoll = die.classList.contains('down');
  die.classList.remove('down');
  valueNode.textContent = String(previousState.life?.[value] ?? shown);
  float?.remove();
  return () => {
    valueNode.textContent = shown;
    if (float) die.append(float);
    void die.offsetWidth;
    if (hadRoll) die.classList.add('down');
  };
}

function launchMissile(from, to, delay, onImpact) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy) || 1;
  // Same upward bow as the arrows, sampled so the projectile follows a curve.
  let nx = -dy / distance;
  let ny = dx / distance;
  if (ny > 0) {
    nx = -nx;
    ny = -ny;
  }
  const bow = Math.min(110, distance * 0.25);
  const point = (t) => {
    const cx = from.x + dx / 2 + nx * bow;
    const cy = from.y + dy / 2 + ny * bow;
    return {
      x: (1 - t) ** 2 * from.x + 2 * (1 - t) * t * cx + t ** 2 * to.x,
      y: (1 - t) ** 2 * from.y + 2 * (1 - t) * t * cy + t ** 2 * to.y,
    };
  };
  const frames = Array.from({ length: 13 }, (_, index) => {
    const { x, y } = point(index / 12);
    return { transform: `translate(${x}px, ${y}px) translate(-50%, -50%)` };
  });
  // A bright core plus a trail of smaller, later sparks along the same path.
  const parts = [{ size: 22, lag: 0, className: 'missile core' }];
  for (let index = 1; index <= 5; index += 1) {
    parts.push({ size: 16 - index * 2, lag: index * 26, className: 'missile spark' });
  }
  for (const part of parts) {
    const node = el('span', part.className);
    node.style.width = `${part.size}px`;
    node.style.height = `${part.size}px`;
    document.body.append(node);
    const animation = node.animate(frames, {
      duration: MISSILE_MS,
      delay: delay + part.lag,
      easing: 'cubic-bezier(0.45, 0, 0.8, 0.6)',
      fill: 'both',
    });
    const done = () => node.remove();
    animation.finished.then(done, done);
  }
  window.setTimeout(() => {
    const burst = el('span', 'impact');
    burst.style.left = `${to.x}px`;
    burst.style.top = `${to.y}px`;
    document.body.append(burst);
    window.setTimeout(() => burst.remove(), 600);
    onImpact();
  }, delay + MISSILE_MS);
}

/** After the new state is drawn; returns how long the volley takes (0 if none fired). */
function runMissiles(shot) {
  if (!shot || !previousState || reducedMotion.matches) return 0;
  // The targets of an item still on the stack (waiting for a choice) aren't hit yet.
  const stillWaiting = (state.stack ?? []).some((item) => item.id === shot.itemId);
  let fired = 0;
  for (const target of shot.shots) {
    if (target.checkHurt && (stillWaiting || !wasHurt(target.value))) continue;
    const to = boxOf(targetNode(target.value)) ?? target.box;
    if (!to) continue;
    launchMissile(target.from, to, fired * MISSILE_STAGGER, holdHit(target.value));
    fired += 1;
  }
  return fired ? MISSILE_MS + (fired - 1) * MISSILE_STAGGER : 0;
}

// ---------------------------------------------------------------- preview & menu

// Where the pointer really is, and where it was at the last redraw. A redraw
// can slide a card under a pointer that hasn't moved; the browser then reports
// the pointer "entering" that card, but the person didn't point at it.
let pointer = { x: -1, y: -1 };
let pointerAtRender = null;
document.addEventListener('pointermove', (event) => { pointer = { x: event.clientX, y: event.clientY }; }, { capture: true, passive: true });
const pointerStill = () => pointerAtRender != null && pointer.x === pointerAtRender.x && pointer.y === pointerAtRender.y;

/** What the preview must never cover: the recap, life totals, the stack spotlight, the prompt and buttons. */
const PREVIEW_AVOID = '.recap, .die, .spot-lead, #controls, #prompt';

/**
 * The large card preview, beside `anchor` (the card being looked at), on the
 * side and height that cover the least of what the person is reading.
 */
function showPreview(id, anchor = null) {
  if (drag?.active) return;
  const card = cardOf(id);
  if (!card.name) return;
  els.preview.replaceChildren();
  if (card.image) {
    const image = el('img');
    image.src = card.image;
    image.alt = '';
    els.preview.append(image);
  } else {
    const text = el('div', 'preview-text');
    text.append(el('strong', '', card.name), el('em', '', card.type_line ?? ''), el('p', '', card.oracle_text ?? ''));
    els.preview.append(text);
  }
  els.preview.dataset.id = String(id);
  const hand = anchor?.closest?.('#hand') != null;
  els.preview.classList.toggle('hand-zoom', hand);
  if (hand) placeHandZoom(anchor, Boolean(card.image));
  else {
    els.preview.style.width = '';
    placePreview(anchor, Boolean(card.image));
  }
  els.preview.classList.add('show');
}

/**
 * A hand card read up close: about 250px wide (where printed text is
 * readable), never taller than 60% of the window, centred over the card with
 * its bottom at the window's edge. The layer ignores clicks, so the cards
 * next to it stay clickable through it.
 */
function placeHandZoom(anchor, isImage) {
  const node = els.preview;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const width = Math.round(Math.min(250, (H * 0.6) / (88 / 63)));
  node.style.width = `${width}px`;
  const height = isImage ? width * (88 / 63) : node.offsetHeight;
  const box = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(W - width - 8, box.left + box.width / 2 - width / 2));
  node.style.left = `${Math.round(left)}px`;
  node.style.top = `${Math.round(H - height - 6)}px`;
}

function placePreview(anchor, isImage) {
  const node = els.preview;
  const width = node.offsetWidth;
  const height = isImage ? width * (88 / 63) : node.offsetHeight;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const box = anchor?.getBoundingClientRect?.() ?? { left: W / 2, right: W / 2, top: H / 2, bottom: H / 2, width: 0, height: 0 };
  const clampY = (y) => Math.max(44, Math.min(H - height - 8, y));
  const clampX = (x) => Math.max(8, Math.min(W - width - 8, x));
  const midY = box.top + box.height / 2 - height / 2;
  const gap = 14;
  const xs = [box.right + gap, box.left - gap - width, 18, W - width - 18];
  const ys = [clampY(midY), clampY(box.top - height - gap), clampY(box.bottom + gap), clampY(44), clampY(H - height - 8)];
  const avoid = [...document.querySelectorAll(PREVIEW_AVOID)]
    .filter((other) => other.offsetParent !== null || other.closest('.spotlight.show'))
    .map((other) => other.getBoundingClientRect());
  const overlap = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
    * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  let best = null;
  for (const rawX of xs) {
    for (const y of ys) {
      const x = clampX(rawX);
      const rect = { left: x, right: x + width, top: y, bottom: y + height };
      // Covering the card itself is the worst; then whatever must stay readable;
      // then, a little, being far from the card.
      const cost = overlap(rect, box) * 4
        + avoid.reduce((sum, other) => sum + overlap(rect, other), 0)
        + (Math.abs(x + width / 2 - (box.left + box.width / 2)) + Math.abs(y - midY)) * 2;
      if (!best || cost < best.cost) best = { cost, x, y };
    }
  }
  node.style.left = `${Math.round(best.x)}px`;
  node.style.top = `${Math.round(best.y)}px`;
}

function hidePreview() {
  els.preview.classList.remove('show');
  delete els.preview.dataset.id;
}

function hideMenu() {
  els.menu.hidden = true;
  els.menu.replaceChildren();
}

function openMenu(anchor, actions) {
  els.menu.replaceChildren();
  for (const action of actions) {
    const button = el('button', '', action.label);
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      hideMenu();
      if (zoneView) closeZoneView();
      runAction(action);
    });
    els.menu.append(button);
  }
  const box = anchor.getBoundingClientRect();
  els.menu.hidden = false;
  const width = els.menu.offsetWidth;
  els.menu.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, box.left + box.width / 2 - width / 2))}px`;
  els.menu.style.top = `${Math.max(8, box.top - els.menu.offsetHeight - 8)}px`;
  els.menu.querySelector('button')?.focus();
}

document.addEventListener('click', (event) => {
  if (!els.menu.hidden && !els.menu.contains(event.target)) hideMenu();
});
document.addEventListener('keydown', (event) => {
  // The new-game dialog owns the keyboard (text fields, Escape closes it).
  if (document.getElementById('new-game')?.open) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    undo();
    return;
  }
  if (event.key !== 'Escape') return;
  if (drag) endDrag(null);
  else if (!els.menu.hidden) hideMenu();
  else if (zoneView) closeZoneView();
  else if (pending) cancelPending();
});

// ---------------------------------------------------------------- drag & drop
// Drag a card from the hand onto the table to play it (targets are chosen
// afterwards), drag an attacker onto an opponent's mat to
// attack that player, or drag a blocker onto the attacker it blocks.

function handActionOf(object) {
  return actionsFor(object.id).find((action) => HAND_ACTIONS.includes(action.type)) ?? null;
}

function dragKindFor(object, where) {
  if (!pending && (where === 'hand' || where === 'command') && handActionOf(object)) return 'play';
  if (pending?.action.type === 'declareAttackers'
    && (pending.action.candidates ?? []).some((c) => c.id === object.id)) return 'attack';
  if (pending?.action.type === 'declareBlockers'
    && (pending.action.attackers ?? []).some((a) => (a.candidates ?? []).some((c) => c.id === object.id))) return 'block';
  return null;
}

/**
 * Where a dragged card may be dropped with a meaning. A played card has none:
 * dropping it anywhere on the table plays it, and its targets are asked for
 * afterwards, never read from the drop point.
 */
function dropTargets() {
  const ids = new Set();
  const seats = new Set();
  if (!drag) return { ids, seats };
  if (drag.kind === 'attack') for (const player of pending.action.defenders ?? []) seats.add(player);
  if (drag.kind === 'block') {
    for (const attacker of pending.action.attackers ?? []) {
      if ((attacker.candidates ?? []).some((c) => c.id === drag.object.id)) ids.add(attacker.id);
    }
  }
  return { ids, seats };
}

function onCardPointerDown(event, object, where) {
  if (event.button !== 0 || busy) return;
  const kind = dragKindFor(object, where);
  if (!kind) return;
  drag = {
    kind,
    object,
    where,
    action: kind === 'play' ? handActionOf(object) : null,
    node: event.currentTarget,
    startX: event.clientX,
    startY: event.clientY,
    active: false,
  };
}

function beginDrag(event) {
  drag.active = true;
  hidePreview();
  hideMenu();
  // The drag draws its own arrow; target arrows return when it ends.
  arrowKey = '';
  els.targetPaths.replaceChildren();
  const box = drag.node.getBoundingClientRect();
  drag.originX = box.left + box.width / 2;
  drag.originY = box.top + box.height / 2;
  document.body.classList.add('dragging', `drag-${drag.kind}`);
  drag.node.classList.add('drag-source');
  if (drag.kind === 'play') {
    const card = cardOf(drag.object.id);
    els.ghost.replaceChildren();
    if (card.image) {
      const image = el('img');
      image.src = card.image;
      image.alt = '';
      els.ghost.append(image);
    } else {
      els.ghost.append(el('div', 'ghost-text', drag.object.name));
    }
    els.ghost.classList.add('show');
  }
  els.arrow.classList.toggle('show', drag.kind === 'attack' || drag.kind === 'block');
  const targets = dropTargets();
  for (const node of document.querySelectorAll('[data-object-id]')) {
    node.classList.toggle('drop-target', targets.ids.has(Number(node.dataset.objectId)));
  }
  for (const node of document.querySelectorAll('.mat[data-player]')) {
    node.classList.toggle('drop-target', targets.seats.has(node.dataset.player));
  }
  moveDrag(event);
}

function dropUnder(x, y) {
  const node = document.elementFromPoint(x, y);
  if (!node) return {};
  const card = node.closest('[data-object-id]');
  const mat = node.closest('.mat[data-player]');
  return {
    node,
    objectId: card ? Number(card.dataset.objectId) : null,
    player: mat?.dataset.player ?? null,
    onHand: Boolean(node.closest('.hand-area')),
    onTable: Boolean(node.closest('.table')),
  };
}

function moveDrag(event) {
  const x = event.clientX;
  const y = event.clientY;
  if (drag.kind === 'play') {
    els.ghost.style.transform = `translate(${x}px, ${y}px) translate(-50%, -60%) rotate(-4deg)`;
  }
  els.arrowLine.setAttribute('x1', String(drag.originX));
  els.arrowLine.setAttribute('y1', String(drag.originY));
  els.arrowLine.setAttribute('x2', String(x));
  els.arrowLine.setAttribute('y2', String(y));
  const under = dropUnder(x, y);
  for (const node of document.querySelectorAll('.drop-hover')) node.classList.remove('drop-hover');
  const targets = dropTargets();
  let hovered = null;
  if (under.objectId != null && targets.ids.has(under.objectId)) {
    hovered = document.querySelector(`[data-object-id="${under.objectId}"]`);
  } else if (under.player && targets.seats.has(under.player)) {
    hovered = document.querySelector(`.mat[data-player="${under.player}"]`);
  }
  hovered?.classList.add('drop-hover');
  const playable = drag.kind === 'play' && !under.onHand && under.onTable;
  document.body.classList.toggle('drop-ok', Boolean(hovered) || playable);
}

function endDrag(event) {
  const current = drag;
  drag = null;
  // The played card takes off from where it was released, not from the hand,
  // and its copy stays there until the server answers and the flight starts.
  const launching = Boolean(current?.active && event && current.kind === 'play');
  if (launching) {
    const box = boxOf(els.ghost.querySelector('img, .ghost-text'));
    launchFrom = box ? { id: current.object.id, box: { ...box, rot: -4 } } : null;
  }
  document.body.classList.remove('dragging', 'drag-play', 'drag-attack', 'drag-block', 'drop-ok');
  if (launching) els.ghost.classList.add('held');
  else els.ghost.classList.remove('show');
  els.arrow.classList.remove('show');
  for (const node of document.querySelectorAll('.drop-target, .drop-hover, .drag-source')) {
    node.classList.remove('drop-target', 'drop-hover');
    // While the played copy waits on the table, the hand card stays faded.
    if (!launching) node.classList.remove('drag-source');
  }
  if (current?.active) renderTargetArrows();
  if (!current?.active || !event) return;
  suppressClickUntil = performance.now() + 120;
  const under = dropUnder(event.clientX, event.clientY);
  const targets = { ...dropTargetsFor(current) };
  if (current.kind === 'play') {
    // Anywhere on the table plays the card; a spell with targets then opens
    // the normal selection, whatever it was dropped on.
    if (!under.onHand && under.onTable) {
      runAction(current.action);
    } else {
      launchFrom = null;
      releaseGhost();
    }
    return;
  }
  if (current.kind === 'attack') {
    if (under.player && targets.seats.has(under.player)) setAttack(current.object.id, under.player);
    else if (under.player === current.object.controller) setAttack(current.object.id, null);
    return;
  }
  if (current.kind === 'block' && under.objectId != null && targets.ids.has(under.objectId)) {
    assignBlock(current.object.id, under.objectId);
  }
}

function dropTargetsFor(current) {
  const saved = drag;
  drag = current;
  const targets = dropTargets();
  drag = saved;
  return targets;
}

document.addEventListener('pointermove', (event) => {
  if (!drag) return;
  if (!drag.active) {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD) return;
    beginDrag(event);
    return;
  }
  moveDrag(event);
});
document.addEventListener('pointerup', (event) => { if (drag) endDrag(event); });
document.addEventListener('pointercancel', () => { if (drag) endDrag(null); });

// ---------------------------------------------------------------- cards

function cardFace(object, card) {
  if (card.image) {
    const image = el('img', 'face');
    image.src = card.image;
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.draggable = false;
    image.addEventListener('error', () => image.replaceWith(typedFace(object, card)));
    return image;
  }
  return typedFace(object, card);
}

function typedFace(object, card) {
  const face = el('div', 'face typed');
  face.append(el('strong', '', object.name), el('span', '', card.type_line ?? ''));
  return face;
}

/**
 * Power and what is left of toughness, each compared with the printed card:
 * green above it (buffed), red below it (debuffed or damaged). Damage is shown
 * by the lower toughness, not by a separate badge.
 */
function ptNode(object, card) {
  if (!isCreature(object)) return null;
  const power = object.effectivePower ?? object.power;
  const toughness = object.effectiveToughness ?? object.toughness;
  if (power == null || toughness == null) return null;
  const damage = object.damage ?? 0;
  const remaining = toughness - damage;
  const tone = (value, printed) => {
    if (printed == null || value === printed) return '';
    return value > printed ? 'up' : 'down';
  };
  const pt = el('span', 'pt');
  pt.append(
    el('span', `pt-power ${tone(power, card.printedPower)}`.trim(), power),
    document.createTextNode('/'),
    el('span', `pt-toughness ${tone(remaining, card.printedToughness)}`.trim(), remaining),
  );
  const details = [];
  if (card.printedPower != null) details.push(`printed ${card.printedPower}/${card.printedToughness}`);
  if (damage) details.push(`${damage} damage`);
  pt.title = `${power}/${remaining}${details.length ? ` (${details.join(', ')})` : ''}`;
  return pt;
}

/** A tag on a permanent; it keeps to its card's width (cut short with "…"), the whole text in its tooltip. */
function badge(text, kind, title = text) {
  const node = el('span', `badge ${kind}`, text);
  node.title = title;
  return node;
}

/** One physical card: battlefield permanent or hand card. */
function cardNode(object, where) {
  const card = cardOf(object.id);
  const status = object.status ?? {};
  const actions = pending
    ? (pending.action.type === 'answerChoice' ? actionsFor(object.id).filter((action) => action.mana) : [])
    : actionsFor(object.id);
  const selectable = validObjectIds().has(object.id);
  const chosen = chosenObjectIds().has(object.id);
  const node = el('button', 'card');
  node.type = 'button';
  node.dataset.objectId = String(object.id);
  node.classList.add(where, `side-${sideOf(object.controller)}`);
  if (isLand(object)) node.classList.add('land');
  if (isCreature(object)) node.classList.add('creature');
  if ((object.types ?? []).includes('artifact')) node.classList.add('artifact');
  if ((object.types ?? []).includes('enchantment')) node.classList.add('enchantment');
  if (object.controller === handOwner()) node.classList.add('mine');
  if (status.tapped) node.classList.add('tapped');
  if (status.attacking) node.classList.add('attacking');
  if (status.blocking) node.classList.add('blocking');
  if (selectable) node.classList.add('selectable');
  if (chosen) node.classList.add('chosen');
  if (pending?.action.objectId === object.id) node.classList.add('source');
  if (actions.length) node.classList.add('actionable');
  if (actions.length && actions.every((action) => action.mana)) node.classList.add('mana-only');
  if (pending && !selectable && !chosen) node.classList.add('muted');
  if (dragKindFor(object, where)) node.classList.add('draggable');
  node.classList.add(...objectChangeClasses(object));
  node.append(cardFace(object, card));
  if (card.commander) {
    node.classList.add('commander');
    const mark = el('span', 'cmdr-mark', '♛');
    mark.title = 'Commander';
    node.append(mark);
  }

  const label = [object.name];
  if (actions.length) label.push(actions.map((action) => action.label).join(', '));
  if (status.tapped) label.push('tapped');
  node.setAttribute('aria-label', label.join(' · '));

  if (where === 'field') {
    const pt = ptNode(object, card);
    if (pt) node.append(pt);
    const badges = el('span', 'badges');
    // Attached: the host's "⚔ Loxodon Warhammer" says it; the Equipment itself
    // names its host only for a host that isn't on the battlefield to show it.
    const host = object.attachedTo != null ? objectById(object.attachedTo) : null;
    if (object.attachedTo != null && host?.zone !== 'battlefield') {
      badges.append(badge(`→ ${host?.name ?? 'attached'}`, 'equip'));
    }
    if (host) node.setAttribute('aria-label', `${node.getAttribute('aria-label')} · attached to ${host.name}`);
    for (const equipment of (state.objects ?? []).filter((entry) => entry.attachedTo === object.id && entry.zone === 'battlefield')) {
      badges.append(badge(`⚔ ${equipment.name}`, 'equip'));
    }
    for (const [name, count] of Object.entries(object.counters ?? {})) {
      if (count) badges.append(badge(`${count}× ${name}`, 'counter'));
    }
    if (isCreature(object) && summoningSick(object)
      && !(object.abilities ?? []).includes('haste') && !object.suspendHaste && !status.attacking) {
      badges.append(badge('Sick', 'sick', 'Summoning sick: it can\'t attack, or use {T} abilities, until its controller\'s next turn (302.6)'));
    }
    const attacking = pending?.action.type === 'declareAttackers' ? pending.attackTargets[object.id] : null;
    const target = state.game.combat?.attackTargets?.[object.id];
    const declared = status.attacking && (players().length > 2 || typeof target === 'number') ? target : null;
    const attackedName = (value) => (typeof value === 'number' ? objectById(value)?.name ?? `#${value}` : nameOf(value));
    if (attacking || declared) badges.append(badge(`Attacks ${attackedName(attacking ?? declared)}`, 'attacks'));
    const blocking = pending?.action.type === 'declareBlockers' ? blockedAttackerOf(object.id) : null;
    if (blocking != null) badges.append(badge(`Blocks ${objectById(blocking)?.name ?? ''}`, 'blocks'));
    if (pending?.selectedBlocker === object.id) badges.append(badge('Pick an attacker', 'blocks'));
    if (badges.childElementCount) node.append(badges);
  }

  node.addEventListener('pointerdown', (event) => onCardPointerDown(event, object, where));
  // The preview (for a hand card, its readable zoom over the card) opens only
  // once the pointer has really moved onto the card, not when a redraw slides
  // a card under a still pointer.
  const look = () => {
    if (pointerStill()) return;
    node.classList.add('lifted');
    if (els.preview.dataset.id !== String(object.id)) showPreview(object.id, node);
  };
  node.addEventListener('mouseenter', look);
  node.addEventListener('pointermove', look);
  node.addEventListener('focus', () => showPreview(object.id, node));
  node.addEventListener('mouseleave', () => {
    node.classList.remove('lifted');
    hidePreview();
  });
  node.addEventListener('blur', hidePreview);
  node.addEventListener('click', (event) => {
    event.stopPropagation();
    // The card is being used: its preview would only cover the table.
    hidePreview();
    if (busy || performance.now() < suppressClickUntil) return;
    if (pending) {
      if (selectable) {
        pickObject(object);
        return;
      }
      // Deciding a payment ("you may pay {4}"): mana sources can still be tapped (605.3a).
      const mana = pending.action.type === 'answerChoice'
        && (state.legalActions ?? []).find((entry) => entry.objectId === object.id && entry.mana);
      if (mana) {
        // The question reopens by itself when the new state arrives.
        pending = null;
        sendAction(mana);
      }
      return;
    }
    // A permanent's ability that would happen at once (no target, no choice,
    // not mana) shows its text first and needs a second click: one click on
    // "what does this do?" must not halve both life totals. Abilities with
    // choices open a pending selection that can be cancelled anyway.
    const instant = actions.length === 1 && where === 'field' && !actions[0].mana
      && ['activate', 'loyalty'].includes(actions[0].type) && !actionNeedsInput(actions[0]);
    if (instant) openMenu(node, actions);
    else if (actions.length === 1) runAction(actions[0]);
    else if (actions.length > 1) openMenu(node, actions);
    else if (where === 'hand' && !aiActor) showHint(whyNotPlayable(object));
  });
  return node;
}

/**
 * A note under the prompt (why a click did nothing, why the turn moved on),
 * where the person is already looking. It stays until their next click or
 * key, so it can't be missed by looking away for a moment.
 */
let promptHint = null;
function showHint(text) {
  if (!text) return;
  promptHint = { text, at: `${state?.game.turn}:${state?.game.step}`, turn: state?.game.turn };
  if (state) renderPrompt();
}

/**
 * The note goes in the centre line's right column, never in the prompt's own
 * flow: a line appearing or clearing there moved the buttons under the cursor.
 * With a recap showing it heads the recap box; otherwise it floats in the
 * column, centred, taking no layout space.
 */
function renderPromptNote() {
  document.querySelectorAll('.prompt-hint').forEach((node) => node.remove());
  const hint = currentHint();
  if (!hint) return;
  const note = el('p', 'prompt-hint', hint);
  note.setAttribute('role', 'status');
  const box = document.querySelector('.recap');
  if (box) {
    note.classList.add('in-recap');
    box.prepend(note);
  } else {
    $('recap').parentElement.append(note);
  }
}

/**
 * The hint to show now: gone once a later step gives the person a decision
 * of their own, or once another turn starts (a note about this turn, such as
 * "on to combat", would be wrong during the next one).
 */
function currentHint() {
  if (promptHint && promptHint.turn !== state.game.turn) promptHint = null;
  if (promptHint && promptHint.at !== `${state.game.turn}:${state.game.step}` && !aiActor && !autoPassAction()) promptHint = null;
  return promptHint?.text ?? null;
}
for (const type of ['pointerdown', 'keydown']) {
  document.addEventListener(type, () => {
    if (!promptHint) return;
    promptHint = null;
    if (state) renderPrompt();
  }, { capture: true });
}

/** Why a card in the hand has nothing to do right now, in the game's terms. */
function whyNotPlayable(object) {
  const owner = handOwner();
  const acting = (state.legalActions ?? [])[0]?.player;
  if (acting && acting !== owner) return `${nameOf(acting)} is deciding now.`;
  if ((state.legalActions ?? []).some((action) => ['answerChoice', 'putTrigger', 'keepHand', 'bottomCards', ...COMBAT_GATES].includes(action.type))) {
    return 'Finish the current decision first.';
  }
  const { game } = state;
  const ownMain = game.active === owner && (game.step === 'main1' || game.step === 'main2') && !state.stack?.length;
  if (isLand(object)) {
    if (game.landPlayed?.[owner]) return 'You already played a land this turn.';
    return 'Lands are played in your own main phase, with the stack empty.';
  }
  const text = cardOf(object.id).oracle_text ?? '';
  const instantSpeed = (object.types ?? []).includes('instant') || /^flash$/im.test(text);
  if (!instantSpeed && !ownMain) return `${object.name} can only be cast in your main phase, with the stack empty.`;
  // Say which: the mana (how much, which color) or something else.
  const cost = String(cardOf(object.id).mana_cost ?? '');
  const symbols = cost.match(/\{[^}]+\}/g) ?? [];
  const needed = symbols.reduce((sum, symbol) => sum + (/^\{X\}$/.test(symbol) ? 0 : Number(/^\{(\d+)\}$/.exec(symbol)?.[1] ?? 1)), 0);
  const mana = state.manaAvailable?.player === owner ? state.manaAvailable : null;
  if (mana && cost) {
    if (mana.total < needed) {
      return `${object.name} costs ${cost} (${needed} mana); you have ${mana.total} untapped mana.`;
    }
    const missing = [...new Set(symbols.map((symbol) => /^\{([WUBRGC])\}$/.exec(symbol)?.[1]).filter(Boolean))]
      .filter((color) => !mana.colors.includes(color));
    if (missing.length) {
      return `${object.name} costs ${cost}; your untapped mana can't make ${missing.map((color) => `{${color}}`).join(' or ')}.`;
    }
    return `You can't cast ${object.name} now: the mana is there, so it needs a legal target (or another cost it asks for).`;
  }
  return `You can't cast ${object.name} now: not enough untapped mana, or no legal target.`;
}

function cardBack() {
  const back = el('span', 'card back');
  back.setAttribute('aria-hidden', 'true');
  return back;
}

// ---------------------------------------------------------------- board

const D20 = '<svg viewBox="0 0 100 100" aria-hidden="true"><polygon class="d20-shell" points="50,3 92,27 92,73 50,97 8,73 8,27"/><polygon class="d20-facet" points="50,20 80,70 20,70"/><path class="d20-edge" d="M50 3 50 20 M92 27 80 70 M8 27 20 70 M50 97 80 70 M50 97 20 70 M92 73 80 70 M8 73 20 70 M92 27 50 20 M8 27 50 20"/></svg>';

/** Keep one mat per seat, in DOM order top, left, right, bottom for the grid. */
function ensureMats() {
  const wanted = players();
  for (const mat of els.table.querySelectorAll('.mat')) {
    if (!wanted.includes(mat.dataset.player)) mat.remove();
  }
  for (const player of wanted) {
    if (els.table.querySelector(`.mat[data-player="${player}"]`)) continue;
    const mat = el('section', 'mat');
    mat.dataset.player = player;
    mat.setAttribute('aria-label', `${nameOf(player)}'s side`);
    mat.append(el('div', 'backs'));
    const surface = el('div', 'mat-surface');
    const field = el('div', 'field');
    field.append(el('div', 'row lands'), el('div', 'row main'));
    surface.append(el('div', 'seat'), field, el('div', 'zones'));
    mat.append(surface);
    els.table.prepend(mat);
  }
  els.table.className = `table seats-${wanted.length}`;
}

/**
 * Identical noncreature tokens (Treasures, Food, Clues) and identical lands
 * (seven Mountains) share one card with a count, so a row holds a few
 * readable cards instead of many thumbnails. Only objects with nothing on
 * them and the same tapped state stack; a creature (token or land) stays its
 * own card, since each one attacks and blocks on its own. Using the stack
 * uses its first object (they're interchangeable).
 */
function stackTokens(list) {
  const out = [];
  const groups = new Map();
  for (const object of list) {
    const plain = (object.isToken || isLand(object)) && !isCreature(object)
      && !Object.values(object.counters ?? {}).some(Boolean) && !object.damage
      && object.attachedTo == null && !(state.objects ?? []).some((other) => other.attachedTo === object.id);
    if (!plain) {
      out.push({ object, count: 1 });
      continue;
    }
    const key = `${object.name}|${object.isToken ? 'token' : 'card'}|${object.status?.tapped ? 'tapped' : 'untapped'}`;
    const group = groups.get(key);
    if (group) {
      group.count += 1;
      continue;
    }
    const entry = { object, count: 1 };
    groups.set(key, entry);
    out.push(entry);
  }
  return out;
}

function renderMat(player) {
  const mat = els.table.querySelector(`.mat[data-player="${player}"]`);
  const position = positionOf(player);
  const side = sideOf(player);
  mat.className = `mat pos-${position} side-${side} seat-${player}`;
  if (isOut(player)) mat.classList.add('out');
  if (state.game.active === player) mat.classList.add('active');
  if (Object.values(state.game.commanders ?? {}).includes(player)) mat.classList.add('has-command');
  const field = mat.querySelector('.field');
  const lands = field.querySelector('.lands');
  const main = field.querySelector('.main');
  let support = field.querySelector('.support');
  if (!support) {
    support = el('div', 'row support');
    field.append(support);
  }
  // Lands sit at the far edge of each mat; creatures face the centre of the table;
  // enchantments and artifacts share the line between them, enchantments first.
  if (side === 'top') field.append(lands, support, main);
  else field.append(main, support, lands);
  // Every permanent goes to exactly one row. A creature stays a creature even
  // when it is also an artifact or enchantment; a land stays with the lands;
  // planeswalkers and battles join the creatures facing the centre.
  const rows = { lands: [], main: [], enchantments: [], artifacts: [] };
  for (const object of objectsIn('battlefield', player)) {
    const types = object.types ?? [];
    if (isCreature(object)) rows.main.push(object);
    else if (isLand(object)) rows.lands.push(object);
    else if (types.includes('enchantment')) rows.enchantments.push(object);
    else if (types.includes('artifact')) rows.artifacts.push(object);
    else rows.main.push(object);
  }
  const stacked = {
    lands: stackTokens(rows.lands),
    main: stackTokens(rows.main),
    support: stackTokens([...rows.enchantments, ...rows.artifacts]),
  };
  const nodes = (list) => list.map(({ object, count }) => {
    const node = cardNode(object, 'field');
    if (count > 1) {
      node.classList.add('stacked');
      node.append(el('span', 'stack-count', `×${count}`));
      node.setAttribute('aria-label', `${node.getAttribute('aria-label') ?? object.name}, ${count} identical ${object.isToken ? 'tokens' : 'cards'}`);
    }
    return node;
  });
  lands.replaceChildren(...nodes(stacked.lands));
  main.replaceChildren(...nodes(stacked.main));
  support.replaceChildren(...nodes(stacked.support));
  // Card size: empty rows shrink to their printed label, so the rows holding
  // cards share the mat's height (--filled, --empty); each row also fits its
  // cards across (--row-n, a tapped card taking about 1.4 widths).
  const filled = [lands, main, support].filter((row) => row.childElementCount).length;
  field.style.setProperty('--filled', String(Math.max(1, filled)));
  field.style.setProperty('--empty', String(3 - filled));
  // Height for each row with cards. A row of many cards is limited by the
  // field's width, so it gets only the height its cards can use; what it
  // leaves goes to the others by weight (creatures, what the game is fought
  // over, 1.5; enchantments, artifacts and lands 1, lands being stacked by
  // name). Before the field has a size (first render), the weights alone decide.
  const weights = new Map([[main, 1.5], [support, 1], [lands, 1]]);
  const entries = [[lands, stacked.lands], [main, stacked.main], [support, stacked.support]].map(([row, list]) => {
    const across = Math.max(1, list.reduce((sum, { object }) => sum + (object.status?.tapped ? 1.4 : 1), 0));
    row.style.setProperty('--row-n', String(across));
    return { row, across, filled: list.length > 0 };
  });
  const H = field.clientHeight;
  const W = field.clientWidth;
  const filledRows = entries.filter((entry) => entry.filled);
  // Same terms as the CSS --card-w formula (styles.css .row).
  const avail = H - 8 - (3 - filled) * 30 - filled * 8;
  if (H && W && avail > 0 && filledRows.length) {
    const share = new Map();
    let rest = avail;
    let open = [...filledRows];
    for (let round = 0; round < 3 && open.length; round += 1) {
      const total = open.reduce((sum, entry) => sum + weights.get(entry.row), 0);
      const capped = open.filter((entry) => ((W - 12) / entry.across - 6) * 1.397 < (rest * weights.get(entry.row)) / total);
      if (!capped.length) break;
      for (const entry of capped) {
        const need = Math.max(0, ((W - 12) / entry.across - 6) * 1.397);
        share.set(entry.row, need);
        rest -= need;
      }
      open = open.filter((entry) => !capped.includes(entry));
    }
    const total = open.reduce((sum, entry) => sum + weights.get(entry.row), 0) || 1;
    for (const entry of open) share.set(entry.row, (Math.max(0, rest) * weights.get(entry.row)) / total);
    for (const { row } of entries) row.style.setProperty('--w', String(share.get(row) ?? 1));
    field.style.setProperty('--wsum', String(avail));
  } else {
    let weightSum = 0;
    for (const { row, filled: has } of entries) {
      row.style.setProperty('--w', String(weights.get(row)));
      if (has) weightSum += weights.get(row);
    }
    field.style.setProperty('--wsum', String(weightSum || 1));
  }

  const backs = mat.querySelector('.backs');
  const hand = objectsIn('hand', player);
  backs.replaceChildren();
  if (player !== handOwner()) {
    hand.forEach((_, index) => {
      const back = cardBack();
      back.style.setProperty('--fan', String(index - (hand.length - 1) / 2));
      backs.append(back);
    });
  }
  backs.setAttribute('aria-label', `${hand.length} cards in hand`);
  if (side === 'bottom') mat.append(backs);
  else mat.prepend(backs);

  renderSeat(mat.querySelector('.seat'), player);
  renderZones(mat.querySelector('.zones'), player);

  const targets = validPlayers();
  mat.classList.toggle('targetable', targets.has(player));
  mat.classList.toggle('aimed', pending?.action.type === 'declareAttackers' && pending.defender === player);
}

function renderSeat(element, player) {
  const game = state.game;
  const life = state.life?.[player] ?? 0;
  const before = previousState?.life?.[player];
  element.replaceChildren();
  element.className = `seat seat-${player}`;
  if (game.active === player) element.classList.add('active');
  if (game.priority === player) element.classList.add('priority');

  const die = el('div', 'die');
  die.innerHTML = D20;
  die.append(el('span', 'die-value', life));
  if (animateChanges && before != null && before !== life) {
    die.classList.add(life < before ? 'down' : 'up');
    die.append(el('span', `life-float ${life < before ? 'down' : 'up'}`, `${life > before ? '+' : ''}${life - before}`));
  }
  const tags = el('div', 'seat-tags');
  if (isOut(player)) tags.append(el('span', 'tag out', 'Out'));
  if (isAI(player)) tags.append(el('span', 'tag ai', 'AI'));
  if (game.active === player) tags.append(el('span', 'tag', 'Active'));
  if (game.priority === player) tags.append(el('span', 'tag priority', 'Priority'));
  // How many cards each player holds is public; the face-down fan at a mat's
  // edge can run off the window, so the count is on the seat.
  const held = objectsIn('hand', player).length;
  const hand = el('span', 'tag hand-count', `Hand ${held}`);
  hand.title = `${nameOf(player)} holds ${held} card${held === 1 ? '' : 's'}`;
  tags.append(hand);
  // The person to act: how much mana their untapped sources (and pool) can
  // make, and its colors, so a turn with rocks and Treasures needs no counting.
  const mana = state.manaAvailable;
  if (mana?.player === player && mana.total > 0) {
    const tag = el('span', 'tag mana-count', `Mana ${mana.total}${mana.colors.length ? ` · ${mana.colors.join(' ')}` : ''}`);
    tag.title = `Untapped sources and floating mana: up to ${mana.total} mana${mana.colors.length ? `, in ${mana.colors.join(', ')}` : ''}`;
    tags.append(tag);
  }
  const pool = el('div', 'pool');
  for (const symbol of game.pools?.[player] ?? []) {
    const match = /^\{([WUBRGC])(:artifact)?\}$/.exec(symbol);
    const color = match?.[1] ?? 'C';
    const pip = el('span', `pip ${color}${match?.[2] ? ' restricted' : ''}`, color);
    // 106.6: Powerstone mana can't be spent to cast a nonartifact spell.
    if (match?.[2]) pip.title = `{${color}}: can't be spent to cast a nonartifact spell`;
    pool.append(pip);
  }
  element.append(die, el('div', 'seat-name', nameOf(player)), tags);
  if (pool.childElementCount) element.append(pool);
  // 107.14: energy counters on the player.
  const energy = game.energy?.[player] ?? 0;
  if (energy > 0) {
    const tag = el('span', 'tag energy', `⚡ ${energy}`);
    tag.title = `${energy} energy`;
    tags.append(tag);
  }
  if (pending?.action.type === 'declareAttackers') {
    const count = Object.values(pending.attackTargets).filter((target) => target === player).length;
    if (count) element.append(el('span', 'tag attacked', `${count} attacking`));
  }
  // 903.10a: combat damage taken from each commander; 21 from one loses.
  const taken = Object.entries(game.commanderDamage?.[player] ?? {}).filter(([, amount]) => amount > 0);
  if (taken.length) {
    const list = el('div', 'cmdr-damage');
    for (const [id, amount] of taken) {
      const name = objectById(id)?.name ?? cardOf(id).name ?? `#${id}`;
      // Damage this seat has taken, named by its source ("♛ Rorix 12/21"),
      // so it can't be read as damage dealt; 21 from one commander loses.
      const tag = el('span', `tag cmdr${amount >= 15 ? ' danger' : ''}`, `♛ ${String(name).split(/[ ,]/)[0]} ${amount}/21`);
      tag.title = `Commander damage taken by ${nameOf(player)}: ${amount} combat damage from ${name}; 21 from one commander loses the game`;
      tag.setAttribute('aria-label', tag.title);
      list.append(tag);
    }
    element.append(list);
  }

  const targetable = validPlayers().has(player);
  const chosen = pending && Object.values(pending.targets).includes(player);
  element.classList.toggle('selectable', targetable);
  element.classList.toggle('chosen', Boolean(chosen));
  element.onclick = targetable ? () => pickPlayer(player) : null;
  element.tabIndex = targetable ? 0 : -1;
  element.setAttribute('role', targetable ? 'button' : 'group');
  element.setAttribute('aria-label', `${nameOf(player)}: ${life} life${targetable ? ', choose' : ''}`);
  element.onkeydown = targetable ? (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      pickPlayer(player);
    }
  } : null;
}

/** A graveyard or exile pile with cards that can be played now glows and says how many. */
function markPlayable(zone, objects) {
  const count = objects.filter((object) => actionsFor(object.id).length).length;
  if (!count) return;
  zone.classList.add('playable');
  zone.append(el('span', 'playable-badge', `${count} playable`));
  zone.setAttribute('aria-label', `${zone.getAttribute('aria-label')}, ${count} playable now`);
}

function renderZones(element, player) {
  const library = objectsIn('library', player);
  const graveyard = objectsIn('graveyard', player);
  const libraryZone = el('div', 'zone library');
  libraryZone.dataset.pile = `library:${player}`;
  libraryZone.append(el('span', 'zone-label', 'Library'));
  const pile = el('span', 'pile');
  if (library.length) pile.append(el('span', 'card back pile-card'));
  pile.append(el('span', 'count', library.length));
  libraryZone.append(pile);

  const graveyardZone = el('button', 'zone graveyard');
  graveyardZone.type = 'button';
  graveyardZone.dataset.pile = `graveyard:${player}`;
  graveyardZone.setAttribute('aria-label', `${nameOf(player)} graveyard, ${graveyard.length} cards`);
  graveyardZone.append(el('span', 'zone-label', 'Graveyard'));
  const top = graveyard.at(-1);
  const slot = el('span', 'pile');
  if (top) {
    const face = cardFace(top, cardOf(top.id));
    face.classList.add('pile-card');
    slot.append(face);
    graveyardZone.addEventListener('mouseenter', () => { if (!pointerStill()) showPreview(top.id, graveyardZone); });
    graveyardZone.addEventListener('mouseleave', hidePreview);
  }
  slot.append(el('span', 'count', graveyard.length));
  graveyardZone.append(slot);
  graveyardZone.addEventListener('click', () => openZoneView('graveyard', player));
  markPlayable(graveyardZone, graveyard);
  element.replaceChildren(libraryZone, graveyardZone);

  // 406: the exile zone, shown once something is in it (face up, last exiled on top).
  const exiled = objectsIn('exile', player);
  if (exiled.length) {
    const exileZone = el('button', 'zone exile');
    exileZone.type = 'button';
    exileZone.dataset.pile = `exile:${player}`;
    exileZone.setAttribute('aria-label', `${nameOf(player)} exile, ${exiled.length} cards`);
    exileZone.append(el('span', 'zone-label', 'Exile'));
    const last = exiled.at(-1);
    const exileSlot = el('span', 'pile');
    const face = cardFace(last, cardOf(last.id));
    face.classList.add('pile-card');
    exileSlot.append(face, el('span', 'count', exiled.length));
    exileZone.append(exileSlot);
    exileZone.addEventListener('mouseenter', () => { if (!pointerStill()) showPreview(last.id, exileZone); });
    exileZone.addEventListener('mouseleave', hidePreview);
    exileZone.addEventListener('click', () => openZoneView('exile', player));
    markPlayable(exileZone, exiled);
    element.append(exileZone);
  }

  // 408 / 903.6: the command zone, only for a player with a commander. Its
  // cards are face up and can be clicked or dragged onto the table to cast.
  const owned = Object.values(state.game.commanders ?? {}).filter((owner) => owner === player).length;
  if (owned) {
    const commandZone = el('div', 'zone command');
    commandZone.dataset.pile = `command:${player}`;
    commandZone.append(el('span', 'zone-label', 'Command'));
    const slot = el('span', 'command-cards');
    for (const object of objectsIn('command', player)) {
      const node = cardNode(object, 'command');
      const casts = state.game.commanderCasts?.[object.id] ?? 0;
      if (casts) {
        const tax = el('span', 'tax', `+{${2 * casts}}`);
        tax.title = `Commander tax: cast ${casts} time${casts === 1 ? '' : 's'} from the command zone`;
        node.append(tax);
      }
      slot.append(node);
    }
    if (!slot.childElementCount) slot.append(el('span', 'zone-empty', 'empty'));
    commandZone.append(slot);
    element.prepend(commandZone);
  }
}

/**
 * The acting player's hand fans out at the bottom edge (hot-seat). Only the
 * hand: cards playable from the graveyard or exile are played from there
 * (the pile is marked; clicking it opens the zone viewer).
 */
// Hot-seat: whose hand was last shown on this screen. When another person
// must act, their hand stays hidden until they say they have the screen, so
// the player before them doesn't see it. A new game (a new seed) starts with
// the first person's hand shown.
// Kept for the tab's session, so a reload doesn't show the hand of whoever
// must act to whoever happens to be at the screen.
const SHOWN_HAND_KEY = 'kitchen-table-shown-hand';
let shownHand = (() => { try { return JSON.parse(sessionStorage.getItem(SHOWN_HAND_KEY)) ?? { seed: undefined, seat: null }; } catch { return { seed: undefined, seat: null }; } })();
function setShownHand(seat) {
  shownHand = { ...shownHand, seat };
  try { sessionStorage.setItem(SHOWN_HAND_KEY, JSON.stringify(shownHand)); } catch { /* storage blocked */ }
}

/**
 * The person the screen is being passed to. Once their panel is up it stays
 * until they show their hand, even while priority flicks back to the person
 * before them for an automatic pass (whose hand would otherwise reappear for
 * a moment, to whoever has the screen by then). It goes away early only when
 * that earlier person gets a real decision.
 */
let handoffTo = null;
/** Hot-seat: the last table each person saw while their hand was on screen, for their recap. */
let seatSeen = {};

/**
 * What the hand band shows for `owner` (the person priority waits on):
 * `{ covered: seat }` for the pass-the-screen panel of `seat`, or
 * `{ show: seat }` for that seat's hand. While `owner` only passes
 * automatically, nothing changes hands: the pending panel stays, or the hand
 * of whoever has the screen. A real decision by someone who doesn't have the
 * screen (including the first opening hand of a game) covers the hand and
 * asks for the screen to be passed.
 */
function handView(owner) {
  const seed = state?.setup?.seed ?? null;
  if (shownHand.seed !== seed) {
    shownHand = { seed, seat: null };
    handoffTo = null;
    seatSeen = {};
  }
  const humans = players().filter((player) => !isAI(player) && !isOut(player));
  if (humans.length < 2 || !humans.includes(owner) || state.game.result) {
    handoffTo = null;
    return { show: owner };
  }
  const passing = autoPassAction();
  if (passing) {
    // The person auto-pass is passing for is not asked for the screen ("Ana
    // may respond" over "Ana: nothing to do here, passing…").
    // Nor is anyone waiting for the screen while auto-pass passes for the
    // person who has it (Ana's own beat after "Beto says no").
    if (handoffTo && (handoffTo === passing.player || passing.player === shownHand.seat)) handoffTo = null;
    if (handoffTo) return { covered: handoffTo };
    if (!humans.includes(shownHand.seat)) return { covered: owner };
    // The person at the screen keeps their hand during their own turn (others'
    // quick passes included). Once the turn is someone else's, their hand goes
    // away at once, before the next person's panel comes up.
    if (state.game.active !== shownHand.seat) return { blank: shownHand.seat };
    return { show: shownHand.seat };
  }
  if (owner === shownHand.seat) {
    handoffTo = null;
    return { show: owner };
  }
  handoffTo = owner;
  return { covered: owner };
}

/**
 * The pass for `seat` when all it is offered is a chance to respond on
 * someone else's turn or spell (no decision the rules require): most of the
 * time the answer is "no", given across the table. Null otherwise.
 */
function optionalResponse(seat) {
  const actions = state.legalActions ?? [];
  const pass = actions.find((action) => action.type === 'pass' && action.player === seat);
  if (!pass) return null;
  const required = actions.some((action) => action.player === seat
    && ['answerChoice', 'putTrigger', 'declineFreeCast', 'declineWard', 'keepHand', 'bottomCards', ...COMBAT_GATES].includes(action.type));
  const theirs = state.stack?.length ? state.stack.at(-1).controller !== seat : state.game.active !== seat;
  return !required && theirs ? pass : null;
}

/** Whether the person priority waits on can't act yet: their hand is behind the panel. */
const handCovered = (owner) => handView(owner).covered != null;

function renderHand() {
  const view = handView(handOwner());
  if (view.blank) {
    // Between two people: nobody's hand while the turn moves on.
    els.handLabel.textContent = '';
    els.hand.classList.remove('reveal');
    hidePreview();
    els.hand.replaceChildren(el('span', 'hand-empty', 'The turn moves on…'));
    return;
  }
  const owner = view.show ?? view.covered;
  const cards = objectsIn('hand', owner);
  // For the fan's width: a big hand tightens so it never runs under the notice (styles.css).
  els.hand.style.setProperty('--n', String(Math.max(1, cards.length)));
  els.handLabel.className = `hand-label seat-${owner}`;
  // The hand band glows in its owner's dye, so a hand at the bottom of the
  // table reads as the top seat's when that seat is acting.
  const area = els.hand.parentElement;
  for (const name of [...area.classList]) if (name.startsWith('seat-')) area.classList.remove(name);
  area.classList.add(`seat-${owner}`);
  if (view.covered) {
    const seat = view.covered;
    const who = nameOf(seat);
    els.handLabel.textContent = '';
    els.hand.classList.remove('reveal');
    hidePreview();
    const pass = optionalResponse(seat);
    const optional = Boolean(pass);
    const top = state.stack?.at(-1);
    const panel = el('div', `handoff seat-${seat}`);
    panel.append(...(optional
      ? [
        el('strong', '', `${who} may respond`),
        el('span', '', `Ask ${who}: any response ${top ? `to ${top.name}` : `before ${nameOf(state.game.active)}'s ${STEP_NAME[state.game.step]?.toLowerCase() ?? 'step'} ends`}? If not, click "${who} says no". To respond, pass ${who} the screen.`),
      ]
      : [
        el('strong', '', `${who} to act`),
        el('span', '', `Pass the screen to ${who}. The hand stays hidden until then.`),
      ]));
    const show = el('button', `control ${optional ? '' : 'primary'}`, `Show ${who}'s hand`);
    show.type = 'button';
    show.addEventListener('click', () => {
      setShownHand(seat);
      handoffTo = null;
      // What happened since this person last had the screen, as against the computer.
      if (seatSeen[seat]) recap = buildRecap(seatSeen[seat], state, [], seat);
      render();
      // With nothing to do now that they've seen their hand, the turn goes on.
      scheduleAutoPass();
    });
    const buttons = el('div', 'handoff-buttons');
    // The person can say "no" across the table without the screen changing hands twice.
    if (optional) {
      const skip = el('button', 'control primary', `${who} says no`);
      skip.type = 'button';
      skip.title = `${who} doesn't respond: the game goes on without showing their hand.`;
      skip.addEventListener('click', () => {
        // The screen never changed hands: nobody is waiting to take it now.
        handoffTo = null;
        sendAction(pass);
      });
      buttons.append(skip);
    }
    buttons.append(show);
    panel.append(buttons);
    els.hand.replaceChildren(panel);
    return;
  }
  // The person on screen sees the table from here on; their next recap starts here.
  if (players().filter((player) => !isAI(player) && !isOut(player)).length > 1) seatSeen[owner] = state;
  els.handLabel.textContent = owner === 'you' ? '' : `${nameOf(owner)}'s hand`;
  // Deciding on the opening hand: show every card whole.
  const opening = (state.legalActions ?? []).some((action) => ['keepHand', 'bottomCards'].includes(action.type));
  els.hand.classList.toggle('reveal', opening);
  els.hand.replaceChildren(...cards.map((object, index) => {
    const node = cardNode(object, 'hand');
    node.style.setProperty('--fan', String(index - (cards.length - 1) / 2));
    node.style.zIndex = String(index + 1);
    return node;
  }));
  if (!cards.length) els.hand.append(el('span', 'hand-empty', 'No cards in hand'));
}

function renderPhases() {
  const current = state.game.step;
  els.phases.replaceChildren();
  // Whose turn and which one, always in view (the banner only flashes it).
  const active = state.game.active;
  const whose = active === 'you' && !hotSeat() ? 'yours' : `${nameOf(active)}'s`;
  els.phases.dataset.turn = `Turn ${state.game.turn} · ${whose}`;
  els.phases.className = `phases seat-${active}`;
  let passed = true;
  for (const phase of PHASES) {
    const item = el('li', 'phase');
    const here = phase.steps.includes(current);
    if (here) {
      item.classList.add('current');
      passed = false;
    } else if (passed) item.classList.add('done');
    item.append(el('span', 'phase-name', phase.label));
    if (here && phase.steps.length > 1) item.append(el('span', 'phase-step', STEP_NAME[current]));
    els.phases.append(item);
  }
}

function targetNames(targets) {
  return Object.values(targets ?? {})
    .flat()
    .filter((value) => value != null && value !== '')
    .map((value) => {
      if (typeof value === 'number') return objectById(value)?.name ?? `#${value}`;
      // A spell or ability on the stack is targeted by its stack id.
      const entry = (state?.stack ?? []).find((item) => item.id === value);
      return entry ? entry.name : nameOf(value);
    });
}

function spotlightCard(sourceId, className) {
  const card = cardOf(sourceId);
  let node;
  if (card.image) {
    node = el('img', className);
    node.src = card.image;
    node.alt = card.name ?? '';
  } else {
    node = el('div', `${className} spot-text`);
    node.append(el('strong', '', card.name ?? ''), el('p', '', card.oracle_text ?? ''));
  }
  // Flights land on and take off from this exact image.
  node.dataset.spotId = String(sourceId);
  return node;
}

/**
 * The card being used, shown large over the right side of the table: the
 * spell whose targets are being chosen, or the top of the stack with the
 * items below it as a smaller column (most recent first).
 */
function renderSpotlight() {
  const node = els.spotlight;
  const items = [...(state.stack ?? [])].reverse();
  const casting = pending && ['cast', 'activate', 'putTrigger'].includes(pending.action.type) ? pending.action : null;
  const key = casting ? `cast-${casting.objectId}` : items.map((item) => item.id).join('|');
  node.replaceChildren();
  if (!casting && !items.length) {
    node.className = 'spotlight';
    node.dataset.key = '';
    return;
  }
  const fresh = node.dataset.key !== key;
  node.dataset.key = key;
  node.className = `spotlight show${fresh ? ' enter' : ''}`;

  const lead = el('figure', 'spot-lead');
  if (casting) {
    lead.classList.add(`seat-${casting.player}`);
    lead.append(spotlightCard(casting.objectId, 'spot-image'));
    const caption = el('figcaption');
    caption.append(el('strong', '', casting.label), el('span', '', 'Choose on the table'));
    const chosen = targetNames(Object.fromEntries(Object.entries(pending.targets).filter(([k]) => k !== '__x')));
    if (chosen.length) caption.append(el('span', 'spot-targets', `→ ${chosen.join(', ')}`));
    lead.append(caption);
    node.append(lead);
  }
  const [top, ...rest] = items;
  if (top && !casting) {
    lead.classList.add(`seat-${top.controller}`);
    if (top.sourceId != null) lead.append(spotlightCard(top.sourceId, 'spot-image'));
    const caption = el('figcaption');
    caption.append(el('strong', '', top.name), el('span', 'spot-who', `${nameOf(top.controller)} · ${top.kind}`));
    const targets = targetNames(top.targets);
    if (targets.length) caption.append(el('span', 'spot-targets', `→ ${targets.join(', ')}`));
    lead.append(caption);
    node.append(lead);
  }
  const below = casting ? items : rest;
  if (below.length) {
    const list = el('ol', 'spot-queue');
    list.setAttribute('aria-label', 'Waiting on the stack');
    for (const item of below) {
      const entry = el('li', `seat-${item.controller}`);
      if (item.sourceId != null) entry.append(spotlightCard(item.sourceId, 'spot-thumb'));
      entry.append(el('span', '', item.name));
      list.append(entry);
    }
    node.append(el('span', 'spot-label', 'Then resolves'), list);
  }
}

function renderCombat() {
  els.combat.replaceChildren();
  if (state.game.result || !PHASES[2].steps.includes(state.game.step) || state.game.step === 'endCombat') return;
  const combat = state.game.combat ?? {};
  for (const id of combat.attackers ?? []) {
    const blockers = combat.blocks?.[id] ?? [];
    const line = el('div', 'combat-line');
    line.append(el('strong', '', objectById(id)?.name ?? `#${id}`));
    // Its power/toughness, always readable here (on the table the prompt can
    // sit over it while blockers are chosen).
    const attacker = objectById(id);
    const pt = attacker ? ptNode(attacker, cardOf(id))?.textContent : null;
    if (pt) line.append(el('span', 'combat-pt', pt));
    const target = combat.attackTargets?.[id];
    if (target && players().length > 2) line.append(el('span', 'versus', `→ ${nameOf(target)}`));
    let relation = 'attacks';
    if (combat.blockersDeclared || (combat.blockersDeclaredBy ?? []).includes(target)) {
      relation = blockers.length ? 'blocked by' : 'unblocked';
    }
    line.append(el('span', 'versus', relation));
    if (blockers.length) line.append(el('span', '', blockers.map((b) => objectById(b)?.name ?? `#${b}`).join(', ')));
    els.combat.append(line);
  }
}

// ---------------------------------------------------------------- prompt & controls

function promptText() {
  if (state.game.result) {
    const { winner, reason } = state.game.result;
    const turns = `after ${state.game.turn} turn${state.game.turn === 1 ? '' : 's'}`;
    if (!winner) return `The game is a draw, ${turns}: the last players left lost together.`;
    // The engine's reasons (leaveGame): life, commander damage, or drawing from an empty library.
    const why = {
      life: 'went to 0 life',
      commander: 'took 21 combat damage from one commander',
    }[reason] ?? 'had to draw from an empty library';
    const losers = players().filter((player) => player !== winner);
    const who = losers.length === 1 ? nameOf(losers[0]) : 'The last player out';
    return `${who} ${why}. ${nameOf(winner)} won, ${turns}.`;
  }
  // While the computer plays, its latest move, as it happens ("Opponent (AI):
  // Cast Lightning Bolt → Ana"), not only once its turn is over.
  if (aiActor) {
    return lastAIMove?.player === aiActor && lastAIMove.label
      ? `${nameOf(aiActor)} (AI): ${lastAIMove.label}`
      : `${nameOf(aiActor)} (AI) is playing…`;
  }
  const handoff = handView(handOwner()).covered;
  if (handoff) {
    return optionalResponse(handoff)
      ? `${nameOf(handoff)} may respond: ask across the table.`
      : `${nameOf(handoff)} to act: pass the screen, then show the hand.`;
  }
  if (pending) {
    const { action } = pending;
    const who = nameOf(action.player);
    if (action.type === 'declareAttackers') {
      return ((action.defenders ?? []).length > 1
        ? `${who}: click creatures to attack ${typeof pending.defender === 'number' ? (objectById(pending.defender)?.name ?? 'it') : nameOf(pending.defender)}, or drag each one onto the player it attacks.`
        : `${who}: click creatures to attack with, or drag them onto ${nameOf(action.defenders?.[0])}.`) + swingBackNote(action.player);
    }
    if (action.type === 'declareBlockers') {
      const ask = pending.selectedBlocker == null
        ? `${who}: drag a creature onto the attacker it blocks, or click one and then the attacker.`
        : `Now click the attacker that ${objectById(pending.selectedBlocker)?.name} blocks.`;
      return `${ask}${blockTally(action.player)}`;
    }
    if (action.type === 'assignDamage') return `${who}: order the blockers that take damage first.`;
    if (action.type === 'bottomCards') {
      const plural = action.count === 1 ? 'card' : 'cards';
      // 103.5 puts the cards on the bottom as part of each mulligan, before the
      // next keep-or-mulligan: people expect it after keeping, so say so.
      return `${who}: click ${action.count} ${plural} to put on the bottom of your library (${pending.bottom.size}/${action.count}). This is part of the mulligan you took (rule 103.5); then you keep this hand or take another mulligan.`;
    }
    if (action.type === 'answerChoice') {
      const range = action.min === action.max ? `${action.min}` : `${action.min}–${action.max}`;
      const picks = Array.isArray(pending.answer) ? ` Choose ${range} (${pending.answer.length} chosen).` : '';
      return `${who} — ${action.source}: "${action.prompt}"${picks}`;
    }
    const cost = pendingCost();
    if (!pendingField() && cost) {
      if (cost.kind === 'x') return `${action.label}: choose ${cost.label}.`;
      const picked = pending.costs[cost.key]?.length ?? 0;
      return `${action.label}: to pay "${cost.label}", click ${cost.min} (${picked}/${cost.min}).`;
    }
    const field = pendingField();
    if (field?.multiple) {
      const count = pending.targets[field.opId]?.length ?? 0;
      return `${action.label}: click ${field.min ? `${field.min} to ` : 'up to '}${field.max} for "${field.text.replace(/\.$/, '')}" (${count} chosen), then put it on the stack.`;
    }
    if (field) return `${action.label}: choose for "${field.text.replace(/\.$/, '')}".`;
    if (action.xPaid != null) return `${action.label}: choose X.`;
    return `${action.label}: ready.`;
  }
  const free = state.game.freeCast;
  if (free) {
    const names = (free.candidates ?? []).map((id) => objectById(id)?.name).filter(Boolean);
    if (free.many) {
      return `${free.source}: ${nameOf(free.player)} may cast any number of ${names.join(', ')} without paying their mana costs. Click them in the exile viewer, then Done.`;
    }
    return `${free.source}: ${nameOf(free.player)} may cast ${names[0] ?? 'the exiled card'} without paying its mana cost. Click it in the exile viewer, or decline.`;
  }
  const toCommand = (state.legalActions ?? []).find((a) => a.type === 'commanderToCommand');
  if (toCommand) {
    const choice = state.game.commanderChoices?.[0];
    const name = objectById(toCommand.objectId)?.name ?? 'Their commander';
    const where = choice?.zone === 'exile' ? 'into exile' : `to the ${choice?.zone ?? 'graveyard'}`;
    return `${name} went ${where}. ${nameOf(toCommand.player)} may put it into the command zone.`;
  }
  const keep = (state.legalActions ?? []).find((a) => a.type === 'keepHand');
  if (keep) {
    const taken = state.game.setup?.mulligans?.[keep.player] ?? 0;
    const so = taken ? ` (${taken} mulligan${taken === 1 ? '' : 's'} so far)` : '';
    return `${nameOf(keep.player)}: keep this opening hand or take a mulligan${so}.`;
  }
  const ward = (state.legalActions ?? []).find((a) => a.type === 'declineWard');
  if (ward) return `${nameOf(ward.player)} must pay the ward cost or the spell is countered.`;
  const combatText = combatGateText();
  if (combatText) return combatText;
  const top = state.stack?.at(-1);
  // Why the table is waiting here (auto-pass stops only where a play makes sense),
  // naming the plays that make it worth stopping.
  const { game } = state;
  const me = (state.legalActions ?? []).find((action) => action.type === 'pass')?.player;
  if (top) {
    const theirs = top.controller !== me;
    return `${top.name} (${nameOf(top.controller)}) is on the stack: ${theirs ? 'respond, or let it resolve' : 'let it resolve, or add to it'}.${theirs && me ? playsNote() : ''}`;
  }
  if (me && state.canAct) {
    if (game.active === me && (game.step === 'main1' || game.step === 'main2')) {
      return `${hotSeat() ? `${nameOf(me)}'s` : 'Your'} main phase: cards you can play glow. Click one to play it; mana is tapped for you.`;
    }
    if (game.active !== me) {
      const attacking = (game.combat?.attackers?.length ?? 0) > 0;
      if (game.step === 'end') return `${nameOf(game.active)}'s end step: last chance to play something before your turn, or continue.${playsNote()}`;
      if (game.step === 'declareAttackers' && attacking) return `${nameOf(game.active)} is attacking: you can respond before blockers are declared, or continue.${playsNote()}`;
      if (game.step === 'declareBlockers' && attacking) return `Blockers are declared: last chance before damage, or continue.${playsNote()}`;
    }
  }
  return '';
}

/** 302.6, as the engine reads it (engine.js summoningSick): sick until its controller's next turn begins. */
function summoningSick(object) {
  const entered = state.game.turnEntered?.[object.id];
  if (entered == null) return false;
  if (!state.game.turnBegan) return entered === state.game.turn;
  const began = state.game.turnBegan[object.controller];
  return began == null || entered >= began;
}

const powerOfObject = (object) => Number(object?.effectivePower ?? object?.power) || 0;
const creatures = (n) => `${n} creature${n === 1 ? '' : 's'}`;

/**
 * The sentence for a combat declaration waiting on a person: who attacks them
 * and with how much power (blockers), or what could swing back (attackers).
 * Facts from the table only: power on the battlefield, not predicted damage.
 */
/** Set by combatGateText: the declaration on screen faces lethal damage. */
let promptDanger = false;

function combatGateText() {
  promptDanger = false;
  const gate = (state.legalActions ?? []).find((a) => a.type === 'declareAttackers' || a.type === 'declareBlockers');
  if (!gate) return '';
  const { game } = state;
  const who = nameOf(gate.player);
  if (gate.type === 'declareBlockers') {
    const targets = game.combat?.attackTargets ?? {};
    const atMe = (game.combat?.attackers ?? []).filter((id) => targets[id] == null || targets[id] === gate.player
      || objectById(targets[id])?.controller === gate.player);
    const power = atMe.reduce((sum, id) => sum + powerOfObject(objectById(id)), 0);
    const you = who === 'You';
    const attack = `${nameOf(game.active)} attacks ${you ? 'you' : who} with ${creatures(atMe.length)} (${power} power)`;
    const life = state.life?.[gate.player];
    const lethalLife = life != null && power >= life;
    // 903.10a: 21 combat damage from one commander loses the game.
    const taken = game.commanderDamage?.[gate.player] ?? {};
    const lethalCommander = atMe.find((id) => state.game.commanders?.[id] != null
      && (taken[id] ?? 0) + powerOfObject(objectById(id)) >= 21);
    promptDanger = lethalLife || Boolean(lethalCommander);
    const stakes = life == null ? '.' : ` against ${you ? 'your' : `${who}'s`} ${life} life${lethalLife ? ': unblocked, that is lethal' : ''}.`
      + (lethalCommander ? ` Unblocked, ${objectById(lethalCommander)?.name} reaches 21 commander damage (${taken[lethalCommander] ?? 0} so far): lethal.` : '');
    if (actionNeedsInput(gate)) return `${attack}${stakes} ${who}: choose blockers, or take the damage.`;
    // Why there's nothing to choose: no creature, all tapped, or none able to block these.
    const mine = (state.objects ?? []).filter((object) => object.zone === 'battlefield' && object.controller === gate.player && isCreature(object));
    const has = you ? 'You have' : `${who} has`;
    const whose = you ? 'Your' : `${who}'s`;
    let why;
    if (!mine.length) why = `${has} no creatures to block with.`;
    else if (mine.every((object) => object.status?.tapped)) why = `${whose} ${mine.length === 1 ? 'only creature is' : 'creatures are all'} tapped.`;
    else why = `${has} no creature that can block these attackers.`;
    return `${attack}${stakes} ${why}`;
  }
  return `${who}: choose attackers, or skip combat.${swingBackNote(gate.player)}`;
}

/**
 * While blockers are chosen: what still gets through and where it leaves the
 * defender ("Unblocked: 11 damage, you'd be at 3."), from the attackers'
 * power, red when it reaches their life.
 */
function blockTally(player) {
  const game = state.game;
  const targets = game.combat?.attackTargets ?? {};
  const atMe = (game.combat?.attackers ?? []).filter((id) => targets[id] == null || targets[id] === player
    || objectById(targets[id])?.controller === player);
  const blocked = new Set(Object.entries(pending?.blocks ?? {}).filter(([, ids]) => ids.length).map(([id]) => Number(id)));
  const through = atMe.filter((id) => !blocked.has(id)).reduce((sum, id) => sum + powerOfObject(objectById(id)), 0);
  const life = state.life?.[player];
  if (life == null) return '';
  if (through >= life) promptDanger = true;
  const who = nameOf(player);
  return ` Unblocked: ${through} damage, ${who === 'You' ? "you'd be" : `${who} would be`} at ${life - through}.`;
}

/**
 * Before attacking: what the other side could swing back with on its turn
 * (all of its creatures untap then), against the attacker's life.
 */
function swingBackNote(player) {
  const others = (state.objects ?? []).filter((object) => object.zone === 'battlefield' && object.controller !== player
    && !isOut(object.controller) && isCreature(object));
  const power = others.reduce((sum, object) => sum + powerOfObject(object), 0);
  const life = state.life?.[player];
  if (!others.length || life == null) return '';
  const who = nameOf(player);
  // As much as the attacker's life: say so, in red, before they tap their blockers to attack.
  const lethal = power >= life;
  if (lethal) promptDanger = true;
  return ` The other side has ${creatures(others.length)} (${power} power) to swing back; ${who === 'You' ? 'you have' : `${who} has`} ${life} life${lethal ? ': that is lethal if nothing blocks' : ''}.`;
}

/**
 * "Since your last move" beside the controls (the centre line's summary
 * column). While a spell is held up in the stack spotlight, which floats over
 * that column, the recap goes on top of the spotlight instead of under it.
 */
function renderRecap() {
  const slot = $('recap');
  slot.replaceChildren();
  els.spotlight.querySelector('.recap')?.remove();
  if (!recap?.expanded) slot.style.minHeight = '';
  // It lasts until the turn has moved on past its viewer's own turn: seen at
  // the computer's end step, it stays through the viewer's turn that follows.
  if (recap && recap.turn != null && state.game.turn !== recap.turn && state.game.active !== recap.viewer) recap = null;
  if (!recap || aiActor) return;
  const inSpotlight = els.spotlight.classList.contains('show');
  const box = el('section', `recap${recap.expanded ? ' expanded' : ''}${inSpotlight ? ' in-spotlight' : ''}`);
  box.setAttribute('aria-label', 'Since your last move');
  box.setAttribute('role', 'status');
  const head = el('div', 'recap-head');
  head.append(el('strong', '', 'Since your last move'));
  const close = el('button', 'recap-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close the recap');
  close.addEventListener('click', () => {
    recap = null;
    renderRecap();
  });
  head.append(close);
  box.append(head);
  if (recap.life) box.append(el('p', 'recap-life', recap.life));
  // The latest events stay visible; earlier ones open on request, nothing is dropped.
  const LIMIT = 4;
  const shown = recap.expanded ? recap.events : recap.events.slice(-LIMIT);
  const list = el('ol');
  for (const line of shown) list.append(el('li', '', line));
  if (shown.length) box.append(list);
  const hidden = recap.events.length - shown.length;
  if (hidden > 0 || recap.expanded) {
    const more = el('button', 'link-button recap-more', recap.expanded ? 'Show less' : `Show ${hidden} earlier`);
    more.type = 'button';
    more.addEventListener('click', () => {
      // The open list floats over the table; its slot keeps the closed height.
      if (!recap.expanded) slot.style.minHeight = `${box.offsetHeight}px`;
      else slot.style.minHeight = '';
      recap.expanded = !recap.expanded;
      renderRecap();
    });
    box.append(more);
  }
  if (inSpotlight) els.spotlight.prepend(box);
  else slot.append(box);
}

function renderPrompt() {
  renderRecap();
  els.prompt.replaceChildren();
  // Always there, even empty, so the controls keep their place.
  promptDanger = false;
  const line = el('p', 'prompt-text', promptText());
  // Lethal damage coming in: the sentence is red, not just one more line.
  line.classList.toggle('danger', promptDanger);
  els.prompt.append(line);
  renderPromptNote();
  // Stopped on someone else's turn for a play: offer to stop stopping for it.
  // Only when the hand on screen is that person's: the chips name cards in it
  // (never under the pass-the-screen panel, nor while someone else's hand is
  // shown because this person only passes).
  if (othersStop() && handView(handOwner()).show === handOwner()) {
    const entries = playEntries().slice(0, 3);
    if (entries.length) {
      const row = el('div', 'prompt-row');
      for (const entry of entries) {
        const chip = el('button', 'chip quiet', `Don't stop for ${entry.label}`);
        chip.type = 'button';
        chip.title = 'For the rest of this game, auto-pass ignores this play on other players\' turns. You can still play it whenever you stop.';
        chip.addEventListener('click', () => {
          for (const key of entry.keys) ignoredPlays().add(key);
          render();
          scheduleAutoPass();
        });
        row.append(chip);
      }
      els.prompt.append(row);
    }
  }
  // A yes/no that a card asks: answer it the same way for the rest of the game.
  if (pending?.action.type === 'answerChoice' && pending.action.kind === 'yesNo' && pending.action.source) {
    const ask = pending.action;
    const short = String(ask.source).split(/[,:]/)[0];
    const row = el('div', 'prompt-row');
    for (const value of ask.cantPay ? [false] : [true, false]) {
      const chip = el('button', 'chip quiet', `Always ${value ? 'Yes' : 'No'} for ${short}`);
      chip.type = 'button';
      chip.title = `For the rest of this game, ${short}'s "${ask.prompt}" is answered ${value ? 'Yes (No when it can\'t be paid)' : 'No'} by itself.`;
      chip.addEventListener('click', () => {
        answersBook().set(answerKey(ask), value);
        saveAnswers();
        sendAnswer(value);
      });
      row.append(chip);
    }
    els.prompt.append(row);
  }
  if (pending) {
    const { action } = pending;
    if (action.type === 'declareAttackers' && (action.defenders ?? []).length > 1) {
      const row = el('div', 'prompt-row');
      for (const player of action.defenders) {
        // A planeswalker (508.1b) is offered by its name and loyalty.
        const label = typeof player === 'number' ? (action.defenderLabels?.[player] ?? `#${player}`) : nameOf(player);
        const chip = el('button', `chip${pending.defender === player ? ' on' : ''}`, `Attack ${label}`);
        chip.type = 'button';
        chip.setAttribute('aria-pressed', String(pending.defender === player));
        chip.addEventListener('click', () => pickPlayer(player));
        row.append(chip);
      }
      els.prompt.append(row);
    }
    const field = pendingField();
    // Other players first, the caster last: the first chip is never one's own seat.
    const playerOptions = (field?.options ?? []).filter((o) => typeof o.value === 'string')
      .sort((a, b) => Number(a.value === action.player) - Number(b.value === action.player));
    if (playerOptions.length) {
      const row = el('div', 'prompt-row');
      for (const option of playerOptions) {
        // Players by seat name; spells and abilities on the stack by their label.
        const button = el('button', 'chip', PLAYER_NAME[option.value] ? nameOf(option.value) : option.label);
        button.type = 'button';
        button.addEventListener('click', () => pickTarget(option.value));
        row.append(button);
      }
      els.prompt.append(row);
    }
    if (field && !field.options.length) {
      els.prompt.append(el('p', 'prompt-error', 'There is no legal choice. Cancel this action.'));
    }
    // Non-object answers: chips for options, players and modes; a number box.
    if (action.type === 'answerChoice' && action.kind !== 'yesNo') {
      if (action.kind === 'number') {
        const label = el('label', 'x-input', 'Number ');
        const input = el('input');
        input.type = 'number';
        input.min = '0';
        input.step = '1';
        input.value = pending.answer ?? '';
        input.addEventListener('input', () => {
          pending.answer = input.value === '' ? null : Number(input.value);
          renderControls();
        });
        label.append(input);
        els.prompt.append(label);
      } else {
        // Objects can also be clicked on the table; chips list them all,
        // including cards in hidden zones (library, exile).
        const row = el('div', 'prompt-row');
        for (const option of action.options) {
          const many = Array.isArray(pending.answer);
          const on = many ? pending.answer.includes(option.value) : pending.answer === option.value;
          const chip = el('button', `chip${on ? ' on' : ''}`, typeof option.value === 'string' ? nameOf(option.value) : option.label);
          chip.type = 'button';
          chip.setAttribute('aria-pressed', String(on));
          chip.addEventListener('click', () => {
            pending.answer = many ? togglePick(pending.answer, option.value, action.max) : option.value;
            render();
          });
          row.append(chip);
        }
        els.prompt.append(row);
      }
    }
    // "Remove X counters" and similar: X is chosen here.
    const xCost = !pendingField() && (action.costChoices ?? []).find((choice) => choice.kind === 'x');
    if (xCost) {
      const label = el('label', 'x-input', `${xCost.label}: `);
      const input = el('input');
      input.type = 'number';
      input.min = String(xCost.min);
      input.max = String(xCost.max);
      input.step = '1';
      input.value = pending.costs[xCost.key] ?? '';
      input.addEventListener('input', () => {
        const value = Number(input.value);
        pending.costs[xCost.key] = input.value !== '' && Number.isInteger(value) && value >= xCost.min && value <= xCost.max ? value : undefined;
        renderControls();
      });
      label.append(input);
      els.prompt.append(label);
    }
    if (action.xPaid != null) {
      const label = el('label', 'x-input', 'X ');
      const input = el('input');
      input.type = 'number';
      input.min = '0';
      input.step = '1';
      input.value = String(pending.targets.__x ?? action.xPaid ?? 0);
      input.addEventListener('input', () => { pending.targets.__x = Number(input.value); });
      pending.targets.__x ??= Number(input.value);
      label.append(input);
      els.prompt.append(label);
    }
    if (action.type === 'assignDamage') {
      for (const attacker of action.attackers ?? []) {
        const order = pending.order[String(attacker.id)] ?? [];
        if (order.length < 2) continue;
        const list = el('ol', 'damage-order');
        list.setAttribute('aria-label', `${attacker.name} damage order`);
        order.forEach((blockerId, index) => {
          const item = el('li');
          item.append(el('span', '', objectById(blockerId)?.name ?? `#${blockerId}`));
          if (index > 0) {
            const up = el('button', 'chip', 'Earlier');
            up.type = 'button';
            up.addEventListener('click', () => {
              [order[index - 1], order[index]] = [order[index], order[index - 1]];
              render();
            });
            item.append(up);
          }
          list.append(item);
        });
        els.prompt.append(el('span', 'damage-title', attacker.name), list);
      }
    }
  }
  if (lastError) els.prompt.append(el('p', 'prompt-error', lastError));
}

function control(label, run, kind = 'secondary', disabled = false) {
  return { label, run, kind, disabled };
}

/** The one big button always names what happens next; secondary buttons are the alternatives. */
function controlsModel() {
  // Testing a deck, the next thing wanted is another game with it: Rematch leads.
  if (state.game.result) {
    return state.setup?.decks
      ? [control('Rematch (same decks, new shuffle)', () => rematch(), 'primary'), control('New game…', () => openNewGame())]
      : [control('New game…', () => openNewGame(), 'primary')];
  }
  // The computer plays its own seat: nothing to click until a person must act.
  if (aiActor) return [];
  // Hot-seat: the next person hasn't taken the screen yet (the hand panel's button reveals it).
  if (handCovered(handOwner())) return [];
  // Auto-pass is about to pass: the buttons would be gone before they could be used.
  // Leaving one's own main phase: a beat with the one button that keeps it.
  if (autoPassAction()) return autoPassBeat ? [control('Stay in this phase', stayInPhase, 'primary'), control('Move on now', moveOnNow)] : [];
  if (pending) {
    const { action } = pending;
    let label = 'Confirm';
    // Choosing attackers or blockers: the primary does what was chosen and
    // waits for a choice; skipping is the quiet secondary, so a second click
    // on the spot of "Choose attackers" can't skip combat.
    if (action.type === 'declareAttackers' || action.type === 'declareBlockers') {
      const count = action.type === 'declareAttackers'
        ? pending.attackers.size
        : Object.values(pending.blocks).reduce((sum, ids) => sum + ids.length, 0);
      const verb = action.type === 'declareAttackers' ? 'Attack' : 'Block';
      const forced = (action.candidates ?? []).some((candidate) => candidate.mustAttack);
      return [
        control(`${verb} with ${count}`, submitPending, 'primary', !count || !pendingComplete()),
        ...(forced ? [] : [control(action.type === 'declareAttackers' ? 'No attack' : 'No blocks', () => { pending = null; sendDefault(action); })]),
        control('Cancel', cancelPending),
      ];
    }
    if (action.type === 'assignDamage') label = 'Deal damage';
    if (['cast', 'activate', 'payWard', 'bottomCards'].includes(action.type)) label = action.label;
    // The button names what it will hit ("Cast Lightning Bolt → Beto"), and says
    // so when that is the caster ("→ Ana (yourself)").
    if (['cast', 'activate'].includes(action.type) && pendingComplete()) {
      const picked = Object.values(pending.targets).flat().filter((value) => value != null);
      if (picked.length) label = `${action.label} → ${picked.map((value) => targetName(action, value)).join(', ')}`;
    }
    // The bottom choice is the only way forward; there is nothing to cancel to.
    if (action.type === 'bottomCards') return [control(label, submitPending, 'primary', !pendingComplete())];
    if (action.type === 'answerChoice') {
      if (action.kind === 'yesNo') {
        // Can't be paid even by tapping everything: No is the only real answer.
        if (action.cantPay) return [control('No (not enough mana to pay)', () => sendAnswer(false), 'primary')];
        return [control('Yes', () => sendAnswer(true), 'primary'), control('No', () => sendAnswer(false))];
      }
      return [control('Confirm', submitPending, 'primary', !pendingComplete())];
    }
    if (action.type === 'putTrigger') {
      return [control('Put on the stack', submitPending, 'primary', !pendingComplete())];
    }
    return [
      control(label, submitPending, 'primary', !pendingComplete()),
      control('Cancel', cancelPending),
    ];
  }
  const actions = state.legalActions ?? [];
  // Tibalt's Trickery: cast the exiled card for free (click it) or decline.
  const declineFree = actions.find((a) => a.type === 'declineFreeCast');
  if (declineFree) return [control(declineFree.label, () => sendAction(declineFree))];
  const toCommand = actions.find((a) => a.type === 'commanderToCommand');
  if (toCommand) {
    const stays = actions.find((a) => a.type === 'commanderStays');
    return [
      control(toCommand.label, () => sendAction(toCommand), 'primary'),
      ...(stays ? [control(stays.label, () => sendAction(stays))] : []),
    ];
  }
  const keep = actions.find((a) => a.type === 'keepHand');
  if (keep) {
    const mulligan = actions.find((a) => a.type === 'mulligan');
    return [
      control(keep.label, () => sendAction(keep), 'primary'),
      ...(mulligan ? [control(mulligan.label, () => sendAction(mulligan))] : []),
    ];
  }
  const pay = actions.find((a) => a.type === 'payWard');
  const decline = actions.find((a) => a.type === 'declineWard');
  if (decline) {
    return [
      ...(pay ? [control(pay.label, () => runAction(pay), 'primary')] : []),
      control(decline.label, () => runAction(decline), pay ? 'secondary' : 'primary'),
    ];
  }
  const gate = actions.find((a) => COMBAT_GATES.includes(a.type));
  if (gate) {
    const choose = { declareAttackers: 'Choose attackers', declareBlockers: 'Choose blockers', assignDamage: 'Order damage' }[gate.type];
    const skip = { declareAttackers: 'No attack', declareBlockers: 'No blocks', assignDamage: 'Damage in listed order' }[gate.type];
    // 508.1d: with a creature that must attack, "No attack" isn't an option.
    const forced = gate.type === 'declareAttackers' && (gate.candidates ?? []).some((candidate) => candidate.mustAttack);
    if (forced) return [control(choose, () => startPending(gate), 'primary')];
    return actionNeedsInput(gate)
      ? [control(choose, () => startPending(gate), 'primary'), control(skip, () => sendDefault(gate))]
      : [control(skip, () => sendDefault(gate), 'primary')];
  }
  const top = state.stack?.at(-1);
  if (top) return [control(`Resolve ${top.name}`, resolveTop, 'primary')];
  const { step } = state.game;
  if (step === 'main1') return [control('Go to combat', goToCombat, 'primary'), control('Next step', nextStep), control('End turn', endTurn)];
  if (step === 'main2') return [control('End turn', endTurn, 'primary'), control('Next step', nextStep)];
  return [control('Continue', continueGame, 'primary'), control('Next step', nextStep), control('End turn', endTurn)];
}

function renderControls() {
  els.controls.replaceChildren();
  // A commander's owner decides on the command zone before anyone else acts;
  // a free cast during a resolution is decided by its player.
  const priority = state.game.commanderChoices?.[0]?.owner ?? state.game.freeCast?.player ?? state.game.priority;
  // While a computer seat plays, the prompt already says so: no second label.
  if (priority && !state.game.result && !aiActor) {
    const label = !autoPassAction() ? `${nameOf(priority)} to act`
      : autoPassBeat ? `${nameOf(priority)}: nothing left to play, moving on…`
        : `${nameOf(priority)}: nothing to do here, passing…`;
    els.controls.append(el('span', `acting seat-${priority}`, label));
  }
  for (const entry of controlsModel()) {
    const button = el('button', `control ${entry.kind}`, entry.label);
    button.type = 'button';
    button.disabled = busy || entry.disabled;
    button.addEventListener('click', () => entry.run());
    els.controls.append(button);
  }
  renderAutoPass();
  renderStops();
  const info = state.undo ?? {};
  // Hot-seat: with the screen being passed, an undo would bring back the
  // previous person's decision, and their hand, to whoever has the screen.
  const covered = handView(handOwner()).covered;
  els.undo.disabled = busy || !info.available || Boolean(covered);
  const label = String(info.label ?? '').replace(/\((you|opponent|left|across|right)\)/g, (whole, seat) => (players().includes(seat) ? `(${nameOf(seat)})` : whole));
  els.undo.textContent = info.available ? `Undo: ${label}` : 'Undo';
  // The button has a fixed width: the whole gesture's name is in its tooltip.
  els.undo.title = covered ? `Undo is off while the screen passes to ${nameOf(covered)}` : `${info.available ? `Undo: ${label}` : 'Undo the last action'} (Ctrl+Z)`;
  ng.open.disabled = busy;
  const setup = state.setup?.decks ? state.setup : null;
  ng.seedInfo.textContent = setup ? `Seed ${setup.seed} · ${setup.startingLife} life` : 'Test decks, fixed order';
  ng.seedInfo.title = setup ? 'Start a new game with this seed to get the same shuffles' : '';
}

els.undo.addEventListener('click', () => undo());

// ---------------------------------------------------------------- new game dialog
// Each seat picks a sample deck or pastes a list ("4 Lightning Bolt" per
// line). Pasted lists are checked by the server as you type: unknown names
// block the start, cards the engine can't cast and size limits are warnings.

const SEAT_ORDER = { 2: ['you', 'opponent'], 4: ['you', 'left', 'across', 'right'] };
const NEW_GAME_KEY = 'kitchen-table-new-game';
const ng = {
  dialog: $('new-game'),
  form: $('new-game-form'),
  seats: $('ng-seats'),
  error: $('ng-error'),
  open: $('new-game-open'),
  seedInfo: $('seed-info'),
  start: $('ng-start'),
  warn: $('ng-warn'),
};
let samples = null;
/** seat -> { sample } | { text }; kept between openings of the dialog. */
let deckChoices = {};
/** Seats the computer will play. */
let aiSeats = new Set();
const checkTimers = {};

function loadNewGameSettings() {
  try { return JSON.parse(localStorage.getItem(NEW_GAME_KEY)) ?? {}; } catch { return {}; }
}

function saveNewGameSettings(settings) {
  try { localStorage.setItem(NEW_GAME_KEY, JSON.stringify(settings)); } catch { /* storage blocked */ }
}

const formValue = (name) => ng.form.elements[name]?.value;
const deckFormat = () => (formValue('life') === '40' ? 'commander' : 'constructed');

/**
 * A deck check at a glance: one line with the size and commander, errors in
 * full (they stop the game from starting), and warnings and cards the engine
 * can't cast yet folded under a count.
 */
function renderDeckReport(target, report) {
  target.replaceChildren();
  if (!report) return;
  const errors = report.errors ?? [];
  const commanders = report.commanders ?? [];
  const summary = el('p', `ng-summary ${errors.length ? 'bad' : 'ok'}`,
    `${report.size} card${report.size === 1 ? '' : 's'}${commanders.length ? ` · Commander: ${commanders.join(' + ')}` : ''}`
    + (errors.length ? ` · ${errors.length} problem${errors.length === 1 ? '' : 's'} to fix` : ''));
  target.append(summary);
  if (errors.length) {
    const list = el('ul', 'ng-report');
    for (const error of errors.slice(0, 8)) list.append(el('li', 'bad', error));
    if (errors.length > 8) list.append(el('li', 'bad', `…and ${errors.length - 8} more`));
    target.append(list);
  }
  const fold = (label, lines) => {
    if (!lines.length) return;
    const details = el('details', 'ng-fold');
    details.append(el('summary', '', label));
    const list = el('ul', 'ng-report');
    for (const line of lines) list.append(el('li', 'warn', line));
    details.append(list);
    target.append(details);
  };
  // The deck's size, if it is off, in full: the one warning that changes the game.
  if (report.sizeWarning) {
    const list = el('ul', 'ng-report ng-size');
    list.append(el('li', 'warn', report.sizeWarning));
    target.append(list);
  }
  const warnings = (report.warnings ?? []).filter((line) => line !== report.sizeWarning);
  fold(`${warnings.length}${report.sizeWarning ? ' more' : ''} warning${warnings.length === 1 ? '' : 's'} (the game can still start)`, warnings);
  const unsupported = report.unsupported ?? [];
  const count = unsupported.reduce((sum, entry) => sum + entry.count, 0);
  fold(`${count} card${count === 1 ? '' : 's'} can't be cast yet (they stay in the deck)`,
    unsupported.map((entry) => `${entry.count}× ${entry.name}: ${entry.reason}`));
  const notes = report.notes ?? [];
  fold(`${notes.length} card${notes.length === 1 ? '' : 's'} with partly modelled text`, notes.map((entry) => `${entry.name}: ${entry.note}`));
}

/** Seats whose list has errors (the game can't be set up with them). */
const seatErrors = {};

function syncStartButton() {
  const count = Number(formValue('players') ?? 2);
  ng.start.disabled = SEAT_ORDER[count].some((seat) => seatErrors[seat]);
  ng.start.title = ng.start.disabled ? 'Fix the problems in red first' : '';
}

function checkPasted(seat, text, target, onReport = null) {
  window.clearTimeout(checkTimers[seat]);
  checkTimers[seat] = window.setTimeout(async () => {
    if (!text.trim()) {
      target.replaceChildren(el('p', 'ng-summary bad', 'Paste a list, or pick a sample deck.'));
      seatErrors[seat] = true;
      syncStartButton();
      return;
    }
    try {
      const report = await api('/api/deck/check', { text, format: deckFormat() });
      renderDeckReport(target, report);
      seatErrors[seat] = report.errors.length > 0;
      syncStartButton();
      onReport?.(report);
    } catch (error) {
      target.replaceChildren(el('p', 'ng-error', error.message));
    }
  }, 300);
}

const COMMANDER_DEFAULT = 'cmdr-rorix';
const CONSTRUCTED_DEFAULT = 'red-burn';

/**
 * Switch the game's format (starting life 20 or 40). Computer seats playing a
 * sample deck of the other format get this format's default sample, so a
 * Commander list doesn't meet a 60-card deck. `focusSeat`'s pasted list
 * keeps the caret.
 */
function switchFormat(life, focusSeat = null) {
  ng.form.elements.life.value = String(life);
  const commander = String(life) === '40';
  for (const seat of aiSeats) {
    const sample = samples?.find((entry) => entry.id === deckChoices[seat]?.sample);
    if (!sample || sample.id === 'test') continue;
    if ((sample.format === 'commander') !== commander) deckChoices[seat] = { sample: commander ? COMMANDER_DEFAULT : CONSTRUCTED_DEFAULT };
  }
  renderSeatRows();
  if (focusSeat) {
    const area = ng.seats.querySelector(`.seat-${focusSeat} textarea`);
    area?.focus();
    area?.setSelectionRange(area.value.length, area.value.length);
  }
}

function seatRow(seat) {
  // A seat without a choice yet gets this format's default sample, so a new
  // seat at 40 life doesn't bring a 60-card deck.
  const choice = deckChoices[seat] ?? { sample: formValue('life') === '40' ? COMMANDER_DEFAULT : CONSTRUCTED_DEFAULT };
  const row = el('div', `ng-seat seat-${seat}`);
  const head = el('div', 'ng-seat-head');
  if (aiSeats.has(seat)) head.append(el('span', 'ng-seat-name', PLAYER_NAME[seat]));
  else {
    // A person's seat can carry their name (hot-seat: "Ana to act").
    const name = el('input', 'ng-seat-name ng-name');
    name.type = 'text';
    name.maxLength = 16;
    name.placeholder = `${PLAYER_NAME[seat]}: name?`;
    name.value = seatNames[seat] ?? '';
    name.setAttribute('aria-label', `Name for the ${PLAYER_NAME[seat]} seat`);
    name.addEventListener('input', () => {
      seatNames = { ...seatNames, [seat]: name.value };
      try { localStorage.setItem(SEAT_NAMES_KEY, JSON.stringify(seatNames)); } catch { /* storage blocked */ }
    });
    head.append(name);
  }
  // Who plays this seat: a person (hot-seat) or the computer.
  const who = el('select', 'ng-who');
  who.name = `who-${seat}`;
  who.setAttribute('aria-label', `Who plays ${nameOf(seat)}`);
  for (const [value, label] of [['human', 'Human'], ['ai', 'Computer']]) {
    const option = el('option', '', label);
    option.value = value;
    who.append(option);
  }
  who.value = aiSeats.has(seat) ? 'ai' : 'human';
  who.addEventListener('change', () => {
    if (who.value === 'ai') aiSeats.add(seat);
    else aiSeats.delete(seat);
    // The seat's head shows a name field for a person, the seat name for the computer.
    renderSeatRows();
  });
  head.append(who);
  const select = el('select');
  select.setAttribute('aria-label', `Deck for ${nameOf(seat)}`);
  select.name = `deck-${seat}`;
  for (const sample of samples) {
    const option = el('option', '', `${sample.name}${sample.list ? ` · ${sample.size}` : ''}`);
    option.value = sample.id;
    select.append(option);
  }
  const paste = el('option', '', 'Paste a list…');
  paste.value = '__paste';
  select.append(paste);
  select.value = choice.text != null ? '__paste' : choice.sample;
  head.append(select);
  const about = el('p', 'ng-about');
  const text = el('textarea');
  text.rows = 7;
  text.spellcheck = false;
  text.placeholder = '4 Lightning Bolt\n4 Grizzly Bears\n20 Mountain\n…';
  text.value = choice.text ?? '';
  const report = el('div', 'ng-check');
  const sync = () => {
    const pasting = select.value === '__paste';
    text.hidden = !pasting;
    if (pasting) {
      deckChoices[seat] = { text: text.value };
      about.textContent = 'One card per line, as exported by Moxfield, Arena or MTGO. A "Commander" line marks the commander; a "Sideboard" line ends the deck.';
      // A list that names a commander is a Commander deck: switch the game to 40 life.
      checkPasted(seat, text.value, report, (result) => {
        if (result.listsCommander && formValue('life') !== '40') switchFormat(40, seat);
      });
    } else {
      seatErrors[seat] = false;
      deckChoices[seat] = { sample: select.value };
      const sample = samples.find((entry) => entry.id === select.value);
      about.textContent = sample?.description ?? '';
      if (sample?.commanders?.length) about.textContent += ` Commander: ${sample.commanders.join(' + ')}.`;
      // Sample decks are checked too, so a Commander deck at 20 life says why
      // its commanders don't go to the command zone.
      if (sample?.list) checkPasted(seat, sample.list, report);
      else renderDeckReport(report, null);
    }
  };
  select.addEventListener('change', () => {
    const sample = samples.find((entry) => entry.id === select.value);
    if (sample?.format === 'commander' && formValue('life') !== '40') {
      // Picking a Commander deck switches the game to Commander (40 life).
      deckChoices[seat] = { sample: select.value };
      switchFormat(40);
      return;
    }
    sync();
    syncStartButton();
  });
  text.addEventListener('input', sync);
  row.append(head, about, text, report);
  sync();
  return row;
}

function renderSeatRows() {
  const count = Number(formValue('players') ?? 2);
  ng.seats.replaceChildren(...SEAT_ORDER[count].map(seatRow));
}

async function openNewGame() {
  if (busy) return;
  try {
    samples ??= (await api('/api/decks')).samples;
  } catch (error) {
    lastError = error.message;
    render();
    return;
  }
  const saved = loadNewGameSettings();
  const setup = state?.setup;
  deckChoices = { ...(saved.decks ?? {}), ...(setup?.decks ?? {}) };
  // Most people play the computer: every seat but yours is a computer unless chosen otherwise.
  // A game being played keeps its seats as they are, people included (an
  // empty computer list means everyone is a person, not "no choice yet").
  aiSeats = new Set(state?.game && !state.welcome ? (state.ai ?? []) : (saved.ai ?? ['opponent', 'left', 'across', 'right']));
  // Seats the current game doesn't have (switching from two players to four) start as computers too.
  for (const seat of SEAT_ORDER[4]) if (seat !== 'you' && !players().includes(seat)) aiSeats.add(seat);
  // Starting over while a game is being played ends it: say so before it happens.
  const inProgress = Boolean(state?.game && !state.game.result && !state.welcome);
  ng.warn.hidden = !inProgress;
  ng.start.textContent = inProgress ? 'End this game and start' : 'Start game';
  ng.form.elements.players.value = String(players().length === 4 ? 4 : 2);
  ng.form.elements.life.value = String(setup?.startingLife ?? saved.startingLife ?? 20);
  ng.form.elements.seed.value = '';
  ng.form.elements.mulligan.checked = setup ? setup.mulligan : saved.mulligan !== false;
  ng.error.textContent = '';
  renderSeatRows();
  ng.dialog.showModal();
}

async function startNewGame(body, errorTarget = ng.error) {
  errorTarget.textContent = '';
  ng.start.disabled = true;
  try {
    const next = await api('/api/new', body);
    // A server started before computer players existed ignores `ai`.
    if ((body.ai ?? []).length && !Array.isArray(next.ai)) {
      throw new Error('This server does not run computer players yet: restart it (node scripts\\serve-game.js) and start again.');
    }
    pending = null;
    els.toasts.replaceChildren();
    adopt(next, '', { quiet: true });
    return true;
  } catch (error) {
    errorTarget.textContent = error.message;
    return false;
  } finally {
    ng.start.disabled = false;
    syncStartButton();
  }
}

ng.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const count = Number(formValue('players'));
  const decks = Object.fromEntries(SEAT_ORDER[count].map((seat) => [seat, deckChoices[seat] ?? { sample: 'red-burn' }]));
  const settings = {
    decks,
    startingLife: Number(formValue('life')),
    mulligan: ng.form.elements.mulligan.checked,
    ai: SEAT_ORDER[count].filter((seat) => aiSeats.has(seat)),
  };
  const seed = formValue('seed').trim();
  if (await startNewGame({ players: count, ...settings, seed: seed || null })) {
    saveNewGameSettings({ ...settings, decks: { ...loadNewGameSettings().decks, ...decks } });
    ng.dialog.close();
  }
});
for (const input of ng.form.querySelectorAll('input[name="players"]')) input.addEventListener('change', renderSeatRows);
for (const input of ng.form.querySelectorAll('input[name="life"]')) {
  // The size limits depend on the format; re-check pasted lists, and match computer seats' sample decks.
  input.addEventListener('change', () => switchFormat(input.value));
}
$('ng-cancel').addEventListener('click', () => ng.dialog.close());
$('ng-quick').addEventListener('click', async () => {
  const count = Number(formValue('players'));
  const ai = SEAT_ORDER[count].filter((seat) => aiSeats.has(seat));
  if (await startNewGame({ players: count, ai })) ng.dialog.close();
});
ng.open.addEventListener('click', () => openNewGame());
ng.dialog.addEventListener('close', () => renderWelcome());

// ---------------------------------------------------------------- welcome (first visit)
// Until a game is set up or played, the table shows one panel: paste a list,
// play the computer. The deck is checked as it is typed; a list that names a
// commander starts a Commander game (40 life) against a Commander sample.

const wc = {
  root: $('welcome'),
  list: $('welcome-list'),
  check: $('welcome-check'),
  opponent: $('welcome-opponent'),
  opponentDeck: $('welcome-opponent-deck'),
  play: $('welcome-play'),
  sample: $('welcome-sample'),
  more: $('welcome-more'),
  error: $('welcome-error'),
};
let welcomeFormat = 'constructed';
let welcomeTimer = null;

function renderWelcome() {
  const welcoming = Boolean(state?.welcome) && !state?.game?.result;
  document.body.classList.toggle('welcoming', welcoming);
  wc.root.hidden = !welcoming || ng.dialog.open;
  if (welcoming && !samples) {
    api('/api/decks').then((result) => {
      samples ??= result.samples;
      fillWelcomeOpponents();
    }).catch(() => {});
  }
  // Browser build: a game left by another tab or an earlier visit is offered,
  // not walked into (on a shared computer it may be someone else's).
  if (welcoming && localGame && resumeOffer === undefined) {
    resumeOffer = null;
    api('/api/resume').then((offer) => {
      resumeOffer = offer.available ? offer : null;
      renderResumeOffer();
    }).catch(() => {});
  }
  renderResumeOffer();
}

/** The welcome's "Resume the last game" line (undefined: not asked yet). */
let resumeOffer;
function renderResumeOffer() {
  const box = $('welcome-resume');
  const welcoming = Boolean(state?.welcome) && !state?.game?.result;
  box.hidden = !welcoming || !resumeOffer;
  if (!resumeOffer) return;
  const who = resumeOffer.people > 1 ? `${resumeOffer.people} people at this computer` : 'against the computer';
  $('welcome-resume-about').textContent = `· turn ${resumeOffer.turn}, ${who}`;
}
$('welcome-resume-button').addEventListener('click', async () => {
  try {
    const next = await api('/api/resume', {});
    resumeOffer = null;
    pending = null;
    adopt(next, '', { quiet: true });
  } catch (error) {
    wc.error.textContent = error.message;
  }
});

/** The computer's deck: sample decks of the pasted list's format. */
function fillWelcomeOpponents() {
  if (!samples) return;
  const options = samples.filter((sample) => sample.id !== 'test' && (sample.format === 'commander') === (welcomeFormat === 'commander'));
  const keep = wc.opponentDeck.value;
  wc.opponentDeck.replaceChildren(...options.map((sample) => {
    const option = el('option', '', sample.commanders?.length ? `${sample.name}` : `${sample.name} · ${sample.size} cards`);
    option.value = sample.id;
    return option;
  }));
  const fallback = welcomeFormat === 'commander' ? COMMANDER_DEFAULT : CONSTRUCTED_DEFAULT;
  wc.opponentDeck.value = options.some((sample) => sample.id === keep) ? keep : fallback;
}

function checkWelcomeList() {
  window.clearTimeout(welcomeTimer);
  wc.error.textContent = '';
  const text = wc.list.value;
  if (!text.trim()) {
    renderDeckReport(wc.check, null);
    wc.opponent.hidden = true;
    wc.play.disabled = true;
    wc.play.textContent = 'Play the computer';
    return;
  }
  welcomeTimer = window.setTimeout(async () => {
    try {
      let report = await api('/api/deck/check', { text, format: 'constructed' });
      welcomeFormat = 'constructed';
      if (report.listsCommander) {
        report = await api('/api/deck/check', { text, format: 'commander' });
        welcomeFormat = 'commander';
      }
      if (wc.list.value !== text) return;
      renderDeckReport(wc.check, report);
      fillWelcomeOpponents();
      wc.opponent.hidden = false;
      wc.play.disabled = report.errors.length > 0;
      wc.play.textContent = welcomeFormat === 'commander' ? 'Play the computer · Commander, 40 life' : 'Play the computer';
    } catch (error) {
      wc.check.replaceChildren(el('p', 'ng-error', error.message));
    }
  }, 250);
}

async function startFromWelcome(decks, startingLife) {
  const settings = { decks, startingLife, mulligan: true, ai: ['opponent'] };
  wc.play.disabled = true;
  wc.sample.disabled = true;
  const started = await startNewGame({ players: 2, ...settings, seed: null }, wc.error);
  wc.sample.disabled = false;
  if (started) saveNewGameSettings({ ...settings, decks: { ...loadNewGameSettings().decks, ...decks } });
  else checkWelcomeList();
}

wc.list.addEventListener('input', checkWelcomeList);
wc.play.addEventListener('click', () => startFromWelcome(
  { you: { text: wc.list.value }, opponent: { sample: wc.opponentDeck.value } },
  welcomeFormat === 'commander' ? 40 : 20,
));
wc.sample.addEventListener('click', () => startFromWelcome(
  { you: { sample: 'red-burn' }, opponent: { sample: 'green-stompy' } }, 20,
));
wc.more.addEventListener('click', () => openNewGame());

// "?": how the table works, in six lines.
$('help-open').addEventListener('click', () => $('help').showModal());

// Debug tools (add any card to a hand) only with ?debug in the address. So
// are the drawer's "All actions" and "Raw state": they show hidden
// information (every hand and library, the plays of a covered hand).
const DEBUG = new URLSearchParams(location.search).has('debug');
$('debug-add-open').hidden = !DEBUG;
for (const tab of document.querySelectorAll('[data-tab="actions"], [data-tab="debug"]')) tab.hidden = !DEBUG;

// ---------------------------------------------------------------- debug: add a card to a hand

const dbg = {
  dialog: $('debug-add'),
  form: $('debug-add-form'),
  name: $('debug-name'),
  names: $('debug-names'),
  player: $('debug-player'),
  error: $('debug-error'),
};
let debugTimer = null;

function openDebugAdd() {
  // The hand shown at the bottom is preselected.
  dbg.player.replaceChildren(...players().map((player) => {
    const option = el('option', '', `${nameOf(player)}'s hand`);
    option.value = player;
    return option;
  }));
  dbg.player.value = handOwner();
  dbg.error.textContent = '';
  dbg.dialog.showModal();
  dbg.name.select();
}

dbg.name.addEventListener('input', () => {
  window.clearTimeout(debugTimer);
  const query = dbg.name.value.trim();
  debugTimer = window.setTimeout(async () => {
    if (query.length < 2) return;
    try {
      const { names } = await api(`/api/debug/card-names?q=${encodeURIComponent(query)}`);
      dbg.names.replaceChildren(...names.map((name) => {
        const option = el('option');
        option.value = name;
        return option;
      }));
    } catch { /* suggestions are optional */ }
  }, 150);
});

dbg.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const result = await api('/api/debug/add-card', { player: dbg.player.value, name: dbg.name.value });
    if (result.error) {
      dbg.error.textContent = result.error;
      return;
    }
    dbg.error.textContent = '';
    pending = null;
    adopt(result.state, '', { quiet: true });
    // Stays open to add more; the name is selected for the next one.
    dbg.name.select();
  } catch (error) {
    dbg.error.textContent = String(error.message ?? error);
  }
});
$('debug-cancel').addEventListener('click', () => dbg.dialog.close());
$('debug-add-open').addEventListener('click', () => openDebugAdd());

/** Same decks, life and mulligan rule; a fresh random shuffle. */
const rematch = guarded(async () => {
  const { decks, startingLife, mulligan } = state.setup;
  pending = null;
  const next = await api('/api/new', { players: players().length, decks, startingLife, mulligan, ai: state.ai ?? [] });
  els.toasts.replaceChildren();
  adopt(next, '', { quiet: true });
});

// ---------------------------------------------------------------- zone viewer
// Graveyards and exile as cards. A card that can be played or activated from
// there (flashback, "you may play it", a suspended card's ability) is
// highlighted and works like a hand card: one click runs its only action, or
// opens the menu when it has several. Not modal: once an action needs targets
// on the table the viewer gets out of the way.

const zv = {
  root: $('zone-view'),
  tabs: $('zone-view-tabs'),
  cards: $('zone-view-cards'),
  note: $('zone-view-note'),
  title: $('zone-view-title'),
};
/** { zone: 'graveyard' | 'exile', player } while open, else null. */
let zoneView = null;

const ZONE_NAME = { graveyard: 'Graveyard', exile: 'Exile' };

function openZoneView(zone, player) {
  zoneView = { zone, player };
  hideMenu();
  renderZoneView();
}

function closeZoneView() {
  zoneView = null;
  zv.root.hidden = true;
  hidePreview();
}

/** What a card in a zone says under it: how it can be played, or why it's there. */
function zoneCaption(object, actions) {
  if (actions.length) {
    // 702.34a: from the graveyard a spell is cast with flashback, for its flashback cost.
    const flashback = /^flashback ((?:\{[^}]+\})+)/im.exec(cardOf(object.id).oracle_text ?? '')?.[1];
    if (object.zone === 'graveyard' && flashback && actions.every((action) => action.type === 'cast')) {
      return { text: `Flashback ${flashback} · click to cast`, playable: true };
    }
    // A suspended card's own ability (Greater Gargadon).
    if (object.counters?.time) {
      return { text: `Suspended · ${object.counters.time} left · click to remove a counter`, playable: true };
    }
    if (actions.length > 1) return { text: `${actions.length} ways to play · click`, playable: true };
    const permit = state.game.playFromExile?.[object.id];
    const source = permit?.sourceId != null ? objectById(permit.sourceId)?.name : null;
    const verb = actions[0].type === 'playLand' ? 'play' : 'cast';
    return { text: `${source ? `${source} · ` : ''}click to ${verb}`, playable: true };
  }
  if (object.zone === 'exile') {
    const permit = state.game.playFromExile?.[object.id];
    if (object.counters?.time) return { text: `Suspended · ${object.counters.time} time counter${object.counters.time === 1 ? '' : 's'}` };
    if (permit) {
      const source = permit.sourceId != null ? objectById(permit.sourceId)?.name : null;
      const blocked = isLand(object) && state.game.landPlayed?.[permit.player] ? ' · land already played' : '';
      const who = permit.player !== handOwner() ? ` (${nameOf(permit.player)})` : '';
      return { text: `May be played${who}${source ? ` · ${source}` : ''}${blocked}` };
    }
  }
  return null;
}

function renderZoneView() {
  if (!zoneView || !state) {
    zv.root.hidden = true;
    return;
  }
  // Choosing targets or paying happens on the table: step aside.
  if (pending && !['answerChoice'].includes(pending.action.type)) {
    closeZoneView();
    return;
  }
  zv.root.hidden = false;
  zv.title.textContent = 'Zones';
  // One tab per player and zone; the exile tab only when something is there.
  zv.tabs.replaceChildren();
  for (const player of players()) {
    for (const zone of ['graveyard', 'exile']) {
      const objects = objectsIn(zone, player);
      if (zone === 'exile' && !objects.length && !(zoneView.zone === zone && zoneView.player === player)) continue;
      const playable = objects.filter((object) => actionsFor(object.id).length).length;
      const tab = el('button', 'zv-tab', `${nameOf(player)} · ${ZONE_NAME[zone]}`);
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(zoneView.zone === zone && zoneView.player === player));
      tab.append(el('span', 'zv-count', String(objects.length)));
      if (playable) tab.append(el('span', 'zv-playable', `${playable} playable`));
      tab.addEventListener('click', () => openZoneView(zone, player));
      zv.tabs.append(tab);
    }
  }
  const objects = objectsIn(zoneView.zone, zoneView.player);
  const playable = objects.filter((object) => actionsFor(object.id).length).length;
  zv.note.textContent = playable
    ? `${playable} card${playable === 1 ? '' : 's'} can be played from here now: click to play.`
    : '';
  zv.cards.replaceChildren();
  // Most recent on top of the pile, so first here.
  for (const object of [...objects].reverse()) {
    const wrap = el('div', 'zv-card');
    wrap.append(cardNode(object, 'zoneview'));
    const caption = zoneCaption(object, actionsFor(object.id));
    if (caption) wrap.append(el('span', `zv-caption${caption.playable ? ' playable' : ''}`, caption.text));
    zv.cards.append(wrap);
  }
  if (!objects.length) zv.cards.append(el('p', 'zv-empty', 'Empty'));
}

$('zone-view-close').addEventListener('click', () => closeZoneView());
// Playing a card from here closes the viewer, so the stack and the table show.
// A card with several ways to play opens the menu; picking one closes it too.
zv.cards.addEventListener('click', (event) => {
  const node = event.target.closest('.card');
  if (!node || pending) return;
  const actions = actionsFor(Number(node.dataset.objectId));
  if (actions.length === 1) window.setTimeout(() => closeZoneView(), 0);
}, true);

// ---------------------------------------------------------------- drawer

function openDrawer(tab) {
  drawerTab = tab ?? drawerTab;
  // The hidden-information tabs exist only with ?debug.
  if (!DEBUG && ['actions', 'debug'].includes(drawerTab)) drawerTab = 'log';
  els.drawer.hidden = false;
  els.drawerToggle.setAttribute('aria-expanded', 'true');
  renderDrawer();
}

function closeDrawer() {
  els.drawer.hidden = true;
  els.drawerToggle.setAttribute('aria-expanded', 'false');
}

els.drawerToggle.addEventListener('click', () => (els.drawer.hidden ? openDrawer() : closeDrawer()));
for (const tab of document.querySelectorAll('[data-tab]')) {
  tab.addEventListener('click', () => openDrawer(tab.dataset.tab));
}

let showPasses = false;

/**
 * A log line with seats as the table names them ("opponent casts Shock" reads
 * "Beto casts Shock" when the seat has a name, or "Player 2" in hot-seat).
 * Only the engine's seat ids of seats in this game are replaced, where the
 * engine writes a player (line start, "Turn 4 · opponent ·", "to you", "by
 * left"), so "left the game" stays as it is.
 */
function logText(line) {
  return line.replace(/(^|· |\bto |\bby |\bfrom |\bfor )(you|opponent|left|across|right)\b/g, (whole, before, seat) => {
    if (!players().includes(seat)) return whole;
    const name = nameOf(seat);
    return name === PLAYER_NAME[seat] ? whole : `${before}${name}`;
  });
}

function renderDrawer() {
  for (const tab of document.querySelectorAll('[data-tab]')) {
    tab.setAttribute('aria-selected', String(tab.dataset.tab === drawerTab));
  }
  if (els.drawer.hidden) return;
  const body = els.drawerBody;
  body.replaceChildren();
  if (drawerTab === 'log') {
    // Saved answers ("Always No for Mana Vault"), each one can be forgotten.
    const saved = [...answersBook()];
    if (saved.length) {
      const box = el('section', 'saved-answers');
      box.append(el('h3', '', 'Saved answers (this game)'));
      for (const [key, value] of saved) {
        const [seat, source, prompt] = key.split('|');
        const row = el('div', 'saved-answer');
        row.append(el('span', '', `${nameOf(seat)} · ${source}: "${prompt}" → ${value ? 'Yes' : 'No'}`));
        const forget = el('button', 'link-button', 'Forget');
        forget.type = 'button';
        forget.addEventListener('click', () => {
          answersBook().delete(key);
          saveAnswers();
          renderDrawer();
        });
        row.append(forget);
        box.append(row);
      }
      body.append(box);
    }
    // Priority passes are most of the log and say little: hidden unless asked for.
    const toggle = el('button', 'link-button', showPasses ? 'Hide priority passes' : 'Show priority passes');
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      showPasses = !showPasses;
      renderDrawer();
    });
    const list = el('ol', 'log');
    const lines = [...(state.game.log ?? [])].map((entry) => String(entry?.text ?? entry))
      .filter((line) => showPasses || !/ passes priority$/.test(line));
    for (const line of lines.reverse().slice(0, 150)) list.append(el('li', '', logText(line)));
    body.append(toggle, list);
  }
  if (drawerTab === 'graveyards') {
    for (const player of players()) {
      body.append(el('h3', '', `${nameOf(player)} graveyard`));
      const list = el('ul', 'grave-list');
      const cards = objectsIn('graveyard', player);
      for (const object of cards) {
        const item = el('li', '', object.name);
        item.tabIndex = 0;
        item.addEventListener('mouseenter', () => showPreview(object.id, item));
        item.addEventListener('mouseleave', hidePreview);
        list.append(item);
      }
      if (!cards.length) list.append(el('li', 'empty', 'Empty'));
      body.append(list);
      // The exile zone too, with what may still be played from it and why.
      const exiled = objectsIn('exile', player);
      if (exiled.length) {
        body.append(el('h3', '', `${nameOf(player)} exile`));
        const exileList = el('ul', 'grave-list');
        for (const object of exiled) {
          const permit = state.game.playFromExile?.[object.id];
          const source = permit?.sourceId != null ? objectById(permit.sourceId)?.name : null;
          const time = object.counters?.time ? ` (suspended, ${object.counters.time} time counters)` : '';
          const note = permit ? ` — may be played${source ? ` (${source})` : ''}${permit.nextTurn ? ' until the end of next turn' : ' this turn'}` : time;
          const item = el('li', '', `${object.name}${note}`);
          item.tabIndex = 0;
          item.addEventListener('mouseenter', () => showPreview(object.id, item));
          item.addEventListener('mouseleave', hidePreview);
          exileList.append(item);
        }
        body.append(exileList);
      }
    }
  }
  if (drawerTab === 'actions') {
    body.append(el('p', 'drawer-note', 'Every legal action for the player with priority. Most are also reachable by clicking or dragging cards.'));
    const list = el('div', 'action-list');
    for (const action of state.legalActions ?? []) {
      const button = el('button', '', action.label ?? action.type);
      button.type = 'button';
      button.disabled = busy || Boolean(pending);
      button.addEventListener('click', () => {
        if (COMBAT_GATES.includes(action.type)) {
          if (actionNeedsInput(action)) startPending(action);
          else sendDefault(action);
        } else if (action.type === 'pass') sendAction(action);
        else runAction(action);
      });
      list.append(button);
    }
    body.append(list);
  }
  if (drawerTab === 'debug') body.append(el('pre', 'raw', JSON.stringify(state, null, 2)));
}

// ---------------------------------------------------------------- render

function render() {
  if (!state || drag?.active) return;
  ensureMats();
  for (const player of players()) renderMat(player);
  renderHand();
  document.body.classList.toggle('picking', Boolean(pending));
  renderPhases();
  renderSpotlight();
  renderCombat();
  renderPrompt();
  renderControls();
  renderDrawer();
  renderZoneView();
  renderWelcome();
  // A card redrawn under a still pointer gets no mouseleave: keep the preview
  // only while the pointer (or focus) is still on that same card.
  const looked = document.elementFromPoint(pointer.x, pointer.y)?.closest('[data-object-id]')?.dataset.objectId;
  const focused = document.querySelector('.card:focus-visible')?.dataset.objectId;
  if (!els.preview.dataset.id || ![looked, focused].includes(els.preview.dataset.id)) {
    if (!document.querySelector('.zone:hover, .drawer:hover, .zone-view:hover')) hidePreview();
  }
  pointerAtRender = { ...pointer };
  // Never "passing…" with no pass on its way (a reveal or a setting changed
  // what auto-pass would do without a new state arriving).
  if (!autoPassQueued && !busy && autoPassAction()) scheduleAutoPass();
  els.drawerToggle.textContent = `Log (${state.game.log?.length ?? 0})`;
  renderTargetArrows();
  // Cards step forward or tap with a 200 ms transition; follow them once settled.
  window.clearTimeout(arrowFollowUp);
  arrowFollowUp = window.setTimeout(() => renderTargetArrows(), 260);
}

// The browser build first downloads the card catalog (a few MB, once).
if (localGame) els.prompt.replaceChildren(el('p', 'prompt-text', 'Loading the card catalog…'));
api('/api/state')
  .then((next) => {
    state = receive(next);
    render();
    scheduleAI();
    scheduleAutoPass();
  })
  .catch((error) => {
    els.prompt.replaceChildren(el('p', 'prompt-error', `Could not load the game: ${error.message}`));
  });
