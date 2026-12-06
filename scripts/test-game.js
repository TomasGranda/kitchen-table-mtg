// Regression tests for the game-loop slice (turns, priority, stack, SBAs).
// Usage: node scripts/test-game.js
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../src/catalog.js';
import {
  applyAction, attackerCandidates, blockerCandidates, cardSupport, createGame, describeActionTargets,
  keywordsFrom, legalActions, parseCost, paymentPlan, serializeGame, stateBasedActions,
  STEPS, unsupportedCombatFrom,
} from '../game/engine.js';
import { DECKS, PLAYERS, SEATS, decksFor } from '../game/cards.js';
import { wardCostFrom, wardCostsFrom } from '../src/ward.js';
import {
  actInSession, aiStepInSession, createSession, resetSession, sessionView, undoSession,
} from '../game/session.js';
import { checkDeck, SAMPLE_DECKS } from '../game/decks.js';
import { autoPayTaps as aiAutoPayTaps, decide as aiDecide, hasPlay as aiHasPlay } from '../game/ai.js';

/** The page's view of a game with a person to act (payable plays included). */
function sessionViewOf(game) {
  const session = createSession({ catalog });
  session.state = game;
  return sessionView(session);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = await loadCatalog(path.join(root, 'data', 'oracle-cards.jsonl.gz'));

let passed = 0;
function check(title, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${title}`);
  } catch (error) {
    console.error(`FAIL ${title}: ${error.message}`);
    process.exitCode = 1;
  }
}

function fresh(decks = DECKS) {
  return createGame({ catalog, decks });
}

function objectNamed(state, name, player) {
  return state.objects.find((object) => (
    object.name === name && (player == null || object.controller === player)
  ));
}

function find(state, name, zone, player) {
  const object = objectNamed(state, name, player);
  return object?.zone === zone ? object : undefined;
}

function putInHand(state, name, player) {
  const object = objectNamed(state, name, player);
  object.zone = 'hand';
  return object;
}

function putOnBattlefield(state, name, player) {
  const object = objectNamed(state, name, player);
  object.zone = 'battlefield';
  return object;
}

function act(state, action) {
  const result = applyAction(state, action);
  assert.equal(result.error, null, result.error ?? 'unexpected action error');
  return result.state;
}

function reject(state, action, expected) {
  const result = applyAction(state, action);
  assert.ok(result.error, `expected rejection: ${expected}`);
  if (expected) assert.match(result.error, expected);
  assert.equal(result.state, state, 'a rejected action must not change the state');
}

function passes(state, count) {
  let next = state;
  for (let index = 0; index < count; index += 1) {
    if (next.game.result) break;
    const action = legalActions(next).find((entry) => entry.type === 'pass');
    if (!action) break;
    next = act(next, action);
  }
  return next;
}

function resolveStack(state) {
  let next = state;
  let guard = 0;
  while (next.stack.length && guard < 10) {
    next = passes(next, 2);
    guard += 1;
  }
  return next;
}

function actionOf(state, predicate) {
  const actions = legalActions(state);
  const action = actions.find(predicate);
  assert.ok(action, `expected action is not legal; available: ${JSON.stringify(actions.map((entry) => ({ type: entry.type, label: entry.label, objectId: entry.objectId })))}`);
  return action;
}

function emptyCombatChoice(action) {
  if (action.type === 'declareAttackers') return { ...action, attackers: [] };
  if (action.type === 'declareBlockers') return { ...action, blocks: {} };
  if (action.type === 'assignDamage') return { ...action, order: {} };
  return action;
}

/** Move to a step, declaring no attackers/blockers on the way. */
function advanceTo(state, target, guard = 40) {
  let next = state;
  for (let index = 0; index < guard && next.game.step !== target; index += 1) {
    if (next.game.result) break;
    const actions = legalActions(next);
    const combat = actions.find((action) => (
      ['declareAttackers', 'declareBlockers', 'assignDamage'].includes(action.type)
    ));
    if (combat) {
      next = act(next, emptyCombatChoice(combat));
      continue;
    }
    const pass = actions.find((action) => action.type === 'pass');
    if (!pass) break;
    next = act(next, pass);
  }
  assert.equal(next.game.step, target, `could not reach ${target}`);
  return next;
}

function putManyOnBattlefield(state, name, player, count) {
  const objects = state.objects.filter((object) => (
    object.name === name && object.controller === player
  )).slice(0, count);
  assert.equal(objects.length, count, `missing ${count} ${name} for ${player}`);
  for (const object of objects) object.zone = 'battlefield';
  return objects;
}

check('step order starts at upkeep with the first player on priority', () => {
  const game = fresh();
  assert.deepEqual(STEPS, [
    'untap', 'upkeep', 'draw', 'main1', 'beginCombat', 'declareAttackers',
    'declareBlockers', 'assignDamage', 'combatDamageFirst', 'combatDamage',
    'endCombat', 'main2', 'end', 'cleanup',
  ]);
  assert.equal(game.game.turn, 1);
  assert.equal(game.game.active, 'you');
  assert.equal(game.game.step, 'upkeep');
  assert.equal(game.game.priority, 'you');
  for (const player of PLAYERS) {
    assert.equal(game.life[player], 20);
    assert.equal(game.objects.filter((object) => object.zone === 'hand' && object.controller === player).length, 7);
    assert.equal(game.objects.filter((object) => object.zone === 'library' && object.controller === player).length, 13);
  }
});

check('mana cost parsing only accepts measured simple symbols', () => {
  assert.deepEqual(parseCost('{2}{G}'), {
    symbols: ['{2}', '{G}'], mana: ['{2}', '{G}'], tap: false, hasX: false, unsupported: [],
  });
  assert.equal(parseCost('{1}, {T}').tap, true);
  assert.equal(parseCost('{X}{R}').hasX, true);
  assert.deepEqual(parseCost('{S}').unsupported, ['{S}']);
  assert.deepEqual(paymentPlan(parseCost('{1}{G}'), ['{G}', '{G}'], null), []);
  assert.equal(paymentPlan(parseCost('{1}{G}'), ['{G}'], null), null);
  assert.deepEqual(paymentPlan(parseCost('{X}{R}'), ['{R}', '{R}', '{R}'], 2), []);
  assert.equal(paymentPlan(parseCost('{X}{R}'), ['{R}', '{R}'], 2), null);
});

check('a land can be played once and its mana ability resolves without the stack', () => {
  let game = advanceTo(fresh(), 'main1');
  const forest = find(game, 'Forest', 'hand', 'you');
  game = act(game, actionOf(game, (action) => action.type === 'playLand' && action.objectId === forest.id));
  assert.equal(find(game, 'Forest', 'battlefield', 'you')?.id, forest.id);
  reject(game, {
    type: 'playLand', player: 'you',
    objectId: find(game, 'Mountain', 'hand', 'you').id,
  }, /already played/i);
  const manaAction = actionOf(game, (action) => action.type === 'activate' && action.objectId === forest.id && action.mana);
  game = act(game, manaAction);
  assert.deepEqual(game.game.pools.you, ['{G}']);
  assert.equal(find(game, 'Forest', 'battlefield', 'you').status.tapped, true);
  assert.equal(game.stack.length, 0);
  assert.equal(game.game.log.at(-1), 'Forest resolves (1 applied, 0 skipped)');
});

check('casting a spell pays mana and puts it on the stack', () => {
  let game = fresh();
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'opponent');
  game.game.pools.you = ['{R}'];
  const action = actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === bolt.id);
  const field = action.fields.find((entry) => /any target/i.test(entry.text));
  assert.ok(field, 'Lightning Bolt must expose its target');
  game = act(game, { ...action, targets: { [field.opId]: bear.id } });
  assert.equal(game.stack.length, 1);
  assert.equal(find(game, 'Lightning Bolt', 'stack', 'you')?.id, bolt.id);
  assert.deepEqual(game.game.pools.you, []);
  assert.equal(game.game.priority, 'you');
});

check('a spell without an explicit target is rejected', () => {
  const game = fresh();
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game.game.pools.you = ['{R}'];
  const action = actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === bolt.id);
  reject(game, { ...action, targets: {} }, /needs a target/);
});

check('an unpayable spell is not offered', () => {
  const game = fresh();
  const bear = putInHand(game, 'Grizzly Bears', 'you');
  assert.equal(legalActions(game).some((action) => action.objectId === bear.id), false);
});

check('lands and non-flash spells stay in main phases while instants keep priority timing', () => {
  let game = fresh();
  const forest = find(game, 'Forest', 'hand', 'you');
  const bear = putInHand(game, 'Grizzly Bears', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game.game.pools.you = ['{G}', '{G}', '{R}'];
  assert.equal(game.game.step, 'upkeep');
  const upkeep = legalActions(game);
  assert.equal(upkeep.some((action) => action.type === 'playLand' && action.objectId === forest.id), false);
  assert.equal(upkeep.some((action) => action.type === 'cast' && action.objectId === bear.id), false);
  assert.equal(upkeep.some((action) => action.type === 'cast' && action.objectId === bolt.id), true);
  reject(game, { type: 'playLand', player: 'you', objectId: forest.id }, /main phase/i);
  reject(game, { type: 'cast', player: 'you', objectId: bear.id }, /cannot be cast at this time/i);

  game = advanceTo(game, 'main1');
  // 500.5: the upkeep pool emptied when upkeep ended.
  assert.deepEqual(game.game.pools.you, []);
  game.game.pools.you = ['{G}', '{G}', '{R}'];
  const main = legalActions(game);
  assert.equal(main.some((action) => action.type === 'playLand' && action.objectId === forest.id), true);
  assert.equal(main.some((action) => action.type === 'cast' && action.objectId === bear.id), true);

  const target = putOnBattlefield(game, 'Llanowar Elves', 'opponent');
  const boltAction = actionOf(game, (action) => action.type === 'cast' && action.objectId === bolt.id);
  game = act(game, {
    ...boltAction,
    targets: { [boltAction.fields[0].opId]: target.id },
  });
  assert.equal(game.stack.length, 1);
  assert.equal(legalActions(game).some((action) => action.type === 'playLand'), false, 'a land needs an empty stack');
});

check('any target damage excludes lands but keeps creatures and players', () => {
  const game = fresh();
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  const forest = putOnBattlefield(game, 'Forest', 'you');
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'opponent');
  game.game.pools.you = ['{R}'];
  const action = actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === bolt.id);
  const field = action.fields.find((entry) => /any target/i.test(entry.text));
  assert.ok(field, 'Lightning Bolt must expose an any-target field');
  const values = field.options.map((option) => option.value);
  assert.equal(values.includes(forest.id), false, 'a land is not an any-target choice');
  assert.equal(values.includes(bear.id), true);
  assert.equal(values.includes('you'), true);
  assert.equal(values.includes('opponent'), true);
});

check('hexproof, shroud and protection remove targets from game actions', () => {
  const decks = {
    you: Array.from({ length: 8 }, () => ({ name: 'Lightning Bolt' })),
    opponent: [
      { name: 'Troll Ascetic' }, { name: 'Nimble Mongoose' },
      { name: 'Master of Waves' }, { name: 'Valeron Outlander' },
      { name: 'Giant Spider' }, { name: 'Forest' },
      { name: 'Forest' }, { name: 'Forest' },
    ],
  };
  const game = fresh(decks);
  const bolt = find(game, 'Lightning Bolt', 'hand', 'you');
  assert.ok(bolt);
  const troll = putOnBattlefield(game, 'Troll Ascetic', 'opponent');
  const mongoose = putOnBattlefield(game, 'Nimble Mongoose', 'opponent');
  const master = putOnBattlefield(game, 'Master of Waves', 'opponent');
  const valeron = putOnBattlefield(game, 'Valeron Outlander', 'opponent');
  const spider = putOnBattlefield(game, 'Giant Spider', 'opponent');
  game.game.pools.you = ['{R}'];
  const action = actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === bolt.id);
  const field = action.fields.find((entry) => /any target/i.test(entry.text));
  assert.ok(field, 'Lightning Bolt must expose an any-target field');
  const values = field.options.map((option) => option.value);
  assert.equal(values.includes(troll.id), false, 'hexproof blocks an opponent spell');
  assert.equal(values.includes(mongoose.id), false, 'shroud blocks every spell');
  assert.equal(values.includes(master.id), false, 'protection from red blocks a red spell');
  assert.equal(values.includes(valeron.id), true, 'protection from black does not block a red spell');
  assert.equal(values.includes(spider.id), true);
  reject(game, {
    type: 'cast', player: 'you', objectId: bolt.id,
    targets: { [field.opId]: troll.id },
  }, /invalid target/);
  const cast = act(game, {
    ...action,
    targets: { [field.opId]: spider.id },
  });
  const resolved = resolveStack(cast);
  assert.equal(objectNamed(resolved, 'Giant Spider', 'opponent').damage, 3);
});

check('the stack resolves LIFO after both players pass', () => {
  let game = fresh();
  const yourBolt = putInHand(game, 'Lightning Bolt', 'you');
  const first = putOnBattlefield(game, 'Llanowar Elves', 'opponent');
  const second = putOnBattlefield(game, 'Grizzly Bears', 'opponent');
  game.game.pools.you = ['{R}'];
  game.game.pools.opponent = ['{R}'];

  let action = actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === yourBolt.id);
  game = act(game, {
    ...action,
    targets: { [action.fields[0].opId]: first.id },
  });
  game = passes(game, 1);
  assert.equal(game.game.priority, 'opponent');

  const theirBolt = putInHand(game, 'Lightning Bolt', 'opponent');
  action = actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === theirBolt.id);
  game = act(game, {
    ...action,
    targets: { [action.fields[0].opId]: second.id },
  });
  assert.equal(game.stack.length, 2);
  game = resolveStack(game);
  assert.equal(game.stack.length, 0);
  const order = game.game.log.filter((line) => /resolves \(/.test(line));
  assert.match(order[0], /Lightning Bolt resolves/);
  assert.equal(find(game, 'Llanowar Elves', 'graveyard', 'opponent')?.id, first.id);
  assert.equal(find(game, 'Grizzly Bears', 'graveyard', 'opponent')?.id, second.id);
});

check('state-based actions move a creature with lethal damage to the graveyard', () => {
  const game = fresh();
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'you');
  bear.damage = 3;
  stateBasedActions(game);
  assert.equal(bear.zone, 'graveyard');
  assert.equal(bear.damage, 0);
});

check('damage to a player ends the game at zero life', () => {
  let game = fresh();
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game.game.pools.you = ['{R}'];
  game.life.opponent = 3;
  const action = actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === bolt.id);
  const field = action.fields.find((entry) => entry.options.some((option) => option.value === 'opponent'));
  game = act(game, { ...action, targets: { [field.opId]: 'opponent' } });
  game = resolveStack(game);
  assert.equal(game.life.opponent, 0);
  assert.deepEqual(game.game.result, { winner: 'you', reason: 'life' });
  assert.equal(legalActions(game).length, 0);
});

check('passing advances through combat and skips the first draw', () => {
  let game = fresh();
  const youBefore = game.objects.filter((object) => object.zone === 'hand' && object.controller === 'you').length;
  game = advanceTo(game, 'draw');
  const youAtDraw = game.objects.filter((object) => object.zone === 'hand' && object.controller === 'you').length;
  assert.equal(youAtDraw, youBefore);
  game = advanceTo(game, 'main1');
  game = advanceTo(game, 'end');
  game = advanceTo(game, 'cleanup');
  game = passes(game, 2);
  assert.equal(game.game.turn, 2);
  assert.equal(game.game.active, 'opponent');
  assert.equal(game.game.step, 'upkeep');
  game = advanceTo(game, 'draw');
  const opponentHand = game.objects.filter((object) => object.zone === 'hand' && object.controller === 'opponent').length;
  assert.equal(opponentHand, 8);
});

check('until-end-of-turn durations are restored at cleanup by the game layer', () => {
  const decks = {
    you: [{ name: 'Crawling Barrens', count: 1 }],
    opponent: [],
  };
  let game = advanceTo(fresh(decks), 'main1');
  const land = find(game, 'Crawling Barrens', 'hand', 'you');
  game = act(game, actionOf(game, (action) => action.type === 'playLand'));
  game.game.pools.you = ['{R}', '{R}', '{R}', '{R}'];
  assert.equal(legalActions(game).some((action) => action.type === 'activate'), true);

  const ability = actionOf(game, (action) => action.type === 'activate' && /\{4\}/.test(action.label));
  // 115.10a: "this land" is not a target, so no choice is offered.
  assert.deepEqual(ability.fields, []);
  game = act(game, ability);
  game = resolveStack(game);
  const animated = find(game, 'Crawling Barrens', 'battlefield', 'you');
  assert.equal(animated.types.includes('creature'), true);
  assert.equal(animated.counters['+1/+1'], 2);

  game = advanceTo(game, 'end');
  game = advanceTo(game, 'cleanup');
  game = passes(game, 2);
  assert.equal(game.game.active, 'opponent');
  const restored = find(game, 'Crawling Barrens', 'battlefield', 'you');
  assert.equal(restored.types.includes('creature'), false);
  assert.equal(restored.power, null);
  assert.equal(restored.toughness, null);
});

check('combat keywords and unmodeled wordings are read from card text', () => {
  assert.deepEqual(
    keywordsFrom('Flying\nTrample (This creature can deal excess combat damage.)'),
    ['flying', 'trample'],
  );
  assert.deepEqual(keywordsFrom('{T}: Add {G}.'), []);
  // Keywords printed as a list on one line (Goldnight Castigator, Rorix Bladewing).
  assert.deepEqual(keywordsFrom('Flying, haste\nIf a source would deal damage to you, it deals double that damage to you instead.'), ['flying', 'haste']);
  // Of a list with unmodelled keywords, only the modelled ones.
  assert.deepEqual(keywordsFrom('Flying, ward {2}'), ['flying']);
  assert.deepEqual(keywordsFrom('Flying, protection from black'), ['flying']);
  // A level or station line is conditional, and a sentence is not a keyword line.
  assert.deepEqual(keywordsFrom('9+ | Flying, first strike'), []);
  assert.deepEqual(keywordsFrom('Other creatures you control have flying, haste and trample.'), []);
  // "This creature can't block." is enforced when blockers are declared; other block wordings aren't.
  assert.equal(unsupportedCombatFrom("This creature can't block."), null);
  assert.equal(unsupportedCombatFrom("This creature can't block creatures with flying."), 'block');
  assert.equal(
    unsupportedCombatFrom('Whenever this creature attacks, it gets +1/+1 until end of turn.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever this creature attacks, each opponent loses 2 life.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever this creature attacks, defending player loses 2 life.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever this creature attacks, you gain 1 life.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever this creature attacks, each opponent loses 1 life and you gain 1 life.'),
    'attacks',
  );
  assert.equal(
    unsupportedCombatFrom('Whenever a creature you control attacks, it gets +2/+2 until end of turn.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever another creature you control attacks, it gets +0/+1 until end of turn.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever a Minotaur you control attacks, it gets +2/+0 until end of turn.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever a creature you control with trample attacks, it gets +2/+2 until end of turn.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever a creature you control with base power and toughness 2/2 attacks, it gets +3/+3 until end of turn.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever a historic creature you control attacks, it gets +2/+2 until end of turn.'),
    null,
  );
  assert.equal(
    unsupportedCombatFrom('Whenever another creature you control with toxic attacks, it gets +1/+1 until end of turn.'),
    'attacks',
  );
  assert.equal(
    unsupportedCombatFrom('Whenever a saddled creature you control attacks, it gets +2/+2 until end of turn.'),
    'attacks',
  );
  assert.equal(unsupportedCombatFrom('Flying\nVigilance'), null);
});

check('a measured attack trigger resolves through the stack before combat damage', () => {
  let game = fresh({
    you: [{ name: 'Borderland Marauder', count: 1 }],
    opponent: [],
  });
  const marauder = objectNamed(game, 'Borderland Marauder', 'you');
  marauder.zone = 'battlefield';
  game = advanceTo(game, 'declareAttackers');
  assert.ok(attackerCandidates(game).some((entry) => entry.id === marauder.id));
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'),
    attackers: [marauder.id],
  });
  assert.equal(game.stack.length, 1);
  assert.match(game.stack[0].name, /Borderland Marauder trigger/);
  assert.equal(game.stack[0].kind, 'trigger');
  assert.equal(game.game.step, 'declareAttackers');

  game = passes(game, 2);
  assert.equal(game.stack.length, 0);
  assert.equal(game.game.step, 'declareAttackers');
  assert.equal(objectNamed(game, 'Borderland Marauder', 'you').power, 3);
  assert.equal(objectNamed(game, 'Borderland Marauder', 'you').toughness, 2);

  game = passes(game, 2);
  assert.equal(game.game.step, 'declareBlockers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareBlockers'),
    blocks: {},
  });
  game = passes(game, 2);
  assert.equal(game.game.step, 'assignDamage');
  game = passes(game, 2);
  assert.equal(game.game.step, 'combatDamageFirst');
  game = passes(game, 2);
  assert.equal(game.game.step, 'combatDamage');
  game = passes(game, 2);
  assert.equal(game.life.opponent, 17);

  game = advanceTo(game, 'cleanup');
  game = passes(game, 2);
  assert.equal(game.game.turn, 2);
  assert.equal(objectNamed(game, 'Borderland Marauder', 'you').power, 1);
  assert.equal(objectNamed(game, 'Borderland Marauder', 'you').toughness, 2);
});

check('only the measured attack-trigger family is queued', () => {
  let game = fresh({
    you: [{ name: 'Blossoming Bogbeast', count: 1 }],
    opponent: [],
  });
  const beast = objectNamed(game, 'Blossoming Bogbeast', 'you');
  beast.zone = 'battlefield';
  game = advanceTo(game, 'declareAttackers');
  assert.equal(attackerCandidates(game).length, 0);
  const declare = actionOf(game, (action) => action.type === 'declareAttackers');
  reject(game, { ...declare, attackers: [beast.id] }, /cannot attack/);
});

check('measured life attack triggers use explicit controller and defender refs', () => {
  const cases = [
    { name: 'Infectious Horror', effect: 'lose', amount: 2 },
    { name: 'Silent Skimmer', effect: 'lose', amount: 2 },
    { name: "Teacher's Pest", effect: 'gain', amount: 1 },
  ];
  for (const { name, effect, amount } of cases) {
    for (const controller of PLAYERS) {
      const defender = controller === 'you' ? 'opponent' : 'you';
      // Pad both libraries so the turn-2 draw step is not itself a deck-out.
      let game = fresh({
        you: controller === 'you'
          ? [{ name, count: 1 }, { name: 'Forest', count: 8 }]
          : [{ name: 'Forest', count: 9 }],
        opponent: controller === 'opponent'
          ? [{ name, count: 1 }, { name: 'Forest', count: 8 }]
          : [{ name: 'Forest', count: 9 }],
      });
      const creature = objectNamed(game, name, controller);
      creature.zone = 'battlefield';
      if (controller === 'opponent') {
        game = advanceTo(game, 'cleanup');
        game = passes(game, 2);
        assert.equal(game.game.active, 'opponent');
      }
      game = advanceTo(game, 'declareAttackers');
      game = act(game, {
        ...actionOf(game, (action) => action.type === 'declareAttackers'),
        attackers: [creature.id],
      });
      assert.equal(game.stack.length, 1);
      game = passes(game, 2);
      assert.equal(game.stack.length, 0);
      const expected = { you: 20, opponent: 20 };
      if (effect === 'lose') expected[defender] -= amount;
      else expected[controller] += amount;
      assert.deepEqual(game.life, expected, `${name} attacking for ${controller}`);
    }
  }
});

check('a watcher pump targets the attacker and restores at cleanup', () => {
  let game = fresh({
    you: [{ name: 'Fervent Charge', count: 1 }, { name: 'Grizzly Bears', count: 1 }],
    opponent: [],
  });
  const charge = objectNamed(game, 'Fervent Charge', 'you');
  const bear = objectNamed(game, 'Grizzly Bears', 'you');
  charge.zone = 'battlefield';
  bear.zone = 'battlefield';
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'),
    attackers: [bear.id],
  });
  assert.equal(game.stack.length, 1);
  assert.equal(game.stack[0].sourceId, charge.id);
  assert.equal(game.stack[0].controller, 'you');
  assert.equal(game.stack[0].selfTarget, false);
  assert.deepEqual(Object.values(game.stack[0].targets), [bear.id]);

  game = passes(game, 2);
  let view = serializeGame(game);
  let pumped = view.objects.find((object) => object.id === bear.id);
  assert.equal(pumped.effectivePower, 4);
  assert.equal(pumped.effectiveToughness, 4);

  game = advanceTo(game, 'cleanup');
  game = passes(game, 2);
  view = serializeGame(game);
  pumped = view.objects.find((object) => object.id === bear.id);
  assert.equal(pumped.effectivePower, 2);
  assert.equal(pumped.effectiveToughness, 2);
});

check('another and controller watchers stay bound to their own source', () => {
  let game = fresh({ you: [{ name: 'Glory Bearers', count: 1 }], opponent: [] });
  const selfBearer = objectNamed(game, 'Glory Bearers', 'you');
  selfBearer.zone = 'battlefield';
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'),
    attackers: [selfBearer.id],
  });
  assert.equal(game.stack.length, 0, 'another watcher must not trigger for itself');

  game = fresh({
    you: [{ name: 'Glory Bearers', count: 1 }, { name: 'Grizzly Bears', count: 1 }],
    opponent: [],
  });
  const bearer = objectNamed(game, 'Glory Bearers', 'you');
  const bear = objectNamed(game, 'Grizzly Bears', 'you');
  bearer.zone = 'battlefield';
  bear.zone = 'battlefield';
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'),
    attackers: [bear.id],
  });
  assert.equal(game.stack.length, 1);
  assert.equal(game.stack[0].sourceId, bearer.id);
  game = passes(game, 2);
  let view = serializeGame(game);
  let pumped = view.objects.find((object) => object.id === bear.id);
  assert.equal(pumped.effectivePower, 2);
  assert.equal(pumped.effectiveToughness, 3);

  game = fresh({
    you: [{ name: 'Grizzly Bears', count: 1 }],
    opponent: [{ name: 'Fervent Charge', count: 1 }],
  });
  const foreignCharge = objectNamed(game, 'Fervent Charge', 'opponent');
  const otherBear = objectNamed(game, 'Grizzly Bears', 'you');
  foreignCharge.zone = 'battlefield';
  otherBear.zone = 'battlefield';
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'),
    attackers: [otherBear.id],
  });
  assert.equal(game.stack.length, 0, 'an opponent watcher must not trigger for your attacker');
  view = serializeGame(game);
  pumped = view.objects.find((object) => object.id === otherBear.id);
  assert.equal(pumped.effectivePower, 2);
  assert.equal(pumped.effectiveToughness, 2);
});

check('watcher conditions come from subtype, keyword, printed P/T and type line', () => {
  const cases = [
    { watcher: 'Kragma Warcaller', attacker: 'Grizzly Bears', trigger: false },
    { watcher: 'Kragma Warcaller', attacker: 'Kragma Warcaller', trigger: true, delta: [2, 0] },
    { watcher: 'Duskana, the Rage Mother', attacker: 'Grizzly Bears', trigger: true, delta: [3, 3] },
    { watcher: 'Duskana, the Rage Mother', attacker: 'Llanowar Elves', trigger: false },
    { watcher: 'Stonebrow, Krosan Hero', attacker: 'Colossal Dreadmaw', trigger: true, delta: [2, 2] },
    { watcher: 'Stonebrow, Krosan Hero', attacker: 'Grizzly Bears', trigger: false },
    { watcher: 'New Argive', attacker: 'Grizzly Bears', trigger: false },
    { watcher: 'New Argive', attacker: 'Ghalta, Primal Hunger', trigger: true, delta: [2, 2] },
  ];
  for (const entry of cases) {
    const names = [...new Set([entry.watcher, entry.attacker])];
    let game = fresh({ you: names.map((name) => ({ name, count: 1 })), opponent: [] });
    const byName = new Map(names.map((name) => [name, objectNamed(game, name, 'you')]));
    for (const object of byName.values()) object.zone = 'battlefield';
    const watcher = byName.get(entry.watcher);
    const attacker = byName.get(entry.attacker);
    const base = { power: attacker.power, toughness: attacker.toughness };
    game = advanceTo(game, 'declareAttackers');
    game = act(game, {
      ...actionOf(game, (action) => action.type === 'declareAttackers'),
      attackers: [attacker.id],
    });
    const label = `${entry.watcher} / ${entry.attacker}`;
    assert.equal(game.stack.length, entry.trigger ? 1 : 0, label);
    if (!entry.trigger) continue;
    assert.equal(game.stack[0].sourceId, watcher.id, label);
    assert.deepEqual(Object.values(game.stack[0].targets), [attacker.id], label);
    game = passes(game, 2);
    const view = serializeGame(game);
    const pumped = view.objects.find((object) => object.id === attacker.id);
    assert.equal(pumped.effectivePower, base.power + entry.delta[0], label);
    assert.equal(pumped.effectiveToughness, base.toughness + entry.delta[1], label);
  }
});

function castAndResolve(game, name, pool) {
  const object = putInHand(game, name, 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = [...pool];
  const handSize = (state) => state.objects
    .filter((o) => o.zone === 'hand' && o.controller === 'you').length;
  const handBefore = handSize(game);
  game = act(game, actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === object.id
  )));
  game = passes(game, 2);
  return { game, object, handBefore, handAfter: handSize(game) };
}

check('a permanent spell resolves by entering the battlefield, not by running its text (608.3a)', () => {
  const setup = fresh({
    you: [{ name: 'Llanowar Elves', count: 1 }, { name: 'Elvish Visionary', count: 1 },
      { name: 'Forest', count: 18 }],
    opponent: [{ name: 'Forest', count: 20 }],
  });
  const elves = castAndResolve(setup, 'Llanowar Elves', ['{G}']);
  assert.equal(elves.game.objects.find((o) => o.id === elves.object.id).zone, 'battlefield');
  assert.deepEqual(elves.game.game.pools.you, []);

  const visionarySetup = fresh({
    you: [{ name: 'Elvish Visionary', count: 1 }, { name: 'Forest', count: 19 }],
    opponent: [{ name: 'Forest', count: 20 }],
  });
  const visionary = castAndResolve(visionarySetup, 'Elvish Visionary', ['{G}', '{G}']);
  // Only the cast card leaves the hand: the ETB draw is a triggered ability
  // (not modelled yet) and must not run as a spell effect.
  assert.equal(visionary.handAfter, visionary.handBefore - 1);
  assert.equal(visionary.game.objects.find((o) => o.id === visionary.object.id).zone, 'battlefield');
});

check('static text is never offered as an activated ability (602.1a)', () => {
  let game = fresh({
    you: [{ name: 'Glorious Anthem', count: 1 }, { name: 'Serra Angel', count: 1 },
      { name: 'Forest', count: 18 }],
    opponent: [{ name: 'Forest', count: 20 }],
  });
  putOnBattlefield(game, 'Glorious Anthem', 'you');
  putOnBattlefield(game, 'Serra Angel', 'you');
  game = advanceTo(game, 'main1');
  assert.equal(legalActions(game).some((action) => action.type === 'activate'), false);
});

check('Aura spells are not offered while enchant targeting is unmodelled (303.4a)', () => {
  let game = fresh({
    you: [{ name: 'Pacifism', count: 1 }, { name: 'Forest', count: 19 }],
    opponent: [{ name: 'Forest', count: 20 }],
  });
  const aura = putInHand(game, 'Pacifism', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{W}', '{W}'];
  assert.equal(legalActions(game).some((action) => action.objectId === aura.id), false);
  reject(game, { type: 'cast', kind: 'spell', player: 'you', objectId: aura.id }, /Aura spells/);
});

check('unspent mana empties when a step ends (500.5)', () => {
  let game = fresh();
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{G}'];
  game = passes(game, 2);
  assert.equal(game.game.step, 'beginCombat');
  assert.deepEqual(game.game.pools.you, []);
  assert.match(game.game.log.join(' '), /you loses unspent mana \{G\}/);
});

check('combat damage inputs do not leak into the next spell (Bolt still deals 3)', () => {
  let game = fresh({
    you: [{ name: 'Grizzly Bears', count: 1 }, { name: 'Lightning Bolt', count: 1 },
      { name: 'Forest', count: 18 }],
    opponent: [{ name: 'Forest', count: 20 }],
  });
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'), attackers: [bear.id],
  });
  game = advanceTo(game, 'main2');
  assert.equal(game.life.opponent, 18);
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => action.type === 'cast' && action.objectId === bolt.id);
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: 'opponent' } });
  game = passes(game, 2);
  assert.equal(game.life.opponent, 15);
});

// ------------------------------------------------------------ perspective & multiplayer

function castFor(game, player, name, pool, targets) {
  const object = state => state.objects.find((o) => o.name === name && o.controller === player);
  object(game).zone = 'hand';
  game.game.active = player;
  game.game.priority = player;
  game.game.step = 'main1';
  game.game.pools[player] = [...pool];
  const cast = actionOf(game, (action) => action.type === 'cast' && action.objectId === object(game).id);
  return act(game, targets ? { ...cast, targets } : cast);
}

function passAll(state) {
  return passes(state, state.game.players.length - (state.game.eliminated?.length ?? 0));
}

check('"you" in a spell means its controller, also for the opponent', () => {
  let game = fresh({
    you: [{ name: 'Forest', count: 20 }],
    opponent: [{ name: "Chaplain's Blessing", count: 1 }, { name: 'Forest', count: 19 }],
  });
  game = castFor(game, 'opponent', "Chaplain's Blessing", ['{W}']);
  game = passAll(game);
  assert.deepEqual(game.life, { you: 20, opponent: 25 });
});

check('"each opponent" from the opponent hits you in a two-player game', () => {
  let game = fresh({
    you: [{ name: 'Forest', count: 20 }],
    opponent: [{ name: 'Boltwave', count: 1 }, { name: 'Forest', count: 19 }],
  });
  game = castFor(game, 'opponent', 'Boltwave', ['{R}']);
  game = passAll(game);
  assert.deepEqual(game.life, { you: 17, opponent: 20 });
});

function fresh4(extra = {}) {
  return createGame({ catalog, players: SEATS[4], decks: { ...decksFor(SEATS[4]), ...extra } });
}

check('four players: turn order, priority around the table and no first-turn draw skip', () => {
  let game = fresh4();
  assert.deepEqual(game.game.players, ['you', 'left', 'across', 'right']);
  const seen = [];
  for (let index = 0; index < 4; index += 1) {
    seen.push(game.game.priority);
    game = passes(game, 1);
  }
  assert.deepEqual(seen, ['you', 'left', 'across', 'right']);
  assert.equal(game.game.step, 'draw', '117.4: the step ends only after all four pass');
  assert.equal(game.objects.filter((o) => o.zone === 'hand' && o.controller === 'you').length, 8,
    '103.8c: no player skips the first draw in a multiplayer game');
  game = advanceTo(game, 'upkeep');
  assert.equal(game.game.active, 'left');
});

check('four players: each attacker names its defender; only that player may block it', () => {
  let game = fresh4();
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'you');
  const leftBear = putOnBattlefield(game, 'Grizzly Bears', 'left');
  const acrossBear = putOnBattlefield(game, 'Grizzly Bears', 'across');
  game = advanceTo(game, 'declareAttackers');
  const declare = actionOf(game, (action) => action.type === 'declareAttackers');
  assert.deepEqual(declare.defenders, ['left', 'across', 'right']);
  reject(game, { ...declare, attackers: [bear.id] }, /Choose which player/);
  game = act(game, { ...declare, attackers: [bear.id], attackTargets: { [bear.id]: 'across' } });
  game = passAll(game);
  assert.equal(game.game.step, 'declareBlockers');
  assert.equal(game.game.priority, 'across');
  const block = actionOf(game, (action) => action.type === 'declareBlockers');
  assert.deepEqual(block.attackers[0].candidates.map((c) => c.id), [acrossBear.id]);
  reject(game, { ...block, blocks: { [bear.id]: [leftBear.id] } }, /cannot block/);
  game = act(game, { ...block, blocks: { [bear.id]: [] } });
  game = advanceTo(game, 'main2');
  assert.deepEqual(game.life, { you: 20, left: 20, across: 18, right: 20 });
});

check('four players: attacked players declare blockers in APNAP order (802.4)', () => {
  let game = fresh4();
  const [first, second] = putManyOnBattlefield(game, 'Grizzly Bears', 'you', 2);
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'),
    attackers: [first.id, second.id],
    attackTargets: { [first.id]: 'right', [second.id]: 'left' },
  });
  game = passAll(game);
  assert.equal(game.game.priority, 'left');
  game = act(game, { ...actionOf(game, (a) => a.type === 'declareBlockers'), blocks: {} });
  assert.equal(game.game.priority, 'right');
  assert.equal(game.game.combat.blockersDeclared, false);
  game = act(game, { ...actionOf(game, (a) => a.type === 'declareBlockers'), blocks: {} });
  assert.equal(game.game.combat.blockersDeclared, true);
});

check('four players: a player at 0 life leaves the game; the last player in it wins', () => {
  let game = fresh4();
  const leftBear = putOnBattlefield(game, 'Grizzly Bears', 'left');
  game.life.left = 0;
  game = stateBasedActions(structuredClone(game));
  assert.deepEqual(game.game.eliminated, ['left']);
  assert.equal(game.game.result, null);
  assert.equal(game.objects.find((o) => o.id === leftBear.id).zone, 'outside', '800.4a');
  for (let index = 0; index < 3; index += 1) game = passes(game, 1);
  assert.equal(game.game.step, 'draw', 'priority skips the player who left');
  game.life.across = 0;
  game.life.right = -2;
  game = stateBasedActions(structuredClone(game));
  assert.deepEqual(game.game.result, { winner: 'you', reason: 'life' });
});

check('four players: wordings tied to a single "opponent" are not offered (Boltwave)', () => {
  let game = fresh4({ you: [{ name: 'Boltwave', count: 1 }, { name: 'Mountain', count: 19 }] });
  const wave = putInHand(game, 'Boltwave', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  assert.equal(legalActions(game).some((action) => action.objectId === wave.id), false);
  reject(game, { type: 'cast', kind: 'spell', player: 'you', objectId: wave.id }, /more than two players/);
});

check('session undo returns to the state before each gesture; errors are not recorded', () => {
  const session = createSession({ catalog });
  const start = session.state;
  const pass = (s) => legalActions(s.state).find((action) => action.type === 'pass');
  assert.equal(actInSession(session, pass(session)).error, null);
  const afterFirst = session.state;
  // A two-pass gesture: only the first action is a checkpoint.
  actInSession(session, pass(session));
  actInSession(session, pass(session), { checkpoint: false });
  assert.equal(sessionView(session).undo.depth, 2);
  assert.ok(actInSession(session, { type: 'pass', player: 'nobody' }).error);
  assert.equal(sessionView(session).undo.depth, 2);
  assert.equal(undoSession(session), true);
  assert.equal(session.state, afterFirst);
  assert.equal(undoSession(session), true);
  assert.equal(session.state, start);
  assert.equal(undoSession(session), false);
  resetSession(session, 4);
  assert.deepEqual(session.state.game.players, SEATS[4]);
  assert.equal(sessionView(session).undo.available, false);
});

check('colorless mana abilities add one {C} per symbol and skip the stack (605.1a, 605.3b)', () => {
  for (const [name, life] of [['Sol Ring', 20], ['Ancient Tomb', 18]]) {
    let game = fresh({
      you: [{ name, count: 1 }, { name: 'Forest', count: 19 }],
      opponent: [{ name: 'Forest', count: 20 }],
    });
    const source = putOnBattlefield(game, name, 'you');
    game = advanceTo(game, 'main1');
    const tap = actionOf(game, (action) => action.type === 'activate' && action.objectId === source.id);
    assert.equal(tap.mana, true, `${name} is a mana ability`);
    game = act(game, tap);
    assert.equal(game.stack.length, 0, `${name} resolves without the stack`);
    assert.deepEqual(game.game.pools.you, ['{C}', '{C}']);
    assert.equal(game.life.you, life);
    assert.ok(paymentPlan(parseCost('{2}'), game.game.pools.you), '{C}{C} pays a generic {2}');
  }
});

check('declaring no attackers skips blockers and damage steps (508.8)', () => {
  let game = fresh();
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'), attackers: [],
  });
  game = passes(game, 2);
  assert.equal(game.game.step, 'endCombat');
});

check('tapped creatures are not blocker candidates (509.1a)', () => {
  let game = fresh();
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'you');
  const tappedBlocker = putOnBattlefield(game, 'Grizzly Bears', 'opponent');
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'), attackers: [bear.id],
  });
  game = passes(game, 2);
  assert.equal(game.game.step, 'declareBlockers');
  game.objects.find((object) => object.id === tappedBlocker.id).status.tapped = true;
  const block = actionOf(game, (action) => action.type === 'declareBlockers');
  assert.deepEqual(block.attackers[0].candidates, []);
  reject(game, { ...block, blocks: { [bear.id]: [tappedBlocker.id] } }, /cannot block/);
  game = act(game, { ...block, blocks: { [bear.id]: [] } });
  assert.equal(game.game.combat.blockersDeclared, true);
});

check('a menace attacker may go unblocked but not be blocked by one creature', () => {
  let game = fresh({
    you: [{ name: 'Boggart Brute', count: 1 }, { name: 'Forest', count: 19 }],
    opponent: [{ name: 'Grizzly Bears', count: 1 }, { name: 'Forest', count: 19 }],
  });
  const brute = putOnBattlefield(game, 'Boggart Brute', 'you');
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'opponent');
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'), attackers: [brute.id],
  });
  game = passes(game, 2);
  const block = actionOf(game, (action) => action.type === 'declareBlockers');
  assert.equal(block.attackers[0].menace, true);
  reject(game, { ...block, blocks: { [brute.id]: [bear.id] } }, /two or more creatures/);
  game = act(game, { ...block, blocks: { [brute.id]: [] } });
  assert.equal(game.game.combat.blockersDeclared, true);
});

check('attackers are declared explicitly and deal damage after two passes', () => {
  let game = fresh();
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'you');
  game = advanceTo(game, 'declareAttackers');
  assert.equal(game.game.priority, 'you');
  assert.equal(legalActions(game).some((action) => action.type === 'pass'), false);
  assert.ok(attackerCandidates(game).some((entry) => entry.id === bear.id));

  const declare = actionOf(game, (action) => action.type === 'declareAttackers');
  game = act(game, { ...declare, attackers: [bear.id] });
  const attacking = objectNamed(game, 'Grizzly Bears', 'you');
  assert.equal(attacking.status.attacking, true);
  assert.equal(attacking.status.tapped, true);

  game = passes(game, 2);
  assert.equal(game.game.step, 'declareBlockers');
  assert.equal(game.game.priority, 'opponent');
  assert.equal(legalActions(game).some((action) => action.type === 'pass'), false);
  const block = actionOf(game, (action) => action.type === 'declareBlockers');
  assert.equal(block.attackers[0].id, bear.id);
  game = act(game, { ...block, blocks: {} });

  game = passes(game, 2);
  assert.equal(game.game.step, 'assignDamage');
  assert.equal(game.game.combat.assigned, true);
  game = passes(game, 2);
  assert.equal(game.game.step, 'combatDamageFirst');
  assert.equal(game.life.opponent, 20);
  game = passes(game, 2);
  assert.equal(game.game.step, 'combatDamage');
  assert.equal(game.life.opponent, 18);
});

check('blockers and explicit damage order resolve through applyPlan', () => {
  let game = fresh();
  const attacker = putOnBattlefield(game, 'Llanowar Elves', 'you');
  const [first, second] = putManyOnBattlefield(game, 'Grizzly Bears', 'opponent', 2);
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'),
    attackers: [attacker.id],
  });
  game = passes(game, 2);

  const block = actionOf(game, (action) => action.type === 'declareBlockers');
  assert.ok(blockerCandidates(game, attacker.id).some((entry) => entry.id === first.id));
  assert.ok(blockerCandidates(game, attacker.id).some((entry) => entry.id === second.id));
  game = act(game, { ...block, blocks: { [attacker.id]: [first.id, second.id] } });
  game = passes(game, 2);

  const assign = actionOf(game, (action) => action.type === 'assignDamage');
  assert.equal(assign.attackers[0].blockers.length, 2);
  reject(game, { ...assign, order: { [attacker.id]: [first.id] } }, /needs an order/);
  game = act(game, { ...assign, order: { [attacker.id]: [second.id, first.id] } });
  assert.deepEqual(game.game.combat.assignment[attacker.id], [second.id, first.id]);

  game = passes(game, 2);
  assert.equal(objectNamed(game, 'Llanowar Elves', 'you').damage, 0);
  game = passes(game, 2);
  assert.equal(game.objects.find((object) => object.id === second.id).damage, 1);
  assert.equal(game.objects.find((object) => object.id === first.id).damage, 0);
  assert.equal(objectNamed(game, 'Llanowar Elves', 'you').zone, 'graveyard');
});

check('measured keywords drive vigilance, double strike, trample and lifelink', () => {
  let swift = fresh({
    you: [{ name: 'Swiftblade Vindicator', count: 1 }],
    opponent: [],
  });
  const vindicator = objectNamed(swift, 'Swiftblade Vindicator', 'you');
  vindicator.zone = 'battlefield';
  swift = advanceTo(swift, 'declareAttackers');
  swift = act(swift, {
    ...actionOf(swift, (action) => action.type === 'declareAttackers'),
    attackers: [vindicator.id],
  });
  assert.equal(objectNamed(swift, 'Swiftblade Vindicator', 'you').status.tapped, false);
  swift = passes(swift, 2);
  swift = act(swift, {
    ...actionOf(swift, (action) => action.type === 'declareBlockers'),
    blocks: {},
  });
  swift = passes(swift, 2);
  swift = passes(swift, 2);
  assert.equal(swift.life.opponent, 19);
  swift = passes(swift, 2);
  assert.equal(swift.life.opponent, 18);

  let life = fresh({ you: [{ name: 'Moogle', count: 1 }], opponent: [] });
  const moogle = objectNamed(life, 'Moogle', 'you');
  moogle.zone = 'battlefield';
  life = advanceTo(life, 'declareAttackers');
  life = act(life, {
    ...actionOf(life, (action) => action.type === 'declareAttackers'),
    attackers: [moogle.id],
  });
  life = passes(life, 2);
  life = act(life, {
    ...actionOf(life, (action) => action.type === 'declareBlockers'),
    blocks: {},
  });
  life = passes(life, 2);
  life = passes(life, 2);
  life = passes(life, 2);
  assert.equal(life.life.opponent, 19);
  assert.equal(life.life.you, 21);
});

check('deathtouch damage is lethal below the blocker toughness', () => {
  let game = fresh({
    you: [{ name: 'Deathgaze Cockatrice', count: 1 }],
    opponent: [{ name: 'Resistance Skywarden', count: 1 }],
  });
  const attacker = objectNamed(game, 'Deathgaze Cockatrice', 'you');
  const blocker = objectNamed(game, 'Resistance Skywarden', 'opponent');
  attacker.zone = 'battlefield';
  blocker.zone = 'battlefield';
  game = advanceTo(game, 'declareAttackers');
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareAttackers'),
    attackers: [attacker.id],
  });
  game = passes(game, 2);
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'declareBlockers'),
    blocks: { [attacker.id]: [blocker.id] },
  });
  game = passes(game, 2);
  game = act(game, {
    ...actionOf(game, (action) => action.type === 'assignDamage'),
    order: { [attacker.id]: [blocker.id] },
  });
  game = passes(game, 2);
  game = passes(game, 2);
  assert.equal(objectNamed(game, 'Resistance Skywarden', 'opponent').zone, 'graveyard');
  assert.equal(objectNamed(game, 'Deathgaze Cockatrice', 'you').zone, 'graveyard');
});

check('unmodeled attack wordings stay unavailable', () => {
  let game = fresh({
    you: [{ name: 'Eivor, Battle-Ready', count: 1 }],
    opponent: [],
  });
  const creature = objectNamed(game, 'Eivor, Battle-Ready', 'you');
  creature.zone = 'battlefield';
  game = advanceTo(game, 'declareAttackers');
  assert.equal(attackerCandidates(game).length, 0);
  const declare = actionOf(game, (action) => action.type === 'declareAttackers');
  assert.deepEqual(declare.candidates, []);
  reject(game, { ...declare, attackers: [creature.id] }, /cannot attack/);
});

check('an empty library at the draw step loses at the next priority check', () => {
  let game = fresh();
  for (const object of game.objects) {
    if (object.zone === 'library' && object.controller === 'opponent') {
      object.zone = 'graveyard';
    }
  }
  game = advanceTo(game, 'cleanup');
  game = passes(game, 2);
  assert.equal(game.game.active, 'opponent');
  assert.equal(game.game.result, null);
  game = passes(game, 2);
  assert.equal(game.game.step, 'draw');
  assert.deepEqual(game.game.result, { winner: 'you', reason: 'deck-out' });
  assert.equal(legalActions(game).length, 0);
  assert.ok(game.game.log.some((entry) => /opponent attempted to draw from an empty library/.test(entry)));
});

check('Divination draws the last card and then loses on resolution', () => {
  let game = fresh({
    you: [{ name: 'Divination', count: 8 }],
    opponent: [{ name: 'Forest', count: 9 }],
  });
  const divination = find(game, 'Divination', 'hand', 'you');
  const lastCard = game.objects.find((object) => (
    object.zone === 'library' && object.controller === 'you'
  ));
  assert.ok(divination);
  assert.ok(lastCard);
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{U}', '{U}', '{C}', '{C}'];
  game = act(game, actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === divination.id
  )));
  assert.equal(game.game.result, null, 'the loss waits for the next priority check');
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === lastCard.id).zone, 'hand');
  assert.deepEqual(game.game.result, { winner: 'opponent', reason: 'deck-out' });
});

check('a spell uses its controller library, not the active player library', () => {
  let game = fresh({
    you: [{ name: 'Forest', count: 9 }],
    opponent: [{ name: 'Divination', count: 8 }],
  });
  game = advanceTo(game, 'cleanup');
  game = passes(game, 2);
  assert.equal(game.game.active, 'opponent');
  game = advanceTo(game, 'main1');
  for (const object of game.objects) {
    if (object.zone === 'library' && object.controller === 'opponent') {
      object.zone = 'graveyard';
    }
  }
  const before = game.objects
    .filter((object) => object.zone === 'library' && object.controller === 'you').length;
  assert.ok(before > 0);
  const divination = find(game, 'Divination', 'hand', 'opponent');
  game.game.pools.opponent = ['{U}', '{U}', '{C}', '{C}'];
  game = act(game, actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === divination.id
  )));
  game = resolveStack(game);
  assert.deepEqual(game.game.result, { winner: 'you', reason: 'deck-out' });
  assert.equal(game.objects
    .filter((object) => object.zone === 'library' && object.controller === 'you').length, before);
});

check('player hexproof removes the protected player from explicit targets', () => {
  let game = fresh({
    you: [{ name: 'Lightning Bolt', count: 8 }, { name: 'Forest', count: 9 }],
    opponent: [{ name: 'Leyline of Sanctity', count: 1 }, { name: 'Forest', count: 9 }],
  });
  putOnBattlefield(game, 'Leyline of Sanctity', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = describeActionTargets(game, cast)[0];
  assert.ok(field);
  const players = field.options.filter((option) => (
    option.value === 'you' || option.value === 'opponent'
  ));
  assert.deepEqual(players.map((option) => option.value), ['you']);
  reject(game, { ...cast, targets: { [field.opId]: 'opponent' } }, /invalid target/);
  game = act(game, { ...cast, targets: { [field.opId]: 'you' } });
  game = resolveStack(game);
  assert.equal(game.life.you, 17);
  assert.equal(game.life.opponent, 20);
});

check('player shroud blocks self-targeting and keeps the target field required', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Ivory Mask', count: 1 },
      { name: 'Forest', count: 9 },
    ],
    opponent: [{ name: 'Forest', count: 10 }],
  });
  putOnBattlefield(game, 'Ivory Mask', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = describeActionTargets(game, cast)[0];
  assert.ok(field);
  const players = field.options.filter((option) => (
    option.value === 'you' || option.value === 'opponent'
  ));
  assert.deepEqual(players.map((option) => option.value), ['opponent']);
  reject(game, cast, /needs a target/);
  reject(game, { ...cast, targets: { [field.opId]: 'you' } }, /invalid target/);
});

check('ward costs are parsed only from plain numeric keyword lines', () => {
  assert.deepEqual(
    wardCostFrom(catalog.get('Cactusfolk Sureshot').oracle_text), ['{2}'],
  );
  assert.deepEqual(
    wardCostFrom(catalog.get('Grey Host Reinforcements').oracle_text), ['{3}'],
  );
  assert.deepEqual(wardCostFrom('Enchanted creature has ward {1}.'), []);
  assert.deepEqual(
    wardCostFrom('The Tarrasque has haste and ward {10} as long as it was cast.'), [],
  );
  assert.deepEqual(
    wardCostFrom('Minthara has ward {X}, where X is the number of experience counters you have.'),
    [],
  );
  assert.deepEqual(
    wardCostsFrom(catalog.get('Valgavoth, Harrower of Souls').oracle_text),
    [{ kind: 'life', amount: 2, label: '2 life' }],
  );
  assert.deepEqual(wardCostsFrom('Ward—{2}'), [{ kind: 'mana', symbol: '{2}', label: '{2}' }]);
  assert.deepEqual(
    wardCostsFrom('Ward—Discard a card.'),
    [{ kind: 'discard', label: 'Discard a card' }],
  );
  assert.deepEqual(
    wardCostsFrom("Ward—Pay life equal to this creature's power."),
    [{ kind: 'lifeEqualPower', label: "Pay life equal to this creature's power" }],
  );
  assert.deepEqual(
    wardCostsFrom(catalog.get('Westgate Regent').oracle_text),
    [{ kind: 'discard', label: 'Discard a card' }],
  );
  assert.deepEqual(
    wardCostsFrom(catalog.get('Saruman of Many Colors').oracle_text),
    [{
      kind: 'discard',
      cardTypes: ['enchantment', 'instant', 'sorcery'],
      label: 'Discard an enchantment, instant, or sorcery card',
    }],
  );
  assert.deepEqual(wardCostsFrom('Ward—Discard a card at random.'), []);
  assert.deepEqual(wardCostsFrom('Ward—Discard an enchantment.'), []);
  assert.deepEqual(wardCostsFrom('Ward—Discard a card or pay {2}.'), []);
  assert.deepEqual(
    wardCostsFrom(catalog.get('Vein Ripper').oracle_text),
    [{ kind: 'sacrifice', what: 'creature', label: 'Sacrifice a creature' }],
  );
  assert.deepEqual(
    wardCostsFrom(catalog.get('Phyrexian Fleshgorger').oracle_text),
    [{ kind: 'lifeEqualPower', label: "Pay life equal to this creature's power" }],
  );
  assert.deepEqual(
    wardCostsFrom(catalog.get('Raubahn, Bull of Ala Mhigo').oracle_text),
    [{ kind: 'lifeEqualPower', label: "Pay life equal to this creature's power" }],
  );
  assert.deepEqual(wardCostsFrom('Ward—Sacrifice three permanents.'), []);
  assert.deepEqual(
    wardCostsFrom(catalog.get("Ulamog's Dreadsire").oracle_text),
    [{
      kind: 'sacrifice',
      what: 'permanent',
      minManaValue: 1,
      label: 'Sacrifice a permanent with mana value 1 or greater',
    }],
  );
  assert.deepEqual(
    wardCostsFrom('Ward—Sacrifice a permanent with mana value 2 or greater.'), [],
  );
  assert.deepEqual(
    wardCostsFrom(catalog.get('Sauron, the Dark Lord').oracle_text),
    [{
      kind: 'sacrifice',
      what: 'permanent',
      anyOf: [
        { supertype: 'legendary', type: 'artifact' },
        { supertype: 'legendary', type: 'creature' },
      ],
      label: 'Sacrifice a legendary artifact or legendary creature',
    }],
  );
  assert.deepEqual(
    wardCostsFrom(catalog.get('Ygra, Eater of All').oracle_text),
    [{
      kind: 'sacrifice', what: 'permanent', subtype: 'food', label: 'Sacrifice a Food',
    }],
  );
  assert.deepEqual(
    wardCostsFrom(catalog.get('The Bloodbile Swarm').oracle_text),
    [{
      kind: 'sacrifice',
      what: 'artifact',
      subtype: 'blood',
      label: 'Sacrifice a Blood artifact',
    }],
  );
  assert.deepEqual(wardCostsFrom('Ward—Sacrifice a Food or pay {2}.'), []);
});

check('paying ward lets the targeted spell resolve and apply damage', () => {
  let game = fresh({
    you: [{ name: 'Lightning Bolt', count: 8 }, { name: 'Forest', count: 9 }],
    opponent: [{ name: 'Cactusfolk Sureshot', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Cactusfolk Sureshot', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  assert.ok(field);
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  assert.equal(game.stack.filter((entry) => entry.kind === 'ward').length, 1);

  // The spell's controller pays when the ward trigger resolves.
  game.game.pools.you = ['{C}', '{C}'];
  game = passes(game, 2);
  assert.equal(game.game.pendingWard.payer, 'you');
  game = act(game, actionOf(game, (action) => action.type === 'payWard'));
  assert.deepEqual(game.game.pools.you, []);
  assert.equal(game.game.pendingWard, null);
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
  assert.match(game.game.log.join(' '), /Lightning Bolt resolves/);
});

check('declining ward counters the spell without applying it', () => {
  let game = fresh({
    you: [{ name: 'Lightning Bolt', count: 8 }, { name: 'Forest', count: 9 }],
    opponent: [{ name: 'Cactusfolk Sureshot', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Cactusfolk Sureshot', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  assert.equal(legalActions(game).some((action) => action.type === 'payWard'), false);
  game = act(game, actionOf(game, (action) => action.type === 'declineWard'));
  assert.equal(game.stack.length, 0);
  assert.equal(game.objects.find((object) => object.id === bolt.id).zone, 'graveyard');
  assert.equal(game.objects.find((object) => object.id === warded.id).damage ?? 0, 0);
  assert.match(game.game.log.join(' '), /Lightning Bolt is countered by Cactusfolk Sureshot ward trigger/);
});

check('ward does not trigger for the controller of the warded permanent', () => {
  let game = fresh({
    you: [
      { name: 'Cactusfolk Sureshot', count: 1 },
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Forest', count: 9 },
    ],
    opponent: [{ name: 'Forest', count: 10 }],
  });
  const warded = putOnBattlefield(game, 'Cactusfolk Sureshot', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  assert.equal(game.stack.some((entry) => entry.kind === 'ward'), false);
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
});

check('declining ward counters an opponent-targeting activated ability', () => {
  let game = fresh({
    you: [{ name: 'Rathi Trapper', count: 1 }, { name: 'Forest', count: 9 }],
    opponent: [{ name: 'Cactusfolk Sureshot', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const trapper = putOnBattlefield(game, 'Rathi Trapper', 'you');
  game.game.turnEntered[trapper.id] = -1;
  const warded = putOnBattlefield(game, 'Cactusfolk Sureshot', 'opponent');
  game.game.pools.you = ['{B}', '{C}', '{C}'];
  const ability = actionOf(game, (action) => (
    action.type === 'activate' && action.objectId === trapper.id
  ));
  const field = ability.fields[0];
  game = act(game, { ...ability, targets: { [field.opId]: warded.id } });
  assert.equal(game.stack.filter((entry) => entry.kind === 'ward').length, 1);
  game = passes(game, 2);
  game = act(game, actionOf(game, (action) => action.type === 'declineWard'));
  assert.equal(game.stack.length, 0);
  assert.equal(game.objects.find((object) => object.id === warded.id).status.tapped, false);
  assert.match(game.game.log.join(' '), /Rathi Trapper is countered by Cactusfolk Sureshot ward trigger/);
});

check('paying a life ward cost lets the spell resolve', () => {
  let game = fresh({
    you: [{ name: 'Lightning Bolt', count: 8 }, { name: 'Forest', count: 9 }],
    opponent: [{ name: 'Valgavoth, Harrower of Souls', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Valgavoth, Harrower of Souls', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  assert.deepEqual(game.game.pendingWard.cost, { kind: 'life', amount: 2, label: '2 life' });
  game = act(game, actionOf(game, (action) => action.type === 'payWard'));
  assert.equal(game.life.you, 18);
  assert.equal(game.game.pendingWard, null);
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
  assert.match(game.game.log.join(' '), /Lightning Bolt resolves/);
});

check('a life ward cost cannot be paid below the required life total', () => {
  let game = fresh({
    you: [{ name: 'Lightning Bolt', count: 8 }, { name: 'Forest', count: 9 }],
    opponent: [{ name: 'Valgavoth, Harrower of Souls', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Valgavoth, Harrower of Souls', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  game.life.you = 1;
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  assert.equal(legalActions(game).some((action) => action.type === 'payWard'), false);
  game = act(game, actionOf(game, (action) => action.type === 'declineWard'));
  assert.equal(game.life.you, 1);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage ?? 0, 0);
  assert.match(game.game.log.join(' '), /Lightning Bolt is countered by Valgavoth, Harrower of Souls ward trigger/);
});

check('paying a discard ward cost moves the chosen hand card to the graveyard', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Llanowar Elves', count: 1 },
      { name: 'Forest', count: 9 },
    ],
    opponent: [{ name: 'Westgate Regent', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Westgate Regent', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  const spare = putInHand(game, 'Llanowar Elves', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.equal(pay.fields[0].opId, 'discard');
  assert.equal(pay.fields[0].options.some((option) => option.value === spare.id), true);
  reject(game, { ...pay, targets: {} }, /card from the payer's hand/);
  game = act(game, { ...pay, targets: { [pay.fields[0].opId]: spare.id } });
  assert.equal(game.objects.find((object) => object.id === spare.id).zone, 'graveyard');
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
  assert.match(game.game.log.join(' '), /you discards Llanowar Elves for Westgate Regent ward trigger/);
});

check('a discard ward cost cannot be paid with an empty hand', () => {
  let game = fresh({
    you: [{ name: 'Lightning Bolt', count: 8 }, { name: 'Forest', count: 9 }],
    opponent: [{ name: 'Westgate Regent', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Westgate Regent', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  for (const object of game.objects) {
    if (object.controller === 'you' && object.zone === 'hand') object.zone = 'library';
  }
  game = passes(game, 2);
  assert.equal(legalActions(game).some((action) => action.type === 'payWard'), false);
  game = act(game, actionOf(game, (action) => action.type === 'declineWard'));
  assert.equal(game.objects.find((object) => object.id === bolt.id).zone, 'graveyard');
  assert.equal(game.objects.find((object) => object.id === warded.id).damage ?? 0, 0);
  assert.match(game.game.log.join(' '), /Lightning Bolt is countered by Westgate Regent ward trigger/);
});

check('paying a sacrifice ward cost moves the chosen creature to the graveyard', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Grizzly Bears', count: 1 },
      { name: 'Forest', count: 9 },
    ],
    opponent: [{ name: 'Vein Ripper', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Vein Ripper', 'opponent');
  const bears = putOnBattlefield(game, 'Grizzly Bears', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.equal(pay.fields[0].opId, 'sacrifice');
  assert.deepEqual(pay.fields[0].options.map((option) => option.value), [bears.id]);
  reject(game, { ...pay, targets: {} }, /creature to sacrifice/);
  reject(game, { ...pay, targets: { sacrifice: warded.id } }, /creature to sacrifice/);
  game = act(game, { ...pay, targets: { sacrifice: bears.id } });
  assert.equal(game.objects.find((object) => object.id === bears.id).zone, 'graveyard');
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
  assert.match(game.game.log.join(' '), /you sacrifices Grizzly Bears for Vein Ripper ward trigger/);
});

check('a sacrifice ward cost cannot be paid without a creature', () => {
  let game = fresh({
    you: [{ name: 'Lightning Bolt', count: 8 }, { name: 'Forest', count: 9 }],
    opponent: [{ name: 'Vein Ripper', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Vein Ripper', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  assert.equal(legalActions(game).some((action) => action.type === 'payWard'), false);
  game = act(game, actionOf(game, (action) => action.type === 'declineWard'));
  assert.equal(game.objects.find((object) => object.id === bolt.id).zone, 'graveyard');
  assert.equal(game.objects.find((object) => object.id === warded.id).damage ?? 0, 0);
  assert.match(game.game.log.join(' '), /Lightning Bolt is countered by Vein Ripper ward trigger/);
});

check('paying a Food sacrifice ward cost moves the chosen Food to the graveyard', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Nutrient Block', count: 1 },
      { name: 'Grizzly Bears', count: 1 },
      { name: 'Forest', count: 9 },
    ],
    opponent: [{ name: 'Ygra, Eater of All', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Ygra, Eater of All', 'opponent');
  const food = putOnBattlefield(game, 'Nutrient Block', 'you');
  putOnBattlefield(game, 'Grizzly Bears', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.equal(pay.fields[0].opId, 'sacrifice');
  assert.deepEqual(pay.fields[0].options.map((option) => option.value), [food.id]);
  reject(game, { ...pay, targets: { sacrifice: warded.id } }, /Food to sacrifice/);
  game = act(game, { ...pay, targets: { sacrifice: food.id } });
  assert.equal(game.objects.find((object) => object.id === food.id).zone, 'graveyard');
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
  assert.match(game.game.log.join(' '), /you sacrifices Nutrient Block for Ygra, Eater of All ward trigger/);
});

check('paying a Blood artifact sacrifice ward cost moves the chosen artifact', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Blood', count: 1 },
      { name: 'Forest', count: 9 },
    ],
    opponent: [{ name: 'The Bloodbile Swarm', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'The Bloodbile Swarm', 'opponent');
  const blood = putOnBattlefield(game, 'Blood', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.equal(pay.fields[0].opId, 'sacrifice');
  assert.deepEqual(pay.fields[0].options.map((option) => option.value), [blood.id]);
  game = act(game, { ...pay, targets: { sacrifice: blood.id } });
  assert.equal(game.objects.find((object) => object.id === blood.id).zone, 'graveyard');
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
  assert.match(game.game.log.join(' '), /you sacrifices Blood for The Bloodbile Swarm ward trigger/);
});

check('paying a mana-value sacrifice ward cost only accepts permanents with MV >= 1', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Forest', count: 1 },
      { name: 'Grizzly Bears', count: 1 },
      { name: 'Mountain', count: 8 },
    ],
    opponent: [{ name: "Ulamog's Dreadsire", count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, "Ulamog's Dreadsire", 'opponent');
  const land = putOnBattlefield(game, 'Forest', 'you');
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  const field = cast.fields[0];
  game = act(game, { ...cast, targets: { [field.opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.equal(pay.fields[0].opId, 'sacrifice');
  assert.deepEqual(pay.fields[0].options.map((option) => option.value), [bear.id]);
  reject(game, { ...pay, targets: { sacrifice: land.id } }, /mana value 1 or greater/);
  game = act(game, { ...pay, targets: { sacrifice: bear.id } });
  assert.equal(game.objects.find((object) => object.id === bear.id).zone, 'graveyard');
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
  assert.match(
    game.game.log.join(' '),
    /you sacrifices Grizzly Bears for Ulamog's Dreadsire ward trigger/,
  );
});

check('mana-value sacrifice ward cannot be paid without an eligible permanent', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Forest', count: 1 },
      { name: 'Mountain', count: 9 },
    ],
    opponent: [{ name: "Ulamog's Dreadsire", count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, "Ulamog's Dreadsire", 'opponent');
  putOnBattlefield(game, 'Forest', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: warded.id } });
  game = passes(game, 2);
  assert.equal(legalActions(game).some((action) => action.type === 'payWard'), false);
  const decline = actionOf(game, (action) => action.type === 'declineWard');
  game = act(game, decline);
  assert.equal(game.objects.find((object) => object.id === bolt.id).zone, 'graveyard');
  assert.match(game.game.log.join(' '), /Lightning Bolt is countered by Ulamog's Dreadsire ward trigger/);
});

check('paying ward life equal to the warded creature\'s power uses effective power', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Forest', count: 10 },
    ],
    opponent: [{ name: 'Phyrexian Fleshgorger', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Phyrexian Fleshgorger', 'opponent');
  warded.counters = { '+1/+1': 1 };
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  game.life.you = 20;
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.equal(pay.label, "Pay 8 life for Phyrexian Fleshgorger ward trigger");
  const decline = actionOf(game, (action) => action.type === 'declineWard');
  assert.equal(decline.label, 'Decline 8 life (counter Lightning Bolt)');
  game = act(game, pay);
  assert.equal(game.life.you, 12);
  game = resolveStack(game);
  assert.equal(game.objects.find((object) => object.id === warded.id).damage, 3);
  assert.match(game.game.log.join(' '), /you pays 8 life for Phyrexian Fleshgorger ward trigger/);
});

check('paying a typed discard ward cost only accepts matching card types', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Grizzly Bears', count: 1 },
      { name: 'Pacifism', count: 1 },
      { name: 'Forest', count: 8 },
    ],
    opponent: [{ name: 'Saruman of Many Colors', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Saruman of Many Colors', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  const creature = putInHand(game, 'Grizzly Bears', 'you');
  const enchantment = putInHand(game, 'Pacifism', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.equal(pay.fields[0].text, 'Discard an enchantment, instant, or sorcery card');
  const optionIds = pay.fields[0].options.map((option) => option.value);
  assert.equal(optionIds.includes(creature.id), false);
  assert.equal(optionIds.includes(enchantment.id), true);
  assert.equal(optionIds.includes(bolt.id), false);
  reject(game, { ...pay, targets: { discard: creature.id } }, /enchantment, instant, or sorcery card/);
  game = act(game, { ...pay, targets: { discard: enchantment.id } });
  assert.equal(game.objects.find((object) => object.id === enchantment.id).zone, 'graveyard');
  assert.match(
    game.game.log.join(' '),
    /you discards Pacifism for Saruman of Many Colors ward trigger/,
  );
});

check('paying a legendary artifact or creature ward cost accepts only matching permanents', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Sol Ring', count: 1 },
      { name: 'Mox Amber', count: 1 },
      { name: 'Grizzly Bears', count: 1 },
      { name: 'Forest', count: 7 },
    ],
    opponent: [{ name: 'Sauron, the Dark Lord', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Sauron, the Dark Lord', 'opponent');
  const sol = putOnBattlefield(game, 'Sol Ring', 'you');
  const mox = putOnBattlefield(game, 'Mox Amber', 'you');
  const bear = putOnBattlefield(game, 'Grizzly Bears', 'you');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.deepEqual(
    pay.fields[0].options.map((option) => option.value).sort((a, b) => a - b),
    [mox.id].sort((a, b) => a - b),
  );
  reject(game, { ...pay, targets: { sacrifice: sol.id } }, /legendary artifact or legendary creature/);
  reject(game, { ...pay, targets: { sacrifice: bear.id } }, /legendary artifact or legendary creature/);
  game = act(game, { ...pay, targets: { sacrifice: mox.id } });
  assert.equal(game.objects.find((object) => object.id === mox.id).zone, 'graveyard');
  assert.match(game.game.log.join(' '), /you sacrifices Mox Amber for Sauron, the Dark Lord ward trigger/);
});

check('typed discard ward allows any matching card type in hand', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Grizzly Bears', count: 2 },
      { name: 'Forest', count: 8 },
    ],
    opponent: [{ name: 'Saruman of Many Colors', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Saruman of Many Colors', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  putInHand(game, 'Grizzly Bears', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  // Bolt is on the stack after cast; remaining hand still has other instants.
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.ok(pay.fields[0].options.length > 0);
  assert.ok(pay.fields[0].options.every((option) => option.label.startsWith('Lightning Bolt')));
});

check('ward life equal to power cannot be paid without enough life', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Forest', count: 10 },
    ],
    opponent: [{ name: 'Phyrexian Fleshgorger', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Phyrexian Fleshgorger', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  game.life.you = 6;
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: warded.id } });
  game = passes(game, 2);
  assert.equal(legalActions(game).some((action) => action.type === 'payWard'), false);
  const decline = actionOf(game, (action) => action.type === 'declineWard');
  game = act(game, decline);
  assert.equal(game.objects.find((object) => object.id === bolt.id).zone, 'graveyard');
  assert.equal(game.life.you, 6);
});

check('paying ward life equal to power at exact life leaves payer at 0', () => {
  let game = fresh({
    you: [
      { name: 'Lightning Bolt', count: 8 },
      { name: 'Forest', count: 10 },
    ],
    opponent: [{ name: 'Phyrexian Fleshgorger', count: 1 }, { name: 'Forest', count: 9 }],
  });
  const warded = putOnBattlefield(game, 'Phyrexian Fleshgorger', 'opponent');
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  game.life.you = 7;
  const cast = actionOf(game, (action) => (
    action.type === 'cast' && action.objectId === bolt.id
  ));
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: warded.id } });
  game = passes(game, 2);
  const pay = actionOf(game, (action) => action.type === 'payWard');
  assert.equal(pay.label, 'Pay 7 life for Phyrexian Fleshgorger ward trigger');
  game = act(game, pay);
  assert.equal(game.life.you, 0);
});

check('serialized state keeps the stack readable and hides plan internals', () => {
  let game = fresh();
  game.game.pools.you = ['{R}'];
  const bolt = putInHand(game, 'Lightning Bolt', 'you');
  const action = actionOf(game, (entry) => entry.objectId === bolt.id);
  game = act(game, { ...action, targets: { [action.fields[0].opId]: 'opponent' } });
  const plain = serializeGame(game);
  assert.equal(plain.stack.length, 1);
  assert.equal(plain.stack[0].plan, undefined);
  assert.equal(plain.stack[0].operationCount, 1);
  assert.ok(Array.isArray(plain.legalActions));
});

// ---------------------------------------------------------------- decks, shuffling, mulligans

function libraryNames(state, player) {
  return state.objects.filter((o) => o.zone === 'library' && o.controller === player).map((o) => o.name);
}
function handOf(state, player) {
  return state.objects.filter((o) => o.zone === 'hand' && o.controller === player);
}
const burn = { you: checkDeck(SAMPLE_DECKS[1].list, catalog).entries, opponent: checkDeck(SAMPLE_DECKS[2].list, catalog).entries };

check('103.3: a seed shuffles libraries reproducibly; no seed keeps deck order', () => {
  const a = createGame({ catalog, decks: burn, seed: 'repeat' });
  const b = createGame({ catalog, decks: burn, seed: 'repeat' });
  const c = createGame({ catalog, decks: burn, seed: 'other' });
  const plain = createGame({ catalog, decks: burn });
  assert.deepEqual(libraryNames(a, 'you'), libraryNames(b, 'you'));
  assert.notDeepEqual(libraryNames(a, 'you'), libraryNames(c, 'you'));
  assert.deepEqual(handOf(plain, 'you').map((o) => o.name), Array(7).fill('Mountain'));
  assert.equal(a.game.seed, 'repeat');
});

check('103.5: London mulligan draws seven and puts one on the bottom', () => {
  let game = createGame({ catalog, decks: burn, seed: 's1', mulligan: true });
  assert.equal(game.game.step, 'mulligan');
  assert.deepEqual(legalActions(game).map((a) => a.type), ['keepHand', 'mulligan']);
  game = act(game, actionOf(game, (a) => a.type === 'mulligan'));
  assert.equal(game.game.priority, 'opponent');
  game = act(game, actionOf(game, (a) => a.type === 'keepHand'));
  const bottom = actionOf(game, (a) => a.type === 'bottomCards');
  assert.equal(bottom.count, 1);
  assert.equal(handOf(game, 'you').length, 7);
  const chosen = bottom.options[0].value;
  assert.ok(applyAction(game, { ...bottom, cards: [] }).error);
  game = act(game, { ...bottom, cards: [chosen] });
  assert.equal(handOf(game, 'you').length, 6);
  const library = game.objects.filter((o) => o.zone === 'library' && o.controller === 'you');
  assert.equal(library.at(-1).id, chosen);
  // Only the player who mulliganed declares again.
  assert.equal(game.game.priority, 'you');
  assert.equal(actionOf(game, (a) => a.type === 'keepHand').label, 'Keep 6 cards');
  game = act(game, actionOf(game, (a) => a.type === 'keepHand'));
  assert.equal(game.game.step, 'upkeep');
  assert.equal(game.game.setup, null);
});

check('103.5c: the first mulligan in multiplayer puts nothing on the bottom', () => {
  const decks = Object.fromEntries(SEATS[4].map((seat) => [seat, burn.you]));
  let game = createGame({ catalog, players: SEATS[4], decks, seed: 'four', mulligan: true, startingLife: 40 });
  assert.equal(game.life.left, 40);
  assert.equal(actionOf(game, (a) => a.type === 'mulligan').label, 'Mulligan (free, draw 7)');
  game = act(game, actionOf(game, (a) => a.type === 'mulligan'));
  for (const seat of ['left', 'across', 'right']) game = act(game, actionOf(game, (a) => a.type === 'keepHand'));
  assert.equal(handOf(game, 'you').length, 7);
  assert.equal(game.game.priority, 'you');
  assert.equal(actionOf(game, (a) => a.type === 'mulligan').label, 'Mulligan (draw 7, put 1 on the bottom)');
});

check('601.2c: a spell with no legal target is not offered', () => {
  let game = createGame({ catalog, decks: {
    you: [{ name: 'Murder', count: 1 }, { name: 'Swamp', count: 9 }],
    opponent: [{ name: 'Forest', count: 10 }, { name: 'Grizzly Bears', count: 1 }],
  } });
  const murder = objectNamed(game, 'Murder', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{B}', '{B}', '{B}'];
  assert.ok(!legalActions(game).some((a) => a.objectId === murder.id));
  putOnBattlefield(game, 'Grizzly Bears', 'opponent');
  assert.ok(legalActions(game).some((a) => a.objectId === murder.id));
});

check('700.2a: modes are chosen while casting; only modelled modes with legal targets are offered', () => {
  let game = createGame({ catalog, decks: {
    you: [{ name: 'Healing Salve', count: 1 }, { name: 'Abrade', count: 1 }, { name: 'Plains', count: 9 }],
    opponent: [{ name: 'Forest', count: 9 }, { name: 'Sol Ring', count: 1 }],
  } });
  for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
  putInHand(game, 'Healing Salve', 'you');
  const abrade = putInHand(game, 'Abrade', 'you');
  const ring = putOnBattlefield(game, 'Sol Ring', 'opponent');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{W}', '{R}', '{R}'];
  const labels = legalActions(game).filter((a) => a.type === 'cast').map((a) => a.label);
  // Healing Salve's prevention mode is not modelled; Abrade's damage mode has no creature to target.
  assert.deepEqual(labels, ['Cast Healing Salve — Target player gains 3 life', 'Cast Abrade — Destroy target artifact']);
  const salve = actionOf(game, (a) => /Healing Salve/.test(a.label));
  assert.deepEqual(salve.fields[0].options.map((option) => option.value), ['you', 'opponent']);
  const destroy = actionOf(game, (a) => a.objectId === abrade.id);
  reject(game, { ...destroy, modes: [0] }, /legal mode|needs a target/);
  reject(game, { ...destroy, modes: [0, 1] }, /legal mode/);
  game = settle(act(game, { ...destroy, targets: { [destroy.fields[0].opId]: ring.id } }));
  assert.equal(game.objects.find((o) => o.id === ring.id).zone, 'graveyard');
});

check('704.5f: a creature with toughness 0 is put into the graveyard', () => {
  let game = createGame({ catalog, decks: {
    you: [{ name: 'Disfigure', count: 1 }, { name: 'Swamp', count: 9 }],
    opponent: [{ name: 'Forest', count: 10 }, { name: 'Grizzly Bears', count: 1 }],
  } });
  const bears = putOnBattlefield(game, 'Grizzly Bears', 'opponent');
  const disfigure = objectNamed(game, 'Disfigure', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{B}'];
  const cast = actionOf(game, (a) => a.objectId === disfigure.id);
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: bears.id } });
  game = passes(game, 2);
  assert.equal(game.objects.find((o) => o.id === bears.id).zone, 'graveyard');
});

check('deck lists: export formats, sideboard, unknown cards and limits', () => {
  const report = checkDeck('Deck\n4 lightning bolt (M10) 146\n2x Shock\nGrizzly Bears\n5 Shock\n// note\n3 Not A Card\nSideboard\n4 Murder', catalog);
  assert.deepEqual(report.entries, [
    { name: 'Lightning Bolt', count: 4 }, { name: 'Shock', count: 7 }, { name: 'Grizzly Bears', count: 1 },
  ]);
  assert.deepEqual(report.errors, ['Unknown card: Not A Card']);
  assert.ok(report.warnings.some((w) => /7 copies of Shock/.test(w)));
  assert.ok(report.warnings.some((w) => /100\.2a/.test(w)));
  const aura = checkDeck('60 Pacifism', catalog);
  assert.equal(aura.unsupported[0].reason, 'Aura spells (enchant targeting) are not modelled');
  assert.deepEqual(checkDeck('Commander\n1 Rorix Bladewing\n\n99 Mountain', catalog, { format: 'commander' }).warnings, []);
  assert.match(checkDeck('100 Forest', catalog, { format: 'commander' }).warnings[0], /No commander designated/);
  // A short Commander list: the size leads, with the cards left to draw, and is shown unfolded.
  const short = checkDeck('Commander\n1 Rorix Bladewing\n\n1 Counterspell\n12 Mountain', catalog, { format: 'commander' });
  assert.equal(short.warnings[0], 'Commander decks have exactly 100 cards, commanders included (903.5a); this one has 14: after the opening hand, 7 cards left to draw');
  assert.equal(short.sizeWarning, short.warnings[0]);
});

check('sample decks are legal-sized known cards the engine can cast', () => {
  for (const deck of SAMPLE_DECKS.filter((entry) => entry.list && !entry.reference)) {
    const format = deck.format ?? 'constructed';
    const report = checkDeck(deck.list, catalog, { format });
    assert.deepEqual(report.errors, [], deck.id);
    assert.deepEqual(report.warnings, [], deck.id);
    assert.deepEqual(report.unsupported, [], deck.id);
    assert.equal(report.size, format === 'commander' ? 100 : 60, deck.id);
  }
});

// ---------------------------------------------------------------- commander

function commanderGame(id = 'cmdr-rorix') {
  const entries = checkDeck(SAMPLE_DECKS.find((deck) => deck.id === id).list, catalog, { format: 'commander' }).entries;
  return createGame({ catalog, decks: { you: entries, opponent: entries }, seed: 'cmdr', startingLife: 40 });
}

check('903.6: commanders start in the command zone, outside the library', () => {
  const game = commanderGame('cmdr-partners');
  const command = game.objects.filter((o) => o.zone === 'command');
  assert.deepEqual(command.filter((o) => o.controller === 'you').map((o) => o.name).sort(),
    ['Halana, Kessig Ranger', 'Rograkh, Son of Rohgahh']);
  assert.equal(game.objects.filter((o) => o.zone === 'library' && o.controller === 'you').length, 91);
  assert.equal(game.life.you, 40);
});

check('903.8: casting from the command zone adds {2} per previous cast', () => {
  let game = advanceTo(commanderGame(), 'main1');
  const rorix = game.objects.find((o) => o.zone === 'command' && o.controller === 'you');
  game.game.pools.you = Array(6).fill('{R}');
  const first = actionOf(game, (a) => a.objectId === rorix.id);
  assert.equal(first.label, 'Cast Rorix Bladewing from the command zone');
  game = passes(act(game, first), 2);
  assert.equal(game.objects.find((o) => o.id === rorix.id).zone, 'battlefield');
  game.objects.find((o) => o.id === rorix.id).damage = 5;
  game = stateBasedActions(game);
  game = act(game, actionOf(game, (a) => a.type === 'commanderToCommand'));
  assert.equal(game.objects.find((o) => o.id === rorix.id).zone, 'command');
  game.game.pools.you = Array(7).fill('{R}');
  assert.ok(!legalActions(game).some((a) => a.objectId === rorix.id));
  game.game.pools.you = Array(8).fill('{R}');
  assert.equal(actionOf(game, (a) => a.objectId === rorix.id).label, 'Cast Rorix Bladewing from the command zone (+{2} tax)');
});

check('903.9a: the owner chooses whether a dead commander returns to the command zone', () => {
  let game = advanceTo(commanderGame(), 'main1');
  const rorix = game.objects.find((o) => o.zone === 'command' && o.controller === 'you');
  game.game.pools.you = Array(6).fill('{R}');
  game = passes(act(game, actionOf(game, (a) => a.objectId === rorix.id)), 2);
  game.objects.find((o) => o.id === rorix.id).damage = 5;
  game = stateBasedActions(game);
  assert.deepEqual(legalActions(game).map((a) => a.type), ['commanderToCommand', 'commanderStays']);
  assert.ok(applyAction(game, { type: 'pass', player: 'you' }).error);
  game = act(game, actionOf(game, (a) => a.type === 'commanderStays'));
  assert.equal(game.objects.find((o) => o.id === rorix.id).zone, 'graveyard');
  // Leaving it there is final: the choice is not asked again.
  game = stateBasedActions(game);
  assert.ok(legalActions(game).some((a) => a.type === 'pass'));
});

check('903.10a / 704.6c: 21 combat damage from one commander loses the game', () => {
  let game = commanderGame();
  const rorix = game.objects.find((o) => o.zone === 'command' && o.controller === 'you');
  rorix.zone = 'battlefield';
  game.game.commanderDamage.opponent[rorix.id] = 18;
  game = advanceTo(game, 'declareAttackers');
  game = act(game, { ...actionOf(game, (a) => a.type === 'declareAttackers'), attackers: [rorix.id] });
  for (let index = 0; index < 20 && !game.game.result; index += 1) {
    const blockers = legalActions(game).find((a) => a.type === 'declareBlockers');
    game = blockers ? act(game, { ...blockers, blocks: {} }) : act(game, actionOf(game, (a) => a.type === 'pass'));
  }
  assert.equal(game.game.commanderDamage.opponent[rorix.id], 24);
  assert.deepEqual(game.game.result, { winner: 'you', reason: 'commander' });
  assert.equal(game.life.opponent, 34);
});

check('Commander deck checks: commander section, partners, Backgrounds, color identity', () => {
  const pair = checkDeck('Commander\n1 Rograkh, Son of Rohgahh\n1 Halana, Kessig Ranger\n\nDeck\n1 Llanowar Elves\n1 Counterspell\n8 Forest', catalog, { format: 'commander' });
  assert.deepEqual(pair.commanders, ['Rograkh, Son of Rohgahh', 'Halana, Kessig Ranger']);
  assert.deepEqual(pair.identity.sort(), ['G', 'R']);
  assert.ok(pair.warnings.some((w) => /Counterspell is outside .*903\.5c/.test(w)));
  assert.ok(!pair.warnings.some((w) => /Llanowar/.test(w)));
  assert.match(checkDeck('Commander\n1 Rorix Bladewing\n1 Rograkh, Son of Rohgahh', catalog, { format: 'commander' }).errors[0], /702\.124/);
  assert.deepEqual(checkDeck('1 Wyll, Blade of Frontiers *CMDR*\n1 Guild Artisan *CMDR*\n8 Mountain', catalog, { format: 'commander' }).errors, []);
  assert.deepEqual(checkDeck('Commander\n1 Alena, Frontline Rush\n1 Halana, Covering Fire\n\n8 Forest', catalog, { format: 'commander' }).errors, []);
  assert.match(checkDeck('Commander\n1 Lightning Bolt', catalog, { format: 'commander' }).errors[0], /903\.3/);
  assert.ok(checkDeck('Commander\n1 Rorix Bladewing', catalog).warnings.some((w) => /only count in a Commander game/.test(w)));
  // A transforming card is cast by its front face; a transform the game doesn't carry out is reported.
  const delver = cardSupport(catalog.get('Delver of Secrets // Insectile Aberration'));
  assert.equal(delver.playable, true);
  assert.match(delver.notes.join(' '), /transform is not modelled/);
  assert.match(cardSupport(catalog.get('Fire // Ice')).reason, /Split cards/);
});

check('session: chosen decks shuffle with a seed, mulligan, and keep setup for the view', () => {
  const session = createSession({ catalog });
  resetSession(session, 2, { decks: { you: { sample: 'red-burn' }, opponent: { text: '30 Forest\n30 Grizzly Bears' } }, seed: 'view', startingLife: 40 });
  const view = sessionView(session);
  assert.equal(view.game.step, 'mulligan');
  assert.equal(view.setup.seed, 'view');
  assert.equal(view.life.opponent, 40);
  assert.throws(() => resetSession(session, 2, { decks: { you: { text: '4 Not A Card' }, opponent: { sample: 'test' } } }), /you: Unknown card/);
  resetSession(session, 2);
  assert.equal(sessionView(session).setup, null);
  assert.equal(sessionView(session).game.step, 'upkeep');
});

// ---------------------------------------------------------------- choices, costs, triggers

function phaseOneGame(you, opponent = [{ name: 'Grizzly Bears', count: 10 }]) {
  const game = createGame({ catalog, decks: { you: [...you, { name: 'Mountain', count: 12 }], opponent } });
  for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
  return game;
}

/** Pass until the stack is empty or a player must decide something. */
function settle(state) {
  let next = state;
  for (let index = 0; index < 12 && next.stack.length && !next.game.pendingChoice && !next.game.freeCast
    && !(next.game.pendingTriggers ?? []).length; index += 1) {
    next = act(next, actionOf(next, (entry) => entry.type === 'pass'));
  }
  return next;
}

check('601.2f: an additional discard cost is paid while casting, with the card the player picks', () => {
  let game = phaseOneGame([{ name: 'Thrill of Possibility', count: 1 }, { name: 'Shock', count: 1 }, { name: 'Lightning Bolt', count: 1 }]);
  const thrill = putInHand(game, 'Thrill of Possibility', 'you');
  const shock = putInHand(game, 'Shock', 'you');
  putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}', '{R}'];
  const cast = actionOf(game, (entry) => entry.objectId === thrill.id);
  assert.deepEqual(cast.costChoices.map((choice) => choice.kind), ['discard']);
  assert.ok(!cast.costChoices[0].options.some((option) => option.value === thrill.id));
  reject(game, cast, /discard a card: choose 1/);
  game = act(game, { ...cast, costs: { discard0: [shock.id] } });
  assert.equal(game.objects.find((o) => o.id === shock.id).zone, 'graveyard');
  game = settle(game);
  assert.equal(game.game.pendingChoice ?? null, null);
  assert.equal(game.objects.filter((o) => o.zone === 'hand' && o.controller === 'you').length, 3);
});

check('602.2b / 602.5: activation costs and "Activate only" restrictions', () => {
  let game = phaseOneGame([
    { name: "Fogwell's Gym", count: 1 }, { name: 'Barbarian Ring', count: 1 },
    { name: 'Auntie Blyte, Bad Influence', count: 1 }, { name: 'War Room', count: 1 },
  ]);
  for (const name of ["Fogwell's Gym", 'Barbarian Ring', 'Auntie Blyte, Bad Influence', 'War Room']) putOnBattlefield(game, name, 'you');
  game = advanceTo(game, 'main1');
  game.game.turnEntered = {};
  game.game.pools.you = ['{R}', '{R}', '{R}'];
  const labels = legalActions(game).map((entry) => entry.label);
  assert.ok(labels.includes("Fogwell's Gym: {2}{R}, {T}, Discard a card: Draw a card") === false, 'no card to discard');
  assert.ok(!labels.some((label) => /Sacrifice this land/.test(label)), 'threshold needs seven graveyard cards');
  assert.ok(!labels.some((label) => /War Room: \{3\}/.test(label)), '903.4f: no commander, unpayable');
  const blyte = objectNamed(game, 'Auntie Blyte, Bad Influence', 'you');
  blyte.counters = { '+1/+1': 3 };
  const ability = actionOf(game, (entry) => entry.objectId === blyte.id && entry.type === 'activate');
  assert.deepEqual(ability.costChoices[0], { key: 'removeCounters0', kind: 'x', min: 0, max: 3, label: 'X (+1/+1 counters to remove, 3 available)' });
  game = act(game, { ...ability, costs: { removeCounters0: 2 }, targets: { [ability.fields[0].opId]: 'opponent' } });
  game = settle(game);
  assert.equal(game.life.opponent, 18);
  assert.deepEqual(game.objects.find((o) => o.id === blyte.id).counters, { '+1/+1': 1 });
});

check('603.2 / 603.3: damage to you from your own source triggers Auntie Blyte', () => {
  let game = phaseOneGame([{ name: 'Auntie Blyte, Bad Influence', count: 1 }, { name: 'Ancient Tomb', count: 1 }]);
  const blyte = putOnBattlefield(game, 'Auntie Blyte, Bad Influence', 'you');
  const tomb = putOnBattlefield(game, 'Ancient Tomb', 'you');
  game = advanceTo(game, 'main1');
  game = act(game, actionOf(game, (entry) => entry.objectId === tomb.id));
  assert.equal(game.life.you, 18);
  assert.equal(game.stack.at(-1).kind, 'trigger');
  game = settle(game);
  assert.deepEqual(game.objects.find((o) => o.id === blyte.id).counters, { '+1/+1': 2 });
});

check('"you may" triggers ask first; City of Brass and Manabarbs trigger on tapping', () => {
  let game = phaseOneGame([{ name: 'Angelheart Vial', count: 1 }, { name: 'City of Brass', count: 1 }, { name: 'Manabarbs', count: 1 }]);
  const vial = putOnBattlefield(game, 'Angelheart Vial', 'you');
  const city = putOnBattlefield(game, 'City of Brass', 'you');
  game = advanceTo(game, 'main1');
  game = act(game, actionOf(game, (entry) => entry.objectId === city.id));
  game = settle(game);
  assert.equal(game.life.you, 19);
  game = settle(game);
  const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
  assert.equal(ask.kind, 'yesNo');
  game = act(game, { ...ask, value: true });
  assert.deepEqual(game.objects.find((o) => o.id === vial.id).counters, { charge: 1 });
  putOnBattlefield(game, 'Manabarbs', 'you');
  const mountain = putOnBattlefield(game, 'Mountain', 'you');
  game = act(game, actionOf(game, (entry) => entry.objectId === mountain.id));
  game = settle(game);
  assert.equal(game.life.you, 18);
});

check('Mana Vault: stays tapped, optional {4} is really paid, draw-step damage only if tapped (603.4)', () => {
  let game = phaseOneGame([{ name: 'Mana Vault', count: 1 }]);
  const vault = putOnBattlefield(game, 'Mana Vault', 'you');
  const answerNo = (state) => {
    const ask = legalActions(state).find((entry) => entry.type === 'answerChoice');
    return ask ? act(state, { ...ask, value: false }) : state;
  };
  for (let index = 0; index < 20 && game.game.step !== 'main1'; index += 1) {
    game = answerNo(game);
    if (game.game.step !== 'main1') game = act(game, actionOf(game, (entry) => entry.type === 'pass' || entry.type === 'answerChoice'));
  }
  game = act(game, actionOf(game, (entry) => entry.objectId === vault.id));
  for (let index = 0; index < 60 && !(game.game.turn === 3 && game.game.pendingChoice); index += 1) {
    const step = legalActions(game).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
    if (step) { game = act(game, emptyCombatChoice(step)); continue; }
    if (game.game.pendingChoice) { game = answerNo(game); continue; }
    game = act(game, actionOf(game, (entry) => entry.type === 'pass'));
  }
  assert.equal(game.objects.find((o) => o.id === vault.id).status.tapped, true, '502.3: it does not untap');
  const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
  reject(game, { ...ask, value: true }, /Add \{4\}/);
  game.game.pools.you = ['{R}', '{R}', '{R}', '{R}', '{R}'];
  game = act(game, { ...ask, value: true });
  assert.deepEqual(game.game.pools.you, ['{R}']);
  assert.equal(game.objects.find((o) => o.id === vault.id).status.tapped, false);
  game = advanceTo(game, 'draw');
  game = settle(game);
  assert.equal(game.life.you, 20, 'untapped: the draw-step trigger does nothing');
});

check('ETB trigger with a target: compound damage is dealt in full; Scytheclaw and Pyrohemia', () => {
  let game = phaseOneGame([{ name: "Daredevil's Billy Club", count: 1 }]);
  const club = putInHand(game, "Daredevil's Billy Club", 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}', '{R}'];
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === club.id)));
  const put = actionOf(game, (entry) => entry.type === 'putTrigger');
  game = settle(act(game, { ...put, targets: { [put.fields[0].opId]: 'opponent' } }));
  assert.deepEqual([game.life.you, game.life.opponent], [19, 18]);

  let raptor = createGame({ catalog, decks: {
    you: [{ name: 'Scytheclaw Raptor', count: 1 }, { name: 'Pyrohemia', count: 1 }, { name: 'Mountain', count: 12 }],
    opponent: [{ name: 'Shock', count: 1 }, { name: 'Mountain', count: 12 }],
  } });
  putOnBattlefield(raptor, 'Scytheclaw Raptor', 'you');
  raptor = advanceTo(raptor, 'main1');
  raptor = act(raptor, actionOf(raptor, (entry) => entry.type === 'pass'));
  raptor.game.pools.opponent = ['{R}'];
  const shock = actionOf(raptor, (entry) => entry.type === 'cast');
  raptor = settle(act(raptor, { ...shock, targets: { [shock.fields[0].opId]: 'you' } }));
  assert.deepEqual([raptor.life.you, raptor.life.opponent], [18, 16]);

  let pyro = phaseOneGame([{ name: 'Pyrohemia', count: 1 }]);
  const enchantment = putOnBattlefield(pyro, 'Pyrohemia', 'you');
  pyro = settle(advanceTo(pyro, 'end'));
  assert.equal(pyro.objects.find((o) => o.id === enchantment.id).zone, 'graveyard');
});

check('"one mana of any color" adds the chosen color; Treasure tokens (111.10a) and 704.5d', () => {
  let game = phaseOneGame([{ name: 'City of Brass', count: 1 }, { name: 'Big Score', count: 1 }, { name: 'Shock', count: 1 }]);
  const city = putOnBattlefield(game, 'City of Brass', 'you');
  const score = putInHand(game, 'Big Score', 'you');
  const shock = putInHand(game, 'Shock', 'you');
  game = advanceTo(game, 'main1');
  const colors = legalActions(game).filter((entry) => entry.objectId === city.id).map((entry) => entry.manaColor);
  assert.deepEqual(colors, ['W', 'U', 'B', 'R', 'G']);
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === city.id && entry.manaColor === 'R')));
  assert.deepEqual(game.game.pools.you, ['{R}']);
  game.game.pools.you = ['{R}', '{R}', '{R}', '{R}'];
  const cast = actionOf(game, (entry) => entry.objectId === score.id);
  game = settle(act(game, { ...cast, costs: { discard0: [shock.id] } }));
  const treasures = game.objects.filter((o) => o.isToken && o.name === 'Treasure');
  assert.equal(treasures.length, 2);
  game = act(game, actionOf(game, (entry) => entry.objectId === treasures[0].id && entry.manaColor === 'G'));
  assert.deepEqual(game.game.pools.you, ['{G}']);
  assert.equal(game.objects.filter((o) => o.isToken).length, 1, 'the sacrificed token ceases to exist');
});

check('702.6a Equip: sorcery-speed attach, static bonuses, legendary-only equip, 704.5n', () => {
  let game = phaseOneGame([
    { name: 'Loxodon Warhammer', count: 1 }, { name: 'Brotherhood Regalia', count: 1 },
    { name: 'Grizzly Bears', count: 1 }, { name: 'Auntie Blyte, Bad Influence', count: 1 },
  ]);
  const hammer = putOnBattlefield(game, 'Loxodon Warhammer', 'you');
  putOnBattlefield(game, 'Brotherhood Regalia', 'you');
  const bears = putOnBattlefield(game, 'Grizzly Bears', 'you');
  const blyte = putOnBattlefield(game, 'Auntie Blyte, Bad Influence', 'you');
  game = advanceTo(game, 'main1');
  game.game.turnEntered = {};
  game.game.pools.you = Array(4).fill('{R}');
  const legendary = actionOf(game, (entry) => /Equip legendary creature \{1\}/.test(entry.label));
  assert.deepEqual(legendary.fields[0].options.map((option) => option.value), [blyte.id]);
  const equip = actionOf(game, (entry) => entry.objectId === hammer.id && /Equip/.test(entry.label));
  game = settle(act(game, { ...equip, targets: { equip: bears.id } }));
  assert.equal(game.objects.find((o) => o.id === hammer.id).attachedTo, bears.id);
  const view = serializeGame(game).objects.find((o) => o.id === bears.id);
  assert.deepEqual([view.effectivePower, view.effectiveToughness], [5, 2]);
  game = advanceTo(game, 'declareAttackers');
  game = act(game, { ...actionOf(game, (entry) => entry.type === 'declareAttackers'), attackers: [bears.id] });
  game = advanceTo(game, 'endCombat');
  assert.deepEqual([game.life.you, game.life.opponent], [25, 15], 'trample and lifelink from the Warhammer');
  game.objects.find((o) => o.id === bears.id).zone = 'graveyard';
  stateBasedActions(game);
  assert.equal(game.objects.find((o) => o.id === hammer.id).attachedTo, null);
});

check('614.1a damage replacements: City on Fire, Goldnight Castigator, Fortune Thief', () => {
  const boltAt = (battlefield, target, life) => {
    let game = phaseOneGame([{ name: 'Lightning Bolt', count: 1 }, ...battlefield.map((name) => ({ name, count: 1 }))]);
    const bolt = putInHand(game, 'Lightning Bolt', 'you');
    for (const name of battlefield) putOnBattlefield(game, name, 'you');
    if (life) game.life.you = life;
    game = advanceTo(game, 'main1');
    game.game.pools.you = ['{R}'];
    const cast = actionOf(game, (entry) => entry.objectId === bolt.id);
    return settle(act(game, { ...cast, targets: { [cast.fields[0].opId]: target } }));
  };
  assert.equal(boltAt(['City on Fire'], 'opponent').life.opponent, 11);
  assert.equal(boltAt(['Goldnight Castigator'], 'you').life.you, 14);
  const thief = boltAt(['Fortune Thief'], 'you', 2);
  assert.equal(thief.life.you, 1);
  assert.equal(thief.game.result, null);
});

check('601.2f cost reductions (Ruby Medallion, Blasphemous Act) and Alhammarret\'s Archive', () => {
  let game = phaseOneGame([
    { name: 'Lava Axe', count: 1 }, { name: 'Blasphemous Act', count: 1 }, { name: 'Ruby Medallion', count: 1 },
    { name: 'Grizzly Bears', count: 1 }, { name: "Alhammarret's Archive", count: 1 }, { name: 'Divination', count: 1 },
  ], [{ name: 'Grizzly Bears', count: 10 }]);
  putInHand(game, 'Lava Axe', 'you');
  putInHand(game, 'Blasphemous Act', 'you');
  putOnBattlefield(game, 'Ruby Medallion', 'you');
  putOnBattlefield(game, 'Grizzly Bears', 'you');
  putOnBattlefield(game, 'Grizzly Bears', 'opponent');
  game = advanceTo(game, 'main1');
  game.game.pools.you = Array(4).fill('{R}');
  const casts = () => legalActions(game).filter((entry) => entry.type === 'cast').map((entry) => entry.label);
  assert.deepEqual(casts(), ['Cast Lava Axe']);
  game.game.pools.you = Array(6).fill('{R}');
  assert.ok(casts().includes('Cast Blasphemous Act'), '{8}{R} - 1 (Medallion) - 2 creatures = 6');
  let archive = phaseOneGame([{ name: "Alhammarret's Archive", count: 1 }, { name: 'Divination', count: 1 }]);
  putOnBattlefield(archive, "Alhammarret's Archive", 'you');
  const divination = putInHand(archive, 'Divination', 'you');
  archive = advanceTo(archive, 'main1');
  archive.game.pools.you = ['{U}', '{U}', '{U}'];
  archive = settle(act(archive, actionOf(archive, (entry) => entry.objectId === divination.id)));
  assert.equal(archive.objects.filter((o) => o.zone === 'hand' && o.controller === 'you').length, 4);
});

check('Faithless Looting discards two; 702.34a flashback casts from the graveyard and exiles it', () => {
  let game = phaseOneGame([
    { name: 'Faithless Looting', count: 1 }, { name: 'Shock', count: 1 }, { name: 'Lightning Bolt', count: 1 },
  ]);
  const looting = putInHand(game, 'Faithless Looting', 'you');
  putInHand(game, 'Shock', 'you');
  putInHand(game, 'Lightning Bolt', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === looting.id)));
  const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
  assert.deepEqual([ask.min, ask.max], [2, 2]);
  game = act(game, { ...ask, value: ask.options.slice(0, 2).map((option) => option.value) });
  assert.equal(game.objects.find((o) => o.id === looting.id).zone, 'graveyard');
  game.game.pools.you = ['{R}', '{R}'];
  assert.ok(!legalActions(game).some((entry) => entry.objectId === looting.id), 'flashback costs {2}{R}');
  game.game.pools.you = ['{R}', '{R}', '{R}'];
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === looting.id)));
  const again = actionOf(game, (entry) => entry.type === 'answerChoice');
  game = act(game, { ...again, value: again.options.slice(0, 2).map((option) => option.value) });
  assert.equal(game.objects.find((o) => o.id === looting.id).zone, 'exile');
});

check('702.29a cycling; PLAY_CARD lets the exiled card be played until the stated time', () => {
  let game = phaseOneGame([{ name: 'Forgotten Cave', count: 1 }]);
  const cave = putInHand(game, 'Forgotten Cave', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  game = settle(act(game, actionOf(game, (entry) => entry.type === 'cycle' && entry.objectId === cave.id)));
  assert.equal(game.objects.find((o) => o.id === cave.id).zone, 'graveyard');
  assert.equal(game.objects.filter((o) => o.zone === 'hand' && o.controller === 'you').length, 1);

  let stick = createGame({ catalog, decks: {
    you: [{ name: 'Stick, Fearless Mentor', count: 1 }, { name: 'Ancient Tomb', count: 1 }, { name: 'Shock', count: 20 }],
    opponent: [{ name: 'Grizzly Bears', count: 20 }],
  } });
  for (const object of stick.objects) if (object.zone === 'hand') object.zone = 'library';
  putOnBattlefield(stick, 'Stick, Fearless Mentor', 'you');
  const tomb = putOnBattlefield(stick, 'Ancient Tomb', 'you');
  stick = advanceTo(stick, 'main1');
  stick = settle(act(stick, actionOf(stick, (entry) => entry.objectId === tomb.id)));
  const exiled = stick.objects.filter((o) => o.zone === 'exile');
  assert.deepEqual(exiled.map((o) => o.name), ['Shock']);
  stick.game.pools.you = ['{R}'];
  const cast = actionOf(stick, (entry) => entry.type === 'cast' && entry.objectId === exiled[0].id);
  stick = settle(act(stick, { ...cast, targets: { [cast.fields[0].opId]: 'opponent' } }));
  assert.equal(stick.life.opponent, 18);
});

check('712 / 715: an MDFC back-face land and an Adventure cast then exiled with permission', () => {
  let game = phaseOneGame([
    { name: 'Valakut Awakening // Valakut Stoneforge', count: 1 }, { name: 'Virtue of Courage // Embereth Blaze', count: 1 },
  ]);
  const valakut = game.objects.find((o) => o.name === 'Valakut Awakening');
  const virtue = game.objects.find((o) => o.name === 'Virtue of Courage');
  valakut.zone = 'hand';
  virtue.zone = 'hand';
  game = advanceTo(game, 'main1');
  const land = actionOf(game, (entry) => entry.type === 'playLand' && entry.objectId === valakut.id);
  assert.equal(land.label, 'Play Valakut Stoneforge');
  game = act(game, land);
  const played = game.objects.find((o) => o.id === valakut.id);
  assert.deepEqual([played.name, played.zone, played.status.tapped], ['Valakut Stoneforge', 'battlefield', true]);
  game.game.pools.you = ['{R}', '{R}'];
  const blaze = actionOf(game, (entry) => entry.objectId === virtue.id && entry.face === 1);
  assert.equal(blaze.label, 'Cast Embereth Blaze (Adventure)');
  game = settle(act(game, { ...blaze, targets: { [blaze.fields[0].opId]: 'opponent' } }));
  assert.equal(game.life.opponent, 18);
  const exiled = game.objects.find((o) => o.id === virtue.id);
  assert.deepEqual([exiled.name, exiled.zone], ['Virtue of Courage', 'exile']);
  game.game.pools.you = Array(5).fill('{R}');
  assert.deepEqual(legalActions(game).filter((entry) => entry.objectId === virtue.id).map((entry) => entry.label), ['Cast Virtue of Courage']);
});

check('inline "if" conditions in abilities are evaluated, not assumed (Cursed Recording)', () => {
  const run = (start) => {
    let game = phaseOneGame([{ name: 'Cursed Recording', count: 1 }, { name: 'Lightning Bolt', count: 1 }]);
    const recording = putOnBattlefield(game, 'Cursed Recording', 'you');
    if (start) recording.counters = { time: start };
    const bolt = putInHand(game, 'Lightning Bolt', 'you');
    game.life.you = 30;
    game = advanceTo(game, 'main1');
    game.game.pools.you = ['{R}'];
    const cast = actionOf(game, (entry) => entry.objectId === bolt.id);
    game = settle(act(game, { ...cast, targets: { [cast.fields[0].opId]: 'opponent' } }));
    return [game.life.you, game.objects.find((o) => o.id === recording.id).counters];
  };
  assert.deepEqual(run(0), [30, { time: 1 }]);
  assert.deepEqual(run(6), [10, {}]);
});

check('the Auntie Blyte reference list is a legal 100-card Commander deck; what can\'t be cast is reported', () => {
  const deck = SAMPLE_DECKS.find((entry) => entry.id === 'cmdr-blyte');
  const report = checkDeck(deck.list, catalog, { format: 'commander' });
  assert.deepEqual([report.size, report.errors, report.warnings, report.commanders], [100, [], [], ['Auntie Blyte, Bad Influence']]);
  assert.deepEqual(report.unsupported.map((entry) => entry.name).sort(), []);
});

/** Pass to the given turn's upkeep with its trigger waiting, answering "no" and declaring no optional attackers. */
function toUpkeepTrigger(state, turn) {
  let game = state;
  for (let index = 0; index < 120 && !(game.game.turn === turn && game.game.step === 'upkeep' && game.stack.length); index += 1) {
    const ask = legalActions(game).find((entry) => entry.type === 'answerChoice');
    if (ask) { game = act(game, { ...ask, value: ask.kind === 'yesNo' ? false : ask.options[0]?.value }); continue; }
    const gate = legalActions(game).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
    if (gate) {
      game = act(game, gate.type === 'declareAttackers'
        ? { ...gate, attackers: gate.candidates.filter((c) => c.mustAttack).map((c) => c.id) }
        : { ...gate, blocks: {} });
      continue;
    }
    game = act(game, actionOf(game, (entry) => entry.type === 'pass'));
  }
  return game;
}

check('X from counters: Descent into Avernus makes Treasures for each player and damages them; Blyte grows', () => {
  let game = phaseOneGame([{ name: 'Descent into Avernus', count: 1 }, { name: 'Auntie Blyte, Bad Influence', count: 1 }]);
  putOnBattlefield(game, 'Descent into Avernus', 'you');
  const blyte = putOnBattlefield(game, 'Auntie Blyte, Bad Influence', 'you');
  game = settle(toUpkeepTrigger(game, 1));
  game = settle(game);
  assert.deepEqual(game.life, { you: 18, opponent: 18 });
  assert.equal(game.objects.filter((o) => o.isToken && o.name === 'Treasure' && o.controller === 'you').length, 2);
  assert.equal(game.objects.filter((o) => o.isToken && o.name === 'Treasure' && o.controller === 'opponent').length, 2);
  assert.deepEqual(game.objects.find((o) => o.id === blyte.id).counters, { '+1/+1': 2 });
});

check('Primordial Ooze: two-stage resolution asks to pay {X}; declining taps it and deals X; 508.1d must attack', () => {
  let game = phaseOneGame([{ name: 'Primordial Ooze', count: 1 }, { name: 'Grizzly Bears', count: 1 }]);
  const ooze = putOnBattlefield(game, 'Primordial Ooze', 'you');
  const bears = putOnBattlefield(game, 'Grizzly Bears', 'you');
  game = settle(toUpkeepTrigger(game, 1));
  const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
  assert.equal(ask.prompt, 'you may pay {1}');
  reject(game, { ...ask, value: true }, /Add \{1\}/);
  game = act(game, { ...ask, value: false });
  const after = game.objects.find((o) => o.id === ooze.id);
  assert.deepEqual([game.life.you, after.status.tapped, after.counters], [19, true, { '+1/+1': 1 }]);
  after.status.tapped = false;
  game.game.turnEntered = {};
  game = advanceTo(game, 'declareAttackers');
  const declare = actionOf(game, (entry) => entry.type === 'declareAttackers');
  reject(game, { ...declare, attackers: [bears.id] }, /attacks each combat if able/);
  act(game, { ...declare, attackers: [ooze.id] });
});

check('107.14 energy (T-45 Power Armor) and 122.1b keyword counters; Valakut Awakening asks which cards', () => {
  let game = phaseOneGame([{ name: 'T-45 Power Armor', count: 1 }, { name: 'Grizzly Bears', count: 1 }]);
  const armor = putInHand(game, 'T-45 Power Armor', 'you');
  const bears = putOnBattlefield(game, 'Grizzly Bears', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = Array(5).fill('{R}');
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === armor.id)));
  game = settle(game);
  assert.deepEqual(game.game.energy, { you: 2 });
  const equip = actionOf(game, (entry) => entry.objectId === armor.id && /Equip/.test(entry.label));
  game = settle(act(game, { ...equip, targets: { equip: bears.id } }));
  game.objects.find((o) => o.id === bears.id).status.tapped = true;
  game = settle(toUpkeepTrigger(game, 3));
  assert.equal(game.objects.find((o) => o.id === bears.id).status.tapped, true, 'equipped creature doesn\'t untap');
  game = act(game, { ...actionOf(game, (entry) => entry.type === 'answerChoice'), value: true });
  const counter = actionOf(game, (entry) => entry.type === 'answerChoice');
  assert.deepEqual(counter.options.map((option) => option.value), ['menace', 'trample', 'lifelink']);
  game = settle(act(game, { ...counter, value: 'trample' }));
  const equipped = game.objects.find((o) => o.id === bears.id);
  assert.deepEqual([game.game.energy.you, equipped.status.tapped, equipped.counters], [1, false, { trample: 1 }]);

  let valakut = phaseOneGame([
    { name: 'Valakut Awakening // Valakut Stoneforge', count: 1 }, { name: 'Shock', count: 1 }, { name: 'Abrade', count: 1 },
  ]);
  const spell = valakut.objects.find((o) => o.name === 'Valakut Awakening');
  spell.zone = 'hand';
  const shock = putInHand(valakut, 'Shock', 'you');
  const abrade = putInHand(valakut, 'Abrade', 'you');
  valakut = advanceTo(valakut, 'main1');
  valakut.game.pools.you = ['{R}', '{R}', '{R}'];
  valakut = settle(act(valakut, actionOf(valakut, (entry) => entry.objectId === spell.id && !entry.face)));
  const pick = actionOf(valakut, (entry) => entry.type === 'answerChoice');
  assert.deepEqual([pick.min, pick.max], [0, 2]);
  valakut = act(valakut, { ...pick, value: [shock.id, abrade.id] });
  const library = valakut.objects.filter((o) => o.zone === 'library' && o.controller === 'you');
  assert.deepEqual(library.slice(-2).map((o) => o.name), ['Shock', 'Abrade']);
  assert.equal(valakut.objects.filter((o) => o.zone === 'hand' && o.controller === 'you').length, 3);
});

check('701.20 reveal until: Madcap Experiment, Audacious Reshapers and Kaboom! by their exact text', () => {
  const deckGame = (you) => {
    const game = createGame({ catalog, decks: { you, opponent: [{ name: 'Grizzly Bears', count: 20 }] } });
    for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
    return game;
  };
  const library = (game) => game.objects.filter((o) => o.zone === 'library' && o.controller === 'you').map((o) => o.name);

  let madcap = deckGame([{ name: 'Madcap Experiment', count: 1 }, { name: 'Shock', count: 1 }, { name: 'Mountain', count: 1 }, { name: 'Sol Ring', count: 1 }, { name: 'Mountain', count: 10 }]);
  const experiment = putInHand(madcap, 'Madcap Experiment', 'you');
  madcap = advanceTo(madcap, 'main1');
  madcap.game.pools.you = Array(4).fill('{R}');
  madcap = settle(act(madcap, actionOf(madcap, (entry) => entry.objectId === experiment.id)));
  assert.equal(madcap.life.you, 17, 'three cards revealed');
  assert.equal(objectNamed(madcap, 'Sol Ring', 'you').zone, 'battlefield');
  assert.deepEqual(library(madcap).slice(-2).sort(), ['Mountain', 'Shock']);

  let reshapers = deckGame([{ name: 'Audacious Reshapers', count: 1 }, { name: 'Sol Ring', count: 1 }, { name: 'Mountain', count: 1 }, { name: 'Mana Vault', count: 1 }, { name: 'Mountain', count: 10 }]);
  const creature = putOnBattlefield(reshapers, 'Audacious Reshapers', 'you');
  const ring = putOnBattlefield(reshapers, 'Sol Ring', 'you');
  reshapers = advanceTo(reshapers, 'main1');
  reshapers.game.turnEntered = {};
  const ability = actionOf(reshapers, (entry) => entry.objectId === creature.id && entry.type === 'activate');
  reshapers = settle(act(reshapers, { ...ability, costs: { sacrifice0: [ring.id] } }));
  assert.deepEqual([reshapers.life.you, objectNamed(reshapers, 'Mana Vault', 'you').zone], [18, 'battlefield']);

  let kaboom = deckGame([{ name: 'Kaboom!', count: 1 }, { name: 'Mountain', count: 2 }, { name: 'Lava Axe', count: 1 }, { name: 'Mountain', count: 1 }, { name: 'Shock', count: 1 }, { name: 'Mountain', count: 10 }]);
  const spell = putInHand(kaboom, 'Kaboom!', 'you');
  kaboom = advanceTo(kaboom, 'main1');
  kaboom.game.pools.you = Array(5).fill('{R}');
  assert.deepEqual(legalActions(kaboom).filter((entry) => entry.objectId === spell.id).map((entry) => entry.kaboomTargets),
    [['you'], ['opponent'], ['you', 'opponent']]);
  kaboom = settle(act(kaboom, actionOf(kaboom, (entry) => entry.objectId === spell.id && entry.kaboomTargets.length === 2)));
  const order = actionOf(kaboom, (entry) => entry.type === 'answerChoice');
  kaboom = act(kaboom, { ...order, value: ['opponent', 'you'] });
  const first = actionOf(kaboom, (entry) => entry.type === 'answerChoice');
  assert.deepEqual(first.options.map((option) => option.label), ['Mountain', 'Mountain', 'Lava Axe']);
  kaboom = act(kaboom, { ...first, value: [...first.options].reverse().map((option) => option.value) });
  const second = actionOf(kaboom, (entry) => entry.type === 'answerChoice');
  kaboom = settle(act(kaboom, { ...second, value: second.options.map((option) => option.value) }));
  assert.deepEqual(kaboom.life, { you: 19, opponent: 15 });
  assert.deepEqual(library(kaboom).slice(-5), ['Lava Axe', 'Mountain', 'Mountain', 'Mountain', 'Shock']);
});

check('701.6a / 115.7: counter (Tibalt\'s Trickery with free cast), choose new targets, change the target', () => {
  const stackGame = (you, opponent) => {
    const game = createGame({ catalog, decks: { you: [...you, { name: 'Mountain', count: 20 }], opponent } });
    for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
    return game;
  };
  const passOnce = (game) => act(game, actionOf(game, (entry) => entry.type === 'pass'));
  const opponentBolts = (game) => {
    let next = advanceTo(game, 'main1');
    next = passOnce(next);
    next.game.pools.opponent = ['{R}'];
    const bolt = actionOf(next, (entry) => entry.type === 'cast' && entry.player === 'opponent');
    next = act(next, { ...bolt, targets: { [bolt.fields[0].opId]: 'you' } });
    return passOnce(next);
  };

  let trick = stackGame([{ name: "Tibalt's Trickery", count: 1 }], [
    { name: 'Lightning Bolt', count: 1 }, { name: 'Forest', count: 2 }, { name: 'Shock', count: 1 }, { name: 'Forest', count: 10 },
  ]);
  const trickery = putInHand(trick, "Tibalt's Trickery", 'you');
  putInHand(trick, 'Lightning Bolt', 'opponent');
  trick = opponentBolts(trick);
  trick.game.pools.you = ['{R}', '{R}'];
  const counter = actionOf(trick, (entry) => entry.objectId === trickery.id);
  assert.deepEqual(counter.fields[0].options.map((option) => option.label), ['Lightning Bolt (on the stack)']);
  trick = act(trick, { ...counter, targets: { [counter.fields[0].opId]: counter.fields[0].options[0].value } });
  trick = passOnce(passOnce(trick));
  assert.equal(objectNamed(trick, 'Lightning Bolt', 'opponent').zone, 'graveyard');
  assert.equal(trick.life.you, 20);
  const free = actionOf(trick, (entry) => entry.type === 'cast' && entry.free);
  assert.equal(objectNamed(trick, 'Shock', 'opponent').zone, 'exile');
  assert.ok(legalActions(trick).some((entry) => entry.type === 'declineFreeCast'));
  trick = act(trick, { ...free, targets: { [free.fields[0].opId]: 'you' } });
  assert.deepEqual(trick.stack.map((entry) => entry.name), ['Shock']);
  assert.equal(trick.game.freeCast, null);
  assert.equal(trick.objects.filter((o) => o.zone === 'exile').length, 0, 'the rest went to the bottom');

  let swat = stackGame([{ name: 'Deflecting Swat', count: 1 }, { name: 'Auntie Blyte, Bad Influence', count: 1 }], [
    { name: 'Lightning Bolt', count: 1 }, { name: 'Forest', count: 12 },
  ]);
  const deflect = putInHand(swat, 'Deflecting Swat', 'you');
  const blyte = putOnBattlefield(swat, 'Auntie Blyte, Bad Influence', 'you');
  putInHand(swat, 'Lightning Bolt', 'opponent');
  swat = opponentBolts(swat);
  assert.ok(!legalActions(swat).some((entry) => entry.objectId === deflect.id), 'no mana, no commander');
  swat.game.commanders = { [blyte.id]: 'you' };
  const cast = actionOf(swat, (entry) => entry.objectId === deflect.id && entry.free);
  assert.match(cast.label, /without paying its mana cost/);
  swat = act(swat, { ...cast, targets: { [cast.fields[0].opId]: cast.fields[0].options[0].value } });
  swat = passOnce(passOnce(swat));
  const redirect = actionOf(swat, (entry) => entry.type === 'answerChoice');
  assert.deepEqual(redirect.options.map((option) => option.value), ['you', 'opponent', blyte.id]);
  swat = act(swat, { ...redirect, value: 'opponent' });
  swat = passOnce(passOnce(swat));
  assert.deepEqual(swat.life, { you: 20, opponent: 17 });

  let untimely = stackGame([{ name: 'Untimely Malfunction', count: 1 }], [
    { name: 'Lightning Bolt', count: 1 }, { name: 'Grizzly Bears', count: 1 }, { name: 'Forest', count: 12 },
  ]);
  const malfunction = putInHand(untimely, 'Untimely Malfunction', 'you');
  putInHand(untimely, 'Lightning Bolt', 'opponent');
  putOnBattlefield(untimely, 'Grizzly Bears', 'opponent');
  untimely = opponentBolts(untimely);
  untimely.game.pools.you = ['{R}', '{R}'];
  const change = actionOf(untimely, (entry) => entry.objectId === malfunction.id && /Change the target/.test(entry.label));
  untimely = act(untimely, { ...change, targets: { [change.fields[0].opId]: change.fields[0].options[0].value } });
  untimely = passOnce(passOnce(untimely));
  const to = actionOf(untimely, (entry) => entry.type === 'answerChoice');
  assert.ok(!to.options.some((option) => option.value === 'you'), '115.7a: only another legal target');
  const bears = objectNamed(untimely, 'Grizzly Bears', 'opponent');
  untimely = act(untimely, { ...to, value: bears.id });
  untimely = passOnce(passOnce(untimely));
  assert.equal(untimely.life.you, 20);
  assert.equal(untimely.objects.find((o) => o.id === bears.id).zone, 'graveyard');
});

check('Improvisation Capstone: cast any number free (608.2g), paradigm copy (702.192a), copies cease (704.5e)', () => {
  let game = createGame({ catalog, decks: {
    you: [{ name: 'Improvisation Capstone', count: 1 }, { name: 'Shock', count: 1 }, { name: 'Mountain', count: 1 },
      { name: 'Lightning Bolt', count: 1 }, { name: 'Grizzly Bears', count: 1 }, { name: 'Mountain', count: 15 }],
    opponent: [{ name: 'Grizzly Bears', count: 20 }],
  } });
  for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
  const capstone = putInHand(game, 'Improvisation Capstone', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = Array(7).fill('{R}');
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === capstone.id)));
  assert.deepEqual(game.game.freeCast.candidates.map((id) => game.objects.find((o) => o.id === id).name), ['Shock', 'Lightning Bolt', 'Grizzly Bears']);
  const shock = actionOf(game, (entry) => /Cast Shock without paying/.test(entry.label));
  game = act(game, { ...shock, targets: { [shock.fields[0].opId]: 'opponent' } });
  assert.ok(game.game.freeCast, 'any number: still offering the others');
  game = act(game, actionOf(game, (entry) => entry.type === 'declineFreeCast'));
  assert.equal(game.objects.find((o) => o.id === capstone.id).zone, 'exile', 'paradigm exiles the spell');
  assert.equal(objectNamed(game, 'Lightning Bolt', 'you').zone, 'exile', 'uncast cards stay exiled');
  game = settle(game);
  assert.equal(game.life.opponent, 18);
  for (let index = 0; index < 120 && !(game.game.turn === 3 && game.game.step === 'main1'); index += 1) {
    const gate = legalActions(game).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
    game = act(game, gate ? emptyCombatChoice(gate) : actionOf(game, (entry) => entry.type === 'pass'));
  }
  assert.deepEqual(game.stack.map((entry) => entry.name), ['Improvisation Capstone (paradigm)']);
  game = settle(game);
  const copy = actionOf(game, (entry) => entry.type === 'cast' && entry.free);
  const copyId = copy.objectId;
  assert.ok(game.objects.find((o) => o.id === copyId).isCopy);
  game = act(game, actionOf(game, (entry) => entry.type === 'declineFreeCast'));
  assert.equal(game.objects.find((o) => o.id === copyId), undefined, '704.5e: the uncast copy ceases to exist');
});

check('702.85a cascade (twice) and "total mana value of other spells you\'ve cast this turn"', () => {
  let game = createGame({ catalog, decks: {
    you: [{ name: 'Call Forth the Tempest', count: 1 }, { name: 'Mountain', count: 1 }, { name: 'Lava Axe', count: 1 },
      { name: 'Mountain', count: 1 }, { name: 'Shock', count: 1 }, { name: 'Mountain', count: 15 }],
    opponent: [{ name: 'Craw Wurm', count: 2 }, { name: 'Forest', count: 20 }],
  } });
  for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
  const call = putInHand(game, 'Call Forth the Tempest', 'you');
  for (const wurm of game.objects.filter((o) => o.name === 'Craw Wurm')) wurm.zone = 'battlefield';
  game = advanceTo(game, 'main1');
  game.game.pools.you = Array(8).fill('{R}');
  game = act(game, actionOf(game, (entry) => entry.objectId === call.id));
  assert.equal(game.stack.filter((entry) => /cascade/.test(entry.name)).length, 2);
  for (let index = 0; index < 2; index += 1) {
    game = settle(game);
    const free = actionOf(game, (entry) => entry.type === 'cast' && entry.free);
    game = act(game, { ...free, targets: Object.fromEntries((free.fields ?? []).map((field) => [field.opId, 'opponent'])) });
  }
  game = settle(game);
  assert.equal(game.life.opponent, 13, 'Lava Axe 5 + Shock 2');
  assert.deepEqual(game.objects.filter((o) => o.name === 'Craw Wurm').map((o) => o.zone), ['graveyard', 'graveyard'], '6 damage each');
});

check('605.3b: the non-active player keeps priority after activating a mana ability', () => {
  let game = createGame({ catalog, decks: {
    you: [{ name: 'Mountain', count: 12 }],
    opponent: [{ name: 'Lightning Bolt', count: 1 }, { name: 'Mountain', count: 12 }],
  } });
  const land = putOnBattlefield(game, 'Mountain', 'opponent');
  putInHand(game, 'Lightning Bolt', 'opponent');
  game = advanceTo(game, 'main1');
  game = act(game, actionOf(game, (entry) => entry.type === 'pass'));
  assert.equal(game.game.priority, 'opponent');
  game = act(game, actionOf(game, (entry) => entry.objectId === land.id));
  assert.equal(game.game.priority, 'opponent');
  assert.ok(legalActions(game).some((entry) => entry.type === 'cast' && entry.player === 'opponent'));
});

check('per-player amounts: Heartless Hidetsugu, Incite Rebellion, Wheel of Misfortune by their exact text', () => {
  const deckGame = (you, opponent = [{ name: 'Grizzly Bears', count: 20 }]) => {
    const game = createGame({ catalog, decks: { you: [...you, { name: 'Mountain', count: 20 }], opponent } });
    for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
    return game;
  };
  for (const name of ['Heartless Hidetsugu', 'Incite Rebellion', 'Wheel of Misfortune']) {
    assert.deepEqual(cardSupport(catalog.get(name)), { playable: true, notes: [] }, name);
  }

  // "half that player's life total, rounded down", each amount taken before any damage.
  let hidetsugu = deckGame([{ name: 'Heartless Hidetsugu', count: 1 }]);
  const ogre = putOnBattlefield(hidetsugu, 'Heartless Hidetsugu', 'you');
  hidetsugu = advanceTo(hidetsugu, 'main1');
  hidetsugu.game.turnEntered = {};
  hidetsugu.life.opponent = 15;
  hidetsugu = settle(act(hidetsugu, actionOf(hidetsugu, (entry) => entry.objectId === ogre.id && entry.type === 'activate')));
  assert.deepEqual(hidetsugu.life, { you: 10, opponent: 8 });

  // Each player and each creature they control take damage equal to that player's creature count.
  let incite = deckGame([{ name: 'Incite Rebellion', count: 1 }, { name: 'Grizzly Bears', count: 1 }],
    [{ name: 'Grizzly Bears', count: 1 }, { name: 'Hill Giant', count: 1 }, { name: 'Grizzly Bears', count: 10 }]);
  const rebellion = putInHand(incite, 'Incite Rebellion', 'you');
  const mine = putOnBattlefield(incite, 'Grizzly Bears', 'you');
  const theirs = putOnBattlefield(incite, 'Grizzly Bears', 'opponent');
  const giant = putOnBattlefield(incite, 'Hill Giant', 'opponent');
  incite = advanceTo(incite, 'main1');
  incite.game.pools.you = Array(6).fill('{R}');
  incite = settle(act(incite, actionOf(incite, (entry) => entry.objectId === rebellion.id)));
  assert.deepEqual(incite.life, { you: 19, opponent: 18 });
  const byId = (id) => incite.objects.find((object) => object.id === id);
  assert.deepEqual([mine, theirs, giant].map((object) => byId(object.id).zone), ['battlefield', 'graveyard', 'battlefield']);
  assert.equal(byId(giant.id).damage, 2);

  // Each player chooses secretly (not logged), the highest takes that much, the others than the lowest wheel.
  const wheelGame = () => {
    const game = deckGame([{ name: 'Wheel of Misfortune', count: 1 }, { name: 'Shock', count: 1 }]);
    const wheel = putInHand(game, 'Wheel of Misfortune', 'you');
    putInHand(game, 'Shock', 'you');
    let next = advanceTo(game, 'main1');
    next.game.pools.you = Array(3).fill('{R}');
    return settle(act(next, actionOf(next, (entry) => entry.objectId === wheel.id)));
  };
  const answer = (game, player, value) => {
    const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
    assert.deepEqual([ask.player, ask.kind], [player, 'number']);
    return act(game, { ...ask, value });
  };
  let wheel = answer(answer(wheelGame(), 'you', 3), 'opponent', 5);
  assert.deepEqual(wheel.life, { you: 20, opponent: 15 });
  assert.deepEqual(wheel.objects.filter((o) => o.zone === 'hand' && o.controller === 'you').map((o) => o.name), ['Shock']);
  assert.equal(wheel.objects.filter((o) => o.zone === 'hand' && o.controller === 'opponent').length, 7);
  assert.ok(!wheel.game.log.some((entry) => /chooses for Wheel/.test(entry.text ?? entry)), 'numbers stay secret until revealed');
  wheel = answer(answer(wheelGame(), 'you', 0), 'opponent', 0);
  assert.deepEqual(wheel.life, { you: 20, opponent: 20 });
  assert.deepEqual(wheel.objects.filter((o) => o.zone === 'hand' && o.controller === 'you').map((o) => o.name), ['Shock']);
});

check('scripted triggers: Rollercrusher X (107.3m, up to X targets, 115.3), Volcano Hellion amount, Enchanter\'s Bane "unless"', () => {
  const deckGame = (you, opponent) => {
    const game = createGame({ catalog, decks: { you: [...you, { name: 'Mountain', count: 20 }], opponent: [...opponent, { name: 'Grizzly Bears', count: 10 }] } });
    for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
    return game;
  };
  for (const name of ['The Rollercrusher Ride', 'Volcano Hellion', "Enchanter's Bane"]) {
    assert.deepEqual(cardSupport(catalog.get(name)), { playable: true, notes: [] }, name);
  }
  const zoneDamage = (game, object) => {
    const found = game.objects.find((entry) => entry.id === object.id);
    return `${found.zone}:${found.damage}`;
  };

  let ride = deckGame([{ name: 'The Rollercrusher Ride', count: 1 }], [{ name: 'Llanowar Elves', count: 1 }, { name: 'Hill Giant', count: 1 }]);
  const enchantment = putInHand(ride, 'The Rollercrusher Ride', 'you');
  const bears = putOnBattlefield(ride, 'Grizzly Bears', 'opponent');
  const giant = putOnBattlefield(ride, 'Hill Giant', 'opponent');
  const other = putOnBattlefield(ride, 'Llanowar Elves', 'opponent');
  ride = advanceTo(ride, 'main1');
  ride.game.pools.you = Array(5).fill('{R}');
  ride = settle(act(ride, { ...actionOf(ride, (entry) => entry.objectId === enchantment.id), xPaid: 2 }));
  const put = actionOf(ride, (entry) => entry.type === 'putTrigger');
  assert.deepEqual([put.fields[0].multiple, put.fields[0].min, put.fields[0].max], [true, 0, 2]);
  assert.ok(applyAction(ride, { ...put, targets: { targets: [bears.id, bears.id] } }).error, '115.3: the same creature once');
  assert.ok(applyAction(ride, { ...put, targets: { targets: [bears.id, giant.id, other.id] } }).error, 'at most X');
  ride = settle(act(ride, { ...put, targets: { targets: [bears.id, giant.id] } }));
  assert.deepEqual([bears, giant, other].map((object) => zoneDamage(ride, object)), ['graveyard:0', 'battlefield:2', 'battlefield:0']);

  let hellion = deckGame([{ name: 'Volcano Hellion', count: 1 }], [{ name: 'Hill Giant', count: 1 }]);
  const creature = putInHand(hellion, 'Volcano Hellion', 'you');
  const target = putOnBattlefield(hellion, 'Hill Giant', 'opponent');
  hellion = advanceTo(hellion, 'main1');
  hellion.game.pools.you = Array(4).fill('{R}');
  hellion = settle(act(hellion, actionOf(hellion, (entry) => entry.objectId === creature.id)));
  hellion = settle(act(hellion, { ...actionOf(hellion, (entry) => entry.type === 'putTrigger'), targets: { creature: target.id } }));
  const amount = actionOf(hellion, (entry) => entry.type === 'answerChoice');
  assert.deepEqual([amount.player, amount.kind], ['you', 'number']);
  hellion = settle(act(hellion, { ...amount, value: 3 }));
  assert.deepEqual([hellion.life.you, zoneDamage(hellion, target)], [17, 'graveyard:0']);

  const baneGame = () => {
    let game = deckGame([{ name: "Enchanter's Bane", count: 1 }], [{ name: 'Manabarbs', count: 1 }]);
    putOnBattlefield(game, "Enchanter's Bane", 'you');
    const barbs = putOnBattlefield(game, 'Manabarbs', 'opponent');
    game = advanceTo(game, 'end');
    for (let index = 0; index < 10 && !legalActions(game).some((entry) => entry.type === 'putTrigger'); index += 1) {
      game = act(game, actionOf(game, (entry) => entry.type === 'pass'));
    }
    game = settle(act(game, { ...actionOf(game, (entry) => entry.type === 'putTrigger'), targets: { enchantment: barbs.id } }));
    const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
    assert.deepEqual([ask.player, ask.kind], ['opponent', 'yesNo'], 'the enchantment\'s controller chooses');
    return { game, ask, barbs };
  };
  let bane = baneGame();
  const declined = settle(act(bane.game, { ...bane.ask, value: false }));
  assert.deepEqual([declined.life.opponent, zoneDamage(declined, bane.barbs)], [16, 'battlefield:0']);
  bane = baneGame();
  const sacrificed = settle(act(bane.game, { ...bane.ask, value: true }));
  assert.deepEqual([sacrificed.life.opponent, zoneDamage(sacrificed, bane.barbs).split(':')[0]], [20, 'graveyard']);
});

check('Chaos Warp (903.9b asked first, then shuffle and reveal) and Visions of Phyrexia (top card, played from exile, tapped Powerstone)', () => {
  assert.deepEqual(cardSupport(catalog.get('Chaos Warp')), { playable: true, notes: [] });
  assert.deepEqual(cardSupport(catalog.get('Visions of Phyrexia')), { playable: true, notes: [] });
  const passToMain = (game, turn) => {
    let next = game;
    for (let index = 0; index < 120 && !(next.game.turn === turn && next.game.step === 'main1'); index += 1) {
      const gate = legalActions(next).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
      next = act(next, gate ? emptyCombatChoice(gate) : actionOf(next, (entry) => entry.type === 'pass'));
    }
    return next;
  };

  // The target is a permanent on the battlefield, not a card in the library (measured).
  let warp = createGame({ catalog, decks: { you: [{ name: 'Chaos Warp', count: 1 }, { name: 'Mountain', count: 20 }], opponent: [{ name: 'Hill Giant', count: 1 }, { name: 'Grizzly Bears', count: 20 }] } });
  for (const object of warp.objects) if (object.zone === 'hand') object.zone = 'library';
  const spell = putInHand(warp, 'Chaos Warp', 'you');
  const giant = putOnBattlefield(warp, 'Hill Giant', 'opponent');
  warp = advanceTo(warp, 'main1');
  warp.game.pools.you = Array(3).fill('{R}');
  const cast = actionOf(warp, (entry) => entry.objectId === spell.id);
  assert.deepEqual(cast.fields.map((field) => field.options.map((option) => option.value)), [[giant.id]]);
  warp = settle(act(warp, { ...cast, targets: { permanent: giant.id } }));
  assert.equal(warp.objects.find((object) => object.id === giant.id).zone, 'library');
  assert.deepEqual(warp.objects.filter((object) => object.controller === 'opponent' && object.zone === 'battlefield').map((object) => object.name), ['Grizzly Bears']);

  // A commander: its owner chooses before the shuffle; the shuffle and reveal happen either way.
  for (const toCommand of [true, false]) {
    let game = advanceTo(commanderGame('cmdr-blyte'), 'main1');
    const commander = game.objects.find((object) => object.zone === 'command' && object.controller === 'you');
    commander.zone = 'battlefield';
    game.game.commanderZones[commander.id] = 'battlefield';
    const chaos = putInHand(game, 'Chaos Warp', 'you');
    game.game.pools.you = Array(3).fill('{R}');
    game = settle(act(game, { ...actionOf(game, (entry) => entry.objectId === chaos.id), targets: { permanent: commander.id } }));
    const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
    assert.deepEqual([ask.player, ask.kind], ['you', 'yesNo']);
    game = settle(act(game, { ...ask, value: toCommand }));
    assert.equal(game.objects.find((object) => object.id === commander.id).zone, toCommand ? 'command' : 'library');
    assert.equal(game.game.commanderChoices.length, 0, 'not asked again');
    assert.ok(game.game.log.some((entry) => /reveals/.test(entry.text ?? entry)));
  }

  // Visions: each upkeep exiles the new top card; the end step makes a tapped Powerstone
  // only when no card was played from exile that turn.
  const visionsGame = () => {
    const game = createGame({ catalog, decks: { you: [{ name: 'Visions of Phyrexia', count: 1 }, { name: 'Mountain', count: 20 }], opponent: [{ name: 'Grizzly Bears', count: 20 }] } });
    for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
    putOnBattlefield(game, 'Visions of Phyrexia', 'you');
    return game;
  };
  const powerstones = (game) => game.objects.filter((object) => object.name === 'Powerstone').map((object) => object.status.tapped);
  let skipped = passToMain(visionsGame(), 3);
  const exiled = skipped.objects.filter((object) => object.zone === 'exile' && object.controller === 'you');
  assert.equal(exiled.length, 2, 'turn 1 and turn 3 each exile a new top card');
  skipped = passToMain(skipped, 4);
  assert.deepEqual(powerstones(skipped), [false, true], 'turn 1 untapped in turn 3; turn 3 enters tapped');
  let played = passToMain(visionsGame(), 3);
  played = act(played, actionOf(played, (entry) => entry.type === 'playLand' && played.objects.find((object) => object.id === entry.objectId)?.zone === 'exile'));
  played = passToMain(played, 4);
  assert.deepEqual(powerstones(played), [false], 'no Powerstone on turn 3');
});

check('control changes: Humble Defector and Pumpkin Bombs go back and forth (613.1b, 302.6)', () => {
  assert.deepEqual(cardSupport(catalog.get('Humble Defector')), { playable: true, notes: [] });
  assert.deepEqual(cardSupport(catalog.get('Pumpkin Bombs')), { playable: true, notes: [] });
  const toOpponentMain = (game) => {
    let next = game;
    for (let index = 0; index < 60 && !(next.game.active === 'opponent' && next.game.step === 'main1'); index += 1) {
      const gate = legalActions(next).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
      next = act(next, gate ? emptyCombatChoice(gate) : actionOf(next, (entry) => entry.type === 'pass'));
    }
    return next;
  };
  const handSize = (game, player) => game.objects.filter((object) => object.zone === 'hand' && object.controller === player).length;

  let game = createGame({ catalog, decks: {
    you: [{ name: 'Humble Defector', count: 1 }, { name: 'Mountain', count: 20 }],
    opponent: [{ name: 'Pumpkin Bombs', count: 1 }, { name: 'Shock', count: 2 }, { name: 'Grizzly Bears', count: 20 }],
  } });
  for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
  const defector = putOnBattlefield(game, 'Humble Defector', 'you');
  game = advanceTo(game, 'main1');
  game.game.turnEntered = {};
  const before = handSize(game, 'you');
  const give = actionOf(game, (entry) => entry.objectId === defector.id && entry.type === 'activate');
  assert.deepEqual(give.fields[0].options.map((option) => option.value), ['opponent'], 'target opponent');
  game = settle(act(game, { ...give, targets: { [give.fields[0].opId]: 'opponent' } }));
  assert.equal(handSize(game, 'you') - before, 2);
  assert.equal(game.objects.find((object) => object.id === defector.id).controller, 'opponent');
  assert.ok(!legalActions(game).some((entry) => entry.objectId === defector.id), 'tapped and no longer yours');

  // The opponent has controlled it since their turn began: they may use it and give it back.
  game = toOpponentMain(game);
  const back = actionOf(game, (entry) => entry.objectId === defector.id && entry.type === 'activate');
  assert.deepEqual([back.player, back.fields[0].options.map((option) => option.value)], ['opponent', ['you']]);

  // Pumpkin Bombs: discard two, draw three, a fuse counter, that much damage, then they control it.
  const bombs = putOnBattlefield(game, 'Pumpkin Bombs', 'opponent');
  const shocks = game.objects.filter((object) => object.name === 'Shock' && object.controller === 'opponent');
  for (const shock of shocks) shock.zone = 'hand';
  game.game.turnEntered[bombs.id] = 0;
  const handBefore = handSize(game, 'opponent');
  const fuse = actionOf(game, (entry) => entry.objectId === bombs.id && entry.type === 'activate');
  game = settle(act(game, { ...fuse, targets: { [fuse.fields[0].opId]: 'you' }, costs: { [fuse.costChoices[0].key]: shocks.map((shock) => shock.id) } }));
  const after = game.objects.find((object) => object.id === bombs.id);
  assert.deepEqual([handSize(game, 'opponent') - handBefore, after.counters.fuse, after.controller, game.life.you], [1, 1, 'you', 19]);
});

check('707.10 copies: Return the Favor (spree 702.172) and Cursed Recording\'s delayed copy, new targets (707.10c)', () => {
  assert.deepEqual(cardSupport(catalog.get('Return the Favor')), { playable: true, notes: [] });
  assert.deepEqual(cardSupport(catalog.get('Cursed Recording')), { playable: true, notes: [] });
  const twoDecks = (you, opponent) => {
    const game = createGame({ catalog, decks: { you: [...you, { name: 'Mountain', count: 20 }], opponent: [...opponent, { name: 'Mountain', count: 20 }] } });
    for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
    return game;
  };
  const passOnce = (game) => act(game, actionOf(game, (entry) => entry.type === 'pass'));
  const drain = (game) => {
    let next = game;
    for (let index = 0; index < 20 && next.stack.length && !next.game.pendingChoice; index += 1) next = passOnce(next);
    return next;
  };
  const favorGame = (modes) => {
    let game = twoDecks([{ name: 'Return the Favor', count: 1 }], [{ name: 'Lightning Bolt', count: 1 }]);
    const favor = putInHand(game, 'Return the Favor', 'you');
    const bolt = putInHand(game, 'Lightning Bolt', 'opponent');
    game = passOnce(advanceTo(game, 'main1'));
    game.game.pools.opponent = ['{R}'];
    const cast = actionOf(game, (entry) => entry.objectId === bolt.id);
    game = passOnce(act(game, { ...cast, targets: { [cast.fields[0].opId]: 'you' } }));
    game.game.pools.you = Array(4).fill('{R}');
    const spree = legalActions(game).filter((entry) => entry.objectId === favor.id);
    assert.deepEqual(spree.map((entry) => entry.modes), [[0], [0, 1], [1]], 'one or more modes');
    const chosen = spree.find((entry) => entry.modes.join() === modes.join());
    game = act(game, { ...chosen, targets: Object.fromEntries(chosen.fields.map((field) => [field.opId, field.options[0].value])) });
    assert.equal(game.game.pools.you.length, 4 - 2 - modes.length, '{R}{R} plus {1} per mode');
    return { game: passOnce(passOnce(game)), bolt, favor };
  };
  const answerAll = (game, value) => {
    let next = game;
    for (let index = 0; index < 4 && next.game.pendingChoice; index += 1) {
      const ask = actionOf(next, (entry) => entry.type === 'answerChoice');
      next = act(next, { ...ask, value: ask.options.some((option) => option.value === value) ? value : ask.options[0].value });
    }
    return next;
  };

  // Copy mode: the copy (controlled by you) goes to a new target; the original stays on you.
  let copy = favorGame([0]);
  copy.game = drain(answerAll(copy.game, 'opponent'));
  assert.deepEqual(copy.game.life, { you: 17, opponent: 17 });
  assert.deepEqual([copy.bolt, copy.favor].map((object) => copy.game.objects.find((entry) => entry.id === object.id).zone), ['graveyard', 'graveyard'],
    '707.10a: the copy leaves no card behind');

  // Both modes: copy it and change the original's target.
  let both = favorGame([0, 1]);
  both.game = drain(answerAll(both.game, 'opponent'));
  assert.deepEqual(both.game.life, { you: 20, opponent: 14 });

  // Cursed Recording: {T}, then the next instant is copied (not cast: one time counter).
  let game = twoDecks([{ name: 'Cursed Recording', count: 1 }, { name: 'Shock', count: 1 }], []);
  const recording = putOnBattlefield(game, 'Cursed Recording', 'you');
  const shock = putInHand(game, 'Shock', 'you');
  game = advanceTo(game, 'main1');
  game.game.turnEntered = {};
  game = drain(act(game, actionOf(game, (entry) => entry.objectId === recording.id && entry.type === 'activate')));
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (entry) => entry.objectId === shock.id);
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: 'opponent' } });
  for (let index = 0; index < 12 && (game.stack.length || game.game.pendingChoice); index += 1) {
    game = game.game.pendingChoice ? answerAll(game, 'opponent') : passOnce(game);
  }
  assert.equal(game.life.opponent, 16);
  assert.deepEqual(game.objects.find((object) => object.id === recording.id).counters, { time: 1 });
  assert.equal((game.game.delayedCopies ?? []).length, 0, 'the delayed trigger fires once');
});

check('702.12b indestructible stops "destroy"; Shadowspear: opponents\' permanents lose hexproof and indestructible until end of turn', () => {
  assert.deepEqual(cardSupport(catalog.get('Shadowspear')), { playable: true, notes: [] });
  const spearGame = (spear) => {
    let game = createGame({ catalog, decks: {
      you: [{ name: 'Shadowspear', count: 1 }, { name: 'Shatter', count: 1 }, { name: 'Shock', count: 2 }, { name: 'Mountain', count: 20 }],
      opponent: [{ name: 'Darksteel Ingot', count: 1 }, { name: 'Gladecover Scout', count: 1 }, { name: 'Darksteel Myr', count: 1 }, { name: 'Mountain', count: 20 }],
    } });
    for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
    putInHand(game, 'Shatter', 'you');
    for (const shock of game.objects.filter((object) => object.name === 'Shock')) shock.zone = 'hand';
    if (spear) putOnBattlefield(game, 'Shadowspear', 'you');
    for (const name of ['Darksteel Ingot', 'Gladecover Scout', 'Darksteel Myr']) putOnBattlefield(game, name, 'opponent');
    game = advanceTo(game, 'main1');
    game.game.pools.you = Array(8).fill('{R}');
    return game;
  };
  const named = (game, name) => game.objects.find((object) => object.name === name);
  const castAt = (game, spell, target) => {
    const action = actionOf(game, (entry) => entry.type === 'cast' && entry.label.includes(spell));
    return settle(act(game, { ...action, targets: { [action.fields[0].opId]: named(game, target).id } }));
  };
  const shockTargets = (game) => actionOf(game, (entry) => entry.type === 'cast' && entry.label.includes('Shock'))
    .fields[0].options.map((option) => option.value);

  let game = castAt(spearGame(false), 'Shatter', 'Darksteel Ingot');
  assert.equal(named(game, 'Darksteel Ingot').zone, 'battlefield', '702.12b');
  assert.ok(!shockTargets(game).includes(named(game, 'Gladecover Scout').id), 'hexproof');

  game = spearGame(true);
  game = settle(act(game, actionOf(game, (entry) => entry.type === 'activate' && entry.label.includes('lose hexproof'))));
  assert.ok(shockTargets(game).includes(named(game, 'Gladecover Scout').id));
  game = castAt(game, 'Shatter', 'Darksteel Ingot');
  game = castAt(game, 'Shock', 'Darksteel Myr');
  game = castAt(game, 'Shock', 'Gladecover Scout');
  assert.deepEqual(['Darksteel Ingot', 'Darksteel Myr', 'Gladecover Scout'].map((name) => named(game, name).zone), ['graveyard', 'graveyard', 'graveyard']);

  // 514.2: the keywords come back at end of turn.
  game = spearGame(true);
  game = settle(act(game, actionOf(game, (entry) => entry.type === 'activate' && entry.label.includes('lose hexproof'))));
  for (let index = 0; index < 60 && game.game.turn === 1; index += 1) {
    const gate = legalActions(game).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
    game = act(game, gate ? emptyCombatChoice(gate) : actionOf(game, (entry) => entry.type === 'pass'));
  }
  assert.deepEqual([named(game, 'Gladecover Scout').abilities, named(game, 'Darksteel Myr').abilities], [['hexproof'], ['indestructible']]);
});

check('106.6 restricted mana: a Powerstone\'s {C} pays for artifacts and abilities, never a nonartifact spell', () => {
  assert.equal(paymentPlan(parseCost('{1}'), ['{C:artifact}'], null, { allowRestricted: false }), null);
  assert.deepEqual(paymentPlan(parseCost('{1}'), ['{C:artifact}', '{R}'], null), ['{R}'], 'restricted mana is spent first');
  assert.deepEqual(paymentPlan(parseCost('{R}'), ['{C:artifact}', '{R}'], null, { allowRestricted: false }), ['{C:artifact}'], 'kept when unused');

  let game = createGame({ catalog, decks: {
    you: [{ name: 'Visions of Phyrexia', count: 1 }, { name: 'Sol Ring', count: 1 }, { name: 'Lava Axe', count: 1 }, { name: 'Mountain', count: 20 }],
    opponent: [{ name: 'Grizzly Bears', count: 20 }],
  } });
  for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
  putOnBattlefield(game, 'Visions of Phyrexia', 'you');
  const ring = putInHand(game, 'Sol Ring', 'you');
  const axe = putInHand(game, 'Lava Axe', 'you');
  for (let index = 0; index < 120 && !(game.game.turn === 3 && game.game.step === 'main1' && !game.stack.length); index += 1) {
    const gate = legalActions(game).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
    game = act(game, gate ? emptyCombatChoice(gate) : actionOf(game, (entry) => entry.type === 'pass'));
  }
  const stone = game.objects.find((object) => object.name === 'Powerstone');
  assert.deepEqual(cardSupport(game.game.cards[stone.id]), { playable: true, notes: [] });
  game = act(game, actionOf(game, (entry) => entry.objectId === stone.id && entry.mana));
  assert.deepEqual(game.game.pools.you, ['{C:artifact}']);
  game.game.pools.you.push('{R}', '{R}', '{R}', '{R}');
  assert.ok(!legalActions(game).some((entry) => entry.objectId === axe.id), 'Lava Axe needs five unrestricted mana');
  game = act(game, actionOf(game, (entry) => entry.objectId === ring.id));
  assert.deepEqual(game.game.pools.you, ['{R}', '{R}', '{R}', '{R}'], 'Sol Ring took the Powerstone mana');
});

// ---------------------------------------------------------------- the rest of the Blyte list
// A small harness: named cards placed in hand/battlefield, main 1 of turn 1.
function batchGame({ hand = [], bf = [], oppBf = [], oppHand = [], you = [] } = {}) {
  const deck = (list) => [...list.map((name) => ({ name, count: 1 })), { name: 'Mountain', count: 20 }];
  let game = createGame({ catalog, decks: { you: deck([...you, ...hand, ...bf]), opponent: deck([...oppBf, ...oppHand]) } });
  for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
  const place = (name, player, zone) => {
    const object = game.objects.find((entry) => (entry.name === name || name.startsWith(`${entry.name} //`))
      && entry.controller === player && entry.zone === 'library');
    object.zone = zone;
  };
  for (const name of hand) place(name, 'you', 'hand');
  for (const name of bf) place(name, 'you', 'battlefield');
  for (const name of oppBf) place(name, 'opponent', 'battlefield');
  for (const name of oppHand) place(name, 'opponent', 'hand');
  game = advanceTo(game, 'main1');
  game.game.turnEntered = {};
  return game;
}
const named = (game, name) => game.objects.find((object) => object.name === name);
const passOnce = (game) => act(game, actionOf(game, (entry) => entry.type === 'pass'));
/** Pass until `done`, declaring no attackers/blockers and answering the first option. */
function passUntil(game, done, max = 200) {
  let next = game;
  for (let index = 0; index < max && !done(next); index += 1) {
    const ask = legalActions(next).find((entry) => entry.type === 'answerChoice');
    const gate = legalActions(next).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
    const assign = legalActions(next).find((entry) => entry.type === 'assignDamage');
    if (ask) next = act(next, { ...ask, value: ask.kind === 'yesNo' ? false : ask.options[0]?.value });
    else if (gate) next = act(next, emptyCombatChoice(gate));
    else if (assign) next = act(next, { ...assign, order: Object.fromEntries((assign.attackers ?? []).map((entry) => [entry.id, (entry.blockers ?? []).map((blocker) => blocker.id ?? blocker)])) });
    else next = passOnce(next);
  }
  return next;
}
const toAttack = (game, player) => passUntil(game, (next) => next.game.active === player
  && legalActions(next).some((entry) => entry.type === 'declareAttackers'));

check('"until end of turn" keyword grants end (Witch\'s Clinic lifelink, 514.2)', () => {
  let game = batchGame({ bf: ["Witch's Clinic", 'Grizzly Bears'] });
  const bears = named(game, 'Grizzly Bears');
  game.game.commanders = { [bears.id]: 'you' };
  game.game.pools.you = ['{R}', '{R}'];
  const grant = actionOf(game, (entry) => entry.type === 'activate' && /lifelink/.test(entry.label));
  game = settle(act(game, { ...grant, targets: { [grant.fields[0].opId]: bears.id } }));
  assert.ok(named(game, 'Grizzly Bears').abilities.includes('lifelink'));
  game = passUntil(game, (next) => next.game.turn === 2);
  assert.ok(!named(game, 'Grizzly Bears').abilities.includes('lifelink'));
});

check('702.16 protection from multicolored: not blocked by, and no damage from, multicolored sources (Spectrum Sentinel)', () => {
  let game = batchGame({ bf: ['Spectrum Sentinel'], oppBf: ['Boros Recruit'] });
  const sentinel = named(game, 'Spectrum Sentinel');
  const recruit = named(game, 'Boros Recruit');
  game = toAttack(game, 'you');
  game = act(game, { ...actionOf(game, (entry) => entry.type === 'declareAttackers'), attackers: [sentinel.id], attackTargets: { [sentinel.id]: 'opponent' } });
  game = passUntil(game, (next) => legalActions(next).some((entry) => entry.type === 'declareBlockers'), 20);
  assert.deepEqual(actionOf(game, (entry) => entry.type === 'declareBlockers').attackers[0].candidates, [], '702.16f');
  // The first-striking multicolored attacker's damage to the blocking Sentinel is prevented (702.16e).
  game = toAttack(batchGame({ bf: ['Spectrum Sentinel'], oppBf: ['Boros Recruit'] }), 'opponent');
  game.game.turnEntered = {};
  game = act(game, { ...actionOf(game, (entry) => entry.type === 'declareAttackers'), attackers: [recruit.id], attackTargets: { [recruit.id]: 'you' } });
  game = passUntil(game, (next) => legalActions(next).some((entry) => entry.type === 'declareBlockers'), 20);
  game = act(game, { ...actionOf(game, (entry) => entry.type === 'declareBlockers'), blocks: { [recruit.id]: [sentinel.id] } });
  game = passUntil(game, (next) => next.game.step === 'main2', 30);
  assert.deepEqual([named(game, 'Spectrum Sentinel').zone, named(game, 'Boros Recruit').zone], ['battlefield', 'graveyard']);
});

check('Brotherhood Regalia: granted ward {2} (702.21a) and Assassin type (205.1b) follow the Equipment', () => {
  let game = batchGame({ bf: ['Brotherhood Regalia', 'Grizzly Bears', 'Hill Giant'], oppHand: ['Shock'] });
  const regalia = named(game, 'Brotherhood Regalia');
  game.game.pools.you = Array(6).fill('{R}');
  const equip = (target) => {
    const action = actionOf(game, (entry) => entry.objectId === regalia.id && /Equip \{3\}/.test(entry.label));
    game = settle(act(game, { ...action, targets: { equip: named(game, target).id } }));
  };
  equip('Grizzly Bears');
  assert.ok(named(game, 'Grizzly Bears').subtypes.includes('assassin'));
  game = passOnce(game);
  game.game.pools.opponent = ['{R}'];
  const shock = actionOf(game, (entry) => entry.type === 'cast' && entry.player === 'opponent');
  game = act(game, { ...shock, targets: { [shock.fields[0].opId]: named(game, 'Grizzly Bears').id } });
  assert.ok(game.stack.some((entry) => entry.kind === 'ward'));
  game = passUntil(game, (next) => legalActions(next).some((entry) => entry.type === 'declineWard'), 10);
  game = settle(act(game, actionOf(game, (entry) => entry.type === 'declineWard')));
  assert.equal(named(game, 'Grizzly Bears').zone, 'battlefield', 'Shock countered by ward');
  game.game.pools.you = Array(3).fill('{R}');
  equip('Hill Giant');
  assert.deepEqual([named(game, 'Grizzly Bears').subtypes, named(game, 'Hill Giant').subtypes], [['bear'], ['giant', 'assassin']]);
});

check('702.56a replicate (Shattering Spree): one copy per payment, each with new targets', () => {
  let game = batchGame({ hand: ['Shattering Spree'], oppBf: ['Sol Ring', 'Mind Stone', 'Darksteel Ingot'] });
  game.game.pools.you = ['{R}', '{R}', '{R}'];
  const spree = actionOf(game, (entry) => entry.label.includes('Shattering Spree'));
  assert.deepEqual(spree.costChoices.map((choice) => [choice.key, choice.max]), [['replicate', 2]]);
  game = act(game, { ...spree, targets: { [spree.fields[0].opId]: named(game, 'Sol Ring').id }, costs: { replicate: 2 } });
  game = passOnce(passOnce(game));
  for (const target of ['Mind Stone', 'Darksteel Ingot']) {
    const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
    game = act(game, { ...ask, value: named(game, target).id });
  }
  game = settle(game);
  assert.deepEqual(['Sol Ring', 'Mind Stone', 'Darksteel Ingot'].map((name) => named(game, name).zone), ['graveyard', 'graveyard', 'battlefield']);
});

check('Spectacular Showdown: double strike counter and goad (701.15), overload (702.96)', () => {
  let game = batchGame({ hand: ['Spectacular Showdown'], oppBf: ['Hill Giant', 'Grizzly Bears'], bf: ['Llanowar Elves'] });
  const giant = named(game, 'Hill Giant');
  game.game.pools.you = ['{R}', '{R}'];
  const cast = actionOf(game, (entry) => entry.label.includes('Spectacular'));
  game = settle(act(game, { ...cast, targets: { [cast.fields[0].opId]: giant.id } }));
  game = toAttack(game, 'opponent');
  const declare = actionOf(game, (entry) => entry.type === 'declareAttackers');
  assert.match(applyAction(game, { ...declare, attackers: [] }).error, /508\.1d/);
  game = act(game, { ...declare, attackers: [giant.id], attackTargets: { [giant.id]: 'you' } });
  game = passUntil(game, (next) => next.game.step === 'main2', 30);
  assert.equal(game.life.you, 14, 'a 3/3 with double strike');
  game = passUntil(game, (next) => next.game.turn === 3);
  assert.deepEqual(game.game.goads, [], 'until your next turn');

  game = batchGame({ hand: ['Spectacular Showdown'], oppBf: ['Hill Giant'], bf: ['Llanowar Elves'] });
  game.game.pools.you = Array(7).fill('{R}');
  game = settle(act(game, actionOf(game, (entry) => entry.overload)));
  assert.deepEqual(game.objects.filter((object) => object.zone === 'battlefield' && object.types.includes('creature'))
    .map((object) => object.counters['double strike']), [1, 1]);
});

check('702.51a convoke (City on Fire): tapped creatures pay part of the cost', () => {
  let game = batchGame({ hand: ['City on Fire'], bf: ['Goblin Piker', 'Raging Goblin', 'Llanowar Elves'] });
  game.game.pools.you = ['{R}', '{R}', '{R}', '{G}', '{G}'];
  const cast = actionOf(game, (entry) => entry.label.includes('City on Fire'));
  const ids = ['Goblin Piker', 'Raging Goblin', 'Llanowar Elves'].map((name) => named(game, name).id);
  assert.ok(applyAction(game, { ...cast, costs: { convoke: [ids[0]] } }).error);
  game = settle(act(game, { ...cast, costs: { convoke: ids } }));
  assert.equal(named(game, 'City on Fire').zone, 'battlefield');
  assert.ok(ids.every((id) => game.objects.find((object) => object.id === id).status.tapped));
});

check('702.62 suspend (Greater Gargadon): time counters, sacrifices from exile, free cast with haste', () => {
  let game = batchGame({ hand: ['Greater Gargadon'], bf: ['Grizzly Bears'] });
  const gargadon = named(game, 'Greater Gargadon');
  game.game.pools.you = ['{R}'];
  game = act(game, actionOf(game, (entry) => entry.type === 'suspend'));
  assert.deepEqual([named(game, 'Greater Gargadon').zone, named(game, 'Greater Gargadon').counters.time], ['exile', 10]);
  const sacrifice = actionOf(game, (entry) => entry.objectId === gargadon.id);
  game = settle(act(game, { ...sacrifice, costs: { [sacrifice.costChoices[0].key]: [named(game, 'Grizzly Bears').id] } }));
  assert.equal(named(game, 'Greater Gargadon').counters.time, 9);
  named(game, 'Greater Gargadon').counters.time = 1;
  game = passUntil(game, (next) => next.game.freeCast != null, 300);
  game = settle(act(game, actionOf(game, (entry) => entry.type === 'cast' && entry.free)));
  assert.equal(named(game, 'Greater Gargadon').zone, 'battlefield');
  game = passUntil(game, (next) => legalActions(next).some((entry) => entry.type === 'declareAttackers'), 40);
  assert.ok(actionOf(game, (entry) => entry.type === 'declareAttackers').candidates.some((entry) => entry.id === gargadon.id), 'haste');
});

check('702.10 haste from a keyword list ("Flying, haste"): Goldnight Castigator attacks the turn it enters', () => {
  let game = batchGame({ hand: ['Goldnight Castigator'], bf: [] });
  const castigator = named(game, 'Goldnight Castigator');
  game.game.pools.you = Array(4).fill('{R}');
  game = settle(act(game, actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === castigator.id)));
  assert.equal(named(game, 'Goldnight Castigator').zone, 'battlefield');
  assert.deepEqual(named(game, 'Goldnight Castigator').abilities.filter((a) => ['flying', 'haste'].includes(a)), ['flying', 'haste']);
  game = passUntil(game, (next) => legalActions(next).some((entry) => entry.type === 'declareAttackers'), 40);
  assert.ok(actionOf(game, (entry) => entry.type === 'declareAttackers').candidates.some((entry) => entry.id === castigator.id));
});

check('302.6 summoning sickness lasts until its controller\'s next turn: no {T} ability on the opponent\'s turn', () => {
  let game = batchGame({ hand: ['Prodigal Pyromancer'] });
  const pyromancer = named(game, 'Prodigal Pyromancer');
  game.game.pools.you = Array(3).fill('{R}');
  game = settle(act(game, actionOf(game, (entry) => entry.type === 'cast' && entry.objectId === pyromancer.id)));
  assert.equal(named(game, 'Prodigal Pyromancer').zone, 'battlefield');
  const canPing = (state) => legalActions(state).some((entry) => entry.type === 'activate' && entry.objectId === pyromancer.id && entry.player === 'you');
  assert.ok(!canPing(game), 'not on the turn it arrived');
  game = passUntil(game, (next) => next.game.active === 'opponent' && next.game.priority === 'you', 60);
  assert.equal(game.game.active, 'opponent');
  assert.ok(!canPing(game), 'still not on the opponent\'s turn that follows');
  game = passUntil(game, (next) => next.game.active === 'you' && next.game.step === 'upkeep' && next.game.priority === 'you', 60);
  assert.ok(canPing(game), 'from its controller\'s next turn');
});

check('708 face down: morph (Fortune Thief) and manifest dread (Dissection Tools)', () => {
  let game = batchGame({ hand: ['Fortune Thief'] });
  const thief = named(game, 'Fortune Thief');
  game.game.pools.you = ['{R}', '{R}', '{R}'];
  game = settle(act(game, actionOf(game, (entry) => entry.faceDown)));
  let object = game.objects.find((entry) => entry.id === thief.id);
  assert.deepEqual([object.name, object.power, object.toughness, game.game.cards[thief.id].oracle_text], ['Face-down creature', 2, 2, '']);
  game.game.pools.you = ['{R}', '{R}'];
  game = act(game, actionOf(game, (entry) => entry.type === 'turnFaceUp'));
  object = game.objects.find((entry) => entry.id === thief.id);
  assert.deepEqual([object.name, object.faceDown], ['Fortune Thief', false]);

  game = batchGame({ hand: ['Dissection Tools'], you: ['Grizzly Bears', 'Lightning Bolt'] });
  for (const name of ['Lightning Bolt', 'Grizzly Bears']) {
    const card = named(game, name);
    game.objects.splice(game.objects.indexOf(card), 1);
    game.objects.unshift(card);
  }
  game.game.pools.you = Array(5).fill('{R}');
  game = settle(settle(act(game, actionOf(game, (entry) => entry.label.includes('Dissection')))));
  const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
  game = settle(act(game, { ...ask, value: [named(game, 'Grizzly Bears').id] }));
  const manifested = game.objects.find((entry) => entry.faceDown);
  assert.equal(named(game, 'Dissection Tools').attachedTo, manifested.id);
  assert.equal(named(game, 'Lightning Bolt').zone, 'graveyard');
  assert.equal(serializeGame(game).objects.find((entry) => entry.id === manifested.id).effectivePower, 4);
  manifested.damage = 9;
  game = stateBasedActions(game);
  assert.deepEqual([game.objects.find((entry) => entry.id === manifested.id).name, game.objects.find((entry) => entry.id === manifested.id).zone],
    ['Grizzly Bears', 'graveyard'], '708.9: revealed');
});

check('712 transform: Voltaic Visionary turns into Volt-Charged Berserker when a card it exiled is played', () => {
  const name = 'Voltaic Visionary // Volt-Charged Berserker';
  let game = batchGame({ hand: [name], you: ['Shock'], oppBf: ['Grizzly Bears'] });
  const visionary = named(game, 'Voltaic Visionary');
  game.game.pools.you = ['{R}', '{R}'];
  assert.deepEqual(legalActions(game).filter((entry) => entry.objectId === visionary.id).map((entry) => entry.label), ['Cast Voltaic Visionary']);
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === visionary.id)));
  const shock = named(game, 'Shock');
  game.objects.splice(game.objects.indexOf(shock), 1);
  game.objects.unshift(shock);
  game.game.turnEntered = {};
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === visionary.id && entry.type === 'activate')));
  assert.deepEqual([game.life.you, named(game, 'Shock').zone], [18, 'exile']);
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (entry) => entry.objectId === shock.id);
  game = act(game, { ...cast, targets: { [cast.fields[0].opId]: 'opponent' } });
  assert.deepEqual(game.stack.map((entry) => entry.name), ['Shock', 'Voltaic Visionary (transform)'], '603.3: above the spell');
  game = settle(game);
  const berserker = game.objects.find((entry) => entry.id === visionary.id);
  assert.deepEqual([berserker.name, berserker.power, berserker.toughness, game.game.cards[visionary.id].cmc], ['Volt-Charged Berserker', 4, 3, 2]);
  // "This creature can't block." (it is untapped by then: turn 2 is the opponent's, so untap it here).
  game = toAttack(game, 'opponent');
  game.objects.find((entry) => entry.id === visionary.id).status.tapped = false;
  const bears = named(game, 'Grizzly Bears');
  game = act(game, { ...actionOf(game, (entry) => entry.type === 'declareAttackers'), attackers: [bears.id], attackTargets: { [bears.id]: 'you' } });
  game = passUntil(game, (next) => legalActions(next).some((entry) => entry.type === 'declareBlockers'), 20);
  assert.deepEqual(actionOf(game, (entry) => entry.type === 'declareBlockers').attackers[0].candidates, []);
});

check('Way of the Pyromancer: empower Jace (Jace planeswalker token), loyalty abilities (606), attacking it (508.1b)', () => {
  let game = batchGame({ hand: ['Way of the Pyromancer'], you: ['Shock'], oppBf: ['Hill Giant'] });
  game.game.pools.you = ['{R}', '{R}'];
  game = settle(settle(act(game, actionOf(game, (entry) => entry.label.includes('Way of the Pyromancer')))));
  const jace = named(game, 'Jace');
  assert.deepEqual([jace.types, jace.counters.loyalty], [['planeswalker'], 2]);
  const loyalty = legalActions(game).filter((entry) => entry.type === 'loyalty').map((entry) => entry.label);
  assert.deepEqual(loyalty, ['Jace: [−1]: Surveil 1', 'Jace: [+1]: Add {R}']);
  game = settle(act(game, actionOf(game, (entry) => entry.type === 'loyalty' && entry.label.includes('+1'))));
  assert.deepEqual([game.game.pools.you, named(game, 'Jace').counters.loyalty], [['{R}'], 3]);
  assert.ok(!legalActions(game).some((entry) => entry.type === 'loyalty'), '606.3: once per turn');
  game = toAttack(game, 'opponent');
  const declare = actionOf(game, (entry) => entry.type === 'declareAttackers');
  assert.ok(declare.defenders.includes(jace.id));
  const giant = named(game, 'Hill Giant');
  game.game.turnEntered = {};
  game = act(game, { ...declare, attackers: [giant.id], attackTargets: { [giant.id]: jace.id } });
  game = passUntil(game, (next) => next.game.step === 'main2', 30);
  assert.equal(game.life.you, 20);
  assert.notEqual(game.objects.find((entry) => entry.id === jace.id)?.zone, 'battlefield', '704.5i: 3 damage, 3 loyalty');
});

check('608.2c: Faithless Looting draws before the discard is chosen (the question shows the drawn cards)', () => {
  let game = batchGame({ hand: ['Faithless Looting', 'Shock'], oppHand: ['Lightning Bolt'] });
  game.game.pools.you = ['{R}'];
  const cast = actionOf(game, (entry) => entry.type === 'cast' && entry.label.includes('Faithless Looting'));
  assert.deepEqual(cast.costChoices, [], 'the discard is not a cost');
  game = act(game, cast);
  game = passOnce(passOnce(game));
  const ask = actionOf(game, (entry) => entry.type === 'answerChoice');
  assert.equal(ask.prompt, 'Discard two cards');
  // 701.9a: only the discarding player's own hand (the drawn cards included).
  assert.deepEqual(ask.options.map((option) => option.label).sort(), ['Mountain', 'Mountain', 'Shock']);
  const view = serializeGame(game);
  const hand = view.objects.filter((object) => object.zone === 'hand' && object.controller === 'you');
  assert.deepEqual(hand.map((object) => object.name).sort(), ['Mountain', 'Mountain', 'Shock']);
  assert.equal(hand.filter((object) => object.previewFrom === 'library').length, 2);
  game = act(game, { ...ask, value: hand.filter((object) => object.previewFrom).map((object) => object.id) });
  assert.deepEqual(game.objects.filter((object) => object.zone === 'hand' && object.controller === 'you').map((object) => object.name), ['Shock']);
});

// ---------------------------------------------------------------- mana choices, lands entering

/** What tapping each mana ability of `name` (one action per choice) adds, and the life after. */
function tapsOf(game, name) {
  return legalActions(game).filter((entry) => entry.mana && entry.player === 'you' && named(game, name)?.id === entry.objectId)
    .map((entry) => { const next = act(game, entry); return [next.game.pools.you.join(''), next.life.you]; });
}

check('Mana: "Add {R} or {G}" and "{R}, {G}, or {W}" offer each color (dual lands paid nothing before)', () => {
  const game = batchGame({ hand: ['Lightning Bolt'], bf: ['Stomping Ground', 'Rootbound Crag', 'Jungle Shrine', 'Karplusan Forest'] });
  assert.deepEqual(tapsOf(game, 'Stomping Ground'), [['{R}', 20], ['{G}', 20]], 'shock land: its own line only (not "pay 2 life")');
  assert.deepEqual(tapsOf(game, 'Rootbound Crag'), [['{R}', 20], ['{G}', 20]]);
  assert.deepEqual(tapsOf(game, 'Jungle Shrine'), [['{R}', 20], ['{G}', 20], ['{W}', 20]]);
  // Pain land: the colored mana still deals 1 damage.
  assert.deepEqual(tapsOf(game, 'Karplusan Forest'), [['{C}', 20], ['{R}', 19], ['{G}', 19]]);
  const only = batchGame({ hand: ['Lightning Bolt'], bf: ['Stomping Ground'] });
  only.objects.filter((object) => object.name === 'Mountain').forEach((object) => { object.zone = 'library'; });
  assert.ok(sessionViewOf(only).payable.some((entry) => entry.label === 'Cast Lightning Bolt'), 'Bolt paid by the shock land alone');
});

check('Mana: "three mana of any one color" and the commander\'s color identity', () => {
  const lotus = batchGame({ bf: ['Gilded Lotus'] });
  assert.deepEqual(tapsOf(lotus, 'Gilded Lotus').map(([pool]) => pool), ['{W}{W}{W}', '{U}{U}{U}', '{B}{B}{B}', '{R}{R}{R}', '{G}{G}{G}']);
  // 903.4f: without a commander, Command Tower adds nothing.
  assert.deepEqual(tapsOf(batchGame({ bf: ['Command Tower'] }), 'Command Tower'), []);
  let game = createGame({ catalog, decks: { you: [{ name: 'Rorix Bladewing', count: 1, commander: true }, { name: 'Command Tower', count: 1 }, { name: 'Mountain', count: 98 }], opponent: [{ name: 'Forest', count: 100 }] } });
  game = advanceTo(game, 'main1');
  named(game, 'Command Tower').zone = 'battlefield';
  assert.deepEqual(tapsOf(game, 'Command Tower'), [['{R}', game.life.you]], "\"commander's color identity\": Rorix is red");
});

check('Lands entering: shock (pay 2 life or tapped), check, fast, snarl, and an unread condition', () => {
  const play = (game, name) => legalActions(game).filter((entry) => entry.type === 'playLand' && named(game, name)?.id === entry.objectId);
  // Shock: two plays.
  let game = batchGame({ hand: ['Stomping Ground'] });
  const [pay, tapped] = play(game, 'Stomping Ground');
  assert.deepEqual([pay.label, tapped.label], ['Play Stomping Ground, paying 2 life (untapped)', 'Play Stomping Ground tapped']);
  let after = act(game, pay);
  assert.deepEqual([after.life.you, named(after, 'Stomping Ground').status.tapped], [18, false]);
  after = act(game, tapped);
  assert.deepEqual([after.life.you, named(after, 'Stomping Ground').status.tapped], [20, true]);
  // Check land: "unless you control a Mountain or a Forest".
  game = batchGame({ hand: ['Rootbound Crag'] });
  assert.equal(named(act(game, play(game, 'Rootbound Crag')[0]), 'Rootbound Crag').status.tapped, true, 'no Mountain or Forest');
  game = batchGame({ hand: ['Rootbound Crag'], bf: ['Mountain'] });
  assert.equal(named(act(game, play(game, 'Rootbound Crag')[0]), 'Rootbound Crag').status.tapped, false, 'a Mountain');
  // Fast land: "unless you control two or fewer other lands".
  game = batchGame({ hand: ['Copperline Gorge'], bf: ['Mountain', 'Mountain'] });
  assert.equal(named(act(game, play(game, 'Copperline Gorge')[0]), 'Copperline Gorge').status.tapped, false, 'two other lands');
  game = batchGame({ hand: ['Copperline Gorge'], bf: ['Mountain', 'Mountain', 'Mountain'] });
  assert.equal(named(act(game, play(game, 'Copperline Gorge')[0]), 'Copperline Gorge').status.tapped, true, 'three other lands');
  // Snarl: reveal a Mountain or Forest card, else tapped.
  game = batchGame({ hand: ['Game Trail', 'Mountain'] });
  const trail = play(game, 'Game Trail');
  assert.deepEqual(trail.map((entry) => entry.label), ['Play Game Trail, revealing Mountain (untapped)', 'Play Game Trail tapped']);
  assert.equal(named(act(game, trail[0]), 'Game Trail').status.tapped, false);
  game = batchGame({ hand: ['Game Trail'] });
  game.objects.filter((object) => object.name === 'Mountain' && object.zone === 'hand').forEach((object) => { object.zone = 'library'; });
  assert.deepEqual(play(game, 'Game Trail').map((entry) => entry.label), ['Play Game Trail']);
  assert.equal(named(act(game, play(game, 'Game Trail')[0]), 'Game Trail').status.tapped, true);
  // A wording not read: tapped, and the deck check says so.
  assert.match(cardSupport(catalog.get('Rising Chicane')).notes.join(' '), /Enters tapped: condition not modelled/);
  assert.deepEqual(cardSupport(catalog.get('Stomping Ground')).notes, []);
});

// ---------------------------------------------------------------- computer player

const objectById = (game, id) => game.objects.find((object) => object.id === Number(id));

/** The AI's moves for `player` until it casts or activates something (lands first). */
function aiUntilPlay(game, player, max = 4) {
  let next = game;
  for (let index = 0; index < max; index += 1) {
    const plan = aiDecide(next, player);
    for (const action of plan) next = act(next, action);
    if (plan.some((action) => ['cast', 'activate'].includes(action.type) && !action.mana)) return { game: next, plan };
  }
  return { game: next, plan: [] };
}

check('AI: taps only the mana a spell needs and aims removal at the best creature', () => {
  const game = batchGame({ hand: ['Lightning Bolt'], bf: ['Mountain', 'Mountain'], oppBf: ['Grizzly Bears', 'Hill Giant'] });
  const { game: after, plan } = aiUntilPlay(game, 'you');
  const cast = plan.at(-1);
  assert.equal(cast.type, 'cast');
  assert.equal(plan.filter((action) => action.mana).length, 1, 'one Mountain for {R}');
  // 3 damage kills either; the Hill Giant (3/3) is worth more than the Bears.
  assert.equal(objectById(after, cast.targets[Object.keys(cast.targets)[0]])?.name, 'Hill Giant');
});

check('AI: attacks when it is safe, not into a bigger blocker', () => {
  const into = toAttack(batchGame({ bf: ['Grizzly Bears'], oppBf: ['Hill Giant'] }), 'you');
  assert.deepEqual(aiDecide(into, 'you')[0].attackers, []);
  const open = toAttack(batchGame({ bf: ['Grizzly Bears'] }), 'you');
  const declare = aiDecide(open, 'you')[0];
  assert.deepEqual([declare.type, declare.attackers.length, declare.attackTargets[declare.attackers[0]]], ['declareAttackers', 1, 'opponent']);
});

check('AI: blocks an attacker it can kill and survive', () => {
  let game = batchGame({ bf: ['Hill Giant'], oppBf: ['Grizzly Bears'] });
  game = toAttack(game, 'opponent');
  const bears = named(game, 'Grizzly Bears');
  game.game.turnEntered = {};
  game = act(game, { ...actionOf(game, (entry) => entry.type === 'declareAttackers'), attackers: [bears.id], attackTargets: { [bears.id]: 'you' } });
  game = passUntil(game, (next) => legalActions(next).some((entry) => entry.type === 'declareBlockers'), 20);
  const blocks = aiDecide(game, 'you')[0].blocks;
  assert.deepEqual(blocks[String(bears.id)], [named(game, 'Hill Giant').id]);
});

check('AI: fair play: the same decision whatever the opponent\'s hand and the library order are', () => {
  const game = batchGame({ hand: ['Lightning Bolt'], bf: ['Mountain'], oppBf: ['Grizzly Bears'], oppHand: ['Shock', 'Hill Giant'] });
  const swapped = structuredClone(game);
  // Different real hand (same size) and different library orders.
  const hand = swapped.objects.filter((object) => object.zone === 'hand' && object.controller === 'opponent');
  const library = swapped.objects.filter((object) => object.zone === 'library' && object.controller === 'opponent');
  hand.forEach((object, index) => { object.zone = 'library'; library[index].zone = 'hand'; });
  swapped.objects.reverse();
  assert.deepEqual(JSON.stringify(aiDecide(swapped, 'you')), JSON.stringify(aiDecide(game, 'you')));
});

check('auto-pass support: a play counts when the mana to cast it is still on the battlefield', () => {
  // Lightning Bolt is only listed once {R} is in the pool; an untapped Mountain makes it a play.
  const bolt = batchGame({ hand: ['Lightning Bolt'], bf: ['Mountain'] });
  assert.ok(!legalActions(bolt).some((entry) => entry.type === 'cast'));
  assert.equal(aiHasPlay(bolt, 'you'), true);
  const tapped = structuredClone(bolt);
  named(tapped, 'Mountain').status.tapped = true;
  assert.equal(aiHasPlay(tapped, 'you'), false, 'nothing to pay with');
  const giant = batchGame({ hand: ['Hill Giant'], bf: ['Mountain'] });
  assert.equal(aiHasPlay(giant, 'you'), false, '{3}{R} with one Mountain');
});

check('auto-pay: a spell payable by tapping lands is offered, and playing it taps and casts as one undo step', () => {
  const session = createSession({ catalog });
  assert.equal(sessionView(session).welcome, true, 'nothing played yet');
  session.state = batchGame({ hand: ['Lightning Bolt'], bf: ['Mountain'], oppBf: ['Hill Giant'] });
  const view = sessionView(session);
  const bolt = view.payable.find((entry) => entry.type === 'cast' && entry.label === 'Cast Lightning Bolt');
  assert.ok(bolt?.autoPay, 'offered with autoPay');
  assert.ok(!view.legalActions.some((entry) => entry.type === 'cast'), 'not legal until the mana is in the pool');
  const giant = named(session.state, 'Hill Giant');
  const field = bolt.fields[0];
  assert.equal(actInSession(session, { ...bolt, targets: { [field.opId]: giant.id } }).error, null);
  assert.equal(named(session.state, 'Mountain').status.tapped, true);
  assert.deepEqual(session.state.stack.map((item) => item.name), ['Lightning Bolt']);
  assert.equal(session.history.length, 1, 'one undo step for the taps and the cast');
  assert.equal(sessionView(session).welcome, false);
  undoSession(session);
  assert.equal(named(session.state, 'Mountain').status.tapped, false);
  // Nothing to pay with: a clear error, nothing changes.
  named(session.state, 'Mountain').status.tapped = true;
  assert.match(actInSession(session, { ...bolt, targets: { [field.opId]: giant.id } }).error, /Not enough untapped mana to pay for Lightning Bolt/);
});

check('auto-pay: a land with a painless {C} and a painful colored ability is tapped for the color the spell needs', () => {
  // Tarnished Citadel: "{T}: Add {C}." and "{T}: Add one mana of any color. This land deals 3 damage to you."
  const game = batchGame({ hand: ['Lightning Bolt'], bf: ['Tarnished Citadel'] });
  const bolt = sessionViewOf(game).payable.find((entry) => entry.label === 'Cast Lightning Bolt');
  assert.ok(bolt, 'payable');
  const taps = aiAutoPayTaps(game, 'you', { ...bolt, targets: { [bolt.fields[0].opId]: 'opponent' } });
  assert.deepEqual(taps.map((entry) => entry.manaColor), ['R']);
});

check('session view: a "you may pay {4}" that can\'t be paid even by tapping is marked cantPay (Mana Vault)', () => {
  const toUpkeepQuestion = (start) => {
    let game = start;
    for (let index = 0; index < 80 && !legalActions(game).some((entry) => entry.type === 'answerChoice' && entry.player === 'you'); index += 1) {
      const gate = legalActions(game).find((entry) => ['declareAttackers', 'declareBlockers'].includes(entry.type));
      game = gate ? act(game, emptyCombatChoice(gate)) : passOnce(game);
    }
    return game;
  };
  const question = (game) => sessionViewOf(game).legalActions.find((entry) => entry.type === 'answerChoice' && entry.kind === 'yesNo');
  // The upkeep trigger comes before main 1, so the table is set up by hand.
  const table = (mountains) => {
    const game = createGame({ catalog, decks: { you: [{ name: 'Mana Vault', count: 1 }, { name: 'Mountain', count: 24 }], opponent: [{ name: 'Mountain', count: 25 }] } });
    for (const object of game.objects) if (object.zone === 'hand') object.zone = 'library';
    game.objects.find((entry) => entry.name === 'Mana Vault' && entry.controller === 'you').zone = 'battlefield';
    game.objects.filter((entry) => entry.name === 'Mountain' && entry.controller === 'you').slice(0, mountains).forEach((entry) => { entry.zone = 'battlefield'; });
    return game;
  };
  // Mana Vault alone makes {C}{C}{C}: three, not four.
  const poor = toUpkeepQuestion(table(0));
  assert.match(question(poor)?.prompt ?? '', /pay \{4\}/);
  assert.equal(question(poor).cantPay, true);
  // With four Mountains as well it can be paid.
  const rich = toUpkeepQuestion(table(4));
  assert.equal(question(rich).cantPay, false);
});

check('logSeq counts every log message, also after the log keeps only its last 300', () => {
  let game = batchGame({});
  const start = game.game.logSeq;
  assert.ok(start >= game.game.log.length);
  game = passUntil(game, (next) => next.game.logSeq > 400 || Boolean(next.game.result), 5000);
  assert.ok(game.game.logSeq > 400, `logged ${game.game.logSeq} messages`);
  assert.equal(game.game.log.length, 300, 'the log keeps its last 300');
  assert.ok(game.game.logSeq > game.game.log.length, 'the count goes on past the cap');
});

check('deck check: a list that marks a commander says so, whatever the format checked', () => {
  const list = 'Commander\n1 Auntie Blyte, Bad Influence\n\nDeck\n10 Mountain';
  assert.equal(checkDeck(list, catalog, { format: 'constructed' }).listsCommander, true);
  assert.equal(checkDeck('10 Mountain', catalog).listsCommander, false);
});

check('AI seats: only computer seats move by themselves, and their moves are not undo points', () => {
  const session = createSession({ catalog });
  resetSession(session, 2, { decks: { you: { sample: 'red-burn' }, opponent: { sample: 'red-burn' } }, seed: 'ai-test', ai: ['opponent'] });
  assert.deepEqual(sessionView(session).ai, ['opponent']);
  assert.deepEqual(aiStepInSession(session).applied, [], 'you decide your own mulligan');
  const keep = sessionView(session).legalActions.find((entry) => entry.type === 'keepHand');
  actInSession(session, keep);
  const moves = [];
  for (let index = 0; index < 40 && sessionView(session).legalActions[0]?.player === 'opponent'; index += 1) {
    moves.push(...aiStepInSession(session).applied);
  }
  assert.ok(moves.length > 0 && moves.every((move) => move.player === 'opponent'));
  assert.equal(session.history.length, 1, 'only your keep is an undo point');
  undoSession(session);
  assert.equal(sessionView(session).legalActions[0].type, 'keepHand');
  assert.throws(() => resetSession(session, 2, { ai: ['nobody'] }), /No seat named nobody/);
});

check('AI: two computer players finish a game with legal moves only', () => {
  const session = createSession({ catalog });
  resetSession(session, 2, { decks: { you: { sample: 'red-burn' }, opponent: { sample: 'red-burn' } }, seed: 'ai-vs-ai', ai: ['you', 'opponent'] });
  for (let index = 0; index < 600 && !session.state.game.result; index += 1) {
    const step = aiStepInSession(session);
    assert.equal(step.error, null);
    assert.ok(step.applied.length > 0);
  }
  assert.ok(session.state.game.result, `finished (turn ${session.state.game.turn})`);
});

console.log(`${passed} checks passed`);
