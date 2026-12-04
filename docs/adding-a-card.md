# Making a card play (a practical guide)

Most contributions are "card X doesn't work". This guide is the loop the
existing engine was built with: **measure first, cite the rule, change the
smallest thing, add a check.** Read [architecture.md](architecture.md) first
for the layers; [engine.md](engine.md) is the reference for what the engine
already models.

## 1. Find out what the engine thinks of the card

**Deck check (UI).** Start the game (`node scripts/serve-game.js`), open
`New game…`, and paste a list containing the card. The report lists every
card the engine can't cast, with the reason, and notes on triggers, costs and
abilities it won't offer. The report comes from `checkDeck()` in
`game/decks.js`, which calls `cardSupport(card)` in `game/engine.js` for each
card. The same call is available as `POST /api/deck/check`.

**`cardSupport()` directly.** For one card, a throwaway script is quicker. Save
this as `probe-card.mjs` at the repository root (don't commit it):

```js
import { loadCatalog } from './src/catalog.js';
import { cardSupport, __plansFor } from './game/engine.js';

const catalog = await loadCatalog('data/oracle-cards.jsonl.gz');
const card = catalog.get(process.argv[2]);
if (!card) throw new Error(`No card named ${process.argv[2]}`);
console.log(card.oracle_text);
console.log('support:', JSON.stringify(cardSupport(card)));
const plans = __plansFor(card); // spell, spellCost, modal, additionalCosts, abilities, triggers, triggerGroups, unsupportedSpell
for (const op of [...plans.spell.immediate, ...plans.spell.layers.flatMap((layer) => layer.operations)]) {
  console.log(op.id, op.type, JSON.stringify(op.params));
}
```

```powershell
node probe-card.mjs "Mind Rot"
```

Double-faced cards are keyed by their full name
(`"Delver of Secrets // Insectile Aberration"`).

**The core's view.** `node scripts/probe-resolution.js "Card Name"` prints the
resolution plan (layers, immediate actions, replacements, excluded `UNKNOWN`
effects); `node scripts/probe-effects.js "Card Name"` prints the effect graph.
An `UNKNOWN` effect means the vocabulary (`src/vocabulary.js`) doesn't
recognize the wording at all; see [resolution-core.md](resolution-core.md).

**Playable is not the same as correct.** `cardSupport()` says a card can be
offered; it does not promise every word is modelled. Example: Mind Rot
reports `{"playable":true,"notes":[]}` and its plan is a single `DISCARD`, yet
when measured it resolved without its effect (see
[engine.md](engine.md#safety-net-for-unmodelled-text)). Always cast the card
and check the resulting state.

## 2. Read the reason

The usual reasons, and where they come from in `game/engine.js`:

| Reason / symptom | Where |
|---|---|
| `Unknown card` | not in the catalog (name typo, or a face name) |
| `Split cards are not modelled`, face notes | `cardSupport()`, multi-face handling |
| `Cost symbols not modelled: ...` | `parseCost()` |
| `Aura spells (enchant targeting) are not modelled` | `plansFor()` (`unsupportedSpell`) |
| `Not modelled: <operation> is not modelled` | `unsafePlan()` hit an `UNSAFE_OPERATION_TYPES` entry |
| `Not modelled: library searches / per-player amounts / its amount (...)` | other checks in `unsafePlan()` |
| `Not modelled: its effect is not recognized` | the plan is empty (the core found no operation) |
| `Trigger not modelled: "..."` | the trigger event isn't one `triggerEventModelled()` recognizes |
| `Trigger condition not modelled` | `interveningCondition()` (603.4) |
| `Trigger not modelled (...)` | `triggerUnsupported()` |
| `Ability not offered (...)`, `Cost not modelled`, `Restriction not modelled` | activated abilities, see [Costs](engine.md#costs-and-mana) |
| `Can't attack or block: ...` | `unsupportedCombatFrom()` |
| The card is offered but does the wrong thing | the core's plan is wrong for this wording; see step 3 |

## 3. Choose the smallest fix

In order of preference:

1. **The core misreads a common shape.** If the wording is a family (many
   cards), fix or extend the pattern in `src/vocabulary.js` /
   `src/apply-resolution.js` and add a check in `scripts/test-resolution.js`.
   Measure the family first with `node scripts/find-patterns.js --grep "..."`
   so you know how many cards change. The core's defaults must not change for
   the viewer (`/api/card`).
2. **The game layer can complete the plan.** Some fixes live between the core
   and the game: splitting compound operations (the analyzer gaps in
   [engine.md](engine.md#choices-while-resolving)), adding a recognized
   trigger event or intervening condition, a cost shape, an activation
   restriction.
3. **A scripted wording.** When the core's plan for one exact wording is wrong
   or incomplete, the engine carries the wording out itself, matched by exact
   text (regular expressions over the whole effect), never by card name alone:
   - `scriptOf(text)` recognizes scripted spell effects and activated-ability
     effects (reveal-until-to-battlefield, Kaboom!, per-player amounts, Wheel
     of Misfortune, Chaos Warp, control changes, ...);
   - `spellScript(card)` applies `scriptOf` to a non-permanent spell's text
     (a permanent's text is abilities, never a spell effect);
   - `TRIGGER_SCRIPTS` (read by `triggerScript()`) lists scripted triggered
     abilities;
   - `scriptedQuestions(state, item)` asks the questions the core doesn't
     (Valakut Awakening, keyword-counter choices, ...);
   - `resolveScript(state, item)` performs a scripted effect when the stack
     item resolves.
   A spell or ability with a script skips the `unsafePlan()` check (the game,
   not the core, carries it out: see `cardSupport()`), and `gameHandledIds()`
   exempts the individual operations the game performs itself (the
   stack-target wordings, Tibalt's Trickery, Deflecting Swat's free cast).
4. **Keep it out.** If an operation is measured to go wrong and can't be fixed
   now, add its type to `UNSAFE_OPERATION_TYPES` (or a check to `unsafePlan()`)
   with a comment saying what was measured. The card then isn't offered and
   the deck check explains why. Never let the engine guess: the project's rule
   is "not offered" over "half done".

## 4. Cite the rule verbatim

Every rules behaviour in the engine cites the Comprehensive Rules by number,
quoted in English, in the code comment and in the docs, e.g.:

> 704.5f: "If a creature has toughness 0 or less, it's put into its owner's
> graveyard."

Quote the current rules text exactly; don't paraphrase inside the quotes.
When the rule is a measurement ("3,636 English cards contain `draw`"), say how
you measured it so someone can re-run it.

## 5. Add a check to `scripts/test-game.js`

Tests are plain `check(title, fn)` calls with `node:assert/strict`; there is
no framework. Useful helpers at the top of the file: `act()` (applies and
asserts no error), `reject()` (asserts an error and an unchanged state),
`actionOf()`, `advanceTo(state, step)`, `putInHand()`, `putOnBattlefield()`,
`passes()`, `resolveStack()`. Further down, `phaseOneGame(deck)` builds a game
with your cards in the library and `settle()` passes until the stack is empty
or someone must decide (put new checks after their definitions). A typical
check:

```js
check('702.34a flashback casts from the graveyard and exiles it', () => {
  let game = phaseOneGame([{ name: 'Faithless Looting', count: 1 }]);
  const looting = putInHand(game, 'Faithless Looting', 'you');
  game = advanceTo(game, 'main1');
  game.game.pools.you = ['{R}'];
  game = settle(act(game, actionOf(game, (entry) => entry.objectId === looting.id)));
  // ... answer the discard, then assert zones, life, the log ...
});
```

Name the check after the rule it proves. Also assert what must **not** happen
(the card is not offered, the opponent's cards are not candidates, ...). If
the card is in a sample deck, `cardSupport()` should return
`{ playable: true, notes: [] }` for it; there are checks that assert exactly
that for the sample decks.

Run `node scripts/test-game.js` (and `node scripts/test-resolution.js` if you
touched `src/`). Both take minutes; both must end with every check passing.

## 6. Update the docs

Add what changed to [engine.md](engine.md) or
[measurements.md](measurements.md) with the rule numbers and the measured
counts, and update the test count if you added checks.
