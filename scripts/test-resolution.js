// Regression tests for the minimal resolution engine.
// Usage: node scripts/test-resolution.js
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCard } from '../src/vocabulary.js';
import { buildActivationPlans } from '../src/activation-plans.js';
import { buildResolutionPlan } from '../src/resolution.js';
import {
  announceTargets, applyPlan, bindTarget, boundTarget, candidateObjectIds,
  castPlan, createState, deterministicChoose, effectivePT, formatTrace, targetSlot,
  takeDeckOutAttempts,
} from '../src/apply-resolution.js';
import {
  canTargetPlayer, playerKeywordsFrom, playerKeywordsFromName,
  playerKeywordsInState, targetKeywordsFrom,
} from '../src/target-legality.js';
import {
  BOARD_ID_START, boardObjectFromCard, createDemoState, describeInputs, serializeState,
} from '../app/fixture.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data', 'oracle-cards.jsonl.gz');

async function loadCard(name) {
  const rl = createInterface({
    input: createReadStream(file).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line) continue;
    const card = JSON.parse(line);
    if (card.name === name && card.lang === 'en') return card;
  }
  throw new Error(`Card not found: ${name}`);
}

function planFor(card) {
  return buildResolutionPlan(analyzeCard(card.oracle_text || '', card.name));
}

const stats = (state, object) => effectivePT(state, object);

const planTypes = (plan) => [
  ...plan.immediate,
  ...plan.layers.flatMap((layer) => layer.operations ?? []),
].map((operation) => operation.type);

let passed = 0;
function check(title, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS ${title}`);
  } catch (error) {
    console.error(`FAIL ${title}: ${error.message}`);
    process.exitCode = 1;
  }
}

// Crawling Barrens: counters are data, then the type change and 0/0 base P/T.
const barrensCard = await loadCard('Crawling Barrens');
const barrens = planFor(barrensCard);
check('Crawling Barrens ends as a 2/2 Elemental creature', () => {
  const input = createState({
    objects: [{
      id: 1, name: 'Crawling Barrens', controller: 'you', zone: 'battlefield',
      types: ['land'], power: null, toughness: null,
    }],
  });
  const { state } = applyPlan(barrens, input);
  const land = state.objects[0];
  assert.equal(land.types.includes('creature'), true);
  assert.equal(land.types.includes('elemental'), true);
  assert.deepEqual(effectivePT(state, land), { power: 2, toughness: 2 });
  assert.equal(land.counters['+1/+1'], 2);
  assert.equal(input.objects[0].power, null, 'input state must not be mutated');
});

check('independent activated abilities stay in separate plans', () => {
  const { groups } = buildActivationPlans(analyzeCard(barrensCard.oracle_text || '', barrensCard.name));
  assert.deepEqual(groups.map((group) => group.key), ['{T}', '{4}']);
  assert.deepEqual(planTypes(groups[0].plan), ['ADD_MANA']);
  assert.deepEqual(planTypes(groups[1].plan), ['PUT_COUNTER', 'BECOME', 'BASE_PT']);
});

check('a parenthesized mana ability is parsed as a rule, not removed as reminder text', () => {
  const analysis = analyzeCard('({T}: Add {G}.)', 'Forest');
  assert.deepEqual(planTypes(buildResolutionPlan(analysis)), ['ADD_MANA']);
  const { groups } = buildActivationPlans(analysis);
  assert.equal(groups[0].label, '{T}: Add {G}');
});

const magda = planFor(await loadCard('Magda, Brazen Outlaw'));
check('counters stay data and effective P/T derives from them', () => {
  const input = createState({
    objects: [{
      id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2,
    }],
  });
  const chimeraPlan = buildResolutionPlan([{
    id: 1, type: 'PUT_COUNTER', actionText: 'put two +1/+1 counters on it',
    params: { counter: '+1/+1', count: 2 },
    dependsOn: null, condition: null, requiresChoice: false,
    layer: 7, sublayer: '7d', note: null, depth: 0,
  }]);
  const { state } = applyPlan(chimeraPlan, createState({
    ...input, counterTargetRefs: { 1: [1] },
  }));
  assert.equal(state.objects[0].power, 2, 'base power must stay untouched');
  assert.deepEqual(effectivePT(state, state.objects[0]), { power: 4, toughness: 4 });
  assert.deepEqual(input.objects[0].counters, {});
});

check('a static group pump derives P/T without writing base stats', () => {
  const { state, trace } = applyPlan(magda, createState({
    objects: [
      { id: 1, name: 'Magda, Brazen Outlaw', controller: 'you', zone: 'battlefield',
        types: ['creature'], subtypes: ['dwarf'], power: 2, toughness: 2 },
      { id: 2, name: 'Dwarf Token', controller: 'you', zone: 'battlefield',
        types: ['creature'], subtypes: ['dwarf'], power: 1, toughness: 1 },
      { id: 3, name: 'Opponent Dwarf', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], subtypes: ['dwarf'], power: 1, toughness: 1 },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'PASSIVE_PT').status, 'applied');
  assert.deepEqual(effectivePT(state, state.objects[0]), { power: 2, toughness: 2 });
  assert.deepEqual(effectivePT(state, state.objects[1]), { power: 2, toughness: 1 });
  assert.deepEqual(effectivePT(state, state.objects[2]), { power: 1, toughness: 1 });
  assert.equal(state.objects[1].power, 1, 'base power must stay untouched');
});

// Blizzard Brawl: choose targets, pump the controlled creature, then fight.
const brawl = planFor(await loadCard('Blizzard Brawl'));
check('Blizzard Brawl pumps the controlled creature before the fight', () => {
  const input = createState({
    objects: [
      {
        id: 1, name: 'Your Bear', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2,
      },
      {
        id: 2, name: 'Their Bear', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3,
      },
    ],
  });
  const { state, trace } = applyPlan(brawl, input);
  const [first, second] = state.objects;
  assert.equal(first.power, 3, '+1/+0 from the pump');
  assert.equal(first.toughness, 2);
  assert.equal(first.damage, 3, 'fight damage uses the pumped power');
  assert.equal(second.damage, 3);
  assert.equal(trace.find((entry) => entry.type === 'FIGHT').status, 'applied');
});

// Gogo: copy effect (1), keyword (6), then pump (7c).
const gogo = planFor(await loadCard('Gogo, Mysterious Mime'));
check('Gogo copies before gaining haste and +2/+0', () => {
  const input = createState({
    objects: [
      {
        id: 1, name: 'Gogo, Mysterious Mime', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3,
      },
      {
        id: 2, name: 'Grizzly Bears', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 4, toughness: 4,
      },
    ],
  });
  const { state, trace } = applyPlan(gogo, input);
  const copy = state.objects[0];
  assert.equal(copy.name, 'Gogo, Mysterious Mime', 'the "except its name is" clause is kept');
  assert.equal(copy.power, 6);
  assert.equal(copy.toughness, 4);
  assert.equal(copy.abilities.includes('haste'), true);
  assert.equal(trace.filter((entry) => entry.status === 'unsupported').length, 0);
});

// A CHOICE_MADE gate must block the dependent operation.
check('choice-gated operations are skipped when no choice is made', () => {
  const plan = {
    card: 'gate test',
    layers: [],
    immediate: [
      {
        id: 1, type: 'CHOOSE_TARGET', source: 'primary', layer: null, sublayer: null,
        actionText: 'Choose target creature', params: {}, condition: null,
      },
      {
        id: 2, type: 'DRAW', source: 'primary', layer: null, sublayer: null,
        actionText: 'draw a card', params: { count: 1 },
        dependsOn: { id: 1, condition: 'CHOICE_MADE' }, condition: 'CHOICE_MADE',
      },
    ],
  };
  const { state, trace } = applyPlan(
    plan,
    createState({ objects: [] }),
    { choose: () => null },
  );
  assert.equal(trace[0].status, 'applied');
  assert.equal(trace[0].choiceMade, false);
  assert.equal(trace[1].status, 'skipped');
  assert.equal(state.choices[2], undefined);
});

const knave = planFor(await loadCard('Ruthless Knave'));
check('Ruthless Knave creates two Treasure tokens without P/T in the text', () => {
  const { state } = applyPlan(knave, createState({ objects: [] }));
  const tokens = state.objects.filter((object) => /Treasure/i.test(object.name));
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0].types.includes('treasure'), true);
  assert.equal(tokens[0].types.includes('artifact'), true);
});

const raider = planFor(await loadCard('Keldon Raider'));
check('Keldon Raider discards one card from hand', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Fixture Alpha', controller: 'you', zone: 'hand', types: ['instant'] },
      { id: 2, name: 'Fixture Bravo', controller: 'you', zone: 'hand', types: ['instant'] },
    ],
  });
  const { state } = applyPlan(raider, input);
  assert.equal(state.objects.filter((object) => object.zone === 'graveyard').length, 1);
});

const quest = planFor(await loadCard('Safewright Quest'));
check('Safewright Quest searches one card and shuffles', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Forest', controller: 'you', zone: 'library', types: ['land'] },
      { id: 2, name: 'Mountain', controller: 'you', zone: 'library', types: ['land'] },
    ],
  });
  const { state } = applyPlan(quest, input);
  assert.equal(state.objects.filter((object) => object.zone === 'hand').length, 1);
  assert.equal(state.flags.shuffled, true);
});

const yew = planFor(await loadCard('Yew Spirit'));
check('Yew Spirit resolves X from its own power', () => {
  const input = createState({
    objects: [{ id: 1, name: 'Yew Spirit', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  });
  const { state, trace } = applyPlan(yew, input);
  assert.equal(state.objects[0].power, 4);
  assert.equal(state.objects[0].toughness, 4);
  assert.equal(trace[0].status, 'applied');
});

const snow = planFor(await loadCard('Snow Villiers'));
check('Snow Villiers resolves a COUNT marker at 7a', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Snow Villiers', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
      { id: 2, name: 'Other', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 1, toughness: 1 },
    ],
  });
  const { state } = applyPlan(snow, input);
  assert.equal(state.objects[0].power, 2);
});

const ionize = planFor(await loadCard('Ionize'));
check('Ionize counters a spell then damages its controller', () => {
  const input = createState({
    objects: [{ id: 1, name: 'Enemy Spell', controller: 'opponent', zone: 'stack',
      types: ['instant'] }],
  });
  const { state, trace } = applyPlan(ionize, input);
  assert.equal(state.objects[0].zone, 'exile');
  assert.equal(state.life.opponent, 38);
  assert.equal(trace.every((entry) => entry.status === 'applied'), true);
});

const ogre = planFor(await loadCard('Ogre Battlecaster'));
check('mana-value X stays unsupported instead of being guessed', () => {
  const input = createState({
    objects: [{ id: 1, name: 'Ogre Battlecaster', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  });
  const { state, trace } = applyPlan(ogre, input);
  assert.equal(trace[0].status, 'unsupported');
  assert.equal(state.objects[0].power, 2);
});

const rain = planFor(await loadCard('Rain of Embers'));
check('Rain of Embers damages every creature and both players', () => {
  const { state } = applyPlan(rain, createState({
    objects: [
      { id: 1, name: 'Fixture Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Fixture Bravo', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
    ],
  }));
  assert.deepEqual(state.life, { you: 39, opponent: 39 });
  assert.equal(state.objects[0].damage, 1);
  assert.equal(state.objects[1].damage, 1);
});

const huatli = planFor(await loadCard('Huatli, Dinosaur Knight'));
check('Huatli damages the chosen opponent creature, not its source', () => {
  const { state } = applyPlan(huatli, createState({
    objects: [
      { id: 1, name: 'Fixture Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], subtypes: ['dinosaur'], power: 2, toughness: 2 },
      { id: 2, name: 'Fixture Bravo', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  }));
  assert.equal(state.objects[0].damage, 0);
  assert.equal(state.objects[1].damage, 8);
  assert.equal(state.life.you, 40);
  assert.equal(state.life.opponent, 40);
});

const fling = planFor(await loadCard('Fling'));
check('Fling uses the sacrificed creature power on a battlefield target', () => {
  const { state } = applyPlan(fling, createState({
    objects: [
      { id: 1, name: 'Fixture Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Fixture Bravo', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  }));
  assert.equal(state.objects[0].zone, 'graveyard');
  assert.equal(state.objects[1].damage, 2);
});

const raid = planFor(await loadCard('Massive Raid'));
check('Massive Raid counts creatures you control', () => {
  const { state } = applyPlan(raid, createState({
    objects: [
      { id: 1, name: 'Fixture Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Fixture Bravo', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 3, name: 'Fixture Charlie', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
    ],
  }));
  assert.equal(state.objects[0].damage, 2);
});

const embermaw = planFor(await loadCard('Embermaw Hellion'));
check('Embermaw Hellion defers the guarded damage replacement', () => {
  assert.deepEqual(embermaw.replacements.map((operation) => operation.type), ['DAMAGE']);
  assert.equal(embermaw.immediate.some((operation) => operation.type === 'DAMAGE'), false);
});

const favored = planFor(await loadCard('Favored Hoplite'));
check('Favored Hoplite keeps its counter in layer 7d', () => {
  assert.equal(favored.replacements.length, 0);
  const counter = favored.layers.flatMap((layer) => layer.operations)
    .find((operation) => operation.type === 'PUT_COUNTER');
  assert.ok(counter, 'the counter must stay in a layer');
  assert.equal(counter.layer, 7);
  assert.equal(counter.sublayer, '7d');
});

const fireplace = planFor(await loadCard('The Girl in the Fireplace'));
check('quoted prevention text does not defer token creation', () => {
  assert.equal(fireplace.replacements.length, 0);
  assert.equal(fireplace.immediate.filter((operation) => operation.type === 'CREATE_TOKEN').length, 2);
});

const serra = planFor(await loadCard('Serra the Benevolent'));
check('an emblem with replacement text is not itself a replacement', () => {
  assert.equal(serra.replacements.length, 0);
  assert.equal(serra.immediate.some((operation) => operation.type === 'GET_COUNTER'), true);
});

const barrage = planFor(await loadCard('Goblin Barrage'));
check('Goblin Barrage sacrifice only affects artifacts and Goblins', () => {
  const chooseOpponent = (request) => request.kind === 'player'
    ? 'opponent' : deterministicChoose(request);
  const { state } = applyPlan(barrage, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Goblin Token', controller: 'you', zone: 'battlefield',
        types: ['creature'], subtypes: ['goblin'], power: 1, toughness: 1 },
      { id: 3, name: 'Bravo', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  }), { choose: chooseOpponent });
  assert.equal(state.objects[1].zone, 'graveyard');
  assert.equal(state.objects[1].damage, 0);
  assert.equal(state.objects[0].damage, 4);
  assert.equal(state.objects[2].damage, 0);
  assert.equal(state.life.opponent, 36);
});

const barrageState = () => createState({
  objects: [
    { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 },
    { id: 2, name: 'Goblin Token', controller: 'you', zone: 'battlefield',
      types: ['creature'], subtypes: ['goblin'], power: 1, toughness: 1 },
    { id: 3, name: 'Bravo', controller: 'opponent', zone: 'battlefield',
      types: ['creature'], power: 3, toughness: 3 },
  ],
});

check('castPlan pays kicker before resolving and enables the guarded damage', () => {
  const choose = (request) => {
    if (request.kind === 'yesNo') return true;
    if (request.kind === 'player') return 'opponent';
    return deterministicChoose(request);
  };
  const { state, trace } = castPlan(barrage, barrageState(), { choose });
  const castEntry = trace.find((entry) => entry.phase === 'cast');
  assert.equal(castEntry.status, 'applied');
  assert.equal(state.flags.kicked, true);
  assert.equal(state.objects[1].zone, 'graveyard');
  assert.equal(state.objects[0].damage, 4);
  assert.equal(state.life.opponent, 36);
});

check('castPlan skips the guarded damage when kicker is declined', () => {
  const choose = (request) => {
    if (request.kind === 'yesNo') return false;
    if (request.kind === 'player') return 'opponent';
    return deterministicChoose(request);
  };
  const { state, trace } = castPlan(barrage, barrageState(), {
    choose, castId: 'cast-declined',
  });
  const extra = trace.find((entry) => entry.type === 'DAMAGE'
    && /target player or planeswalker/.test(entry.actionText));
  assert.equal(state.flags.kicked, false);
  assert.equal(state.objects[1].zone, 'battlefield');
  assert.equal(state.objects[0].damage, 4);
  assert.equal(state.life.opponent, 40);
  assert.equal(extra.status, 'skipped');
  assert.equal(extra.reason, 'state guard');
});

check('single-letter names do not match words inside descriptions', () => {
  const { state } = applyPlan(barrage, createState({
    objects: [
      { id: 1, name: 'A', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'B', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 3, name: 'C', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 4, name: 'D', controller: 'you', zone: 'hand', types: ['instant'] },
    ],
  }));
  assert.deepEqual(state.objects.map((object) => object.zone),
    ['battlefield', 'battlefield', 'battlefield', 'hand']);
});

check('Yew Spirit with four objects ignores hand and library names', () => {
  const { state, trace } = applyPlan(yew, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
      { id: 3, name: 'Charlie', controller: 'you', zone: 'library',
        types: ['creature'], power: 1, toughness: 1 },
      { id: 4, name: 'Delta', controller: 'you', zone: 'hand', types: ['instant'] },
    ],
  }));
  assert.equal(trace[0].status, 'applied');
  assert.equal(state.objects[0].power, 4);
  assert.equal(state.objects[1].power, 3);
  assert.equal(state.objects[2].power, 1);
  assert.equal(state.objects[3].power, null);
});

const maul = planFor(await loadCard('Maul of the Skyclaves'));
check('Maul of the Skyclaves attaches to the chosen creature', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Maul of the Skyclaves', controller: 'you', zone: 'battlefield',
        types: ['artifact'], subtypes: ['equipment'] },
      { id: 2, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 3, name: 'Bravo', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  });
  const { state, trace } = applyPlan(maul, input);
  assert.equal(trace.find((entry) => entry.type === 'ATTACH').status, 'applied');
  assert.equal(state.objects[0].attachedTo, 2);
  assert.deepEqual(state.attachments[2], [1]);
  assert.equal(input.objects[0].attachedTo, null, 'input state must not be mutated');
});

const attachOperation = maul.immediate.find((operation) => operation.type === 'ATTACH');
check('announceTargets stores a cast-scoped target before resolution', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Maul of the Skyclaves', controller: 'you', zone: 'battlefield',
        types: ['artifact'], subtypes: ['equipment'] },
      { id: 2, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 3, name: 'Bravo', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  });
  const pickSecond = (request) => request.kind === 'objects'
    ? [request.candidates[1]] : deterministicChoose(request);
  const announced = announceTargets(maul, input, { choose: pickSecond, castId: 'cast-1' });
  const slot = targetSlot(attachOperation.id, 'destination', 'cast-1');
  assert.deepEqual(boundTarget(announced, attachOperation.id, 'destination', 'cast-1'), [3]);
  assert.deepEqual(announced.stack[0].targets[slot], [3]);

  const noDestinationChooser = (request) => {
    if (request.prompt === 'target creature you control') {
      throw new Error('ATTACH destination was chosen again at resolution');
    }
    return deterministicChoose(request);
  };
  const { state, trace } = applyPlan(maul, announced, {
    choose: noDestinationChooser, castId: 'cast-1',
  });
  assert.equal(trace.find((entry) => entry.type === 'ATTACH').status, 'applied');
  assert.equal(state.objects[0].attachedTo, 3);
  assert.deepEqual(state.attachments[3], [1]);
});

check('an illegal announced target is not silently replaced', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Maul of the Skyclaves', controller: 'you', zone: 'battlefield',
        types: ['artifact'], subtypes: ['equipment'] },
      { id: 2, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 3, name: 'Bravo', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  });
  const announced = announceTargets(maul, input, { castId: 'cast-2' });
  const slot = targetSlot(attachOperation.id, 'destination', 'cast-2');
  assert.deepEqual(announced.targets[slot], [2]);
  const afterRemoval = structuredClone(announced);
  afterRemoval.objects[1].zone = 'graveyard';

  const { state, trace } = applyPlan(maul, afterRemoval, {
    choose: (request) => {
      if (request.prompt === 'target creature you control') {
        throw new Error('chooser ran after the target became illegal');
      }
      return deterministicChoose(request);
    },
    castId: 'cast-2',
  });
  const attachEntry = trace.find((entry) => entry.type === 'ATTACH');
  assert.equal(attachEntry.status, 'applied');
  assert.equal(attachEntry.choiceMade, false);
  assert.equal(state.objects[0].attachedTo, null);
});

const katana = planFor(await loadCard('Ancestral Katana'));
check('Ancestral Katana attaches to the attacking creature', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Ancestral Katana', controller: 'you', zone: 'battlefield',
        types: ['artifact'], subtypes: ['equipment'] },
      { id: 2, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], subtypes: ['samurai'], power: 2, toughness: 2 },
    ],
  });
  input.lastActor = 2;
  const { state } = applyPlan(katana, input);
  assert.equal(state.objects[0].attachedTo, 2);
});

const uniform = planFor(await loadCard('Stolen Uniform'));
check('Stolen Uniform attaches and then unattaches the Equipment', () => {
  const { state, trace } = applyPlan(uniform, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Enemy Equipment', controller: 'opponent', zone: 'battlefield',
        types: ['artifact'], subtypes: ['equipment'] },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'ATTACH').status, 'applied');
  assert.equal(state.objects[1].attachedTo, null);
  assert.deepEqual(state.attachments[1], []);
});

const skanos = planFor(await loadCard('Skanos, Green Dragon Vassal'));
check('Skanos resolves X from a named creature power', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Skanos, Green Dragon Vassal', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  });
  const { state, trace } = applyPlan(skanos, input);
  assert.equal(trace.find((entry) => entry.type === 'PUMP').status, 'applied');
  assert.equal(state.objects[0].power, 5);
  assert.equal(state.objects[1].power, 3);
});

check('a named X uses the acted-on object when names are duplicated', () => {
  const chooseThird = (request) => request.kind === 'objects'
    ? [request.candidates[2] ?? request.candidates[0]] : deterministicChoose(request);
  const { state, trace } = applyPlan(skanos, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Skanos, Green Dragon Vassal', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
      { id: 3, name: 'Skanos, Green Dragon Vassal', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 5, toughness: 5 },
    ],
  }), { choose: chooseThird });
  assert.equal(trace.find((entry) => entry.type === 'PUMP').status, 'applied');
  assert.equal(state.objects[2].power, 10);
  assert.equal(state.objects[1].power, 3);
});

check('an ambiguous named X stays unsupported instead of picking a first match', () => {
  const chooseFirst = (request) => request.kind === 'objects'
    ? [request.candidates[0]] : deterministicChoose(request);
  const { state, trace } = applyPlan(skanos, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Skanos, Green Dragon Vassal', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
      { id: 3, name: 'Skanos, Green Dragon Vassal', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 5, toughness: 5 },
    ],
  }), { choose: chooseFirst });
  assert.equal(trace.find((entry) => entry.type === 'PUMP').status, 'unsupported');
  assert.equal(state.objects[0].power, 2);
  assert.equal(state.objects[1].power, 3);
  assert.equal(state.objects[2].power, 5);
});

const tyvar = planFor(await loadCard('Tyvar, the Pummeler'));
check('Tyvar resolves X from the greatest power it can see', () => {
  const { state } = applyPlan(tyvar, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Charlie', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 4, toughness: 4 },
      { id: 3, name: 'Bravo', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  }));
  assert.equal(state.objects[0].power, 6);
  assert.equal(state.objects[1].power, 4);
  assert.equal(state.objects[2].power, 3);
});

const lifechanter = planFor(await loadCard('Loxodon Lifechanter'));
check('Loxodon Lifechanter resolves X from the life total', () => {
  const { state } = applyPlan(lifechanter, createState({
    life: { you: 25, opponent: 40 },
    objects: [{ id: 1, name: 'Loxodon Lifechanter', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(state.objects[0].power, 27);
  assert.equal(state.objects[0].toughness, 27);
});

const pulse = planFor(await loadCard('Essence Pulse'));
check('Essence Pulse resolves a life-gained marker', () => {
  const input = createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  });
  input.lifeGained = 2;
  const { state } = applyPlan(pulse, input);
  assert.equal(state.objects[0].power, 0);
  assert.equal(state.objects[1].power, 1);
});

const lorebearers = planFor(await loadCard('Viridian Lorebearers'));
check('Viridian Lorebearers counts opposing artifacts for X', () => {
  const { state } = applyPlan(lorebearers, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Enemy Artifact', controller: 'opponent', zone: 'battlefield',
        types: ['artifact'] },
    ],
  }));
  assert.equal(state.objects[0].power, 3);
});

const divine = planFor(await loadCard('Divine Intervention'));
check('named counters on entry are tracked without changing power and toughness', () => {
  const enters = {
    ...divine,
    immediate: divine.immediate.filter((operation) => operation.type === 'ENTERS_WITH_COUNTERS'),
  };
  const { state, trace } = applyPlan(enters, createState({
    objects: [
      { id: 1, name: 'Divine Intervention', controller: 'you', zone: 'battlefield',
        types: ['enchantment'] },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'ENTERS_WITH_COUNTERS').status, 'applied');
  assert.equal(state.objects[0].counters.intervention, 2);
  assert.equal(state.objects[0].power, null);
  assert.equal(state.objects[0].toughness, null);
});

const relic = planFor(await loadCard('Coalition Relic'));
check('named counters can be put and removed with all', () => {
  const put = {
    ...relic,
    immediate: relic.immediate.filter((operation) => operation.type === 'PUT_COUNTER'),
  };
  const added = applyPlan(put, createState({
    objects: [
      { id: 1, name: 'Coalition Relic', controller: 'you', zone: 'battlefield',
        types: ['artifact'] },
    ],
  }));
  assert.equal(added.trace.find((entry) => entry.type === 'PUT_COUNTER').status, 'applied');
  assert.equal(added.state.objects[0].counters.charge, 1);

  const remove = {
    ...relic,
    immediate: relic.immediate.filter((operation) => operation.type === 'REMOVE_COUNTER'),
  };
  const result = applyPlan(remove, createState({
    objects: [
      { id: 1, name: 'Coalition Relic', controller: 'you', zone: 'battlefield',
        types: ['artifact'], counters: { charge: 3 } },
    ],
  }));
  assert.equal(result.trace.find((entry) => entry.type === 'REMOVE_COUNTER').status, 'applied');
  assert.equal(result.state.objects[0].counters.charge, 0);
});

const removeExtraPT = {
  card: 'Synthetic counter removal',
  summary: {
    totalEffects: 1, layerOperations: 0, immediateActions: 1, definitions: 0,
    staticText: 0, replacements: 0, excluded: 0, crossLayerDependencies: 0,
  },
  layers: [],
  immediate: [{
    id: 1, type: 'REMOVE_COUNTER', actionText: 'remove two +1/+1 counters from it',
    raw: 'Remove two +1/+1 counters from it', params: { counter: '+1/+1', count: 2 },
    source: 'primary', dependsOn: null, condition: null, requiresChoice: false,
    layer: null, sublayer: null, note: null, depth: 0,
  }],
  definitions: [], staticText: [], replacements: [], excluded: [], crossLayerDependencies: [],
};
check('removing more counters than present does not go negative', () => {
  const { state } = applyPlan(removeExtraPT, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3, counters: { '+1/+1': 1 } },
    ],
  }));
  assert.equal(state.objects[0].counters['+1/+1'], 0);
  assert.deepEqual(stats(state, state.objects[0]), { power: 3, toughness: 3 });
});

const chimera = planFor(await loadCard('Tin-Wing Chimera'));
const chimeraId = firstOfType(chimera, 'PUT_COUNTER');
const counterTarget = () => [{
  id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
  types: ['creature'], power: 2, toughness: 2,
}];

check('a nonstandard P/T counter changes power and toughness', () => {
  const { state, trace } = applyPlan(chimera, createState({
    counterTargetRefs: { [chimeraId]: [1] }, objects: counterTarget(),
  }));
  assert.equal(trace.find((entry) => entry.id === chimeraId).status, 'applied');
  assert.equal(state.objects[0].counters['+2/+2'], 1);
  assert.deepEqual(stats(state, state.objects[0]), { power: 4, toughness: 4 });
});

check('a nonstandard P/T counter stays in sublayer 7d', () => {
  const operation = [...chimera.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.id === chimeraId);
  assert.equal(operation.layer, 7);
  assert.equal(operation.sublayer, '7d');
});

check('an unknown counter target stays unsupported', () => {
  const { trace } = applyPlan(chimera, createState({
    counterTargetRefs: { [chimeraId]: [99] }, objects: counterTarget(),
  }));
  assert.equal(trace.find((entry) => entry.id === chimeraId).status, 'unsupported');
});

const shackle = planFor(await loadCard('Spirit Shackle'));
const shackleId = firstOfType(shackle, 'PUT_COUNTER');
check('a negative toughness counter leaves power untouched', () => {
  const { state, trace } = applyPlan(shackle, createState({
    counterTargetRefs: { [shackleId]: [1] }, objects: counterTarget(),
  }));
  assert.equal(trace.find((entry) => entry.id === shackleId).status, 'applied');
  assert.equal(state.objects[0].counters['-0/-2'], 1);
  assert.deepEqual(stats(state, state.objects[0]), { power: 2, toughness: 0 });
});

const steed = planFor(await loadCard('Clockwork Steed'));
const steedId = firstOfType(steed, 'PUT_COUNTER');
const steedPut = {
  ...steed,
  immediate: steed.immediate.filter((operation) => operation.id === steedId),
  layers: steed.layers.map((layer) => ({
    ...layer,
    operations: (layer.operations ?? []).filter((operation) => operation.id === steedId),
  })),
};
check('an unresolved up-to-X counter count stays unsupported', () => {
  const { trace } = applyPlan(steedPut, createState({
    counterTargetRefs: { [steedId]: [1] }, objects: counterTarget(),
  }));
  assert.equal(trace.find((entry) => entry.id === steedId).status, 'unsupported');
});

check('an explicit amount resolves an up-to-X counter count', () => {
  const { state, trace } = applyPlan(steedPut, createState({
    counterTargetRefs: { [steedId]: [1] }, amounts: { [steedId]: 3 },
    objects: counterTarget(),
  }));
  assert.equal(trace.find((entry) => entry.id === steedId).status, 'applied');
  assert.equal(state.objects[0].counters['+1/+0'], 3);
  assert.deepEqual(stats(state, state.objects[0]), { power: 5, toughness: 2 });
});

const sayer = planFor(await loadCard("The Sayer of Don't"));
const sayerId = firstOfType(sayer, 'PUT_COUNTER');
check('a named counter with an apostrophe is tracked', () => {
  const { state, trace } = applyPlan(sayer, createState({
    counterTargetRefs: { [sayerId]: [1] }, objects: counterTarget(),
  }));
  assert.equal(trace.find((entry) => entry.id === sayerId).status, 'applied');
  assert.equal(state.objects[0].counters["don't"], 1);
  assert.equal(state.objects[0].power, 2);
});

const abzanCharm = planFor(await loadCard('Abzan Charm'));
const charmId = firstOfType(abzanCharm, 'DISTRIBUTE_COUNTERS');
const distributionObjects = () => [
  { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
    types: ['creature'], power: 2, toughness: 2 },
  { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
    types: ['creature'], power: 3, toughness: 3 },
];
check('an explicit split distributes counters and updates power and toughness', () => {
  const { state, trace } = applyPlan(abzanCharm, createState({
    counterDistribution: { [charmId]: { 1: 1, 2: 1 } }, objects: distributionObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === charmId).status, 'applied');
  assert.equal(state.objects[0].counters['+1/+1'], 1);
  assert.equal(stats(state, state.objects[0]).power, 3);
  assert.equal(state.objects[1].counters['+1/+1'], 1);
  assert.equal(stats(state, state.objects[1]).toughness, 4);
});

check('a split that does not match the stated count stays unsupported', () => {
  const { state, trace } = applyPlan(abzanCharm, createState({
    counterDistribution: { [charmId]: { 1: 3 } }, objects: distributionObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === charmId).status, 'unsupported');
  assert.equal(state.objects[0].counters['+1/+1'], undefined);
});

check('a distribution without an allocation stays unsupported', () => {
  const { trace } = applyPlan(abzanCharm, createState({ objects: distributionObjects() }));
  assert.equal(trace.find((entry) => entry.id === charmId).status, 'unsupported');
});

const spoilsOfWar = planFor(await loadCard('Spoils of War'));
const spoilsId = firstOfType(spoilsOfWar, 'DISTRIBUTE_COUNTERS');
check('an X distribution uses an explicit amount, never the fixture', () => {
  const without = applyPlan(spoilsOfWar, createState({
    counterDistribution: { [spoilsId]: { 1: 2 } }, objects: distributionObjects(),
  }));
  assert.equal(without.trace.find((entry) => entry.id === spoilsId).status, 'unsupported');
  const withAmount = applyPlan(spoilsOfWar, createState({
    counterDistribution: { [spoilsId]: { 1: 2 } }, amounts: { [spoilsId]: 2 },
    objects: distributionObjects(),
  }));
  assert.equal(withAmount.trace.find((entry) => entry.id === spoilsId).status, 'applied');
  assert.equal(withAmount.state.objects[0].counters['+1/+1'], 2);
  assert.equal(stats(withAmount.state, withAmount.state.objects[0]).power, 4);
});

const millennium = planFor(await loadCard('The Millennium Calendar'));
const calendarId = firstOfType(millennium, 'DOUBLE_COUNTERS');
check('doubling a named counter uses the supplied object and current count', () => {
  const objects = [{
    id: 1, name: 'The Millennium Calendar', controller: 'you', zone: 'battlefield',
    types: ['artifact'], counters: { time: 3 },
  }];
  const without = applyPlan(millennium, createState({ objects }));
  assert.equal(without.trace.find((entry) => entry.id === calendarId).status, 'unsupported');
  const { state, trace } = applyPlan(millennium, createState({
    counterTargetRefs: { [calendarId]: [1] }, objects,
  }));
  const entry = trace.find((item) => item.id === calendarId);
  assert.equal(entry.status, 'applied');
  assert.equal(state.objects[0].counters.time, 6);
  assert.deepEqual(state.flags.counterDoubles, [{
    id: calendarId, counters: { 1: { time: 6 } },
    text: 'Double the number of time counters on The Millennium Calendar',
  }]);
});

const vorel = planFor(await loadCard('Vorel of the Hull Clade'));
const vorelId = firstOfType(vorel, 'DOUBLE_COUNTERS');
check('doubling each kind doubles every counter and updates power and toughness', () => {
  const objects = [{
    id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
    types: ['creature'], power: 2, toughness: 2,
    counters: { '+1/+1': 2, time: 1 },
  }];
  const { state, trace } = applyPlan(vorel, createState({
    counterTargetRefs: { [vorelId]: [1] }, objects,
  }));
  assert.equal(trace.find((item) => item.id === vorelId).status, 'applied');
  assert.equal(state.objects[0].counters['+1/+1'], 4);
  assert.equal(state.objects[0].counters.time, 2);
  assert.deepEqual(stats(state, state.objects[0]), { power: 6, toughness: 6 });
});

const paradox = planFor(await loadCard('Paradox Zone'));
const paradoxId = firstOfType(paradox, 'DOUBLE_COUNTERS');
check('a doubled counter count opens the following then token', () => {
  const objects = [{
    id: 1, name: 'Paradox Zone', controller: 'you', zone: 'battlefield',
    types: ['enchantment'], counters: { growth: 3 },
  }];
  const { trace } = applyPlan(paradox, createState({
    counterTargetRefs: { [paradoxId]: [1] }, objects,
  }));
  assert.equal(trace.find((item) => item.id === paradoxId).status, 'applied');
  assert.equal(trace.find((item) => item.type === 'CREATE_TOKEN').status, 'applied');
});

const starPupil = planFor(await loadCard('Star Pupil'));
const pupilId = firstOfType(starPupil, 'MOVE_COUNTERS');
check('moving counters from a departed creature uses the supplied allocation', () => {
  const objects = distributionObjects();
  const without = applyPlan(starPupil, createState({ objects }));
  assert.equal(without.trace.find((entry) => entry.id === pupilId).status, 'unsupported');
  const { state, trace } = applyPlan(starPupil, createState({
    counterMoves: { [pupilId]: { from: 'its', to: 2, counters: { '+1/+1': 2 } } }, objects,
  }));
  assert.equal(trace.find((entry) => entry.id === pupilId).status, 'applied');
  assert.deepEqual(state.flags.counterMoves, [{
    id: pupilId, from: 'its', to: 2, counters: { '+1/+1': 2 },
    text: 'put its counters on target creature you control',
  }]);
  assert.equal(state.objects[1].counters['+1/+1'], 2);
  assert.equal(stats(state, state.objects[1]).power, 5);
});

const fateTransfer = planFor(await loadCard('Fate Transfer'));
const transferId = firstOfType(fateTransfer, 'MOVE_COUNTERS');
check('moving all counters checks the source and updates both creatures', () => {
  const objects = [
    { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2, counters: { '+1/+1': 2 } },
    { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 3, toughness: 3 },
  ];
  const short = applyPlan(fateTransfer, createState({
    counterMoves: { [transferId]: { from: 1, to: 2, counters: { '+1/+1': 1 } } }, objects,
  }));
  assert.equal(short.trace.find((entry) => entry.id === transferId).status, 'unsupported');
  const { state, trace } = applyPlan(fateTransfer, createState({
    counterMoves: { [transferId]: { from: 1, to: 2, counters: { '+1/+1': 2 } } }, objects,
  }));
  assert.equal(trace.find((entry) => entry.id === transferId).status, 'applied');
  assert.equal(state.objects[0].counters['+1/+1'], 0);
  assert.equal(stats(state, state.objects[0]).power, 2);
  assert.equal(state.objects[1].counters['+1/+1'], 2);
  assert.equal(stats(state, state.objects[1]).power, 5);
});

const slagwurm = planFor(await loadCard('Engulfing Slagwurm'));
check('referential life gain uses the last acted-on creature toughness', () => {
  const { state, trace } = applyPlan(slagwurm, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 5 },
      { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'DESTROY').status, 'applied');
  assert.equal(trace.find((entry) => entry.type === 'GAIN_LIFE').status, 'applied');
  assert.equal(state.objects[0].zone, 'graveyard');
  assert.equal(state.life.you, 45);
});

const southWind = planFor(await loadCard('South Wind Avatar'));
check('a trigger without a modeled object leaves referential life gain unsupported', () => {
  const { state, trace } = applyPlan(southWind, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 5 },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'GAIN_LIFE').status, 'unsupported');
  assert.equal(state.life.you, 40);
});

const quietus = planFor(await loadCard('Quietus Spike'));
check('an unresolved player reference keeps half-life loss unsupported', () => {
  const { state, trace } = applyPlan(quietus, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.type === 'LOSE_LIFE').status, 'unsupported');
  assert.equal(state.life.you, 40);
  assert.equal(state.life.opponent, 40);
});

const miseryCharm = planFor(await loadCard('Misery Charm'));
check('an announced player target is reused instead of re-chosen at resolution', () => {
  const chooseOpponent = (request) => request.kind === 'player'
    ? 'opponent' : deterministicChoose(request);
  const announced = announceTargets(miseryCharm, createState({ objects: [] }), {
    choose: chooseOpponent, castId: 'player-1',
  });
  const { state, trace } = applyPlan(miseryCharm, announced, {
    choose: (request) => {
      if (request.kind === 'player') {
        throw new Error('the announced player target was re-chosen');
      }
      return deterministicChoose(request);
    },
    castId: 'player-1',
  });
  assert.equal(trace.find((entry) => entry.type === 'LOSE_LIFE').status, 'applied');
  assert.equal(state.life.you, 40);
  assert.equal(state.life.opponent, 38);
});

const onslaught = planFor(await loadCard("Mage Hunters' Onslaught"));
check('controller life loss follows the destroyed creature controller', () => {
  const { state, trace } = applyPlan(onslaught, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'DESTROY').status, 'applied');
  assert.equal(trace.find((entry) => entry.type === 'LOSE_LIFE').status, 'applied');
  assert.equal(state.objects[0].zone, 'graveyard');
  assert.equal(state.life.you, 40);
  assert.equal(state.life.opponent, 39);
});

const patron = planFor(await loadCard('Patron of the Nezumi'));
check('an anaphoric player with no referent stays unsupported', () => {
  const { state, trace } = applyPlan(patron, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.type === 'LOSE_LIFE').status, 'unsupported');
  assert.equal(state.life.you, 40);
  assert.equal(state.life.opponent, 40);
});

const mummy = planFor(await loadCard('Tattered Mummy'));
check('each opponent loses life charges only the opponent', () => {
  const { state, trace } = applyPlan(mummy, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.type === 'LOSE_LIFE').status, 'applied');
  assert.equal(state.life.you, 40);
  assert.equal(state.life.opponent, 38);
});

const broodstar = planFor(await loadCard('Phyrexian Broodstar'));
check('characteristic-defining P/T writes both values to the named creature', () => {
  const { state, trace } = applyPlan(broodstar, createState({
    objects: [
      { id: 1, name: 'Phyrexian Broodstar', controller: 'you', zone: 'battlefield',
        types: ['creature', 'phyrexian'], power: 1, toughness: 1 },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
        types: ['creature', 'phyrexian'] },
    ],
  }));
  const property = trace.find((entry) => entry.type === 'PROPERTY' && entry.layer === 7);
  assert.equal(property.status, 'applied');
  assert.equal(state.objects[0].power, 2);
  assert.equal(state.objects[0].toughness, 2);
});

const melek = planFor(await loadCard('Melek, Reforged Researcher'));
check('characteristic-defining P/T resolves twice a counted phrase', () => {
  const { state, trace } = applyPlan(melek, createState({
    objects: [
      { id: 1, name: 'Melek', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 1, toughness: 1 },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'graveyard', types: ['instant'] },
      { id: 3, name: 'Charlie', controller: 'you', zone: 'graveyard', types: ['sorcery'] },
    ],
  }));
  const property = trace.find((entry) => entry.type === 'PROPERTY' && entry.layer === 7);
  assert.equal(property.status, 'applied');
  assert.equal(state.objects[0].power, 4);
  assert.equal(state.objects[0].toughness, 4);
});

const zealot = planFor(await loadCard('Sigardian Zealot'));
check('a where clause after a keyword is kept as the pump X definition', () => {
  const pump = [...zealot.immediate, ...zealot.layers.flatMap((layer) => layer.operations ?? [])]
    .find((operation) => operation.type === 'PUMP');
  assert.equal(pump.params.xDefinitionRaw, "this creature's power");
  assert.equal(pump.params.xDefinition, '[POWER]');
});

const gamePreserve = planFor(await loadCard('Game Preserve'));
check('each player revealing the top card records both libraries', () => {
  const { state, trace } = applyPlan(gamePreserve, createState({
    objects: [
      { id: 3, name: 'Charlie', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 6, name: 'Echo', controller: 'opponent', zone: 'library', types: ['land'] },
    ],
  }));
  const reveal = trace.find((entry) => entry.type === 'REVEAL_TOP');
  assert.equal(reveal.status, 'applied');
  assert.deepEqual(state.flags.revealed, [3, 6]);
  assert.deepEqual(state.choices[`${reveal.id}:you`], [3]);
  assert.deepEqual(state.choices[`${reveal.id}:opponent`], [6]);
});

const stingingVitriol = planFor(await loadCard('Stinging Vitriol'));
check('an unbound "that player" hand reveal stays unsupported', () => {
  const { trace } = applyPlan(stingingVitriol, createState({ objects: [] }));
  const reveal = trace.find((entry) => entry.type === 'REVEAL_HAND');
  assert.equal(reveal.status, 'unsupported');
});

const royalBooster = planFor(await loadCard('Royal Booster'));
check('becoming the monarch records the player in state', () => {
  const { state, trace } = applyPlan(royalBooster, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.type === 'BECOME_MONARCH').status, 'applied');
  assert.equal(state.flags.monarch, 'you');
});

const lostIsle = planFor(await loadCard('Lost Isle Calling'));
check('an extra turn is recorded for the player who takes it', () => {
  const { state, trace } = applyPlan(lostIsle, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.type === 'EXTRA_TURN').status, 'applied');
  assert.deepEqual(state.flags.extraTurns, ['you']);
});

const felidar = planFor(await loadCard('Felidar Sovereign'));
const felidarId = firstOfType(felidar, 'WIN_GAME');
check('a conditional game win stays unsupported without its outcome', () => {
  const { state, trace } = applyPlan(felidar, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.id === felidarId).status, 'unsupported');
  assert.equal(state.flags.gameResults, undefined);
  assert.equal(state.flags.gameConditions, undefined);
});

check('an explicit true condition records the game win', () => {
  const { state, trace } = applyPlan(felidar, createState({
    conditionResults: { [felidarId]: true }, objects: [],
  }));
  const entry = trace.find((item) => item.id === felidarId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.gameConditions, [{
    id: felidarId, condition: null,
    text: 'if you have 40 or more life, you win the game', met: true,
  }]);
  assert.deepEqual(state.flags.gameResults, [{
    player: 'you', result: 'win', conditionId: felidarId,
  }]);
});

check('an explicit false condition records no game result', () => {
  const { state, trace } = applyPlan(felidar, createState({
    conditionResults: { [felidarId]: false }, objects: [],
  }));
  assert.equal(trace.find((item) => item.id === felidarId).status, 'applied');
  assert.equal(state.flags.gameConditions[0].met, false);
  assert.equal(state.flags.gameResults, undefined);
});

const phage = planFor(await loadCard('Phage the Untouchable'));
const phageId = [...phage.immediate, ...phage.layers.flatMap((layer) => layer.operations ?? [])]
  .find((op) => op.type === 'LOSE_GAME' && /that player loses the game/i.test(op.actionText)).id;
check('a referenced player loss needs an explicit player', () => {
  const without = applyPlan(phage, createState({ objects: [] }));
  assert.equal(without.trace.find((entry) => entry.id === phageId).status, 'unsupported');
  const withRef = applyPlan(phage, createState({
    playerRefs: { [phageId]: 'opponent' }, objects: [],
  }));
  assert.equal(withRef.trace.find((entry) => entry.id === phageId).status, 'applied');
  assert.equal(withRef.state.flags.gameConditions, undefined);
  assert.deepEqual(withRef.state.flags.gameResults, [{
    player: 'opponent', result: 'loss', conditionId: null,
  }]);
});

const emissary = planFor(await loadCard('Sultai Emissary'));
const emissaryId = firstOfType(emissary, 'MANIFEST');
check('a manifest is recorded without moving or revealing a card', () => {
  const { state, trace } = applyPlan(emissary, createState({
    objects: [{ id: 1, name: 'Hidden', controller: 'you', zone: 'library', types: [] }],
  }));
  const entry = trace.find((item) => item.id === emissaryId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.manifests, [{
    id: emissaryId, text: 'manifest the top card of your library',
    what: 'the top card of your library',
  }]);
  assert.equal(state.objects[0].zone, 'library');
  assert.equal(state.objects[0].power, null);
});

const zimone = planFor(await loadCard('Zimone, Mystery Unraveler'));
const zimoneId = firstOfType(zimone, 'MANIFEST');
check('a conditional manifest needs an explicit outcome', () => {
  const without = applyPlan(zimone, createState({ objects: [] }));
  assert.equal(without.trace.find((item) => item.id === zimoneId).status, 'unsupported');
  assert.deepEqual(without.state.flags.manifests, []);
  const withOutcome = applyPlan(zimone, createState({
    conditionResults: { [zimoneId]: true }, objects: [],
  }));
  assert.equal(withOutcome.trace.find((item) => item.id === zimoneId).status, 'applied');
  assert.equal(withOutcome.state.flags.manifests[0].id, zimoneId);
});

check('a manifest outcome closes the previous-not-done gate', () => {
  const { trace } = applyPlan(zimone, createState({
    conditionResults: { [zimoneId]: true }, objects: [],
  }));
  const faceUp = trace.find((item) => item.type === 'TURN_FACE_UP');
  assert.equal(faceUp.status, 'skipped');
});

const benefaction = planFor(await loadCard('Benefaction of Rhonas'));
const restId = firstOfType(benefaction, 'PUT_REST_TO_GRAVEYARD');
const restObjects = () => [
  { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] },
  { id: 2, name: 'Bravo', controller: 'you', zone: 'library', types: ['land'] },
  { id: 3, name: 'Charlie', controller: 'you', zone: 'hand', types: ['creature'] },
];
check('"the rest" needs explicit library cards', () => {
  const without = applyPlan(benefaction, createState({ objects: restObjects() }));
  assert.equal(without.trace.find((item) => item.id === restId).status, 'unsupported');
  assert.equal(without.state.objects[1].zone, 'library');
  const withRefs = applyPlan(benefaction, createState({
    restSources: { [restId]: [2] }, objects: restObjects(),
  }));
  assert.equal(withRefs.trace.find((item) => item.id === restId).status, 'applied');
  assert.equal(withRefs.state.objects[0].zone, 'library');
  assert.equal(withRefs.state.objects[1].zone, 'graveyard');
  assert.deepEqual(withRefs.state.flags.restToGraveyard, [{
    id: restId, objectIds: [2], text: 'Put the rest into your graveyard',
  }]);
});

check('a rest reference outside the library stays unsupported', () => {
  const { state, trace } = applyPlan(benefaction, createState({
    restSources: { [restId]: [3] }, objects: restObjects(),
  }));
  assert.equal(trace.find((item) => item.id === restId).status, 'unsupported');
  assert.equal(state.objects[2].zone, 'hand');
});

const felothar = planFor(await loadCard('Felothar the Steadfast'));
const felotharId = firstOfType(felothar, 'ASSIGN_DAMAGE');
check('a damage-assignment rule is recorded without changing the creature', () => {
  const { state, trace } = applyPlan(felothar, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 5 }],
  }));
  const entry = trace.find((item) => item.id === felotharId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].power, 2);
  assert.equal(state.objects[0].damage, 0);
  assert.deepEqual(state.flags.damageAssignments, [{
    id: felotharId, who: 'Each creature you control',
    amount: 'its toughness', ratherThan: 'its power',
    text: 'Each creature you control assigns combat damage equal to its toughness rather than its power',
  }]);
});

const thornElemental = planFor(await loadCard('Thorn Elemental'));
const thornId = firstOfType(thornElemental, 'ASSIGN_AS_UNBLOCKED');
check('an unblocked assignment permission changes no combat state', () => {
  const { state, trace } = applyPlan(thornElemental, createState({
    objects: [{ id: 1, name: 'Thorn Elemental', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 7, toughness: 5 }],
  }));
  const entry = trace.find((item) => item.id === thornId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].damage, 0);
  assert.deepEqual(state.flags.unblockedAssignments, [{
    id: thornId, what: 'this creature',
    text: 'You may have this creature assign its combat damage as though it weren\'t blocked',
  }]);
});

const ruxa = planFor(await loadCard('Ruxa, Patient Professor'));
const ruxaId = firstOfType(ruxa, 'ASSIGN_AS_UNBLOCKED');
check('a per-creature unblocked permission resolves no creature choices', () => {
  const { state, trace } = applyPlan(ruxa, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], abilities: [] }],
  }));
  const entry = trace.find((item) => item.id === ruxaId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choices[ruxaId], undefined);
  assert.equal(state.flags.unblockedAssignments[0].what, 'that creature');
});

const flux = planFor(await loadCard('Unleash the Flux'));
const fluxId = firstOfType(flux, 'REPEAT_PROCESS');
check('a repeat instruction is recorded without repeating anything', () => {
  const { state, trace } = applyPlan(flux, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === fluxId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.repeatedProcesses, [{
    id: fluxId, what: 'this process', times: null, for: null,
    text: 'repeat this process',
  }]);
});

const anotherRound = planFor(await loadCard('Another Round'));
const anotherRoundId = firstOfType(anotherRound, 'REPEAT_PROCESS');
check('an X repeat stays a recorded instruction', () => {
  const { state, trace } = applyPlan(anotherRound, createState({ xPaid: 5, objects: [] }));
  assert.equal(trace.find((item) => item.id === anotherRoundId).status, 'applied');
  assert.equal(state.flags.repeatedProcesses[0].times, 'X');
});

const clerk = planFor(await loadCard('Complaints Clerk'));
const clerkId = firstOfType(clerk, 'OPEN_ATTRACTION');
check('an opened Attraction is recorded without choosing one', () => {
  const { state, trace } = applyPlan(clerk, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === clerkId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.openedAttractions, [{
    id: clerkId, count: 1, text: 'open an Attraction',
  }]);
});

const stepRightUp = planFor(await loadCard('Step Right Up'));
const stepId = firstOfType(stepRightUp, 'OPEN_ATTRACTION');
check('two Attractions record their count', () => {
  const { state, trace } = applyPlan(stepRightUp, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === stepId).status, 'applied');
  assert.deepEqual(state.flags.openedAttractions, [{
    id: stepId, count: 2, text: 'Open two Attractions',
  }]);
});

const underdark = planFor(await loadCard('Explore the Underdark'));
const underdarkId = firstOfType(underdark, 'TAKE_INITIATIVE');
check('taking the initiative is recorded without room triggers', () => {
  const { state, trace } = applyPlan(underdark, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === underdarkId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.initiativeEvents, [{
    id: underdarkId, player: 'you', text: 'You take the initiative',
  }]);
});

const gitaxian = planFor(await loadCard('Gitaxian Probe'));
const gitaxianId = firstOfType(gitaxian, 'LOOK_AT_HAND');
const handObjects = () => [
  { id: 4, name: 'Delta', controller: 'you', zone: 'hand', types: ['instant'] },
  { id: 7, name: 'Foxtrot', controller: 'opponent', zone: 'hand', types: ['creature'] },
];
check('a hand look needs explicit hidden contents', () => {
  const without = applyPlan(gitaxian, createState({ objects: handObjects() }));
  assert.equal(without.trace.find((item) => item.id === gitaxianId).status, 'unsupported');
  const withContents = applyPlan(gitaxian, createState({
    playerRefs: { [gitaxianId]: 'opponent' },
    lookAtSources: { [gitaxianId]: [4, 'hidden-a'] }, objects: handObjects(),
  }));
  const entry = withContents.trace.find((item) => item.id === gitaxianId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(withContents.state.choices[gitaxianId], [4, 'hidden-a']);
  assert.deepEqual(withContents.state.flags.lookedAt, [{
    id: gitaxianId, what: 'hand', player: 'opponent', cards: [4, 'hidden-a'],
  }]);
});

check('a hand look rejects a card outside a hand', () => {
  const { state, trace } = applyPlan(gitaxian, createState({
    playerRefs: { [gitaxianId]: 'opponent' },
    lookAtSources: { [gitaxianId]: [1] },
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] }],
  }));
  assert.equal(trace.find((item) => item.id === gitaxianId).status, 'unsupported');
  assert.equal(state.flags.lookedAt, undefined);
});

const necro = planFor(await loadCard('Necro-Impotence'));
const necroPayId = firstOfType(necro, 'PAY_LIFE');
const necroUntapId = [...necro.immediate, ...necro.layers.flatMap((layer) => layer.operations ?? [])]
  .find((op) => op.type === 'UNTAP' && op.dependsOn?.condition === 'CHOICE_MADE').id;
check('an X life payment needs both an explicit outcome and X', () => {
  const noOutcome = applyPlan(necro, createState({ xPaid: 3, objects: [] }));
  assert.equal(noOutcome.trace.find((item) => item.id === necroPayId).status, 'unsupported');
  const noX = applyPlan(necro, createState({
    costPayments: { [necroPayId]: true }, objects: [],
  }));
  assert.equal(noX.trace.find((item) => item.id === necroPayId).status, 'unsupported');
  assert.equal(noX.state.life.you, 40);
});

check('a paid life cost deducts life and opens CHOICE_MADE gates', () => {
  const { state, trace } = applyPlan(necro, createState({
    costPayments: { [necroPayId]: true }, xPaid: 3, objects: [],
  }));
  assert.equal(trace.find((item) => item.id === necroPayId).status, 'applied');
  assert.equal(state.life.you, 37);
  assert.deepEqual(state.flags.costPayments, [{
    id: necroPayId, players: ['you'], amount: 3, paid: true,
    text: 'you may pay X life',
  }]);
  assert.equal(trace.find((item) => item.id === necroUntapId).status, 'applied');
});

check('a declined life cost closes the CHOICE_MADE gate', () => {
  const { state, trace } = applyPlan(necro, createState({
    costPayments: { [necroPayId]: false }, xPaid: 3, objects: [],
  }));
  const paidEntry = trace.find((item) => item.id === necroPayId);
  assert.equal(paidEntry.status, 'applied');
  assert.equal(paidEntry.choiceMade, false);
  assert.equal(state.life.you, 40);
  assert.equal(state.flags.costPayments[0].paid, false);
  assert.equal(trace.find((item) => item.id === necroUntapId).status, 'skipped');
});

const karlach = planFor(await loadCard('Karlach, Fury of Avernus'));
const karlachId = firstOfType(karlach, 'EXTRA_COMBAT_PHASE');
check('an extra combat phase is recorded without simulating the turn', () => {
  const { state, trace } = applyPlan(karlach, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === karlachId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.extraCombatPhases, [{
    id: karlachId, count: 1,
    text: 'After this phase, there is an additional combat phase',
  }]);
});

const gameTrail = planFor(await loadCard('Game Trail'));
check('a land reveal finds the matching card in hand', () => {
  const { state, trace } = applyPlan(gameTrail, createState({
    objects: [
      { id: 1, name: 'Mountain', controller: 'you', zone: 'hand',
        types: ['land'], subtypes: ['Mountain'] },
      { id: 2, name: 'Swamp', controller: 'you', zone: 'hand',
        types: ['land'], subtypes: ['Swamp'] },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'REVEAL').status, 'applied');
  assert.deepEqual(state.flags.revealed, [1]);
});

const counterbalance = planFor(await loadCard('Counterbalance'));
check('revealing the top card peeks without moving it', () => {
  const { state, trace } = applyPlan(counterbalance, createState({
    objects: [
      { id: 1, name: 'Charlie', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 2, name: 'Echo', controller: 'you', zone: 'library', types: ['land'] },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'REVEAL').status, 'applied');
  assert.deepEqual(state.flags.revealed, [1]);
  assert.equal(state.objects[0].zone, 'library');
});

const nightshade = planFor(await loadCard('Scent of Nightshade'));
check('revealing any number of a color shows only matching cards', () => {
  const { state, trace } = applyPlan(nightshade, createState({
    objects: [
      { id: 1, name: 'Black One', controller: 'you', zone: 'hand',
        types: ['creature'], colors: ['black'] },
      { id: 2, name: 'Black Two', controller: 'you', zone: 'hand',
        types: ['creature'], colors: ['black'] },
      { id: 3, name: 'Blue One', controller: 'you', zone: 'hand',
        types: ['creature'], colors: ['blue'] },
    ],
  }));
  assert.equal(trace.find((entry) => entry.type === 'REVEAL').status, 'applied');
  assert.deepEqual(state.flags.revealed, [1, 2]);
});

const loreSeeker = planFor(await loadCard('Lore Seeker'));
const loreSeekerId = firstOfType(loreSeeker, 'REVEAL');
check('a draft reveal stays unsupported outside the modeled zones', () => {
  const { trace } = applyPlan(loreSeeker, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.type === 'REVEAL').status, 'unsupported');
});

function firstOfType(plan, type) {
  return [...plan.immediate, ...plan.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.type === type).id;
}

check('an explicit draft reveal records the supplied card without a choice', () => {
  const { state, trace } = applyPlan(loreSeeker, createState({
    revealSources: { [loreSeekerId]: ['Lore Seeker'] }, objects: [],
  }));
  const entry = trace.find((item) => item.id === loreSeekerId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.choices[loreSeekerId], ['Lore Seeker']);
  assert.deepEqual(state.flags.revealed, ['Lore Seeker']);
});

const planeswalkersFavor = planFor(await loadCard("Planeswalker's Favor"));
const favorId = firstOfType(planeswalkersFavor, 'REVEAL');
check('a random reveal is an outcome, not a player choice', () => {
  const { state, trace } = applyPlan(planeswalkersFavor, createState({
    revealSources: { [favorId]: ['Ancient Tomb'] }, objects: [],
  }));
  const entry = trace.find((item) => item.id === favorId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.revealed, ['Ancient Tomb']);
});

const fourteenDoctor = planFor(await loadCard('The Fourteenth Doctor'));
const doctorId = firstOfType(fourteenDoctor, 'REVEAL');
check('a counted reveal accepts exactly the supplied cards', () => {
  const labels = Array.from({ length: 14 }, (_, index) => `card ${index + 1}`);
  const { state, trace } = applyPlan(fourteenDoctor, createState({
    revealSources: { [doctorId]: labels }, objects: [],
  }));
  assert.equal(trace.find((item) => item.id === doctorId).status, 'applied');
  assert.deepEqual(state.choices[doctorId], labels);
});

check('a reveal source with an unknown object id stays unsupported', () => {
  const { trace } = applyPlan(fourteenDoctor, createState({
    revealSources: { [doctorId]: [99] }, objects: [],
  }));
  assert.equal(trace.find((item) => item.id === doctorId).status, 'unsupported');
});

const boosterContainer = planFor(await loadCard('A Container of Booster Packs'));
const containerId = firstOfType(boosterContainer, 'REVEAL');
check('a chosen reveal opens the gate for the following action', () => {
  const { state, trace } = applyPlan(boosterContainer, createState({
    revealSources: { [containerId]: ['pack one', 'pack two'] }, objects: [],
  }));
  assert.equal(trace.find((item) => item.id === containerId).choiceMade, true);
  const gated = trace.find((item) => item.id === containerId + 1);
  assert.equal(gated.status, 'applied');
});

const defectiveDetective = planFor(await loadCard('Defective Detective'));
const detectiveId = firstOfType(defectiveDetective, 'REVEAL');
check('an anaphoric reveal needs both a player ref and a supplied card', () => {
  const withoutRef = applyPlan(defectiveDetective, createState({
    revealSources: { [detectiveId]: ['Stolen Card'] }, objects: [],
  }));
  assert.equal(withoutRef.trace.find((item) => item.id === detectiveId).status, 'unsupported');
  const { state, trace } = applyPlan(defectiveDetective, createState({
    revealSources: { [detectiveId]: ['Stolen Card'] },
    playerRefs: { [detectiveId]: 'opponent' }, objects: [],
  }));
  const entry = trace.find((item) => item.id === detectiveId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.revealed, ['Stolen Card']);
});

const manaCrypt = planFor(await loadCard('Mana Crypt'));
check('an unprovided coin flip stays unsupported and gates its branch', () => {
  const { state, trace } = applyPlan(manaCrypt, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.type === 'FLIP_COIN').status, 'unsupported');
  assert.equal(trace.find((entry) => entry.type === 'DAMAGE').status, 'skipped');
  assert.equal(state.coinFlips[0].result, null);
});

check('a supplied tails result drives the lose branch without a player choice', () => {
  const input = createState({ objects: [] });
  const choose = (request) => (request.kind === 'coin' ? 'tails' : true);
  const { state, trace } = applyPlan(manaCrypt, input, { choose });
  const flip = trace.find((entry) => entry.type === 'FLIP_COIN');
  assert.equal(flip.status, 'applied');
  assert.equal(flip.choiceMade, false);
  assert.deepEqual(state.coinFlips, [{ id: flip.id, player: 'you', result: 'tails' }]);
  assert.equal(trace.find((entry) => entry.type === 'DAMAGE').status, 'applied');
  assert.deepEqual(input.coinFlips, []);
});

const stitchInTime = planFor(await loadCard('Stitch in Time'));
check('a supplied heads result drives the win branch', () => {
  const choose = (request) => (request.kind === 'coin' ? 'heads' : true);
  const { trace } = applyPlan(stitchInTime, createState({ objects: [] }), { choose });
  assert.equal(trace.find((entry) => entry.type === 'EXTRA_TURN').status, 'applied');
});

check('a supplied tails result blocks the win branch', () => {
  const choose = (request) => (request.kind === 'coin' ? 'tails' : true);
  const { trace } = applyPlan(stitchInTime, createState({ objects: [] }), { choose });
  assert.equal(trace.find((entry) => entry.type === 'EXTRA_TURN').status, 'skipped');
});

const rakdos = planFor(await loadCard('Rakdos, the Showstopper'));
check('a per-object flip stays unsupported instead of collapsing results', () => {
  const choose = (request) => (request.kind === 'coin' ? 'heads' : true);
  const { trace } = applyPlan(rakdos, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] }],
  }), { choose });
  assert.equal(trace.find((entry) => entry.type === 'FLIP_COIN').status, 'unsupported');
  assert.equal(trace.find((entry) => entry.type === 'DESTROY').status, 'unsupported');
});

const rakdosFlipId = rakdos.immediate.find((op) => op.type === 'FLIP_COIN').id;

check('explicit outcomes resolve a per-object flip without collapsing results', () => {
  const { state, trace } = applyPlan(rakdos, createState({
    coinFlipOutcomes: { [rakdosFlipId]: ['heads', 'tails', 'heads'] },
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] }],
  }));
  const entry = trace.find((item) => item.id === rakdosFlipId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.coinFlips, [
    { id: rakdosFlipId, player: 'you', result: 'heads' },
    { id: rakdosFlipId, player: 'you', result: 'tails' },
    { id: rakdosFlipId, player: 'you', result: 'heads' },
  ]);
});

check('an invalid explicit coin outcome stays unsupported', () => {
  const { state, trace } = applyPlan(rakdos, createState({
    coinFlipOutcomes: { [rakdosFlipId]: ['heads', 'sideways'] }, objects: [],
  }));
  assert.equal(trace.find((item) => item.id === rakdosFlipId).status, 'unsupported');
  assert.deepEqual(state.coinFlips, []);
});

check('an unknown explicit coin player stays unsupported', () => {
  const { trace } = applyPlan(rakdos, createState({
    coinFlipOutcomes: { [rakdosFlipId]: [{ player: 'nobody', result: 'heads' }] }, objects: [],
  }));
  assert.equal(trace.find((item) => item.id === rakdosFlipId).status, 'unsupported');
});

check('an explicit outcome identifies the creature for a tails branch', () => {
  const { state, trace } = applyPlan(rakdos, createState({
    coinFlipOutcomes: { [rakdosFlipId]: [{ player: 'you', result: 'tails', objectId: 1 }] },
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] }],
  }));
  assert.equal(trace.find((item) => item.id === rakdosFlipId).status, 'applied');
  assert.equal(trace.find((item) => item.type === 'DESTROY').status, 'applied');
  assert.equal(state.objects[0].zone, 'graveyard');
});

const manaCryptFlipId = manaCrypt.immediate.find((op) => op.type === 'FLIP_COIN').id;
check('explicit coin results drive the same damage branch', () => {
  const { state, trace } = applyPlan(manaCrypt, createState({
    coinFlipOutcomes: { [manaCryptFlipId]: 'tails' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.type === 'FLIP_COIN').status, 'applied');
  assert.equal(trace.find((entry) => entry.type === 'DAMAGE').status, 'applied');
  assert.equal(state.life.you, 37);
});

const zndrsplt = planFor(await loadCard('Zndrsplt, Eye of Wisdom'));
const zndrspltFlipId = zndrsplt.immediate.find((op) => op.type === 'FLIP_COIN').id;
check('explicit results are recorded as given in an until loop', () => {
  const { state, trace } = applyPlan(zndrsplt, createState({
    coinFlipOutcomes: { [zndrspltFlipId]: ['heads', 'heads', 'tails'] }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === zndrspltFlipId).status, 'applied');
  assert.deepEqual(state.coinFlips.map((entry) => entry.result), ['heads', 'heads', 'tails']);
});

const pandora = planFor(await loadCard("Pandora's Box"));
const pandoraFlipId = pandora.immediate.find((op) => op.type === 'FLIP_COIN').id;
check('explicit outcomes can name each flipping player', () => {
  const { state, trace } = applyPlan(pandora, createState({
    coinFlipOutcomes: { [pandoraFlipId]: [
      { player: 'you', result: 'heads' },
      { player: 'opponent', result: 'tails' },
    ] }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === pandoraFlipId).status, 'applied');
  assert.deepEqual(state.coinFlips.map((entry) => entry.player), ['you', 'opponent']);
});

const yunasWhistle = planFor(await loadCard("Yuna's Whistle"));
check('reveal-until stops at the first matching card', () => {
  const { state, trace } = applyPlan(yunasWhistle, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['land'] },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'library', types: ['land'] },
      { id: 3, name: 'Charlie', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 4, name: 'Delta', controller: 'you', zone: 'library', types: ['creature'] },
    ],
  }));
  const entry = trace.find((item) => item.type === 'REVEAL_UNTIL');
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.choices[entry.id], [1, 2, 3]);
  assert.deepEqual(state.flags.revealed, [1, 2, 3]);
  assert.equal(state.choiceMade.has(entry.id), false);
});

const skyserpentSeeker = planFor(await loadCard('Skyserpent Seeker'));
check('reveal-until counts several matching cards before stopping', () => {
  const { state, trace } = applyPlan(skyserpentSeeker, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['land'] },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 3, name: 'Charlie', controller: 'you', zone: 'library', types: ['land'] },
      { id: 4, name: 'Delta', controller: 'you', zone: 'library', types: ['land'] },
    ],
  }));
  const entry = trace.find((item) => item.type === 'REVEAL_UNTIL');
  assert.equal(entry.status, 'applied');
  assert.deepEqual(state.choices[entry.id], [1, 2, 3]);
});

const heiBai = planFor(await loadCard('Hei Bai, Forest Guardian'));
check('reveal-until recognizes a capitalized subtype', () => {
  const { state, trace } = applyPlan(heiBai, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'library',
        types: ['enchantment'], subtypes: ['Shrine'] },
    ],
  }));
  const entry = trace.find((item) => item.type === 'REVEAL_UNTIL');
  assert.equal(entry.status, 'applied');
  assert.deepEqual(state.choices[entry.id], [1, 2]);
});

const treasureKeeper = planFor(await loadCard('Treasure Keeper'));
const keeperRevealId = firstOfType(treasureKeeper, 'REVEAL_UNTIL');
check('reveal-until with mana value needs an explicit revealed sequence', () => {
  const objects = [{ id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] }];
  const without = applyPlan(treasureKeeper, createState({ objects }));
  assert.equal(without.trace.find((item) => item.id === keeperRevealId).status, 'unsupported');
  const { state, trace } = applyPlan(treasureKeeper, createState({
    revealUntilSources: { [keeperRevealId]: [1, 'hidden-a'] }, objects,
  }));
  const entry = trace.find((item) => item.id === keeperRevealId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choiceMade.has(keeperRevealId), false);
  assert.deepEqual(state.choices[keeperRevealId], [1, 'hidden-a']);
  assert.deepEqual(state.flags.revealed, [1, 'hidden-a']);
});

const oldStickfingers = planFor(await loadCard('Old Stickfingers'));
const stickfingersId = firstOfType(oldStickfingers, 'REVEAL_UNTIL');
check('reveal-until with an unknown X records the supplied sequence', () => {
  const without = applyPlan(oldStickfingers, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] }],
  }));
  assert.equal(without.trace.find((item) => item.id === stickfingersId).status, 'unsupported');
  const { state, trace } = applyPlan(oldStickfingers, createState({
    revealUntilSources: { [stickfingersId]: [1, 2, 3] },
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 3, name: 'Charlie', controller: 'you', zone: 'library', types: ['creature'] },
    ],
  }));
  assert.equal(trace.find((item) => item.id === stickfingersId).status, 'applied');
  assert.deepEqual(state.choices[stickfingersId], [1, 2, 3]);
});

const graybeard = planFor(await loadCard('Wandering Graybeard'));
const graybeardId = firstOfType(graybeard, 'REVEAL_CARD');
check('an optional reveal opens the "if you do" branch only when supplied', () => {
  const objects = [{ id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] }];
  const without = applyPlan(graybeard, createState({ objects }));
  assert.equal(without.trace.find((item) => item.id === graybeardId).status, 'unsupported');
  assert.equal(without.trace.find((item) => item.type === 'GAIN_LIFE').status, 'skipped');
  const { state, trace } = applyPlan(graybeard, createState({
    revealSources: { [graybeardId]: [1] }, objects,
  }));
  const entry = trace.find((item) => item.id === graybeardId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, true);
  assert.deepEqual(state.choices[graybeardId], [1]);
  assert.deepEqual(state.flags.revealed, [1]);
  assert.equal(trace.find((item) => item.type === 'GAIN_LIFE').status, 'applied');
  assert.equal(state.life.you, 44);
});

const chancellor = planFor(await loadCard('Chancellor of the Forge'));
const chancellorId = firstOfType(chancellor, 'REVEAL_OPENING_HAND');
const gatedToken = chancellor.immediate.find(
  (operation) => operation.dependsOn?.id === chancellorId,
);
const openingHandObjects = () => [{
  id: 1, name: 'Chancellor of the Forge', controller: 'you', zone: 'hand',
  types: ['creature'],
}];
check('an opening-hand reveal needs the supplied card and opens its branch', () => {
  const without = applyPlan(chancellor, createState({ objects: openingHandObjects() }));
  assert.equal(without.trace.find((item) => item.id === chancellorId).status, 'unsupported');
  assert.equal(without.trace.find((item) => item.id === gatedToken.id).status, 'skipped');
  const wrongZone = applyPlan(chancellor, createState({
    revealSources: { [chancellorId]: [2] },
    objects: [...openingHandObjects(), { id: 2, name: 'Alpha', controller: 'you',
      zone: 'library', types: ['creature'] }],
  }));
  assert.equal(wrongZone.trace.find((item) => item.id === chancellorId).status, 'unsupported');
  const { state, trace } = applyPlan(chancellor, createState({
    revealSources: { [chancellorId]: [1] }, objects: openingHandObjects(),
    tokenOverrides: { [gatedToken.id]: {
      name: 'Phyrexian Goblin', types: ['creature'], power: 1, toughness: 1, count: 1,
    } },
  }));
  const entry = trace.find((item) => item.id === chancellorId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, true);
  assert.deepEqual(state.choices[chancellorId], [1]);
  assert.deepEqual(state.flags.revealed, [1]);
  assert.equal(trace.find((item) => item.id === gatedToken.id).status, 'applied');
});

const weavers = planFor(await loadCard('Waterspout Weavers'));
const weaversId = firstOfType(weavers, 'REVEAL_CARD');
check('the reveal decision precedes layer effects gated on it', () => {
  const objects = [
    { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] },
    { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield', types: ['creature'], abilities: [] },
  ];
  const { state, trace } = applyPlan(weavers, createState({
    revealSources: { [weaversId]: [1] }, objects,
  }));
  const keyword = trace.find((item) => item.type === 'GAIN_KEYWORD');
  assert.equal(keyword.status, 'applied');
  assert.equal(keyword.phase, 'layer');
  assert.equal(state.objects[1].abilities.includes('flying'), true);
});

const maeve = planFor(await loadCard('Maeve, Insidious Singer'));
check('goad marks the chosen creature', () => {
  const { state, trace } = applyPlan(maeve, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
    ],
  }));
  const entry = trace.find((item) => item.type === 'GOAD');
  assert.equal(entry.status, 'applied');
  assert.equal(state.objects[0].status.goaded, true);
  assert.equal(state.objects[1].status.goaded, undefined);
});

const skyknight = planFor(await loadCard('Lyev Skyknight'));
const detainId = firstOfType(skyknight, 'DETAIN');
check('detain marks only the explicitly named battlefield permanent', () => {
  const objects = [
    { id: 1, name: 'Alpha', controller: 'opponent', zone: 'battlefield',
      types: ['creature'], abilities: [] },
    { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
      types: ['creature'], abilities: [] },
  ];
  const { state, trace } = applyPlan(skyknight, createState({
    statusTargetRefs: { [detainId]: [1] }, objects,
  }));
  assert.equal(trace.find((item) => item.id === detainId).status, 'applied');
  assert.equal(state.objects[0].status.detained, true);
  assert.equal(state.objects[1].status.detained, undefined);
});

const labyrinth = planFor(await loadCard('Labyrinth of Skophos'));
const removeId = firstOfType(labyrinth, 'REMOVE_FROM_COMBAT');
const combatObjects = () => [1, 2].map((id) => ({
  id, name: id === 1 ? 'Alpha' : 'Bravo', controller: 'you', zone: 'battlefield',
  types: ['creature'], power: 2, toughness: 2,
}));
check('removing a creature from combat needs an explicit battlefield target', () => {
  const without = applyPlan(labyrinth, createState({ objects: combatObjects() }));
  assert.equal(without.trace.find((item) => item.id === removeId).status, 'unsupported');
  const { state, trace } = applyPlan(labyrinth, createState({
    statusTargetRefs: { [removeId]: [1] }, objects: combatObjects(),
  }));
  const entry = trace.find((item) => item.id === removeId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, true);
  assert.equal(state.objects[0].status.removedFromCombat, true);
  assert.equal(state.objects[1].status.removedFromCombat, undefined);
});

const gollum = planFor(await loadCard('Gollum, Scheming Guide'));
const gollumRemoveId = firstOfType(gollum, 'REMOVE_FROM_COMBAT');
check('a resolved removal closes the previous-not-done draw', () => {
  const objects = [{
    id: 1, name: 'Gollum, Scheming Guide', controller: 'you', zone: 'battlefield',
    types: ['creature'], power: 3, toughness: 3,
  }];
  const { trace } = applyPlan(gollum, createState({
    statusTargetRefs: { [gollumRemoveId]: [1] }, objects,
  }));
  assert.equal(trace.find((item) => item.id === gollumRemoveId).status, 'applied');
  assert.equal(trace.find((item) => item.type === 'DRAW').status, 'skipped');
});

const seedpod = planFor(await loadCard('Seedpod Caretaker'));
const seedpodTransformId = firstOfType(seedpod, 'TRANSFORM');
check('a transform applies only the caller-supplied face', () => {
  const objects = [{
    id: 1, name: 'Incubator', controller: 'you', zone: 'battlefield',
    types: ['artifact', 'creature'], power: 0, toughness: 0,
  }];
  const without = applyPlan(seedpod, createState({ objects }));
  assert.equal(without.trace.find((item) => item.id === seedpodTransformId).status, 'unsupported');
  const { state, trace } = applyPlan(seedpod, createState({
    transformResults: { [seedpodTransformId]: {
      1: { name: 'Phyrexian Horror', types: ['artifact', 'creature'],
        subtypes: ['Horror', 'Phyrexian'], power: 3, toughness: 3 },
    } }, objects,
  }));
  const entry = trace.find((item) => item.id === seedpodTransformId);
  assert.equal(entry.status, 'applied');
  assert.equal(state.objects[0].name, 'Phyrexian Horror');
  assert.deepEqual(state.objects[0].subtypes, ['Horror', 'Phyrexian']);
  assert.equal(state.objects[0].power, 3);
  assert.equal(state.objects[0].toughness, 3);
  assert.equal(state.objects[0].status.transformed, true);
  assert.deepEqual(state.flags.transformations, [{
    id: seedpodTransformId, objects: [1],
    text: 'Transform target Incubator token you control',
  }]);
});

const moonmist = planFor(await loadCard('Moonmist'));
const moonmistId = firstOfType(moonmist, 'TRANSFORM');
check('transform all transforms only explicitly named objects', () => {
  const objects = [
    { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], subtypes: ['Human'], power: 2, toughness: 2 },
    { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
      types: ['creature'], subtypes: ['Werewolf'], power: 3, toughness: 3 },
  ];
  const { state, trace } = applyPlan(moonmist, createState({
    transformResults: { [moonmistId]: {
      1: { name: 'Alpha Werewolf', types: ['creature'], subtypes: ['Werewolf'] },
    } }, objects,
  }));
  assert.equal(trace.find((item) => item.id === moonmistId).status, 'applied');
  assert.equal(state.objects[0].status.transformed, true);
  assert.equal(state.objects[1].status.transformed, undefined);
  assert.equal(state.objects[1].name, 'Bravo');
});

const breakOpen = planFor(await loadCard('Break Open'));
const breakOpenId = firstOfType(breakOpen, 'TURN_FACE_UP');
check('a face-up instruction records wording without flipping an object', () => {
  const faceDown = [{
    id: 1, name: 'Face-down creature', controller: 'opponent', zone: 'battlefield',
    types: ['creature'], status: { faceDown: true },
  }];
  const { state, trace } = applyPlan(breakOpen, createState({ objects: faceDown }));
  const entry = trace.find((item) => item.id === breakOpenId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].status.faceDown, true);
  assert.deepEqual(state.flags.faceUpTurns, [{
    id: breakOpenId,
    what: 'target face-down creature an opponent controls',
    optional: false,
    text: 'Turn target face-down creature an opponent controls face up',
  }]);
});

const shrieker = planFor(await loadCard('Hauntwoods Shrieker'));
const shriekerId = firstOfType(shrieker, 'TURN_FACE_UP');
check('an optional face-up instruction records no choice', () => {
  const { state, trace } = applyPlan(shrieker, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === shriekerId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choices[shriekerId], undefined);
  assert.deepEqual(state.flags.faceUpTurns, [{
    id: shriekerId, what: 'it', optional: true,
    text: 'you may turn it face up',
  }]);
});

const dealBroker = planFor(await loadCard('Deal Broker'));
const brokerId = firstOfType(dealBroker, 'DRAFT_FACE_UP');
check('drafting face up records an instruction without drafting a card', () => {
  const { state, trace } = applyPlan(dealBroker, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === brokerId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.draftFaceUpInstructions, [{
    id: brokerId, face: 'up', text: 'Draft this card face up',
  }]);
});

const cogwork = planFor(await loadCard('Cogwork Librarian'));
const cogworkId = firstOfType(cogwork, 'DRAFT_FACE_UP');
check('a face-up draft instruction never marks a drafted choice', () => {
  const { state, trace } = applyPlan(cogwork, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === cogworkId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choiceMade.has(cogworkId), false);
});

const superlatorium = planFor(await loadCard('The Superlatorium'));
const claimId = firstOfType(superlatorium, 'CLAIM_PRIZE');
check('claiming a prize records the claim without choosing a prize', () => {
  const { state, trace } = applyPlan(superlatorium, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === claimId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.claimedPrizes, [{
    id: claimId, text: 'claim the prize!',
  }]);
});

const beeble = planFor(await loadCard('Pick-a-Beeble'));
const beebleClaimId = firstOfType(beeble, 'CLAIM_PRIZE');
const beeblePutId = firstOfType(beeble, 'PUT_COUNTER');
check('a claimed prize follows the resolved then gate', () => {
  const objects = [{
    id: 1, name: 'Pick-a-Beeble', controller: 'you', zone: 'battlefield',
    types: ['artifact'], counters: {},
  }];
  const { trace } = applyPlan(beeble, createState({
    amounts: { [beeblePutId]: 2 }, objects,
  }));
  assert.equal(trace.find((item) => item.id === beeblePutId).status, 'applied');
  assert.equal(trace.find((item) => item.id === beebleClaimId).status, 'applied');
});

const timeBeetle = planFor(await loadCard('Time Beetle'));
const beetleId = firstOfType(timeBeetle, 'TIME_TRAVEL');
check('time travel records a repetition without changing counters', () => {
  const objects = [{
    id: 1, name: 'Suspended Card', controller: 'you', zone: 'exile',
    types: ['creature'], counters: { time: 3 },
  }];
  const { state, trace } = applyPlan(timeBeetle, createState({ objects }));
  const entry = trace.find((item) => item.id === beetleId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].counters.time, 3);
  assert.deepEqual(state.flags.timeTravelEvents, [{
    id: beetleId, count: 1, text: 'time travel',
  }]);
});

const tenthDoctor = planFor(await loadCard('The Tenth Doctor'));
const tenthDoctorId = firstOfType(tenthDoctor, 'TIME_TRAVEL');
check('a counted time travel records its count without resolving choices', () => {
  const { state, trace } = applyPlan(tenthDoctor, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === tenthDoctorId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.timeTravelEvents[0].count, 3);
});

const curseOfOpulence = planFor(await loadCard('Curse of Opulence'));
const curseSameId = firstOfType(curseOfOpulence, 'DOES_THE_SAME');
check('does the same records the instruction without repeating the action', () => {
  const { state, trace } = applyPlan(curseOfOpulence, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === curseSameId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects.filter((object) => /Gold/i.test(object.name)).length, 1);
  assert.deepEqual(state.flags.doesTheSameInstructions, [{
    id: curseSameId,
    who: 'each opponent attacking that player', what: 'the same',
    text: 'Each opponent attacking that player does the same', dependsOn: null,
  }]);
});

const wedding = planFor(await loadCard('The Wedding of River Song'));
const weddingSameId = firstOfType(wedding, 'DOES_THE_SAME');
check('a gated does the same keeps its dependency without resolving it', () => {
  const { state, trace } = applyPlan(wedding, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === weddingSameId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  const operation = wedding.immediate.find((item) => item.id === weddingSameId);
  assert.deepEqual(state.flags.doesTheSameInstructions[0].dependsOn, operation.dependsOn);
  assert.equal(state.objects.some((object) => object.zone === 'exile'), false);
});

const eyeOfTheStorm = planFor(await loadCard('Eye of the Storm'));
const eyeCopyId = firstOfType(eyeOfTheStorm, 'COPY_CARDS');
check('a collective card copy records the instruction without making copies', () => {
  const { state, trace } = applyPlan(eyeOfTheStorm, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === eyeCopyId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.stack.length, 0);
  assert.deepEqual(state.flags.copyInstructions, [{
    id: eyeCopyId,
    what: 'instant or sorcery card exiled with this enchantment',
    who: 'that player', scope: null, kind: 'multiple',
    text: 'that player copies each instant or sorcery card exiled with this enchantment',
  }]);
});

const finale = planFor(await loadCard('Finale of Promise'));
const finaleId = firstOfType(finale, 'COPY_CARDS');
check('a counted collective copy keeps the wording without resolving a count', () => {
  const { state, trace } = applyPlan(finale, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === finaleId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.copyInstructions[0].what, 'of those spells twice');
  assert.equal(state.stack.length, 0);
});

const sampleCollector = planFor(await loadCard('Sample Collector'));
const sampleId = firstOfType(sampleCollector, 'COLLECT_EVIDENCE');
const evidenceObjects = () => [{
  id: 7, name: 'Golf', controller: 'you', zone: 'graveyard', types: ['creature'],
}];
check('collect evidence needs an explicit graveyard card and total', () => {
  const without = applyPlan(sampleCollector, createState({ objects: evidenceObjects() }));
  assert.equal(without.trace.find((item) => item.id === sampleId).status, 'unsupported');
  const lowTotal = applyPlan(sampleCollector, createState({
    evidenceCollections: { [sampleId]: { cards: [7], total: 2 } },
    objects: evidenceObjects(),
  }));
  assert.equal(lowTotal.trace.find((item) => item.id === sampleId).status, 'unsupported');
  const { state, trace } = applyPlan(sampleCollector, createState({
    evidenceCollections: { [sampleId]: { cards: [7], total: 3 } },
    objects: evidenceObjects(),
  }));
  const entry = trace.find((item) => item.id === sampleId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, true);
  assert.equal(state.objects[0].zone, 'exile');
  assert.deepEqual(state.choices[sampleId], [7]);
  assert.deepEqual(state.flags.collectEvidenceEvents, [{
    id: sampleId, player: 'you', value: 3, cards: [7], total: 3, declined: false,
    text: 'you may collect evidence 3',
  }]);
});

const izoni = planFor(await loadCard('Izoni, Center of the Web'));
const izoniId = firstOfType(izoni, 'COLLECT_EVIDENCE');
const izoniTokenId = izoni.immediate.find(
  (operation) => operation.dependsOn?.condition === 'CHOICE_MADE',
)?.id;
check('declining evidence leaves its gated tokens skipped', () => {
  const { state, trace } = applyPlan(izoni, createState({
    evidenceCollections: { [izoniId]: { declined: true } },
    objects: evidenceObjects(),
  }));
  const entry = trace.find((item) => item.id === izoniId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choices[izoniId], undefined);
  assert.equal(trace.find((item) => item.id === izoniTokenId).status, 'skipped');
  assert.deepEqual(state.flags.collectEvidenceEvents[0], {
    id: izoniId, player: 'you', value: 4, declined: true,
    text: 'you may collect evidence 4',
  });
});
check('collecting evidence opens its gated tokens', () => {
  const objects = [{
    id: 7, name: 'Golf', controller: 'you', zone: 'graveyard', types: ['creature'],
  }, {
    id: 9, name: 'Hotel', controller: 'you', zone: 'graveyard', types: ['creature'],
  }];
  const { trace } = applyPlan(izoni, createState({
    evidenceCollections: { [izoniId]: { cards: [7, 9], total: 4 } },
    tokenOverrides: { [izoniTokenId]: {
      name: 'Spider', types: ['creature'], power: 2, toughness: 2, count: 2,
    } },
    objects,
  }));
  assert.equal(trace.find((item) => item.id === izoniId).status, 'applied');
  assert.equal(trace.find((item) => item.id === izoniTokenId).status, 'applied');
});

const incinerator = planFor(await loadCard('Incinerator of the Guilty'));
const incineratorId = firstOfType(incinerator, 'COLLECT_EVIDENCE');
check('evidence X needs xPaid and a supplied total', () => {
  const without = applyPlan(incinerator, createState({
    evidenceCollections: { [incineratorId]: { cards: [7], total: 3 } },
    objects: evidenceObjects(),
  }));
  assert.equal(without.trace.find((item) => item.id === incineratorId).status, 'unsupported');
  const { state, trace } = applyPlan(incinerator, createState({
    xPaid: 3,
    evidenceCollections: { [incineratorId]: { cards: [7], total: 3 } },
    objects: evidenceObjects(),
  }));
  assert.equal(trace.find((item) => item.id === incineratorId).status, 'applied');
  assert.equal(state.flags.collectEvidenceEvents[0].value, 3);
});

const nelly = planFor(await loadCard('Nelly Borca, Impulsive Accuser'));
const nellySuspectId = firstOfType(nelly, 'SUSPECT');
const nellyGoadId = nelly.immediate.find(
  (operation) => operation.dependsOn?.id === nellySuspectId,
)?.id;
check('suspect marks an explicit target and can open the goad gate', () => {
  const objects = [
    { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
    { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
  ];
  const { state, trace } = applyPlan(nelly, createState({
    statusTargetRefs: { [nellySuspectId]: [1], [nellyGoadId]: [1] }, objects,
  }));
  const entry = trace.find((item) => item.id === nellySuspectId);
  assert.equal(entry.status, 'applied');
  assert.equal(state.objects[0].status.suspected, true);
  assert.equal(state.objects[1].status.suspected, undefined);
  assert.equal(trace.find((item) => item.id === nellyGoadId).status, 'applied');
  assert.equal(state.objects[0].status.goaded, true);
});

const snarlfang = planFor(await loadCard('Snarlfang Vermin'));
const snarlfangId = firstOfType(snarlfang, 'SUSPECT');
check('a conditional suspect needs an explicit battlefield creature', () => {
  const objects = [{
    id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'],
  }];
  const without = applyPlan(snarlfang, createState({ objects }));
  assert.equal(without.trace.find((item) => item.id === snarlfangId).status, 'unsupported');
  assert.equal(without.state.objects[0].status.suspected, undefined);
  const { state, trace } = applyPlan(snarlfang, createState({
    statusTargetRefs: { [snarlfangId]: [1] }, objects,
  }));
  assert.equal(trace.find((item) => item.id === snarlfangId).status, 'applied');
  assert.equal(state.objects[0].status.suspected, true);
});

const quasit = planFor(await loadCard('Bothersome Quasit'));
check('goad respects the opponent controller filter', () => {
  const { state, trace } = applyPlan(quasit, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
    ],
  }));
  assert.equal(trace.find((item) => item.type === 'GOAD').status, 'applied');
  assert.equal(state.objects[0].status.goaded, undefined);
  assert.equal(state.objects[1].status.goaded, true);
});

const mesmerist = planFor(await loadCard('The Master, Mesmerist'));
check('an unbound "it" goad stays unsupported', () => {
  const { trace } = applyPlan(mesmerist, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'opponent', zone: 'battlefield', types: ['creature'] }],
  }));
  assert.equal(trace.find((item) => item.type === 'GOAD').status, 'unsupported');
});

const teferisProtection = planFor(await loadCard("Teferi's Protection"));
check('phasing out all permanents flags every permanent you control', () => {
  const { state, trace } = applyPlan(teferisProtection, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
      { id: 3, name: 'Charlie', controller: 'you', zone: 'battlefield', types: ['land'] },
    ],
  }));
  assert.equal(trace.find((item) => item.type === 'PHASE_OUT').status, 'applied');
  assert.equal(state.objects[0].status.phasedOut, true);
  assert.equal(state.objects[1].status.phasedOut, undefined);
  assert.equal(state.objects[2].status.phasedOut, true);
});

const blinkDog = planFor(await loadCard('Blink Dog'));
check('"this creature" resolves from the card name when present', () => {
  const objects = [
    { id: 1, name: 'Blink Dog', controller: 'you', zone: 'battlefield', types: ['creature'] },
    { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield', types: ['creature'] },
  ];
  const withSource = applyPlan(blinkDog, createState({ objects }));
  assert.equal(withSource.trace.find((item) => item.type === 'PHASE_OUT').status, 'applied');
  assert.equal(withSource.state.objects[0].status.phasedOut, true);
  assert.equal(withSource.state.objects[1].status.phasedOut, undefined);
  const withoutSource = applyPlan(blinkDog, createState({
    objects: [{ id: 1, name: 'Bravo', controller: 'you', zone: 'battlefield', types: ['creature'] }],
  }));
  assert.equal(withoutSource.trace.find((item) => item.type === 'PHASE_OUT').status, 'unsupported');
});

const spectralAdversary = planFor(await loadCard('Spectral Adversary'));
check('an "up to that many" phase-out stays unsupported', () => {
  const { trace } = applyPlan(spectralAdversary, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] }],
  }));
  assert.equal(trace.find((item) => item.type === 'PHASE_OUT').status, 'unsupported');
});

const phaseId = firstOfType(spectralAdversary, 'PHASE_OUT');
const phaseObjects = () => [
  { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
  { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield', types: ['creature'] },
];
check('an explicit status target resolves an unmodeled phase-out', () => {
  const { state, trace } = applyPlan(spectralAdversary, createState({
    statusTargetRefs: { [phaseId]: [1, 2] }, objects: phaseObjects(),
  }));
  assert.equal(trace.find((item) => item.id === phaseId).status, 'applied');
  assert.equal(state.objects[0].status.phasedOut, true);
  assert.equal(state.objects[1].status.phasedOut, true);
});

check('an invalid status target stays unsupported', () => {
  const { state, trace } = applyPlan(spectralAdversary, createState({
    statusTargetRefs: { [phaseId]: [99] }, objects: phaseObjects(),
  }));
  assert.equal(trace.find((item) => item.id === phaseId).status, 'unsupported');
  assert.equal(state.objects[0].status.phasedOut, undefined);
});

const robeOfStars = planFor(await loadCard('Robe of Stars'));
const robeId = firstOfType(robeOfStars, 'PHASE_OUT');
check('a phase-out bound to an attachment needs an explicit object', () => {
  const without = applyPlan(robeOfStars, createState({ objects: phaseObjects() }));
  assert.equal(without.trace.find((item) => item.id === robeId).status, 'unsupported');
  const withRef = applyPlan(robeOfStars, createState({
    statusTargetRefs: { [robeId]: [2] }, objects: phaseObjects(),
  }));
  assert.equal(withRef.trace.find((item) => item.id === robeId).status, 'applied');
  assert.equal(withRef.state.objects[0].status.phasedOut, undefined);
  assert.equal(withRef.state.objects[1].status.phasedOut, true);
});

const horses = planFor(await loadCard('Horses of the Bruinen'));
check('the Ring tempting is counted without a player choice', () => {
  const { state, trace } = applyPlan(horses, createState({ objects: [] }));
  const entry = trace.find((item) => item.type === 'RING_TEMPTS');
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.ringTempts, 1);
  assert.equal(state.choiceMade.has(entry.id), false);
});

const nadaar = planFor(await loadCard('Nadaar, Selfless Paladin'));
const nadaarId = firstOfType(nadaar, 'VENTURE');
check('an unconditional venture is recorded without entering a room', () => {
  const { state, trace } = applyPlan(nadaar, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === nadaarId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.ventures, [{
    id: nadaarId,
    text: 'venture into the dungeon',
  }]);
  assert.equal(state.choiceMade.has(nadaarId), false);
  assert.equal('dungeon' in state.flags, false);
});

const zombieOgre = planFor(await loadCard('Zombie Ogre'));
const ogreId = firstOfType(zombieOgre, 'VENTURE');
check('a conditional venture records its condition without claiming it was met', () => {
  const { state, trace } = applyPlan(zombieOgre, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === ogreId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.ventures, [{
    id: ogreId,
    text: 'if a creature died this turn, venture into the dungeon',
    condition: 'a creature died this turn',
    conditionMet: null,
  }]);
  assert.equal(state.choiceMade.has(ogreId), false);
  assert.equal('dungeon' in state.flags, false);
});

const intrepidOutlander = planFor(await loadCard('Intrepid Outlander'));
const outlanderId = firstOfType(intrepidOutlander, 'VENTURE');
check('a combat-conditioned venture never infers the total power', () => {
  const { state, trace } = applyPlan(intrepidOutlander, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === outlanderId).status, 'applied');
  assert.equal(state.flags.ventures[0].condition,
    'you attacked with creatures with total power 6 or greater this combat');
  assert.equal(state.flags.ventures[0].conditionMet, null);
});

const scout = planFor(await loadCard('River Herald Scout'));
const scoutId = firstOfType(scout, 'EXPLORE');
check('an explore is recorded without revealing or countering', () => {
  const { state, trace } = applyPlan(scout, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === scoutId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.explores, [{ id: scoutId, text: 'it explores' }]);
  assert.equal(state.choiceMade.has(scoutId), false);
});

const localGuides = planFor(await loadCard('The Local Guides'));
const guidesId = firstOfType(localGuides, 'EXPLORE');
check('a conditional explore records the city condition without resolving it', () => {
  const { state, trace } = applyPlan(localGuides, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === guidesId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.explores, [{
    id: guidesId,
    text: "if the first letter of its name is found in the name of the city you're in, it explores",
    condition: "the first letter of its name is found in the name of the city you're in",
    conditionMet: null,
  }]);
  assert.equal(state.objects.length, 0);
});

const research = planFor(await loadCard('Research the Deep'));
const researchId = firstOfType(research, 'CLASH');
check('a clash is recorded without revealing or choosing a winner', () => {
  const { state, trace } = applyPlan(research, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === researchId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.clashes, [{
    id: researchId, text: 'Clash with an opponent',
  }]);
  assert.equal(state.choiceMade.has(researchId), false);
});

const entangler = planFor(await loadCard('Nef-Crop Entangler'));
const entanglerId = firstOfType(entangler, 'EXERT');
check('an exert is recorded without claiming an attack happened', () => {
  const { state, trace } = applyPlan(entangler, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === entanglerId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.exerts, [{
    id: entanglerId, text: 'You may exert this creature as it attacks',
  }]);
  assert.equal(state.choiceMade.has(entanglerId), false);
});

const costumeShop = planFor(await loadCard('Costume Shop'));
const shopId = firstOfType(costumeShop, 'PUT_STICKER');
const stickerObjects = () => [{
  id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'],
}];
check('a generic sticker is recorded on the supplied permanent', () => {
  const { state, trace } = applyPlan(costumeShop, createState({
    stickerTargetRefs: { [shopId]: 1 }, objects: stickerObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === shopId).status, 'applied');
  assert.equal(state.objects[0].stickers[0].kind, 'sticker');
  assert.equal(state.objects[0].stickers[0].value, null);
  assert.deepEqual(state.flags.stickers, [{
    id: shopId, objectId: 1, kind: 'sticker', value: null,
  }]);
});

const birdWorm = planFor(await loadCard('_____ Bird Gets the Worm'));
const birdId = firstOfType(birdWorm, 'PUT_STICKER');
check('a name sticker needs an explicit name', () => {
  const without = applyPlan(birdWorm, createState({
    stickerTargetRefs: { [birdId]: 1 }, objects: stickerObjects(),
  }));
  assert.equal(without.trace.find((entry) => entry.id === birdId).status, 'unsupported');
  const withName = applyPlan(birdWorm, createState({
    stickerTargetRefs: { [birdId]: 1 }, stickerValues: { [birdId]: 'Bird' },
    objects: stickerObjects(),
  }));
  assert.equal(withName.trace.find((entry) => entry.id === birdId).status, 'applied');
  assert.equal(withName.state.objects[0].stickers[0].value, 'Bird');
});

check('a sticker on an unknown object stays unsupported', () => {
  const { state, trace } = applyPlan(birdWorm, createState({
    stickerTargetRefs: { [birdId]: 99 }, stickerValues: { [birdId]: 'Bird' },
    objects: stickerObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === birdId).status, 'unsupported');
  assert.deepEqual(state.objects[0].stickers, []);
});

const scepter = planFor(await loadCard("Gustha's Scepter"));
const scepterId = firstOfType(scepter, 'LOOK_AT');
check('a look permission is recorded without seeing any card', () => {
  const { state, trace } = applyPlan(scepter, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === scepterId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.lookAtPermissions, [{
    id: scepterId,
    what: 'it for as long as it remains exiled',
    text: 'You may look at it for as long as it remains exiled',
  }]);
  assert.equal(state.choiceMade.has(scepterId), false);
  assert.equal(state.choices[scepterId], undefined);
});

const galvanoth = planFor(await loadCard('Galvanoth'));
const galvanothId = firstOfType(galvanoth, 'LOOK_TOP');
check('looking at the top library card records a permission, not a card', () => {
  const { state, trace } = applyPlan(galvanoth, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] }],
  }));
  const entry = trace.find((item) => item.id === galvanothId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.lookAtPermissions, [{
    id: galvanothId, what: 'top of library',
    text: 'you may look at the top card of your library',
  }]);
  assert.equal(state.choices[galvanothId], undefined);
});

const smokeTeller = planFor(await loadCard('Smoke Teller'));
const smokeId = firstOfType(smokeTeller, 'LOOK_AT');
const faceDownObjects = () => [{
  id: 1, name: 'Face-down creature', controller: 'you', zone: 'battlefield',
  types: ['creature'], status: { faceDown: true },
}];
check('a look at a face-down creature records only the supplied cards', () => {
  const { state, trace } = applyPlan(smokeTeller, createState({
    lookAtSources: { [smokeId]: [1, 'hidden card'] }, objects: faceDownObjects(),
  }));
  const entry = trace.find((item) => item.id === smokeId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.choices[smokeId], [1, 'hidden card']);
  assert.deepEqual(state.flags.lookedAt, [{
    id: smokeId,
    what: 'target face-down creature',
    cards: [1, 'hidden card'],
  }]);
  assert.equal(state.choiceMade.has(smokeId), false);
});

check('a look with an unknown object id stays unsupported', () => {
  const { state, trace } = applyPlan(smokeTeller, createState({
    lookAtSources: { [smokeId]: [99] }, objects: faceDownObjects(),
  }));
  assert.equal(trace.find((item) => item.id === smokeId).status, 'unsupported');
  assert.equal(state.flags.lookedAt, undefined);
});

const mysticBarrier = planFor(await loadCard('Mystic Barrier'));
check('an explicit option pair is recorded as a decision', () => {
  const { state, trace } = applyPlan(mysticBarrier, createState({ objects: [] }));
  const entry = trace.find((item) => item.type === 'CHOOSE_OPTION');
  assert.equal(entry.status, 'applied');
  assert.equal(state.choices[entry.id], 'left');
  const custom = applyPlan(mysticBarrier, createState({ objects: [] }), {
    choose: (request) => (request.kind === 'option' ? 'right' : true),
  });
  assert.equal(custom.state.choices[entry.id], 'right');
});

const pirsWhim = planFor(await loadCard("Pir's Whim"));
check('per-player options are recorded under each player key', () => {
  const choose = (request) => {
    if (request.kind === 'option') return request.player === 'you' ? 'friend' : 'foe';
    return true;
  };
  const { state, trace } = applyPlan(pirsWhim, createState({ objects: [] }), { choose });
  const entry = trace.find((item) => item.type === 'CHOOSE_OPTION');
  assert.equal(entry.status, 'applied');
  assert.equal(state.choices[`${entry.id}:you`], 'friend');
  assert.equal(state.choices[`${entry.id}:opponent`], 'foe');
});

const goNuts = planFor(await loadCard('Go Nuts!'));
const nutsOptionId = firstOfType(goNuts, 'CHOOSE_OPTION');
check('a conditional "choose both instead" records an unclaimed option', () => {
  const { state, trace } = applyPlan(goNuts, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] }],
  }));
  const entry = trace.find((item) => item.id === nutsOptionId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choices[nutsOptionId], undefined);
  assert.deepEqual(state.flags.chooseOptionPermissions, [{
    id: nutsOptionId, options: ['both'], instead: true, text: 'choose both instead',
  }]);
});

const propheticTitan = planFor(await loadCard('Prophetic Titan'));
const titanOptionId = firstOfType(propheticTitan, 'CHOOSE_OPTION');
check('a graveyard condition never claims both modes were chosen', () => {
  const { state, trace } = applyPlan(propheticTitan, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === titanOptionId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choiceMade.has(titanOptionId), false);
  assert.equal(state.flags.chooseOptionPermissions[0].options[0], 'both');
});

const enrage = planFor(await loadCard('Enrage'));
check('an unpaid X pump stays unsupported', () => {
  const { trace } = applyPlan(enrage, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'PUMP').status, 'unsupported');
});

check('an explicitly paid X pumps the chosen creature', () => {
  const { state, trace } = applyPlan(enrage, createState({
    xPaid: 3,
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'PUMP').status, 'applied');
  assert.equal(state.objects[0].power, 5);
  assert.equal(state.objects[0].toughness, 2);
});

const endBlaze = planFor(await loadCard('End-Blaze Epiphany'));
check('an explicitly paid X deals that much damage', () => {
  const { state, trace } = applyPlan(endBlaze, createState({
    xPaid: 4,
    objects: [{ id: 1, name: 'Alpha', controller: 'opponent', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'DAMAGE').status, 'applied');
  assert.equal(state.objects[0].damage, 4);
});

const nourishingShoal = planFor(await loadCard('Nourishing Shoal'));
check('an explicitly paid X gains that much life', () => {
  const { state, trace } = applyPlan(nourishingShoal, createState({
    xPaid: 5,
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'hand',
      types: ['instant'], colors: ['green'] }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'GAIN_LIFE').status, 'applied');
  assert.equal(state.life.you, 45);
});

const divineOffering = planFor(await loadCard('Divine Offering'));
check('an unsupplied referenced mana value stays unsupported', () => {
  const { trace } = applyPlan(divineOffering, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'opponent', zone: 'battlefield',
      types: ['artifact'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'GAIN_LIFE').status, 'unsupported');
});

check('an explicit mana value resolves "its mana value"', () => {
  const { state, trace } = applyPlan(divineOffering, createState({
    manaValue: 4,
    objects: [{ id: 1, name: 'Alpha', controller: 'opponent', zone: 'battlefield',
      types: ['artifact'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'GAIN_LIFE').status, 'applied');
  assert.equal(state.life.you, 44);
});

const healingTechnique = planFor(await loadCard('Healing Technique'));
check('an explicit mana value resolves "that card\'s mana value"', () => {
  const { state, trace } = applyPlan(healingTechnique, createState({
    manaValue: 4,
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'graveyard', types: ['instant'] }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'GAIN_LIFE').status, 'applied');
  assert.equal(state.life.you, 44);
});

const kryShield = planFor(await loadCard('Kry Shield'));
check('an explicit mana value resolves an X defined by mana value', () => {
  const { state, trace } = applyPlan(kryShield, createState({
    manaValue: 4,
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'PUMP').status, 'applied');
  assert.equal(state.objects[0].toughness, 6);
});

const strongholdArena = planFor(await loadCard('Stronghold Arena'));
check('an explicit mana value resolves referential life loss', () => {
  const { state, trace } = applyPlan(strongholdArena, createState({
    manaValue: 4,
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'LOSE_LIFE').status, 'applied');
  assert.equal(state.life.you, 39);
});

const torrentOfFire = planFor(await loadCard('Torrent of Fire'));
check('a greatest-mana-value comparison stays unsupported', () => {
  const { trace } = applyPlan(torrentOfFire, createState({
    manaValue: 4,
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'DAMAGE').status, 'unsupported');
});

const spittingImage = planFor(await loadCard('Spitting Image'));
const copyId = spittingImage.immediate.find((op) => op.type === 'CREATE_TOKEN').id;
check('a token copy without an explicit source stays unsupported', () => {
  const input = createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  });
  const { trace } = applyPlan(spittingImage, input);
  assert.equal(trace.find((entry) => entry.type === 'CREATE_TOKEN').status, 'unsupported');
  assert.equal(input.objects.length, 1);
});

check('an explicit source creates a plain token copy', () => {
  const input = createState({
    copySources: { [copyId]: 1 },
    objects: [{ id: 1, name: 'Alpha', controller: 'opponent', zone: 'battlefield',
      types: ['creature'], subtypes: ['soldier'], colors: ['white'],
      power: 2, toughness: 3, damage: 1, counters: { '+1/+1': 1 } }],
  });
  const { state, trace } = applyPlan(spittingImage, input);
  assert.equal(trace.find((entry) => entry.type === 'CREATE_TOKEN').status, 'applied');
  const token = state.objects.find((object) => object.id === 2);
  assert.ok(token);
  assert.equal(token.isToken, true);
  assert.equal(token.copyOf, 1);
  assert.equal(token.controller, 'you');
  assert.equal(token.zone, 'battlefield');
  assert.equal(token.power, 2);
  assert.equal(token.toughness, 3);
  assert.deepEqual(token.types, ['creature']);
  assert.deepEqual(token.subtypes, ['soldier']);
  assert.equal(token.damage, 0);
  assert.deepEqual(token.counters, {});
  assert.equal(state.objects[0].damage, 1);
});

check('a descriptor can be supplied as the copy source', () => {
  const { state, trace } = applyPlan(spittingImage, createState({
    copySources: {
      [copyId]: {
        name: 'Echo', types: ['artifact', 'creature'], colors: ['blue'],
        power: 4, toughness: 4,
      },
    },
    objects: [],
  }));
  assert.equal(trace.find((entry) => entry.type === 'CREATE_TOKEN').status, 'applied');
  const token = state.objects.find((object) => object.id === 1);
  assert.equal(token.name, 'Echo');
  assert.equal(token.power, 4);
  assert.equal(token.isToken, true);
});

const osgood = planFor(await loadCard('Osgood, Operation Double'));
check('a copy with an exception stays unsupported', () => {
  const id = osgood.immediate.find((op) => op.type === 'CREATE_TOKEN').id;
  const { trace } = applyPlan(osgood, createState({
    copySources: { [id]: 1 },
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.type === 'CREATE_TOKEN').status, 'unsupported');
});

const swarmIntelligence = planFor(await loadCard('Swarm Intelligence'));
const spellCopyId = swarmIntelligence.immediate.find((op) => op.type === 'COPY_SPELL').id;
check('a spell copy without an explicit source stays unsupported', () => {
  const input = createState({ objects: [] });
  const { trace } = applyPlan(swarmIntelligence, input);
  assert.equal(trace.find((entry) => entry.type === 'COPY_SPELL').status, 'unsupported');
  assert.equal(input.stack.length, 0);
});

check('a descriptor source records a spell copy without resolving it', () => {
  const input = createState({
    copySources: {
      [spellCopyId]: { name: 'Source Spell', controller: 'opponent', targets: { target: [2] } },
    },
    objects: [],
  });
  const { state, trace } = applyPlan(swarmIntelligence, input);
  assert.equal(trace.find((entry) => entry.type === 'COPY_SPELL').status, 'applied');
  const copy = state.stack.find((entry) => entry.id === `copy-${spellCopyId}`);
  assert.ok(copy);
  assert.equal(copy.name, 'Source Spell');
  assert.equal(copy.controller, 'you');
  assert.deepEqual(copy.targets, { target: [2] });
  assert.deepEqual(copy.operations, []);
  assert.equal(copy.isCopy, true);
  assert.equal(input.stack.length, 0);
});

check('a stack item can be supplied as the spell copy source', () => {
  const input = createState({ copySources: { [spellCopyId]: 'cast-1' }, objects: [] });
  input.stack.push({
    id: 'cast-1', name: 'Source Spell', controller: 'you',
    targets: { target: [1] }, operations: [9],
  });
  const { state, trace } = applyPlan(swarmIntelligence, input);
  assert.equal(trace.find((entry) => entry.type === 'COPY_SPELL').status, 'applied');
  const copy = state.stack.find((entry) => entry.id === `copy-${spellCopyId}`);
  assert.equal(copy.copyOf, 'cast-1');
  assert.deepEqual(copy.targets, { target: [1] });
  assert.deepEqual(copy.operations, []);
  assert.equal(state.stack.find((entry) => entry.id === 'cast-1').operations[0], 9);
});

const furyStorm = planFor(await loadCard('Fury Storm'));
check('a counted spell copy records the instruction without copies', () => {
  const id = furyStorm.immediate
    .find((op) => op.type === 'COPY_SPELL' && /for each/i.test(op.actionText)).id;
  const { state, trace } = applyPlan(furyStorm, createState({
    copySources: { [id]: { name: 'Source Spell' } }, objects: [],
  }));
  const entry = trace.find((item) => item.id === id);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.stack, []);
  assert.deepEqual(state.flags.copyInstructions, [{
    id, what: 'it', newTargets: false,
    text: "copy it for each time you've cast your commander from the command zone this game",
  }]);
});

const mimicry = planFor(await loadCard('Gogo, Master of Mimicry'));
check('an X copy count stays a recorded instruction', () => {
  const id = firstOfType(mimicry, 'COPY_SPELL');
  const { state, trace } = applyPlan(mimicry, createState({ xPaid: 3, objects: [] }));
  assert.equal(trace.find((item) => item.id === id).status, 'applied');
  assert.deepEqual(state.flags.copyInstructions, [{
    id, what: 'activated or triggered ability you control X times', newTargets: false,
    text: 'Copy target activated or triggered ability you control X times',
  }]);
});

const flawlessForgery = planFor(await loadCard('Flawless Forgery'));
const castCopyId = flawlessForgery.immediate.find((op) => op.type === 'CAST_COPY').id;
check('casting a copy records the permission without casting', () => {
  const { state, trace } = applyPlan(flawlessForgery, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === castCopyId);
  assert.equal(entry.status, 'applied');
  assert.ok(state.flags.canPlay.includes(entry.actionText));
  assert.equal(state.stack.length, 0);
});

const jayaEmblem = planFor(await loadCard('Jaya, Fiery Negotiator Emblem'));
const newTargetsId = jayaEmblem.immediate.find((op) => op.type === 'CHOOSE_NEW_TARGETS_COPIES').id;
check('new copy targets records an accepted decision', () => {
  const { state, trace } = applyPlan(jayaEmblem, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === newTargetsId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, true);
  assert.equal(state.choices[newTargetsId], true);
  assert.ok(state.flags.canChooseNewTargets.includes(entry.actionText));
});

check('declining new copy targets records a decision without a choice gate', () => {
  const { state, trace } = applyPlan(jayaEmblem, createState({ objects: [] }), {
    choose: (request) => request.kind === 'yesNo' ? false : deterministicChoose(request),
  });
  const entry = trace.find((item) => item.id === newTargetsId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choices[newTargetsId], false);
  assert.equal(state.flags.canChooseNewTargets, undefined);
});

const flailingManticore = planFor(await loadCard('Flailing Manticore'));
const anyPlayerIds = flailingManticore.immediate
  .filter((op) => op.type === 'ANY_PLAYER_ACTIVATE')
  .map((op) => op.id);
check('any-player activation records a static permission without activating', () => {
  const input = createState({
    objects: [{ id: 1, name: 'Flailing Manticore', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 4, toughness: 3 }],
  });
  const { state, trace } = applyPlan(flailingManticore, input);
  for (const id of anyPlayerIds) {
    const entry = trace.find((item) => item.id === id);
    assert.equal(entry.status, 'applied');
    assert.equal(entry.choiceMade, false);
  }
  assert.equal(state.flags.anyPlayerActivate.length, 2);
  assert.equal(state.mana.length, 0);
});

const confluence = planFor(await loadCard('Eldrazi Confluence'));
const sameModeId = confluence.immediate.find((op) => op.type === 'CHOOSE_SAME_MODE').id;
check('repeatable modes record a permission without choosing a mode', () => {
  const { state, trace } = applyPlan(confluence, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  const entry = trace.find((item) => item.id === sameModeId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.ok(state.flags.sameMode.includes(entry.actionText));
  assert.equal(state.choices[sameModeId], undefined);
});

const patronRef = planFor(await loadCard('Patron of the Nezumi'));
const patronId = patronRef.immediate.find((op) => op.type === 'LOSE_LIFE').id;
check('an unbound player reference stays unsupported', () => {
  const { trace } = applyPlan(patronRef, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.id === patronId).status, 'unsupported');
});

check('an explicit player reference resolves that player', () => {
  const { state, trace } = applyPlan(patronRef, createState({
    playerRefs: { [patronId]: 'opponent' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === patronId).status, 'applied');
  assert.equal(state.life.opponent, 39);
  assert.equal(state.life.you, 40);
});

check('an invalid player reference stays unsupported', () => {
  const { trace } = applyPlan(patronRef, createState({
    playerRefs: { [patronId]: 'not-a-player' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === patronId).status, 'unsupported');
});

const corruptedRoots = planFor(await loadCard('Corrupted Roots'));
const rootsId = corruptedRoots.immediate.find((op) => op.type === 'LOSE_LIFE').id;
check('an explicit reference resolves an unbound controller', () => {
  const { state, trace } = applyPlan(corruptedRoots, createState({
    playerRefs: { [rootsId]: 'opponent' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === rootsId).status, 'applied');
  assert.equal(state.life.opponent, 38);
});

const browbeat = planFor(await loadCard('Browbeat'));
const browbeatId = browbeat.immediate.find((op) => op.type === 'DAMAGE').id;
check('a bare pronoun needs an explicit player reference', () => {
  const input = createState({ objects: [] });
  const before = applyPlan(browbeat, input);
  assert.equal(before.trace.find((entry) => entry.id === browbeatId).status, 'unsupported');
  const { state, trace } = applyPlan(browbeat, createState({
    playerRefs: { [browbeatId]: 'opponent' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === browbeatId).status, 'applied');
  assert.equal(state.life.opponent, 35);
});

function firstPropertyId(plan) {
  return [...plan.immediate, ...plan.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.type === 'PROPERTY').id;
}

const snowVilliers = planFor(await loadCard('Snow Villiers'));
const villiersId = firstPropertyId(snowVilliers);
check('a characteristic definition without a value or named object stays unsupported', () => {
  const { trace } = applyPlan(snowVilliers, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.id === villiersId).status, 'unsupported');
});

check('an explicit characteristic value sets only the named characteristic', () => {
  const { state, trace } = applyPlan(snowVilliers, createState({
    characteristicValues: { [villiersId]: { objectId: 1, power: 4 } },
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.id === villiersId).status, 'applied');
  assert.equal(state.objects[0].power, 4);
  assert.equal(state.objects[0].toughness, 2);
});

check('an explicit characteristic value needs a real object and value', () => {
  const base = [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
    types: ['creature'], power: 2, toughness: 2 }];
  const missingObject = applyPlan(snowVilliers, createState({
    characteristicValues: { [villiersId]: { objectId: 99, power: 4 } }, objects: base,
  }));
  assert.equal(missingObject.trace.find((entry) => entry.id === villiersId).status, 'unsupported');
  const missingValue = applyPlan(snowVilliers, createState({
    characteristicValues: { [villiersId]: { objectId: 1 } }, objects: base,
  }));
  assert.equal(missingValue.trace.find((entry) => entry.id === villiersId).status, 'unsupported');
});

check('a named source still resolves its own count without an explicit value', () => {
  const { state, trace } = applyPlan(snowVilliers, createState({
    objects: [
      { id: 1, name: 'Snow Villiers', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 1, toughness: 1 },
      { id: 2, name: 'Alpha', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2 },
    ],
  }));
  assert.equal(trace.find((entry) => entry.id === villiersId).status, 'applied');
  assert.equal(state.objects[0].power, 2);
});

const ancientOoze = planFor(await loadCard('Ancient Ooze'));
const oozeId = firstPropertyId(ancientOoze);
check('a shared explicit value sets both power and toughness', () => {
  const { state, trace } = applyPlan(ancientOoze, createState({
    characteristicValues: { [oozeId]: { objectId: 1, value: 3 } },
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.id === oozeId).status, 'applied');
  assert.equal(state.objects[0].power, 3);
  assert.equal(state.objects[0].toughness, 3);
});

const tarmogoyf = planFor(await loadCard('Tarmogoyf'));
const goyfId = firstPropertyId(tarmogoyf);
check('a power-only definition does not claim the toughness clause', () => {
  const { state, trace } = applyPlan(tarmogoyf, createState({
    characteristicValues: { [goyfId]: { objectId: 1, power: 3 } },
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 2 }],
  }));
  assert.equal(trace.find((entry) => entry.id === goyfId).status, 'applied');
  assert.equal(state.objects[0].power, 3);
  assert.equal(state.objects[0].toughness, 2);
});

const kalitas = planFor(await loadCard('Kalitas, Bloodchief of Ghet'));
const kalitasId = firstPropertyId(kalitas);
const kalitasObjects = () => [{ id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
  types: ['creature'], power: 2, toughness: 2 }];
check('a split P/T definition writes only explicit values', () => {
  const without = applyPlan(kalitas, createState({ objects: kalitasObjects() }));
  assert.equal(without.trace.find((entry) => entry.id === kalitasId).status, 'unsupported');
  const { state, trace } = applyPlan(kalitas, createState({
    characteristicValues: { [kalitasId]: { objectId: 1, power: 5, toughness: 6 } },
    objects: kalitasObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === kalitasId).status, 'applied');
  assert.equal(state.objects[0].power, 5);
  assert.equal(state.objects[0].toughness, 6);
});

const leftHanded = planFor(await loadCard('Finally! Left-Handed Magic Cards'));
const leftHandedIds = [...leftHanded.immediate,
  ...leftHanded.layers.flatMap((layer) => layer.operations ?? [])]
  .filter((op) => op.type === 'PROPERTY').map((op) => op.id);
check('a printed-value P/T definition writes only the named characteristic', () => {
  const { state, trace } = applyPlan(leftHanded, createState({
    characteristicValues: {
      [leftHandedIds[0]]: { objectId: 1, power: 3 },
      [leftHandedIds[1]]: { objectId: 1, toughness: 2 },
    },
    objects: kalitasObjects(),
  }));
  assert.deepEqual(leftHandedIds.map((id) => trace.find((entry) => entry.id === id).status),
    ['applied', 'applied']);
  assert.equal(state.objects[0].power, 3);
  assert.equal(state.objects[0].toughness, 2);
});

const songcrafter = planFor(await loadCard('Songcrafter Mage'));
const songcrafterId = firstPropertyId(songcrafter);
check('an alternative-cost definition records wording without spending mana', () => {
  const { state, trace } = applyPlan(songcrafter, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.id === songcrafterId).status, 'applied');
  assert.deepEqual(state.flags.costModifiers, ['Its harmonize cost is equal to its mana cost']);
  assert.deepEqual(state.mana, []);
});

const ghostfire = planFor(await loadCard('Ghostfire'));
const ghostfireId = firstPropertyId(ghostfire);
const coloredObjects = () => [
  { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
    types: ['creature'], colors: ['blue'] },
  { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
    types: ['land'], colors: ['green'] },
];
check('a colorless property needs explicit object refs', () => {
  const without = applyPlan(ghostfire, createState({ objects: coloredObjects() }));
  assert.equal(without.trace.find((entry) => entry.id === ghostfireId).status, 'unsupported');
  const withRefs = applyPlan(ghostfire, createState({
    propertyTargetRefs: { [ghostfireId]: [1] }, objects: coloredObjects(),
  }));
  assert.equal(withRefs.trace.find((entry) => entry.id === ghostfireId).status, 'applied');
  assert.deepEqual(withRefs.state.objects[0].colors, []);
  const badRef = applyPlan(ghostfire, createState({
    propertyTargetRefs: { [ghostfireId]: [99] }, objects: coloredObjects(),
  }));
  assert.equal(badRef.trace.find((entry) => entry.id === ghostfireId).status, 'unsupported');
});

const celestialDawn = planFor(await loadCard('Celestial Dawn'));
const dawnId = firstPropertyId(celestialDawn);
check('a color property only changes the supplied refs', () => {
  const { state, trace } = applyPlan(celestialDawn, createState({
    propertyTargetRefs: { [dawnId]: [1] }, objects: coloredObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === dawnId).status, 'applied');
  assert.deepEqual(state.objects[0].colors, ['white']);
  assert.deepEqual(state.objects[1].colors, ['green']);
});

const captainMarvel = planFor(await loadCard('Captain Marvel, Shooting Star'));
const marvelId = firstPropertyId(captainMarvel);
check('a life-gain wording is recorded without becoming a P/T definition', () => {
  const { state, trace } = applyPlan(captainMarvel, createState({
    characteristicValues: { [marvelId]: { objectId: 1, power: 5, toughness: 5 } },
    objects: kalitasObjects(),
  }));
  const entry = trace.find((item) => item.id === marvelId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].power, 2);
  assert.equal(state.objects[0].toughness, 2);
  assert.deepEqual(state.flags.propertyInstructions, [{
    id: marvelId,
    who: 'that creature',
    value: 'controller gains life equal to its power',
    layer: 7,
    text: "That creature's controller gains life equal to its power",
  }]);
});

const tymaret = planFor(await loadCard('Tymaret, Chosen from Death'));
const tymaretId = firstPropertyId(tymaret);
check('devotion toughness uses only the supplied characteristic value', () => {
  const objects = [{ id: 1, name: 'Tymaret, Chosen from Death', controller: 'you',
    zone: 'battlefield', types: ['creature'], power: 2, toughness: 2 }];
  const { state, trace } = applyPlan(tymaret, createState({
    characteristicValues: { [tymaretId]: { objectId: 1, toughness: 3 } },
    objects,
  }));
  assert.equal(trace.find((item) => item.id === tymaretId).status, 'applied');
  assert.equal(state.objects[0].power, 2);
  assert.equal(state.objects[0].toughness, 3);
});

const vulpine = planFor(await loadCard('Vulpine Harvester'));
const vulpineId = firstPropertyId(vulpine);
check('a conditional return wording is recorded without returning a card', () => {
  const { state, trace } = applyPlan(vulpine, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'graveyard', types: ['artifact'] }],
  }));
  const entry = trace.find((item) => item.id === vulpineId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].zone, 'graveyard');
  assert.equal(state.flags.propertyInstructions[0].id, vulpineId);
});

const swornDefender = planFor(await loadCard('Sworn Defender'));
const swornId = firstOfType(swornDefender, 'BECOME');
check('a combat-derived P/T become records the wording without changing P/T', () => {
  const { state, trace } = applyPlan(swornDefender, createState({
    objects: [{ id: 1, name: 'Sworn Defender', controller: 'you', zone: 'battlefield',
      types: ['creature'], power: 2, toughness: 3 }],
  }));
  const entry = trace.find((item) => item.id === swornId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].power, 2);
  assert.equal(state.objects[0].toughness, 3);
  assert.equal(state.flags.becomeInstructions[0].into,
    'the toughness of target creature blocking or being blocked by this creature minus 1');
});

const tilonalli = planFor(await loadCard("Tilonalli's Skinshifter"));
const tilonalliId = firstOfType(tilonalli, 'BECOME');
check('an attacking copy become uses explicit copy refs to change the creature', () => {
  const state = createState({
    objects: [
      { id: 1, name: "Tilonalli's Skinshifter", controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 1, toughness: 1 },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3 },
    ],
  });
  bindTarget(state, tilonalliId, [1], 'copy-target');
  bindTarget(state, tilonalliId, [2], 'copy-source');
  const { state: result, trace } = applyPlan(tilonalli, state);
  assert.equal(trace.find((item) => item.id === tilonalliId).status, 'applied');
  assert.equal(result.objects[0].name, 'Bravo');
  assert.equal(result.objects[0].originalName, "Tilonalli's Skinshifter");
  assert.equal(result.objects[0].power, 3);
});

const nog = planFor(await loadCard('Nog, Ambitious Cadet'));
const nogId = firstOfType(nog, 'BECOME');
check('a conditional become records the instruction without changing types', () => {
  const { state, trace } = applyPlan(nog, createState({
    objects: [{ id: 1, name: 'Nog, Ambitious Cadet', controller: 'you',
      zone: 'battlefield', types: ['creature'], subtypes: ['human'] }],
  }));
  const entry = trace.find((item) => item.id === nogId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.objects[0].subtypes, ['human']);
  assert.ok(state.flags.becomeInstructions.some((item) => item.id === nogId));
});

const peerIntoTheAbyss = planFor(await loadCard('Peer into the Abyss'));
const peerRoundId = firstOfType(peerIntoTheAbyss, 'ROUND_UP');
check('a rounding note records the rule without recomputing divided values', () => {
  const { state, trace } = applyPlan(peerIntoTheAbyss, createState({
    objects: [],
    playerRefs: { 1: 'opponent' },
    amounts: { 1: 5 },
  }));
  const entry = trace.find((item) => item.id === peerRoundId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.life.opponent, 35);
  assert.deepEqual(state.flags.roundingInstructions, [{
    id: peerRoundId, rounding: 'up', text: 'Round up each time',
  }]);
});

const pox = planFor(await loadCard('Pox'));
const poxRoundId = firstOfType(pox, 'ROUND_UP');
check('a shared rounding note stays independent of each player action', () => {
  const { state, trace } = applyPlan(pox, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === poxRoundId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.roundingInstructions.length, 1);
  assert.equal(state.flags.roundingInstructions[0].id, poxRoundId);
});

const ogreChoice = planFor(await loadCard('Menacing Ogre'));
const ogreRevealId = firstOfType(ogreChoice, 'REVEAL_CHOICES');
check('revealed secret choices record the reveal without the hidden values', () => {
  const { state, trace } = applyPlan(ogreChoice, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
    ],
  }));
  const entry = trace.find((item) => item.id === ogreRevealId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.revealedChoices, [{
    id: ogreRevealId, what: 'numbers', text: 'those numbers are revealed',
  }]);
});

const voidCall = planFor(await loadCard('Call to the Void'));
const voidRevealId = firstOfType(voidCall, 'REVEAL_CHOICES');
check('revealed creature choices do not destroy anything by themselves', () => {
  const destroyId = firstOfType(voidCall, 'DESTROY');
  const { state, trace } = applyPlan(voidCall, createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
    ],
  }), { skip: new Set([destroyId]) });
  assert.equal(trace.find((item) => item.id === voidRevealId).status, 'applied');
  assert.equal(state.flags.revealedChoices[0].what, 'choices');
  assert.equal(state.objects[0].zone, 'battlefield');
  assert.equal(state.objects[1].zone, 'battlefield');
});

const commanderRecommender = planFor(await loadCard('The Commander Recommender'));
const recommenderGuessId = firstOfType(commanderRecommender, 'GUESS_NUMBER');
check('a commander guess records the minigame without revealing the commander', () => {
  const { state, trace } = applyPlan(commanderRecommender, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === recommenderGuessId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.guessNumberInstructions, [{
    id: recommenderGuessId,
    who: 'Each opponent',
    guess: "the deck's commander",
    then: 'reveal it',
    text: "Each opponent guesses the deck's commander, then reveal it",
  }]);
});

const toymakersTrap = planFor(await loadCard("The Toymaker's Trap"));
const trapGuessId = firstOfType(toymakersTrap, 'GUESS_NUMBER');
check('a gated number guess opens after the secret choice but records no answer', () => {
  const { state, trace } = applyPlan(toymakersTrap, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === trapGuessId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(entry.condition, 'CHOICE_MADE');
  assert.equal(state.flags.guessNumberInstructions[0].guess, 'which number you chose');
  assert.equal(state.flags.revealedChoices, undefined);
  assert.equal(state.life.you, 40);
});

const triviaMastermind = planFor(await loadCard('The Trivia Mastermind'));
const triviaGuessId = firstOfType(triviaMastermind, 'GUESS_NUMBER');
check('a category guess does not infer the card or move it to hand', () => {
  const { state, trace } = applyPlan(triviaMastermind, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === triviaGuessId).status, 'applied');
  assert.equal(state.flags.guessNumberInstructions[0].guess,
    'in that category about that card');
  assert.equal(state.objects.length, 0);
});

const sigardasSplendor = planFor(await loadCard("Sigarda's Splendor"));
const splendorNoteId = firstOfType(sigardasSplendor, 'NOTE_LIFE');
check('noting life records the current value without drawing a card', () => {
  const { state, trace } = applyPlan(sigardasSplendor, createState({
    objects: [], life: { you: 36, opponent: 40 },
  }));
  const entry = trace.find((item) => item.id === splendorNoteId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.notedLifeTotals[0], {
    id: splendorNoteId, player: 'you', life: 36,
    text: 'As this enchantment enters, note your life total',
  });
});

const splendorSecondNoteId = sigardasSplendor.immediate
  .filter((op) => op.type === 'NOTE_LIFE').map((op) => op.id).at(-1);
check('a gated life note records the later value without comparing totals', () => {
  const { state, trace } = applyPlan(sigardasSplendor, createState({
    objects: [], life: { you: 32, opponent: 40 },
  }));
  const entry = trace.find((item) => item.id === splendorSecondNoteId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.condition, 'THEN');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.notedLifeTotals.length, 2);
  assert.equal(state.flags.notedLifeTotals[1].life, 33);
  assert.equal(state.life.you, 33);
});

const rikala = planFor(await loadCard('Rikala, Homarid King'));
const rikalaRemoveId = firstOfType(rikala, 'REMOVE');
check('an anaphoric counter removal needs an explicit kind and all flag', () => {
  const { state, trace } = applyPlan(rikala, createState({
    objects: [{ id: 1, name: 'Rikala, Homarid King', controller: 'you',
      zone: 'battlefield', types: ['creature'], counters: { tide: 4 } }],
    counterTargetRefs: { [rikalaRemoveId]: [1] },
    counterRemovals: { [rikalaRemoveId]: { counter: 'tide', all: true } },
  }));
  const entry = trace.find((item) => item.id === rikalaRemoveId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].counters.tide, 0);
});

const stadium = planFor(await loadCard('Strixhaven Stadium'));
const stadiumRemoveId = firstOfType(stadium, 'REMOVE');
check('an explicit counter removal stays unsupported without a counter kind', () => {
  const { state, trace } = applyPlan(stadium, createState({
    objects: [{ id: 1, name: 'Strixhaven Stadium', controller: 'you',
      zone: 'battlefield', types: ['artifact'], counters: { point: 10 } }],
    counterTargetRefs: { [stadiumRemoveId]: [1] },
  }));
  assert.equal(trace.find((item) => item.id === stadiumRemoveId).status, 'unsupported');
  assert.equal(state.objects[0].counters.point, 11);
});

const woodSage = planFor(await loadCard('Wood Sage'));
const woodSageMoveId = firstOfType(woodSage, 'MOVE_TO_HAND');
const woodSageRestId = firstOfType(woodSage, 'PUT_REST_TO_GRAVEYARD');
check('the unnamed rest moves only the caller supplied library cards', () => {
  const state = createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'library', types: ['land'] },
    ],
    restSources: { [woodSageRestId]: [2] },
  });
  bindTarget(state, woodSageMoveId, [1]);
  const { state: result, trace } = applyPlan(woodSage, state);
  assert.equal(trace.find((item) => item.id === woodSageRestId).status, 'applied');
  assert.equal(result.objects[0].zone, 'hand');
  assert.equal(result.objects[1].zone, 'graveyard');
  assert.deepEqual(result.flags.restToGraveyard[0].objectIds, [2]);
});

const windowTap = planFor(await loadCard('Tapping at the Window'));
const windowMoveId = firstOfType(windowTap, 'MOVE_TO_HAND');
const windowRestId = firstOfType(windowTap, 'PUT_REST_TO_GRAVEYARD');
check('a rest source already moved to hand stays unsupported', () => {
  const state = createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['creature'] },
      { id: 2, name: 'Bravo', controller: 'you', zone: 'library', types: ['land'] },
    ],
    restSources: { [windowRestId]: [1] },
  });
  bindTarget(state, windowMoveId, [1]);
  const { trace } = applyPlan(windowTap, state);
  assert.equal(trace.find((item) => item.id === windowRestId).status, 'unsupported');
});

const cogworkLibrarian = planFor(await loadCard('Cogwork Librarian'));
const cogworkDraftId = firstOfType(cogworkLibrarian, 'DRAFT');
check('an optional extra draft records the permission without drafting a card', () => {
  const { state, trace } = applyPlan(cogworkLibrarian, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === cogworkDraftId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.phase, 'choice');
  assert.equal(entry.choiceMade, true);
  assert.deepEqual(state.flags.draftPermissions, [{
    id: cogworkDraftId,
    what: 'an additional card from that booster pack',
    text: 'As you draft a card, you may draft an additional card from that booster pack',
  }]);
  assert.equal(state.objects.length, 0);
});

check('declining the extra draft keeps the following if-you-do branch closed', () => {
  const decline = (request) => (request.kind === 'yesNo' ? false : deterministicChoose(request));
  const { state, trace } = applyPlan(cogworkLibrarian, createState({ objects: [] }), { choose: decline });
  const entry = trace.find((item) => item.id === cogworkDraftId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.draftPermissions, undefined);
  const gated = trace.find((item) => item.condition === 'CHOICE_MADE');
  assert.equal(gated.status, 'skipped');
});

const goodThingCard = await loadCard('A Good Thing');
const goodThingAnalysis = analyzeCard(goodThingCard.oracle_text || '', goodThingCard.name);
const goodThing = planFor(goodThingCard);
const goodThingOps = [...goodThing.immediate,
  ...goodThing.layers.flatMap((layer) => layer.operations ?? [])];
check("a \"can't destroy\" sentence is a restriction, not a destroy action", () => {
  const restriction = goodThingAnalysis.effects
    .find((effect) => /can't destroy/i.test(effect.actionText));
  assert.equal(restriction.type, 'RESTRICTION');
  assert.equal(restriction.params.who, 'Spells and abilities you control');
  assert.equal(goodThingOps.some((op) => op.type === 'DESTROY'), false);
  assert.equal(goodThingOps.some((op) => op.type === 'DOUBLE_LIFE'), true);
});
const goodThingDoubleId = firstOfType(goodThing, 'DOUBLE_LIFE');
check('doubling life records the before and after without evaluating a threshold', () => {
  const { state, trace } = applyPlan(goodThing, createState({
    objects: [], life: { you: 600, opponent: 40 },
  }));
  const entry = trace.find((item) => item.id === goodThingDoubleId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.life.you, 1200);
  assert.equal(state.life.opponent, 40);
  assert.deepEqual(state.flags.lifeDoublings, [{
    id: goodThingDoubleId, player: 'you', before: 600, after: 1200,
    text: 'double your life total',
  }]);
  assert.equal(state.flags.gameResults, undefined);
});

const longProsper = planFor(await loadCard('Live Long and Prosper'));
const prosperDoubleId = firstOfType(longProsper, 'DOUBLE_LIFE');
check('a doubled life total is not recorded as life gained', () => {
  const { state, trace } = applyPlan(longProsper, createState({
    objects: [], life: { you: 20, opponent: 40 },
  }));
  assert.equal(trace.find((item) => item.id === prosperDoubleId).status, 'applied');
  assert.equal(state.life.you, 40);
  assert.equal(state.lifeGained, 0);
});

const xenosquirrels = planFor(await loadCard('Xenosquirrels'));
const xenosquirrelsRemoveId = firstOfType(xenosquirrels, 'REMOVE_COUNTER');
const xenosquirrelsRollId = firstOfType(xenosquirrels, 'ROLL_MODIFIER');
function xenosquirrelsState() {
  return createState({
    objects: [{
      id: 1, name: 'Xenosquirrels', controller: 'you', zone: 'battlefield',
      types: ['creature'], counters: {},
    }],
  });
}
check('a roll modifier records the chosen direction without claiming a result', () => {
  const state = xenosquirrelsState();
  bindTarget(state, xenosquirrelsRemoveId, [1]);
  const decrease = (request) => (request.kind === 'option' ? 'decrease' : deterministicChoose(request));
  const { state: result, trace } = applyPlan(xenosquirrels, state, { choose: decrease });
  const entry = trace.find((item) => item.id === xenosquirrelsRollId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.condition, 'CHOICE_MADE');
  assert.equal(entry.choiceMade, false);
  assert.equal(result.choices[xenosquirrelsRollId], 'decrease');
  assert.deepEqual(result.flags.rollModifiers, [{
    id: xenosquirrelsRollId, direction: 'decrease', amount: 1,
    text: 'increase or decrease the result by 1',
  }]);
  assert.equal(result.objects[0].counters['+1/+1'], 1);
});

check('a skipped optional counter removal keeps the roll modifier closed', () => {
  const state = xenosquirrelsState();
  bindTarget(state, xenosquirrelsRemoveId, [1]);
  const { state: result, trace } = applyPlan(xenosquirrels, state, {
    skip: new Set([xenosquirrelsRemoveId]),
  });
  const entry = trace.find((item) => item.id === xenosquirrelsRollId);
  assert.equal(entry.status, 'skipped');
  assert.equal(entry.reason, 'dependency gate');
  assert.equal(result.flags.rollModifiers, undefined);
});

const nightShift = planFor(await loadCard('Night Shift of the Living Dead'));
const nightShiftCostId = firstOfType(nightShift, 'PAY_MANA');
const nightShiftRollId = firstOfType(nightShift, 'ROLL_MODIFIER');
check('declining the die-roll cost keeps the roll modifier closed', () => {
  const decline = (request) => (request.kind === 'yesNo' ? false : deterministicChoose(request));
  const { state, trace } = applyPlan(nightShift, createState({ objects: [] }), { choose: decline });
  assert.equal(trace.find((item) => item.id === nightShiftCostId).choiceMade, false);
  assert.equal(trace.find((item) => item.id === nightShiftRollId).status, 'skipped');
  assert.equal(state.flags.rollModifiers, undefined);
});

check('paying the die-roll cost opens the roll modifier without rewriting a roll', () => {
  const { state, trace } = applyPlan(nightShift, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === nightShiftCostId).choiceMade, true);
  assert.equal(trace.find((item) => item.id === nightShiftRollId).status, 'applied');
  assert.equal(state.choices[nightShiftRollId], 'increase');
  assert.deepEqual(state.flags.rollModifiers[0], {
    id: nightShiftRollId, direction: 'increase', amount: 1,
    text: 'increase or decrease the result by 1',
  });
  assert.equal(state.flags.dieResults, undefined);
});

const tailRakdos = planFor(await loadCard('Rakdos, the Showstopper'));
const tailFlipId = firstOfType(tailRakdos, 'FLIP_COIN');
const tailDestroyId = firstOfType(tailRakdos, 'DESTROY');
function tailState(outcomes) {
  return createState({
    objects: [
      { id: 1, name: 'Rakdos, the Showstopper', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Grunt', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 3, name: 'Imp', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
    ],
    coinFlipOutcomes: outcomes === undefined ? {} : { [tailFlipId]: outcomes },
  });
}
check('all recorded heads resolve the tail destruction without moving a creature', () => {
  const { state, trace } = applyPlan(tailRakdos, tailState([
    { result: 'heads', player: 'you', objectId: 2 },
    { result: 'heads', player: 'you', objectId: 3 },
  ]));
  const entry = trace.find((item) => item.id === tailDestroyId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.objects.map((object) => object.zone),
    ['battlefield', 'battlefield', 'battlefield']);
});

check('a recorded tails flip destroys only the named creature', () => {
  const { state, trace } = applyPlan(tailRakdos, tailState([
    { result: 'heads', player: 'you', objectId: 2 },
    { result: 'tails', player: 'you', objectId: 3 },
  ]));
  assert.equal(trace.find((item) => item.id === tailDestroyId).status, 'applied');
  assert.deepEqual(state.objects.map((object) => object.zone),
    ['battlefield', 'battlefield', 'graveyard']);
});

check('an unresolved coin flip keeps the tail destruction unsupported', () => {
  const { state, trace } = applyPlan(tailRakdos, tailState());
  assert.equal(trace.find((item) => item.id === tailFlipId).status, 'unsupported');
  assert.equal(trace.find((item) => item.id === tailDestroyId).status, 'unsupported');
  assert.equal(state.objects[2].zone, 'battlefield');
});

const tailAssassin = planFor(await loadCard('Goblin Assassin'));
const tailAssassinFlipId = firstOfType(tailAssassin, 'FLIP_COIN');
const tailAssassinSacId = firstOfType(tailAssassin, 'SACRIFICE');
check('all recorded heads resolve the per-player sacrifice without choosing a creature', () => {
  const { state, trace } = applyPlan(tailAssassin, createState({
    objects: [
      { id: 1, name: 'Goblin Assassin', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Grunt', controller: 'you', zone: 'battlefield', types: ['creature'] },
    ],
    coinFlipOutcomes: {
      [tailAssassinFlipId]: [
        { result: 'heads', player: 'you' },
        { result: 'heads', player: 'opponent' },
      ],
    },
  }));
  const entry = trace.find((item) => item.id === tailAssassinSacId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.objects.map((object) => object.zone), ['battlefield', 'battlefield']);
});

const leovold = planFor(await loadCard("Leovold's Operative"));
const leovoldDraftId = firstOfType(leovold, 'DRAFT');
const leovoldTurnId = firstOfType(leovold, 'TURN_FACE_DOWN');
check('the draft face-down consequence is recorded without changing an object', () => {
  const { state, trace } = applyPlan(leovold, createState({
    objects: [{
      id: 1, name: "Leovold's Operative", controller: 'you', zone: 'draft',
      types: ['creature'],
    }],
  }));
  const entry = trace.find((item) => item.id === leovoldTurnId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.condition, 'CHOICE_MADE');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.faceDownTurns, [{
    id: leovoldTurnId,
    what: 'this card',
    then: 'pass the next booster pack without drafting a card from it',
    text: 'turn this card face down, then pass the next booster pack without drafting a card from it',
  }]);
  assert.equal(state.objects[0].zone, 'draft');
});

check('declining the extra draft keeps the face-down consequence closed', () => {
  const decline = (request) => (request.kind === 'yesNo' ? false : deterministicChoose(request));
  const { state, trace } = applyPlan(leovold, createState({ objects: [] }), { choose: decline });
  assert.equal(trace.find((item) => item.id === leovoldDraftId).status, 'applied');
  assert.equal(trace.find((item) => item.id === leovoldTurnId).status, 'skipped');
  assert.equal(state.flags.faceDownTurns, undefined);
});

const mandate = planFor(await loadCard('Mandate of Peace'));
const mandateEndId = firstOfType(mandate, 'END_PHASE');
check('ending the combat phase records the instruction without simulating the turn', () => {
  const { state, trace } = applyPlan(mandate, createState({
    objects: [{
      id: 1, name: 'Attacker', controller: 'you', zone: 'battlefield',
      types: ['creature'], status: { tapped: false, attacking: true, blocking: false },
    }],
  }));
  const entry = trace.find((item) => item.id === mandateEndId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.endedPhases, [{
    id: mandateEndId, phase: 'combat', text: 'End the combat phase',
  }]);
  assert.equal(state.objects[0].status.attacking, true);
  assert.equal(state.stack.length, 0);
});

const boosterLibrarian = planFor(await loadCard('Cogwork Librarian'));
const boosterDraftId = firstOfType(boosterLibrarian, 'DRAFT');
const boosterPackId = firstOfType(boosterLibrarian, 'PUT_INTO_BOOSTER_PACK');
check('the gated booster-pack insertion is recorded without moving a card', () => {
  const { state, trace } = applyPlan(boosterLibrarian, createState({
    objects: [{
      id: 1, name: 'Cogwork Librarian', controller: 'you', zone: 'draft',
      types: ['creature'],
    }],
  }));
  const entry = trace.find((item) => item.id === boosterPackId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.condition, 'CHOICE_MADE');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.boosterPackInsertions, [{
    id: boosterPackId, what: 'this card', to: 'that booster pack',
    text: 'put this card into that booster pack',
  }]);
  assert.equal(state.objects[0].zone, 'draft');
});

check('declining the extra draft keeps the booster-pack insertion closed', () => {
  const decline = (request) => (request.kind === 'yesNo' ? false : deterministicChoose(request));
  const { state, trace } = applyPlan(boosterLibrarian, createState({ objects: [] }), {
    choose: decline,
  });
  assert.equal(trace.find((item) => item.id === boosterDraftId).status, 'applied');
  assert.equal(trace.find((item) => item.id === boosterPackId).status, 'skipped');
  assert.equal(state.flags.boosterPackInsertions, undefined);
});

const griftersBlade = planFor(await loadCard("Grifter's Blade"));
const grifterChooseId = firstOfType(griftersBlade, 'CHOOSE_MODE');
const grifterAttachId = firstOfType(griftersBlade, 'ENTERS_ATTACHED');
function grifterState(attachment) {
  return createState({
    objects: [
      { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: "Grifter's Blade", controller: 'you', zone: 'battlefield', types: ['equipment'] },
      { id: 3, name: 'Hand Creature', controller: 'you', zone: 'hand', types: ['creature'] },
    ],
    enterAttachments: attachment === undefined ? {} : { [grifterAttachId]: attachment },
  });
}
check('enters attached needs explicit equipment and host objects', () => {
  const without = applyPlan(griftersBlade, grifterState());
  assert.equal(without.trace.find((item) => item.id === grifterAttachId).status, 'unsupported');
  assert.equal(without.state.objects[1].attachedTo, null);
  const { state, trace } = applyPlan(griftersBlade, grifterState({ objectId: 2, hostId: 1 }));
  const entry = trace.find((item) => item.id === grifterAttachId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.condition, 'CHOICE_MADE');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[1].attachedTo, 1);
  assert.deepEqual(state.attachments, { 1: [2] });
  assert.deepEqual(state.flags.entersAttached, [{
    id: grifterAttachId, objectId: 2, hostId: 1,
    text: 'it enters attached to that creature',
  }]);
});

check('a host outside the battlefield stays unsupported', () => {
  const { state, trace } = applyPlan(griftersBlade, grifterState({
    objectId: 2, hostId: 3,
  }));
  assert.equal(trace.find((item) => item.id === grifterAttachId).status, 'unsupported');
  assert.equal(state.objects[1].attachedTo, null);
});

check('skipping the entrance choice keeps the attachment closed', () => {
  const { trace } = applyPlan(griftersBlade, grifterState({ objectId: 2, hostId: 1 }), {
    skip: new Set([grifterChooseId]),
  });
  assert.equal(trace.find((item) => item.id === grifterAttachId).status, 'skipped');
});

const mischief = planFor(await loadCard("Imp's Mischief"));
const mischiefId = firstOfType(mischief, 'CHANGE_TARGET');
check('a target change is recorded without touching any target', () => {
  const { state, trace } = applyPlan(mischief, createState({ objects: kalitasObjects() }));
  const entry = trace.find((item) => item.id === mischiefId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.targets, {});
  assert.deepEqual(state.flags.targetChangeInstructions, [{
    id: mischiefId,
    what: 'target spell with a single target',
    text: 'Change the target of target spell with a single target',
  }]);
});

const divert = planFor(await loadCard('Divert'));
const divertId = firstOfType(divert, 'CHANGE_TARGET');
check('a conditional target change records the wording without a payment', () => {
  const { state, trace } = applyPlan(divert, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === divertId).status, 'applied');
  assert.deepEqual(state.flags.targetChangeInstructions, [{
    id: divertId,
    what: "target spell with a single target unless that spell's controller pays {2}",
    text: "Change the target of target spell with a single target unless that spell's controller pays {2}",
  }]);
});

const jeska = planFor(await loadCard("Jeska's Will"));
const jeskaBothId = firstOfType(jeska, 'CHOOSE_BOTH');
check('choose both grants a permission without making a choice', () => {
  const { state, trace } = applyPlan(jeska, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === jeskaBothId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.choices[jeskaBothId], undefined);
  assert.deepEqual(state.flags.chooseBothPermissions, [{
    id: jeskaBothId, options: 'both', text: 'you may choose both instead',
  }]);
});

const factOrFiction = planFor(await loadCard('Fact or Fiction'));
const pilesId = firstOfType(factOrFiction, 'SEPARATE_PILES');
const pileObjects = () => [
  { id: 1, name: 'Alpha', controller: 'you', zone: 'library', types: ['instant'] },
  { id: 2, name: 'Bravo', controller: 'you', zone: 'library', types: ['creature'] },
  { id: 3, name: 'Charlie', controller: 'you', zone: 'library', types: ['land'] },
];
check('a pile separation records the caller split without choosing a pile', () => {
  const without = applyPlan(factOrFiction, createState({ objects: pileObjects() }));
  assert.equal(without.trace.find((item) => item.id === pilesId).status, 'unsupported');
  const badCount = applyPlan(factOrFiction, createState({
    pileAssignments: { [pilesId]: { opponent: [[1]] } }, objects: pileObjects(),
  }));
  assert.equal(badCount.trace.find((item) => item.id === pilesId).status, 'unsupported');
  const { state, trace } = applyPlan(factOrFiction, createState({
    pileAssignments: { [pilesId]: { opponent: [[1, 2], [3]] } }, objects: pileObjects(),
  }));
  assert.equal(trace.find((item) => item.id === pilesId).status, 'applied');
  assert.deepEqual(state.flags.piles, [{
    id: pilesId, piles: { opponent: [[1, 2], [3]] },
    text: 'An opponent separates those cards into two piles',
  }]);
  assert.equal(state.choices[pilesId], undefined);
});

const whims = planFor(await loadCard('Whims of the Fates'));
const whimsId = firstOfType(whims, 'SEPARATE_PILES');
check('a three-pile separation opens its following sacrifice', () => {
  const objects = [1, 2, 3].map((id) => ({ id, name: `Object ${id}`,
    controller: id === 3 ? 'opponent' : 'you', zone: 'battlefield', types: ['creature'] }));
  const { trace } = applyPlan(whims, createState({
    pileAssignments: { [whimsId]: {
      you: [[1], [2], []], opponent: [[], [], [3]],
    } }, objects,
  }));
  assert.equal(trace.find((item) => item.id === whimsId).status, 'applied');
  assert.notEqual(trace.find((item) => item.type === 'SACRIFICE').status, 'skipped');
});

const leyline = planFor(await loadCard('Leyline of Anticipation'));
const leylineId = firstOfType(leyline, 'BEGIN_GAME_ON_BATTLEFIELD');
check('a begin-the-game permission records wording without moving a card', () => {
  const { state, trace } = applyPlan(leyline, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'hand',
      types: ['enchantment'] }],
  }));
  const entry = trace.find((item) => item.id === leylineId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.objects[0].zone, 'hand');
  assert.deepEqual(state.flags.beginGameOnBattlefield, [{
    id: leylineId, what: 'it', zone: 'battlefield',
    text: 'you may begin the game with it on the battlefield',
  }]);
});

const recycle = planFor(await loadCard('Recycle'));
const recycleId = firstOfType(recycle, 'SKIP_DRAW');
check('skipping a draw step records a permission without simulating a turn', () => {
  const { state, trace } = applyPlan(recycle, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === recycleId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.skipDrawSteps, [{
    id: recycleId, player: 'you', thisTurn: false, text: 'Skip your draw step',
  }]);
});

const sanctuary = planFor(await loadCard('Elfhame Sanctuary'));
const sanctuaryId = firstOfType(sanctuary, 'SKIP_DRAW');
check('a conditional draw skip records only the one-turn permission', () => {
  const { state, trace } = applyPlan(sanctuary, createState({
    objects: [{ id: 1, name: 'Alpha', controller: 'you', zone: 'library',
      types: ['land'], subtypes: ['forest'] }],
  }));
  const entry = trace.find((item) => item.id === sanctuaryId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.skipDrawSteps, [{
    id: sanctuaryId, player: 'you', thisTurn: true,
    text: 'you skip your draw step this turn',
  }]);
});

const meditate = planFor(await loadCard('Meditate'));
const meditateId = firstOfType(meditate, 'SKIP_TURN');
check('skipping a next turn records a permission without changing turns', () => {
  const { state, trace } = applyPlan(meditate, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === meditateId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.skippedTurns, [{
    id: meditateId, player: 'you', text: 'You skip your next turn',
  }]);
  assert.equal(state.flags.extraTurns, undefined);
});

const manta = planFor(await loadCard('Wormfang Manta'));
const mantaId = firstOfType(manta, 'SKIP_TURN');
check('a skipped next turn stays separate from the extra turn', () => {
  const { state, trace } = applyPlan(manta, createState({
    objects: [{ id: 1, name: 'Wormfang Manta', controller: 'you', zone: 'battlefield',
      types: ['creature'] }],
  }));
  const entry = trace.find((item) => item.id === mantaId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.skippedTurns[0].player, 'you');
  assert.equal(trace.find((item) => item.type === 'EXTRA_TURN').status, 'applied');
  assert.deepEqual(state.flags.extraTurns, ['you']);
});

function firstDamageId(plan) {
  return [...plan.immediate, ...plan.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.type === 'DAMAGE').id;
}

const skybreaker = planFor(await loadCard('Skarrgan Skybreaker'));
const skybreakerId = firstDamageId(skybreaker);
const skybreakerObjects = [{ id: 1, name: 'Bravo', controller: 'opponent', zone: 'battlefield',
  types: ['creature'], power: 3, toughness: 3 }];

check('a referential damage amount stays unsupported without a value', () => {
  const { trace } = applyPlan(skybreaker, createState({ objects: skybreakerObjects }));
  assert.equal(trace.find((entry) => entry.id === skybreakerId).status, 'unsupported');
});

check('an explicit damage amount resolves a referential wording', () => {
  const { state, trace } = applyPlan(skybreaker, createState({
    amounts: { [skybreakerId]: 3 }, objects: skybreakerObjects,
  }));
  assert.equal(trace.find((entry) => entry.id === skybreakerId).status, 'applied');
  assert.equal(state.objects[0].damage, 3);
});

check('a non-numeric damage amount stays unsupported', () => {
  const { trace } = applyPlan(skybreaker, createState({
    amounts: { [skybreakerId]: 'three' }, objects: skybreakerObjects,
  }));
  assert.equal(trace.find((entry) => entry.id === skybreakerId).status, 'unsupported');
});

const godPharaohZealot = planFor(await loadCard('Zealot of the God-Pharaoh'));
const zealotId = firstDamageId(godPharaohZealot);

check('a mixed opponent-or-planeswalker target stays unsupported', () => {
  const { trace } = applyPlan(godPharaohZealot, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.id === zealotId).status, 'unsupported');
});

check('an explicit player ref resolves the mixed damage target', () => {
  const { state, trace } = applyPlan(godPharaohZealot, createState({
    damageTargetRefs: { [zealotId]: 'opponent' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === zealotId).status, 'applied');
  assert.equal(state.life.opponent, 38);
  assert.equal(state.life.you, 40);
});

check('an explicit object ref resolves the mixed damage target', () => {
  const { state, trace } = applyPlan(godPharaohZealot, createState({
    damageTargetRefs: { [zealotId]: 1 },
    objects: [{ id: 1, name: 'Planeswalker', controller: 'opponent', zone: 'battlefield',
      types: ['planeswalker'] }],
  }));
  assert.equal(trace.find((entry) => entry.id === zealotId).status, 'applied');
  assert.equal(state.objects[0].damage, 2);
});

check('an invalid damage target ref stays unsupported', () => {
  const { trace } = applyPlan(godPharaohZealot, createState({
    damageTargetRefs: { [zealotId]: 'not-a-player' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === zealotId).status, 'unsupported');
});

function firstLifeId(plan, type) {
  return [...plan.immediate, ...plan.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.type === type).id;
}

const mourningThrull = planFor(await loadCard('Mourning Thrull'));
const thrullId = firstLifeId(mourningThrull, 'GAIN_LIFE');

check('a referential life gain stays unsupported without an amount', () => {
  const { trace } = applyPlan(mourningThrull, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.id === thrullId).status, 'unsupported');
});

check('an explicit life amount resolves referential life gain', () => {
  const { state, trace } = applyPlan(mourningThrull, createState({
    amounts: { [thrullId]: 4 }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === thrullId).status, 'applied');
  assert.equal(state.life.you, 44);
});

check('a non-numeric life amount stays unsupported', () => {
  const { trace } = applyPlan(mourningThrull, createState({
    amounts: { [thrullId]: 'four' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === thrullId).status, 'unsupported');
});

const pestRescuer = planFor(await loadCard('Pest Rescuer'));
const rescuerId = firstLifeId(pestRescuer, 'GAIN_LIFE');

check('the extra life term is added to the supplied amount', () => {
  const { state, trace } = applyPlan(pestRescuer, createState({
    amounts: { [rescuerId]: 4 }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === rescuerId).status, 'applied');
  assert.equal(state.life.you, 45);
});

const quietusAmount = planFor(await loadCard('Quietus Spike'));
const quietusAmountId = firstLifeId(quietusAmount, 'LOSE_LIFE');

check('a half-life loss still needs a player ref before an amount', () => {
  const { trace } = applyPlan(quietusAmount, createState({
    amounts: { [quietusAmountId]: 20 }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === quietusAmountId).status, 'unsupported');
});

check('an explicit player ref and amount resolve half-life loss', () => {
  const { state, trace } = applyPlan(quietusAmount, createState({
    playerRefs: { [quietusAmountId]: 'opponent' },
    amounts: { [quietusAmountId]: 20 }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === quietusAmountId).status, 'applied');
  assert.equal(state.life.opponent, 20);
  assert.equal(state.life.you, 40);
});

function firstPumpId(plan) {
  return [...plan.immediate, ...plan.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.type === 'PUMP').id;
}

const pumpObjects = () => [
  { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
    types: ['creature'], power: 2, toughness: 2 },
];

const nightshadePump = planFor(await loadCard('Scent of Nightshade'));
const nightshadePumpId = firstPumpId(nightshadePump);

check('a variable pump stays unsupported without explicit P/T', () => {
  const { trace } = applyPlan(nightshadePump, createState({ objects: pumpObjects() }));
  assert.equal(trace.find((entry) => entry.id === nightshadePumpId).status, 'unsupported');
});

check('explicit signed P/T resolves a negative variable pump', () => {
  const { state, trace } = applyPlan(nightshadePump, createState({
    amounts: { [nightshadePumpId]: { power: -3, toughness: -3 } },
    objects: pumpObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === nightshadePumpId).status, 'applied');
  assert.equal(state.objects[0].power, -1);
  assert.equal(state.objects[0].toughness, -1);
});

check('an incomplete explicit P/T stays unsupported', () => {
  const { trace } = applyPlan(nightshadePump, createState({
    amounts: { [nightshadePumpId]: { toughness: -3 } },
    objects: pumpObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === nightshadePumpId).status, 'unsupported');
});

const pyreswipe = planFor(await loadCard('Pyreswipe Hawk'));
const pyreswipeId = firstPumpId(pyreswipe);

check('an explicit pump never changes a characteristic the effect does not modify', () => {
  const { state, trace } = applyPlan(pyreswipe, createState({
    amounts: { [pyreswipeId]: { power: 4, toughness: 4 } },
    objects: pumpObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === pyreswipeId).status, 'applied');
  assert.equal(state.objects[0].power, 6);
  assert.equal(state.objects[0].toughness, 2);
});

check('a non-numeric pump modifier stays unsupported', () => {
  const { trace } = applyPlan(nightshadePump, createState({
    amounts: { [nightshadePumpId]: { power: 'four', toughness: -3 } },
    objects: pumpObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === nightshadePumpId).status, 'unsupported');
});

function firstTokenId(plan) {
  return [...plan.immediate, ...plan.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.type === 'CREATE_TOKEN').id;
}

const tokenObjects = () => [
  { id: 1, name: 'Alpha', controller: 'you', zone: 'battlefield',
    types: ['creature'], power: 2, toughness: 2, colors: ['green'] },
];

const yenna = planFor(await loadCard('Yenna, Redtooth Regent'));
const yennaId = firstTokenId(yenna);

check('a copy exception stays unsupported with only a source', () => {
  const { trace } = applyPlan(yenna, createState({
    copySources: { [yennaId]: 1 }, objects: tokenObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === yennaId).status, 'unsupported');
});

check('an explicit token override resolves a copy exception', () => {
  const { state, trace } = applyPlan(yenna, createState({
    copySources: { [yennaId]: 1 },
    tokenOverrides: { [yennaId]: { power: 4, toughness: 4, types: ['creature'], colors: [] } },
    objects: tokenObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === yennaId).status, 'applied');
  const token = state.objects.find((object) => object.isToken);
  assert.equal(token.power, 4);
  assert.equal(token.toughness, 4);
  assert.deepEqual(token.colors, []);
  assert.equal(token.copyOf, 1);
});

check('a token override never replaces a missing copy source', () => {
  const { trace } = applyPlan(yenna, createState({
    tokenOverrides: { [yennaId]: { power: 4, toughness: 4 } }, objects: tokenObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === yennaId).status, 'unsupported');
});

const lazotep = planFor(await loadCard('Lazotep Quarry'));
const lazotepId = firstTokenId(lazotep);

check('an explicit override supplies exception characteristics', () => {
  const { state, trace } = applyPlan(lazotep, createState({
    copySources: { [lazotepId]: 1 },
    tokenOverrides: { [lazotepId]: {
      power: 4, toughness: 4, types: ['creature'], colors: ['black'], abilities: [],
    } },
    objects: tokenObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === lazotepId).status, 'applied');
  const token = state.objects.find((object) => object.isToken);
  assert.equal(token.power, 4);
  assert.equal(token.toughness, 4);
  assert.deepEqual(token.colors, ['black']);
});

const ranAndShaw = planFor(await loadCard('Ran and Shaw'));
const ranAndShawId = firstTokenId(ranAndShaw);

check('an explicit token count creates that many copies', () => {
  const { state, trace } = applyPlan(ranAndShaw, createState({
    copySources: { [ranAndShawId]: 1 },
    tokenOverrides: { [ranAndShawId]: { count: 2, power: 4, toughness: 4 } },
    objects: tokenObjects(),
  }));
  assert.equal(trace.find((entry) => entry.id === ranAndShawId).status, 'applied');
  assert.equal(state.objects.filter((object) => object.isToken).length, 2);
  assert.ok(!('count' in state.objects.find((object) => object.isToken)));
});

function firstAlternateId(plan) {
  return [...plan.immediate, ...plan.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.type === 'ALTERNATE_COST').id;
}

const summoningTrap = planFor(await loadCard('Summoning Trap'));
const summoningTrapId = firstAlternateId(summoningTrap);

check('an alternate mana cost is recorded without spending mana', () => {
  const { state, trace } = applyPlan(summoningTrap, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === summoningTrapId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.alternateCosts, [{
    id: summoningTrapId,
    alternative: '{0}',
    text: "you may pay {0} rather than pay this spell's mana cost",
  }]);
  assert.deepEqual(state.mana, []);
  assert.equal(state.life.you, 40);
});

const snuffOut = planFor(await loadCard('Snuff Out'));
const snuffOutId = firstAlternateId(snuffOut);

check('an alternate life cost is recorded without losing life', () => {
  const { state, trace } = applyPlan(snuffOut, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === snuffOutId).status, 'applied');
  assert.equal(state.flags.alternateCosts[0].alternative, '4 life');
  assert.equal(state.life.you, 40);
});

const bolasCitadel = planFor(await loadCard("Bolas's Citadel"));
const bolasCitadelId = firstAlternateId(bolasCitadel);

check('an unbound mana value is recorded as wording, not converted to a number', () => {
  const { state, trace } = applyPlan(bolasCitadel, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === bolasCitadelId).status, 'applied');
  assert.equal(state.flags.alternateCosts[0].alternative, 'life equal to its mana value');
});

const fistOfSuns = planFor(await loadCard('Fist of Suns'));
check('a static alternate cost permission opens no choice gate', () => {
  const { state, trace } = applyPlan(fistOfSuns, createState({ objects: [] }));
  const entry = trace.find((item) => item.type === 'ALTERNATE_COST');
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.alternateCosts[0].alternative, '{W}{U}{B}{R}{G}');
});

const baseballBat = planFor(await loadCard("Ace's Baseball Bat"));
const batId = firstOfType(baseballBat, 'EQUIP');
check('an equip restriction is recorded without attaching anything', () => {
  const { state, trace } = applyPlan(baseballBat, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === batId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.deepEqual(state.flags.equipPermissions, [{
    id: batId,
    what: 'legendary creature {1}',
    text: 'Equip legendary creature {1}',
  }]);
  assert.deepEqual(state.objects, []);
});

const eowyn = planFor(await loadCard('Éowyn, Lady of Rohan'));
const eowynId = firstOfType(eowyn, 'EQUIP');
check('an equip cost reduction is recorded as wording without paying mana', () => {
  const { state, trace } = applyPlan(eowyn, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === eowynId).status, 'applied');
  assert.deepEqual(state.flags.costModifiers, [
    'Equip abilities you activate cost {1} less to activate',
  ]);
  assert.deepEqual(state.mana, []);
});

const strongBack = planFor(await loadCard('Strong Back'));
const strongBackId = firstOfType(strongBack, 'EQUIP');
check('an equip reduction on an aura target needs no choice', () => {
  const { state, trace } = applyPlan(strongBack, createState({ objects: [] }));
  const entry = trace.find((item) => item.id === strongBackId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, false);
  assert.equal(state.flags.equipPermissions[0].what,
    'abilities you activate that target enchanted creature cost {3} less to activate');
});

const transmograntsCrown = planFor(await loadCard("Transmogrant's Crown"));
const crownId = firstOfType(transmograntsCrown, 'EQUIP');
check('an alternative equip cost is recorded without paying it', () => {
  const { state, trace } = applyPlan(transmograntsCrown, createState({ objects: [] }));
  assert.equal(trace.find((item) => item.id === crownId).status, 'applied');
  assert.equal(state.flags.equipPermissions[0].what, '{2} or {B}');
  assert.deepEqual(state.mana, []);
});

function firstChooseFromId(plan) {
  return [...plan.immediate, ...plan.layers.flatMap((layer) => layer.operations ?? [])]
    .find((op) => op.type === 'CHOOSE_FROM').id;
}

const steamAugury = planFor(await loadCard('Steam Augury'));
const steamAuguryId = firstChooseFromId(steamAugury);

check('an anaphoric choice stays unsupported without candidates', () => {
  const { trace } = applyPlan(steamAugury, createState({ objects: [] }));
  assert.equal(trace.find((entry) => entry.id === steamAuguryId).status, 'unsupported');
});

check('explicit candidates resolve an anaphoric choice and record the answer', () => {
  const { state, trace } = applyPlan(steamAugury, createState({
    chooseFromSources: { [steamAuguryId]: ['alpha', 'bravo'] }, objects: [],
  }));
  const entry = trace.find((item) => item.id === steamAuguryId);
  assert.equal(entry.status, 'applied');
  assert.equal(entry.choiceMade, true);
  assert.equal(state.choices[steamAuguryId], 'alpha');
});

check('the chooser can pick any supplied candidate', () => {
  const choose = (request) => request.kind === 'option' ? 'bravo' : deterministicChoose(request);
  const { state, trace } = applyPlan(steamAugury, createState({
    chooseFromSources: { [steamAuguryId]: ['alpha', 'bravo'] }, objects: [],
  }), { choose });
  assert.equal(trace.find((entry) => entry.id === steamAuguryId).status, 'applied');
  assert.equal(state.choices[steamAuguryId], 'bravo');
});

check('an unknown object candidate stays unsupported', () => {
  const { trace } = applyPlan(steamAugury, createState({
    chooseFromSources: { [steamAuguryId]: [99] }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === steamAuguryId).status, 'unsupported');
});

const ecologicalAppreciation = planFor(await loadCard('Ecological Appreciation'));
const ecologicalId = firstChooseFromId(ecologicalAppreciation);

check('a counted choice records one answer per opponent', () => {
  const { state, trace } = applyPlan(ecologicalAppreciation, createState({
    chooseFromSources: { [ecologicalId]: ['alpha', 'bravo', 'charlie'] }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === ecologicalId).status, 'applied');
  assert.deepEqual(state.choices[`${ecologicalId}:opponent`], ['alpha', 'bravo']);
});

const hallOfGemstone = planFor(await loadCard('Hall of Gemstone'));
const hallId = firstChooseFromId(hallOfGemstone);

check('an unbound chooser still needs a player ref', () => {
  const { trace } = applyPlan(hallOfGemstone, createState({
    chooseFromSources: { [hallId]: ['red', 'blue'] }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === hallId).status, 'unsupported');
});

check('an explicit player ref resolves a color choice', () => {
  const { state, trace } = applyPlan(hallOfGemstone, createState({
    chooseFromSources: { [hallId]: ['red', 'blue'] },
    playerRefs: { [hallId]: 'opponent' }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === hallId).status, 'applied');
  assert.equal(state.choices[hallId], 'red');
});

const extractBrain = planFor(await loadCard('Extract Brain'));
const extractId = firstChooseFromId(extractBrain);

check('a variable choice count needs an explicit amount', () => {
  const { trace } = applyPlan(extractBrain, createState({
    chooseFromSources: { [extractId]: ['alpha', 'bravo'] }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === extractId).status, 'unsupported');
});

check('an explicit amount resolves a variable choice count', () => {
  const { trace } = applyPlan(extractBrain, createState({
    chooseFromSources: { [extractId]: ['alpha', 'bravo'] },
    amounts: { [extractId]: 2 }, objects: [],
  }));
  assert.equal(trace.find((entry) => entry.id === extractId).status, 'applied');
});

check('stopAfter replays identical prefixes of a plan', () => {
  const input = createState({
    objects: [
      {
        id: 1, name: 'Your Bear', controller: 'you', zone: 'battlefield',
        types: ['creature'], power: 2, toughness: 2,
      },
      {
        id: 2, name: 'Their Bear', controller: 'opponent', zone: 'battlefield',
        types: ['creature'], power: 3, toughness: 3,
      },
    ],
  });
  const full = applyPlan(brawl, input);
  const first = applyPlan(brawl, input, { stopAfter: 1 });
  assert.equal(first.trace.length, 1);
  assert.deepEqual(first.trace[0], full.trace[0]);
  const middle = applyPlan(brawl, input, { stopAfter: 3 });
  assert.equal(middle.trace.length, 3);
  assert.deepEqual(middle.trace, full.trace.slice(0, 3));
  const replay = applyPlan(brawl, input, { stopAfter: full.trace.length });
  assert.deepEqual(replay.trace, full.trace);
  assert.deepEqual(replay.state, full.state);
});

check('trace format stays readable English', () => {
  const { trace } = applyPlan(brawl, createState({ objects: [] }));
  const text = formatTrace(trace);
  assert.match(text, /APPLIED|SKIPPED|UNSUPPORTED/);
  assert.match(text, /PUMP/);
});

check('viewer inputs are explicit, validated and visible to the UI', () => {
  const card = {
    name: 'Lightning Bolt', type_line: 'Instant',
    oracle_text: 'Lightning Bolt deals 3 damage to any target.',
  };
  const plan = buildResolutionPlan(analyzeCard(card.oracle_text, card.name));
  const operation = plan.immediate.find((op) => op.type === 'DAMAGE');
  const state = createDemoState(plan, card, {
    life: { you: 10, opponent: 30 },
    operations: { [operation.id]: { targetRef: 12 } },
  });
  assert.equal(state.life.you, 10);
  assert.equal(state.life.opponent, 30);
  assert.deepEqual(state.damageTargetRefs[operation.id], [12]);
  const descriptor = describeInputs(plan, state, card);
  assert.equal(descriptor.operations[0].fields[0].key, 'targetRef');
  assert.equal(descriptor.operations[0].fields[0].value, 12);

  const invalid = createDemoState(plan, card, {
    operations: { [operation.id]: { targetRef: 999 } },
  });
  assert.equal(invalid.inputWarnings.length, 1);
  assert.match(invalid.inputWarnings[0], /not a legal candidate/);
  assert.deepEqual(invalid.damageTargetRefs[operation.id], [12]);

  const relic = {
    name: 'Coalition Relic', type_line: 'Artifact',
    oracle_text: '{T}: Put a charge counter on this artifact.',
  };
  const relicPlan = buildResolutionPlan(analyzeCard(relic.oracle_text, relic.name));
  const customized = createDemoState(relicPlan, relic, {
    source: { counters: 'charge:3', tapped: true },
  });
  const source = customized.objects.find((object) => object.name === relic.name);
  assert.equal(source.counters.charge, 3);
  assert.equal(source.status.tapped, true);
});

check('any target damage excludes lands from candidates and explicit refs', () => {
  const card = {
    name: 'Lightning Bolt', type_line: 'Instant',
    oracle_text: 'Lightning Bolt deals 3 damage to any target.',
  };
  const plan = buildResolutionPlan(analyzeCard(card.oracle_text, card.name));
  const operation = plan.immediate.find((op) => op.type === 'DAMAGE');
  const state = createDemoState(plan, card);
  const field = describeInputs(plan, state, card).operations[0]
    .fields.find((entry) => entry.key === 'targetRef');
  assert.equal(field.candidates.includes(2), false, 'Bravo is a land');
  assert.equal(field.candidates.includes(1), true, 'Alpha is a creature');
  assert.equal(field.candidates.includes(12), true, 'Opponent Bruiser is a creature');
  assert.equal(candidateObjectIds(state, 'any target', null, true).includes(2), false);
  assert.equal(candidateObjectIds(state, 'any target', null, true).includes(12), true);

  const invalid = createDemoState(plan, card, {
    operations: { [operation.id]: { targetRef: 2 } },
  });
  assert.equal(invalid.inputWarnings.length, 1);
  assert.match(invalid.inputWarnings[0], /not a legal candidate/);
  assert.deepEqual(invalid.damageTargetRefs[operation.id], [12]);
});

check('plain hexproof, shroud and protection wordings filter object targets', () => {
  assert.deepEqual(targetKeywordsFrom('Hexproof (This creature can\'t be the target of spells or abilities your opponents control.)'), ['hexproof']);
  assert.deepEqual(targetKeywordsFrom('Protection from red'), ['protection from red']);
  assert.deepEqual(targetKeywordsFrom('Flying, protection from black'), ['protection from black']);
  assert.deepEqual(targetKeywordsFrom('Hexproof from artifacts and enchantments'), ['hexproof from artifacts and enchantments']);
  assert.deepEqual(targetKeywordsFrom('Enchanted creature has shroud'), []);

  const source = {
    controller: 'you', colors: ['R'], types: ['instant'], subtypes: [], counters: {},
  };
  const state = createState({
    objects: [
      { id: 1, name: 'Plain', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
      { id: 2, name: 'Ward', controller: 'opponent', zone: 'battlefield', types: ['creature'], abilities: ['hexproof'] },
      { id: 3, name: 'Veil', controller: 'opponent', zone: 'battlefield', types: ['creature'], abilities: ['shroud'] },
      { id: 4, name: 'Red Ward', controller: 'opponent', zone: 'battlefield', types: ['creature'], abilities: ['protection from red'] },
      { id: 5, name: 'Black Ward', controller: 'opponent', zone: 'battlefield', types: ['creature'], abilities: ['protection from black'] },
      { id: 6, name: 'Artifact Ward', controller: 'opponent', zone: 'battlefield', types: ['creature'], abilities: ['hexproof from artifacts'] },
    ],
  });
  const ids = (from) => candidateObjectIds(state, 'target creature', null, false, from)
    .sort((a, b) => a - b);
  assert.deepEqual(ids(source), [1, 5, 6]);
  assert.deepEqual(ids({ ...source, controller: 'opponent' }), [1, 2, 5, 6]);
  assert.equal(ids({ ...source, types: ['artifact'] }).includes(6), false);
});

check('resolved damage targets inherit source characteristics from the stack item', () => {
  const card = {
    name: 'Lightning Bolt', type_line: 'Instant',
    oracle_text: 'Lightning Bolt deals 3 damage to any target.',
  };
  const plan = buildResolutionPlan(analyzeCard(card.oracle_text, card.name));
  const operation = plan.immediate.find((op) => op.type === 'DAMAGE');
  const state = createState({
    objects: [
      { id: 1, name: 'Lightning Bolt', controller: 'you', zone: 'stack', types: ['instant'], colors: ['R'] },
      { id: 2, name: 'Ward', controller: 'opponent', zone: 'battlefield', types: ['creature'], abilities: ['hexproof'] },
      { id: 3, name: 'Red Ward', controller: 'opponent', zone: 'battlefield', types: ['creature'], abilities: ['protection from red'] },
      { id: 4, name: 'Plain', controller: 'opponent', zone: 'battlefield', types: ['creature'] },
    ],
  });
  state.stack = [{ id: 'cast-1', name: card.name, controller: 'you', sourceId: 1, targets: {} }];
  state.castId = 'cast-1';
  const { state: resolved } = applyPlan(plan, state);
  assert.equal(resolved.objects.find((object) => object.id === 2).damage, 0);
  assert.equal(resolved.objects.find((object) => object.id === 3).damage, 0);
  assert.equal(resolved.objects.find((object) => object.id === 4).damage, 3);

  const board = [{ id: 201, name: 'Ward', controller: 'opponent', zone: 'battlefield', types: ['creature'], abilities: ['hexproof'] }];
  const viewer = createDemoState(plan, card, { board });
  const field = describeInputs(plan, viewer, card).operations[0]
    .fields.find((entry) => entry.key === 'targetRef');
  assert.equal(field.candidates.includes(201), false);
  const invalid = createDemoState(plan, card, {
    board,
    operations: { [operation.id]: { targetRef: 201 } },
  });
  assert.equal(invalid.inputWarnings.length, 1);
  assert.match(invalid.inputWarnings[0], /not a legal candidate/);
});

const chelonian = await loadCard('Chelonian Tackle');
const boardElf = await loadCard('Llanowar Elves');
check('target dropdown candidates follow the wording, not the whole state', () => {
  const plan = planFor(chelonian);
  const state = createDemoState(plan, chelonian);
  const inputs = describeInputs(plan, state, chelonian);
  const pump = inputs.operations.find((operation) => operation.type === 'PUMP');
  const fight = inputs.operations.find((operation) => operation.type === 'FIGHT');
  const pumpField = pump.fields.find((field) => field.key === 'targetRef');
  const fightField = fight.fields.find((field) => field.key === 'targetRef');
  assert.deepEqual(pumpField.candidates, [1]);
  assert.deepEqual(fightField.candidates, [12]);
  assert.equal(fightField.value, 12);

  const invalid = createDemoState(plan, chelonian, {
    operations: { [fight.id]: { targetRef: 1 } },
  });
  assert.equal(invalid.inputWarnings.length, 1);
  assert.match(invalid.inputWarnings[0], /not a legal candidate/);
});

check('added board permanents are wording-filtered target candidates', () => {
  const plan = planFor(chelonian);
  const board = [
    boardObjectFromCard(boardElf, BOARD_ID_START, {
      controller: 'you', counters: '+1/+1:2',
    }),
    boardObjectFromCard(boardElf, BOARD_ID_START + 1, {
      controller: 'opponent', tapped: true,
    }),
  ];
  const state = createDemoState(plan, chelonian, { board });
  const inputs = describeInputs(plan, state, chelonian);
  const pump = inputs.operations.find((operation) => operation.type === 'PUMP');
  const fight = inputs.operations.find((operation) => operation.type === 'FIGHT');
  assert.deepEqual(
    pump.fields.find((field) => field.key === 'targetRef').candidates,
    [1, BOARD_ID_START],
  );
  assert.deepEqual(
    fight.fields.find((field) => field.key === 'targetRef').candidates,
    [12, BOARD_ID_START + 1],
  );
  assert.equal(inputs.board.length, 2);
  assert.equal(inputs.board[0].counters, '+1/+1:2');
  assert.equal(inputs.board[1].tapped, true);
  assert.equal(inputs.board[0].power, Number(boardElf.power));

  const overridden = createDemoState(plan, chelonian, {
    board,
    operations: { [fight.id]: { targetRef: BOARD_ID_START + 1 } },
  });
  assert.deepEqual(boundTarget(overridden, fight.id, 'target'), [BOARD_ID_START + 1]);
  assert.equal(overridden.inputWarnings.length, 0);

  const invalid = createDemoState(plan, chelonian, {
    board,
    operations: { [fight.id]: { targetRef: BOARD_ID_START } },
  });
  assert.match(invalid.inputWarnings[0], /not a legal candidate/);

  const resolved = createDemoState(plan, chelonian, {
    board,
    operations: { [fight.id]: { targetRef: BOARD_ID_START + 1 } },
  });
  const result = applyPlan(plan, resolved);
  const alpha = result.state.objects.find((object) => object.id === 1);
  const target = result.state.objects.find((object) => object.id === BOARD_ID_START + 1);
  assert.equal(target.damage, effectivePT(result.state, alpha).power);
  assert.equal(alpha.damage, effectivePT(result.state, target).power);
});

check('board objects reject non-permanents and unknown cards are not invented', () => {
  const instant = {
    name: 'Lightning Bolt', type_line: 'Instant', oracle_text: '',
  };
  assert.equal(boardObjectFromCard(instant, BOARD_ID_START, {}), null);
  assert.equal(boardObjectFromCard(boardElf, BOARD_ID_START, {
    controller: 'opponent', zone: 'battlefield',
  }).controller, 'opponent');
});

check('session state carries board changes to the next ability', () => {
  const card = {
    name: 'Test Walker', type_line: 'Artifact',
    oracle_text: '{T}: Put a charge counter on this artifact.\n{2}, {T}: This artifact deals 1 damage to any target.',
  };
  const { groups } = buildActivationPlans(analyzeCard(card.oracle_text, card.name));
  const first = groups[0].plan;
  const second = groups[1].plan;
  const state = createDemoState(first, card);
  const applied = applyPlan(first, state).state;
  const session = serializeState(applied);
  const next = createDemoState(second, card, { session, operations: { 2: { targetRef: 12 } } });
  const source = next.objects.find((object) => object.name === card.name);
  assert.equal(source.counters.charge, 1);
  const result = applyPlan(second, next);
  const bruiser = result.state.objects.find((object) => object.id === 12);
  assert.equal(bruiser.damage, 1);
  assert.equal(result.trace.find((entry) => entry.type === 'DAMAGE')?.status, 'applied');
});

check('the viewer puts a Scryfall permanent on the battlefield as its own source', () => {
  const card = {
    name: 'Coalition Relic',
    type_line: 'Artifact',
    oracle_text: '{T}: Put a charge counter on this artifact.',
  };
  const { groups } = buildActivationPlans(analyzeCard(card.oracle_text, card.name));
  const plan = groups[0].plan;
  const state = createDemoState(plan, card);
  const source = state.objects.find((object) => object.name === card.name);
  assert.ok(source);
  assert.equal(source.zone, 'battlefield');
  assert.deepEqual(source.types, ['artifact']);
  const operation = plan.immediate.find((op) => op.type === 'PUT_COUNTER');
  assert.deepEqual(boundTarget(state, operation.id, 'target'), [source.id]);
  assert.deepEqual(boundTarget(state, operation.id, 'source'), [source.id]);
  assert.deepEqual(state.counterTargetRefs[operation.id], [source.id]);

  const instant = {
    name: 'Lightning Bolt', type_line: 'Instant',
    oracle_text: 'Lightning Bolt deals 3 damage to any target.',
  };
  const instantPlan = buildResolutionPlan(analyzeCard(instant.oracle_text, instant.name));
  const instantState = createDemoState(instantPlan, instant);
  assert.equal(instantState.objects.some((object) => object.name === instant.name), false);
});

const divinationCard = await loadCard('Divination');
check('numeric draw wordings record an empty-library attempt out of band', () => {
  const card = divinationCard;
  assert.equal(card.oracle_text, 'Draw two cards.');
  const plan = planFor(card);
  const operation = plan.immediate.find((entry) => entry.type === 'DRAW');
  assert.equal(operation.params.count, 2);
  const state = createState({
    objects: [{
      id: 1, name: 'Last Card', controller: 'you', zone: 'library',
      types: ['instant'],
    }],
    playerRefs: { [operation.id]: 'you' },
  });
  const { state: resolved } = applyPlan(plan, state);
  assert.equal(resolved.objects[0].zone, 'hand');
  assert.deepEqual(takeDeckOutAttempts(resolved), ['you']);
  assert.deepEqual(takeDeckOutAttempts(resolved), []);

  const empty = applyPlan(plan, createState({
    objects: [{
      id: 2, name: 'Opponent Card', controller: 'opponent', zone: 'library',
      types: ['instant'],
    }],
    playerRefs: { [operation.id]: 'you' },
  }));
  assert.deepEqual(takeDeckOutAttempts(empty.state), ['you']);
  assert.equal(empty.state.objects[0].zone, 'library');
});

const leylineCard = await loadCard('Leyline of Sanctity');
const stopThatCard = await loadCard('Stop That');
const mindSpiralCard = await loadCard('Mind Spiral');

check('"each player draws a card" uses both libraries', () => {
  const plan = buildResolutionPlan(analyzeCard(
    'When this creature dies, each player draws a card.', 'Friendly Teddy',
  ));
  const operation = plan.immediate.find((entry) => entry.type === 'DRAW');
  assert.ok(operation);
  assert.equal(operation.params.count, 1);
  const state = createState({
    objects: [
      { id: 1, name: 'Your Last', controller: 'you', zone: 'library', types: ['instant'] },
      { id: 2, name: 'Opponent Last', controller: 'opponent', zone: 'library', types: ['instant'] },
    ],
  });
  const { state: resolved } = applyPlan(plan, state);
  assert.equal(resolved.objects[0].zone, 'hand');
  assert.equal(resolved.objects[1].zone, 'hand');
  assert.deepEqual(takeDeckOutAttempts(resolved), []);
});

check('player keyword wordings are derived only from exact measured lines', () => {
  assert.deepEqual(playerKeywordsFrom(leylineCard.oracle_text), ['you have hexproof']);
  assert.deepEqual(playerKeywordsFrom('Hexproof\nShroud'), []);
  assert.deepEqual(playerKeywordsFromName('Ivory Mask'), ['you have shroud']);
  assert.deepEqual(playerKeywordsFromName('Lightning Bolt'), []);

  const state = createState({
    objects: [{
      id: 1, name: 'Leyline of Sanctity', controller: 'opponent',
      zone: 'battlefield', types: ['enchantment'],
    }],
  });
  const keywords = playerKeywordsInState(state, 'opponent');
  assert.deepEqual(keywords, ['you have hexproof']);
  assert.equal(canTargetPlayer('opponent', { controller: 'you' }, keywords), false);
  assert.equal(canTargetPlayer('opponent', { controller: 'opponent' }, keywords), true);
  assert.equal(canTargetPlayer('opponent', { controller: null }, keywords), false);
  assert.equal(canTargetPlayer('you', { controller: 'you' }, []), true);
});

check('player-target announcements exclude players with hexproof', () => {
  assert.equal(stopThatCard.oracle_text.startsWith('Target player discards a card.'), true);
  const plan = planFor(stopThatCard);
  const state = createState({
    objects: [
      boardObjectFromCard(leylineCard, BOARD_ID_START, { controller: 'opponent' }),
      {
        id: 2, name: stopThatCard.name, controller: 'you', zone: 'stack', types: ['instant'],
      },
    ],
    life: { you: 20, opponent: 20 },
    stack: [{ id: 'cast-1', name: stopThatCard.name, controller: 'you', sourceId: 2, targets: {} }],
    castId: 'cast-1',
  });
  let offered = [];
  const announced = announceTargets(plan, state, {
    choose: ({ candidates }) => {
      offered = [...candidates];
      return candidates[0] ?? null;
    },
  });
  assert.deepEqual(offered, ['you']);
  assert.equal(Object.values(announced.playerTargets)[0], 'you');
});

check('an explicit target player ref cannot bypass hexproof', () => {
  const plan = planFor(mindSpiralCard);
  const draw = plan.immediate.find((operation) => operation.type === 'DRAW');
  assert.ok(draw);
  const makeState = (playerRef) => createState({
    objects: [
      boardObjectFromCard(leylineCard, BOARD_ID_START, { controller: 'opponent' }),
      { id: 3, name: 'Your Card', controller: 'you', zone: 'library', types: ['instant'] },
      { id: 4, name: 'Opponent Card', controller: 'opponent', zone: 'library', types: ['instant'] },
    ],
    life: { you: 20, opponent: 20 },
    playerRefs: playerRef ? { [draw.id]: playerRef } : {},
  });
  const blocked = applyPlan(plan, makeState('opponent')).state;
  assert.equal(blocked.objects.find((object) => object.id === 3).zone, 'library');
  assert.equal(blocked.objects.find((object) => object.id === 4).zone, 'library');

  const allowed = applyPlan(plan, makeState('you')).state;
  assert.equal(allowed.objects.find((object) => object.id === 3).zone, 'hand');
});

check('the viewer rejects a player target protected by hexproof', () => {
  const plan = planFor(stopThatCard);
  const operation = plan.immediate.find((entry) => /target player/i.test(entry.actionText));
  const viewer = createDemoState(plan, stopThatCard, {
    board: [boardObjectFromCard(leylineCard, BOARD_ID_START, { controller: 'opponent' })],
    operations: { [operation.id]: { playerRef: 'opponent' } },
  });
  assert.match(
    viewer.inputWarnings.join(' '),
    /player opponent is not a legal candidate/,
  );
});

console.log(`\n${passed} checks passed`);
