# MTG — Card template miner

Proof of concept for measuring how many Magic cards can be implemented
**without AI**, by detecting repeated rules text and turning it into templates.

The program does not play Magic. It downloads public Scryfall data, cleans card
text, and groups cards that share the same rule.

## Requirements

- Node.js 18 or newer (tested with Node 26).

## Usage

```powershell
git clone https://github.com/TomasGranda/kitchen-table-mtg.git
cd kitchen-table-mtg
npm run fetch     # download ~26 MB of Scryfall data (not kept in the repository)
npm run analyze   # generate data\report.json and data\report.md
```

You can also do both at once with `npm run run`.

## What it does

1. `scripts/fetch-scryfall.js` queries the Scryfall API and downloads the
   *Oracle Cards* bulk file (compressed JSONL, one card per Oracle ID).
2. `scripts/analyze-templates.js` filters Commander-legal cards, strips
   parenthesized reminder text, replaces proper names, numbers and mana
   symbols with markers, and groups cards by signature.

## Effect engine

On top of the template miner there is a first engine that splits each card
into effects and builds a dependency graph:

- `src/segment-effects.js`: splits text on periods, line breaks and bullets
  without breaking parentheses, quotes or abbreviations.
- `src/vocabulary.js`: recognizes minimal patterns (`DRAW`, `PUT_COUNTER`,
  `TARGET`, `OPTIONAL`, `THEN`, `If you do`, …) and builds the graph.
- `scripts/probe-effects.js`: runs the engine against real cards.
- `scripts/find-patterns.js`: mines repeated shapes among unrecognized effects.

```powershell
node scripts/probe-effects.js                          # global statistics
node scripts/probe-effects.js "Keldon Raider"          # one card's graph
node scripts/find-patterns.js --top 25 --min 20        # unrecognized shapes
node scripts/find-patterns.js --prefix 3 --top 20      # group by first words
node scripts/find-patterns.js --grep "exile"           # filter by text
node scripts/find-patterns.js --shape "target creature"  # cards for one shape
node scripts/find-patterns.js --out data/patterns.json # save everything
node scripts/analysis-by-year.js             # UNKNOWN by year (released_at)
node scripts/analysis-first-print.js         # UNKNOWN by first-print year
node scripts/analysis-first-print.js --refresh  # rebuild the cache from Scryfall
node scripts/incomplete-cards.js             # cards one effect from complete
node scripts/incomplete-cards.js --keywords  # all loose keyword lines
node scripts/incomplete-cards.js --top 40    # more shapes and broken chains
```

On this machine `npm` is blocked by PowerShell policy ("script execution is
disabled"). Run everything with `node scripts/...` directly.

`analysis-first-print.js` streams Scryfall's *all_cards* bulk file (without
saving the 389 MB) and caches only `data/first-print-year.json`, the first
print year for each `oracle_id`. That year differs from `released_at` in
`oracle_cards`, which is a representative print and is sometimes modern.

`find-patterns.js` normalizes numbers, mana symbols, card names and quotes to
markers (`@n`, `@m`, `@c`, `@q`), groups by shape and suggests a starting
regex. Always review the regex by hand.

Segments that are only reminder text become `REMINDER` and are excluded from
the denominator: they are not effects.

Stat lines that the segmenter cuts as if they were effects (`3/3`,
`{TK}{TK} — 3/3`, `LEVEL 1-2`) become `PROPERTY` with `power`/`toughness` or
`from`/`to`. They are not actions either.

### Conceptual resolution plan

`src/resolution.js` is the first step towards layers. It does **not** play the
game: it takes an effect graph and returns a read-only plan with six buckets:

- `layers`: continuous effects grouped into layers 1–8, with 7a–7e sublayers;
- `immediate`: one-shot actions, ordered by dependency depth;
- `staticText`: keyword lines, properties and restrictions;
- `definitions`: standalone `X_DEFINITION` nodes;
- `replacements`: effects deferred by a `REPLACEMENT` dependency or by
  replacement wording (`would ... instead`, `would ... prevent`);
- `excluded`: `UNKNOWN` effects, kept visible but never executed.

`OPTIONAL_PAY_COST`, `ALTERNATE_COST` and `COPY_SPELL` are immediate actions,
not continuous effects. Only counters whose wording contains a P/T pair or
"power and toughness" reach sublayer 7d; a `BECOME` node with "copy" goes to
layer 1, and a status change
such as "becomes tapped" stays immediate. Layer 3 is empty because no
text-changing pattern has been added yet.

One effect can span several layers. A `GAIN_KEYWORD` secondary token adds a
layer-6 operation while `PUMP` keeps 7c, and a `BECOME` node such as
`"you may have it become a 0/0 Elemental creature until end of turn"` adds a
7b base-P/T operation next to its layer-4 type change. Token-derived
operations reuse the parent effect id and carry a `source` marker. Generic
`KEYWORD` tokens are deliberately ignored: they also match keyword costs and
reminder text.

Dependencies that cross layers are reported in `crossLayerDependencies` and
are **not** used to reorder layers: applying effects in layer order is a
separate step. Choice-gated nodes are flagged with `requiresChoice`.

```powershell
node scripts/probe-resolution.js                   # global layer summary
node scripts/probe-resolution.js "Blizzard Brawl"  # one card's plan
node scripts/probe-resolution.js "Gogo"            # every matching card
```

Across all 32,643 cards: 11,526 layer operations, 35,980 immediate actions,
20,905 static text entries, 194 definitions, 785 replacements, 2,047 excluded
effects and 9 cross-layer dependencies. `CREW` and `COST_MODIFIER` lines are
static text, not one-shot actions. A cost or a quoted ability that merely
mentions prevention stays with its own type; the effect is deferred only when
the replacement wording belongs to that effect.

### Minimal application

`src/apply-resolution.js` takes a plan and a small state and returns
`{ state, trace, summary }`. The input state is cloned. It runs three phases:
choice givers, layer operations, then one-shot actions. `THEN` and
`PREVIOUS_NOT_DONE` gates apply only to one-shot actions, so layer operations
keep the fixed layer order; `CHOICE_MADE` gates work in every phase.

`choose(request)` is injectable. `deterministicChoose` takes the first
candidate (two when `multiple` is set), which keeps tests repeatable.

`applyPlan(plan, state, { stopAfter: n })` stops after `n` attempted operations
and returns the prefix trace plus the state at that point. Every attempted
operation counts, including guard and gate skips and unsupported operations, so
prefixes are identical to the corresponding slice of a full run. The default is
unbounded, so existing callers are unchanged. This is the hook used by the local
web app to replay a plan one operation at a time.

### Local resolution viewer

`scripts/serve-app.js` serves a dependency-free static app on
`http://localhost:4173` (`PORT` overrides the port):

```powershell
node scripts\serve-app.js
```

The starting card list comes from `app/cards.js`: cards already used by the
regression suite, with the explicit fixture inputs from `app/fixture.js`. The
server also indexes all English names in `data/oracle-cards.jsonl.gz` and
exposes `/api/search?q=...`; picking a result builds and caches that card's
payload on demand through `/api/card?name=...`. Added names are kept in
`localStorage` and restored on reload. Plans are grouped by ability root, and
the **Ability** selector replays one independent ability at a time.

The page shows the plan, a board with life totals, zones, counters and status,
the current operation with its `params`, and the resulting `flags` and raw
state. `Next`, `Prev`, `Reset`, `Auto play`, the arrow keys and clicking a plan
row all move to a step. A step is a `stopAfter` replay from the initial state,
so the displayed state is the real engine state at that point rather than a
guess.

The fixture supplies explicit inputs only where the wording leaves a real
decision open (an unbound ``any target``, a countered spell's controller, coin
outcomes, reveal sources, pile assignments, copy sources and so on). Printed
amounts and text-derived targets such as ``each creature and each player`` are
left to the engine, so a blanket target or amount override cannot silently
change a card's result. The viewer is a state inspector, not a full game loop:
it does not run turns, priority or combat.

`announceTargets(plan, state, { choose, castId })` clones the state and fills
stable target slots without applying anything. `applyPlan` reads those slots,
so the same target is reused at resolution instead of being chosen again. Slots
are scoped by `castId`, so two copies of the same spell do not collide. If a
bound target becomes illegal before resolution, it is dropped rather than
silently replaced by a new choice. Calling `applyPlan` directly still chooses
at resolution.

`castPlan(plan, state, { choose, castId })` is the full path: announce targets,
pay recognized cast costs, then resolve. It adds a `cast` phase to the trace.
Right now the only recognized cost is `Kicker—Sacrifice ...`; other cost
wordings are left to the caller instead of being guessed. Paying that cost sets
`flags.kicked`, so a guard such as "If this spell was kicked, ..." gates the
extra effect. A direct `applyPlan` call without that flag keeps the old
resolution-only behavior. Mixed "target player or planeswalker" targets still
select their object part at resolution.

Operations without a handler are recorded as `unsupported` instead of being
guessed. Replacement effects never reach the engine: they stay in the plan's
`replacements` bucket. Against a synthetic state with ordinary multi-letter
names, 48,404 operations apply, 618 are gated off and 3,422 are unsupported.
The count dropped from 47,803 when anaphoric life loss stopped being charged
to `you` by default: those cases are now `unsupported` instead of wrong. The
synthetic names matter: short names such as `A` used to match substrings
inside words like "artifact" and inflate the unsupported count. The same
fixture also omits the card being defined, so characteristic-defining abilities
such as *Phyrexian Broodstar* look `unsupported` there even though they apply
once the named creature is in the state (518 applied / 133 unsupported with
that object present).

Amounts can be resolved from numeric parameters, `[COUNT:...]` markers and
known state values (`its power`, `the number of cards in your hand`, counters
on an object, `that much`, `twice the number of ...` and an explicit `manaValue`).
Explicit `X` definitions
also resolve `[POWER:name]`, `[MAX_POWER:creatures you control]`,
`[LIFE_GAINED]`, `[LIFE_TOTAL]` and a few unambiguous COUNT phrases. Unpaid
`X`, mana-value `X`, token copies and definitions the state cannot know stay
`unsupported`. A named `X` prefers the object the effect is acting on, then an
unambiguous reference; if several objects share the name and none is singled
out, the amount stays `unsupported` instead of taking the first match. Life
amounts such as `its toughness` use the last unambiguous acted-on object
(`lastChosen`, then `lastActor`), so a destroy followed by a life gain resolves
from the destroyed creature. Life loss also resolves the player: `you`,
`each opponent`, a declared `target player` and `its controller` (from the
last acted-on object) all charge the right player, and a player announced at
cast time is reused at resolution instead of being chosen again. A trigger
whose object is not modeled, or `that player` with no bound or previously
chosen player, stays `unsupported` instead of charging the wrong player.
Target resolution ignores
the `where X is ...` clause, so a name or type mentioned only in the definition
does not become a target.
Damage targets distinguish
players from objects, and `each` effects hit every matching object. Replacement
wording such as "deals double that damage instead" is deferred in the plan
instead of being applied. Attachments are
tracked on the object (`attachedTo`) and on the host (`attachments`); `ATTACH`
and `UNATTACH` now apply against Equipment and Auras. `ENTERS_ATTACHED` has two
anaphoric objects ("it" and "that creature"), so it needs
`enterAttachments: { [operationId]: { objectId, hostId } }`; both ids must be
existing battlefield objects and the first must be an Equipment or Aura. It then
writes `attachedTo`, `attachments` and `flags.entersAttached`, and a declined
entrance choice leaves the branch closed. Counters are stored by
name: any signed P/T pair (`+2/+2`, `-0/-1`, `+1/+0`) changes the corresponding
power and toughness per counter; named counters such as `intervention`, `charge`
or `don't` only update `object.counters`. Removing more counters than present
clamps at zero, and removing a negative P/T counter restores the corresponding
stat. Counter targets the text cannot resolve alone are supplied with
`createState({ counterTargetRefs: { [operationId]: [1] } })`, where every number
must be an existing object id; unresolved `X` or `up to X` needs an `amounts`
entry, never a guessed one. `DISTRIBUTE_COUNTERS` needs a caller-supplied split:
`createState({ counterDistribution: { [operationId]: { 1: 1, 2: 1 } } })`. Every
key must be an existing object id, every value a non-negative integer and the
sum must equal the count in the text (or the explicit `amounts` entry for `X`);
the engine never invents a split. `MOVE_COUNTERS` uses
`createState({ counterMoves: { [operationId]: { from: 1, to: 2, counters: { '+1/+1': 2 } } } })`:
`to` must be an existing battlefield object, `from` an existing object id or a
label such as `"its"` for a creature that already left the battlefield, and
`counters` a name/count map with non-negative integers. When `from` is in the
state, a count above the source or anything but the full amount for *"all"* is
`unsupported`; the engine subtracts from the source, adds to the destination and
updates P/T for `+1/+1` and `-1/-1`. `DOUBLE_COUNTERS` names its objects with
`counterTargetRefs`: a named counter becomes twice its current count, and
*"each kind of counter"* doubles every key already in `object.counters`. P/T
counters also update power and toughness. Wordings such as *"this enchantment"*
or *"any number of target permanents"* are not resolved by the engine, so an
absent or invalid ref stays `unsupported`. An anaphoric `REMOVE` such as *"remove
them all"* needs both `counterTargetRefs` and
`createState({ counterRemovals: { [operationId]: { counter: 'tide', all: true } } })`.
The kind and the all-or-nothing choice are caller inputs; without them no
counters are removed and no game result is claimed. Characteristic-defining
abilities in layer 7a already write both values to the named creature. Devotion
definitions take their final value from `characteristicValues` rather than being
computed, while a life-gain wording or a mana-value comparison swallowed into a
`PROPERTY` marker is recorded in `flags.propertyInstructions` without moving
cards or changing P/T. `BECOME` now works in immediate actions as well as
layers: a plain "becomes a copy" needs the same explicit `copy-target` and
`copy-source` bindings as `COPY_CARD`, while a P/T "becomes equal to" or a
guarded "if ... becomes ..." is recorded in `flags.becomeInstructions` with
`into`, `duration`, `layer` and the wording. No combat relation, condition or
referential P/T is inferred, and no gate opens. `ROUND_UP` is recorded in
`flags.roundingInstructions` with `rounding` and the wording. It qualifies other
effects but does not recompute half-life, half-hand or half-P/T values, and it
does not mark a choice. A `PUMP` definition is now recovered even
when a keyword clause sits between the P/T and `where X is ...` (*Sigardian
Zealot*), but most remaining `PUMP` cases need mana-spent tracking, event
counters such as "cards revealed this way", or a card's mana value. The largest
remaining unsupported families are `DAMAGE`, `CREATE_TOKEN`, `PUMP` and
`GAIN_LIFE`.

Read-only information and game flags are now recorded rather than left
`unsupported`: revealing the top of a library or a hand (including `each
player`), looking at the top or bottom of a library, becoming the monarch,
taking an extra turn, and unconditional game results. Conditional wins and
losses and unbound `that player` references remain `unsupported` instead of
being guessed. The generic `REVEAL` handler covers hand and library
reveals: a named card type or subtype, a color filter, `your hand`, `the cards
in your library` and top-card counts. Draft, random, sideboard, planar-deck,
outside-the-game and anaphoric reveals need their contents supplied with
`createState({ revealSources: { [operationId]: ['a card name', 3] } })`. Numbers
must be existing object ids; strings are labels for objects the state does not
model. The engine records the supplied list in `state.choices` and
`state.flags.revealed` without reconstructing a library, hand or draft pile.
Random (`params.random`) and anaphoric (`that card`, `this card`, `it`, `them`)
reveals are outcomes and do not set `choiceMade`; a reveal the text presents as
a decision does, so it can open a later `CHOICE_MADE` gate. An unbound object
reference still needs `playerRefs`, and an invalid id stays `unsupported`.
`REVEAL_CHOICES` records *"those numbers are revealed"* or *"those choices are
revealed"* in `state.flags.revealedChoices` with `what` and the wording. The
secret choices are caller decisions, so the reveal never reconstructs the hidden
numbers or objects and never marks a choice. `GUESS_NUMBER` records the whole
minigame instruction in `state.flags.guessNumberInstructions` with `who`,
`guess`, `then` and the wording. It never chooses a guess, reveals the answer,
evaluates right or wrong, moves a card or changes life, so a gated branch such as
*"If they guessed wrong"* stays closed.

`REVEAL_UNTIL` keeps evaluating descriptors whose truth is readable from
types, subtypes and colors. Conditions the engine cannot evaluate — `X`,
"chosen", "shares", mana values, custom qualifiers such as "shiny" — need the
whole revealed sequence supplied with
`createState({ revealUntilSources: { [operationId]: [1, 'a card name'] } })`.
Numbers must be existing object ids and strings are labels; the caller's order
is the outcome, including cards an earlier operation has already moved. The
list is written to `state.choices` and `state.flags.revealed` with no
`CHOICE_MADE` mark, and a missing or invalid list stays `unsupported`.

`REVEAL_CARD` covers *"you may reveal it"* and *"You may reveal that card"*.
Unlike a plain anaphoric reveal, this is a decision: the caller supplies the
card that became visible through the same `revealSources` map. The list is
recorded in `state.choices` and `state.flags.revealed` and the operation sets
`choiceMade`, so a later *"If you do"* branch opens. Because the decision is
resolved in the `choice` phase, it also precedes effects the plan places in
`layer`. Without a supplied card the operation stays `unsupported` and the
gated effect is `skipped`; the engine never resolves "it" to a card or assumes
the branch was taken. `REVEAL_OPENING_HAND` follows the same contract for
*"You may reveal this card from your opening hand"*: `revealSources` must name
an existing object in `hand`, the choice is resolved in the `choice` phase and
`choiceMade` opens the following *"If you do"* effect. A missing or out-of-zone
source stays `unsupported`.

`LOOK_TOP` records *"you may look at the top card of your library"* in
`flags.lookAtPermissions` with `what: 'top of library'` and the wording. It
claims no card was seen, writes no `state.choices` entry and adds the operation
to `lookOutcomeIds`, so no `CHOICE_MADE` gate opens.

`LOOK_AT` over a zone the state does not model has two forms. An ongoing
"you may look at ..." permission is recorded verbatim in
`state.flags.lookAtPermissions` with the operation id, the parsed `what` and the
effect text; it does not claim any card was seen. A one-shot look needs its
hidden contents supplied with
`createState({ lookAtSources: { [operationId]: [1, 'a card name'] } })`; numbers
must be existing object ids and strings are labels. The list is written to
`state.choices` and `state.flags.lookedAt`, and an unknown id stays
`unsupported`. Neither form opens a `CHOICE_MADE` gate: looking gathers
information rather than making a decision (`state.lookOutcomeIds`). Library
looks keep using the existing top/bottom peek.

Coin flips are random outcomes, not player choices. Results go to
`state.coinFlips` and never to `choiceMade`, so they cannot open a `CHOICE_MADE`
gate. A handler asks `choose({ kind: 'coin', candidates: ['heads', 'tails'],
count })`; the default chooser supplies no result, so a flip is `unsupported`
and its `If you win/lose the flip` branches are gated off rather than guessed.
A caller-provided chooser can return `heads`, `tails`, or an array for multiple
coins, and both branches then resolve from the recorded result. Per-object,
repeating, optional and per-player flips cannot be handled that way because the
text does not say how many results to record or which player owns each one.
They use an explicit input instead:
`createState({ coinFlipOutcomes: { [operationId]: ['heads', 'tails'] } })`.
An entry may also be `{ player, result, objectId }`; `player` must be a key of
`state.life` and `objectId` an existing object, otherwise the flip stays
`unsupported`. The engine records the supplied sequence as given: it never
picks a stop condition for `until you lose a flip`, a player for `for each
player`, or a count for `Flip X coins`. Explicit outcomes never set
`choiceMade`. `Destroy each creature whose coin comes up tails` and "Each player
whose coin comes up tails sacrifices a creature" read the per-object results
from those entries. When every recorded flip is resolved as heads, the action
is a valid no-op and nothing is moved; an unresolved flip, or a `tails` result
without an `objectId`, stays `unsupported` rather than naming a new target.

`REVEAL_UNTIL` walks the library in order and records every card revealed up to
and including the card that ends the reveal. Conditions are accepted from an
explicit whitelist: card types, type pairs, `nonland permanent`, `historic`,
`basic land`, `non-Human creature`, `nonlegendary creature`, colors and the
subtypes `Shrine`, `Aura`, `Saga`, `Equipment`, `Elf` and `Elemental`. Counts can
be one, two or three. Conditions that need mana value, an unresolved `X`, a
chosen kind, a reference to another object or an unmodeled property (such as
`shiny`) stay `unsupported`. The reveal itself is read-only and does not set
`choiceMade`, so it cannot open a `CHOICE_MADE` gate.

`GOAD`, `DETAIN`, `SUSPECT` and `PHASE_OUT` set `status.goaded`,
`status.detained`, `status.suspected` and `status.phasedOut` on the resolved
objects. Detained permanents are only marked; attacking, blocking and activated
abilities are not simulated. A suspected creature does not gain menace or lose
the ability to block, and a conditional suspect still needs an explicit target.
`REMOVE_FROM_COMBAT` sets `status.removedFromCombat` only on explicitly named
battlefield creatures; it never infers an attacker, a blocker or an *"enchanted
creature"* from the fixture. Targets for the status marks above come from the
chooser for single targets, from every match for collective wording
(`all`/`each`), and from a recorded choice for pronouns; `this creature` uses the
plan's card name. Wordings that need an
unmodeled choice or relation (`that player`, `any number`, `up to that many`,
`enchanted`, `equipped`, `that type`, modal labels) need explicit object ids:
`createState({ statusTargetRefs: { [operationId]: [1, 2] } })`. Every number must
be an existing object id; an invalid ref stays `unsupported` instead of
selecting an arbitrary object. `RING_TEMPTS` increments `flags.ringTempts`
without choosing a Ring-bearer and without setting `choiceMade`. `PUT_STICKER`
needs an explicit object id (`stickerTargetRefs`), and a `name` or `art` sticker
also needs a non-empty label in `stickerValues`. The sticker is appended to
`object.stickers` and to `flags.stickers`; an unknown id or missing label stays
`unsupported` instead of inventing a name or an art.

`CHOOSE_OPTION` asks `choose({ kind: 'option', candidates, player })` and stores
the result in `state.choices`. `For each player` records one result per player.
The plan does not link later bullet effects to the selected option, so this
handler records the decision only; it does not claim that a branch was taken.
Conditional *"choose both instead"* no longer picks both: it records the option in
`flags.chooseOptionPermissions` with `options`, `instead: true` and the wording.
The teamwork or graveyard condition is not modeled, so no choice is written and
no `CHOICE_MADE` gate opens.

`CHOOSE_FROM` handles wordings such as "An opponent chooses one of those piles"
and "that player chooses a color". Piles, revealed sets and other referenced
collections are not modeled, so their members must be supplied explicitly with
`createState({ chooseFromSources: { [operationId]: ['alpha', 'bravo'] } })`.
Numeric entries must be existing object ids; strings are labels such as pile
names or colors. The chooser picks from that list and the answer is stored in
`state.choices`, keyed per player when more than one item is chosen. Unbound
`that player` still needs `playerRefs`, and `X` or `any number` needs an
`amounts` entry. Without candidates, the choice stays `unsupported`; the engine
never reconstructs the referenced collection from the fixture. The separation
itself is supplied with
`createState({ pileAssignments: { [operationId]: { opponent: [[1, 2], [3]] } } })`:
each key must be a player in `state.life`, each pile an array of existing object
ids and the number of piles must match the wording. The split is recorded in
`flags.piles`; no pile is selected downstream and the wording is not resolved to
players or objects by the engine.

`X` paid when casting is another explicit input: `createState({ xPaid: 5 })`.
Without it, "End-Blaze Epiphany deals X damage to target creature." and
"Target creature gets +X/+0 until end of turn." remain `unsupported`; with it,
the amount resolves from the supplied number.
This never borrows a target's power or an object's mana value, and a defined
`xDefinition` still takes precedence.

Referenced mana value is a separate explicit input: `createState({ manaValue: 4 })`.
It resolves "You gain life equal to its mana value." and "That creature gets
+0/+X until end of turn, where X is its mana value", including `xDefinition`
markers. Totals, greatest-value comparisons and conditional references stay
`unsupported`.

Plain token copies use another explicit input:
`createState({ copySources: { [operationId]: source } })`. The source is a
state object id or a descriptor; without one, "Create a token that's a copy of
target creature." stays `unsupported`. The engine creates a battlefield token
owned by you, copies the supplied characteristics and resets damage, counters
and status. Exceptions, random selection and counted copies need the `tokenOverrides`
described below; without one they stay `unsupported`.

`TRANSFORM` uses
`createState({ transformResults: { [operationId]: { 1: face } } })`. `face` must
name a resulting `name` and non-empty `types`, and may supply `subtypes`,
`power` and `toughness`; the caller chooses which battlefield objects changed.
The engine writes only those fields, sets `status.transformed` and records the
object ids in `flags.transformations`. Back faces and conditions such as
*"on their front face"* are not in the state, so an absent or invalid result
stays `unsupported`.

The same `copySources` map handles plain spell copies. The source is a stack
item id or a descriptor; without one, "you may copy that spell" stays
`unsupported`. The engine records a stack entry with `isCopy`, `copyOf` and the
source's targets, owned by you, with no operations resolved. Counted or
conditional copies ("copy it for each time...", "with mana value X", "X times")
need rules the engine does not model, so they are recorded in
`flags.copyInstructions` with `what`, `newTargets` and the wording. No stack
copy is created, no count or `X` is resolved and no `CHOICE_MADE` mark is
written, so a gated "if you do" branch stays closed. `COPY_CARDS` uses the same
`flags.copyInstructions` list for instructions such as *"copy each card exiled
with this enchantment"* and *"copy each of those spells twice"*. The entry
records `what`, `who`, `scope`, `kind: 'multiple'` and the wording. Exiled cards,
stack spells and abilities are not modeled as copy sources here, so no copy is
created, no count is inferred, no target is rewritten and no gate opens.

`CAST_COPY` follows `CAST_SPELL`: it records the permission in
`state.flags.canPlay` without casting. `CHOOSE_NEW_TARGETS_COPIES` asks the
chooser, records the answer in `state.choices` and, when accepted, records the
permission in `state.flags.canChooseNewTargets`. It never rewrites stack
targets; doing so would need explicit replacements the plan does not supply.

Static permissions are recorded without acting on them: `ANY_PLAYER_ACTIVATE`
in `state.flags.anyPlayerActivate` and `CHOOSE_SAME_MODE` in
`state.flags.sameMode`. Neither selects a mode, pays a cost or activates an
ability, and neither sets `choiceMade`, so a later `CHOICE_MADE` gate is not
opened by a permission that was never exercised. `ALTERNATE_COST` works the same
way: `state.flags.alternateCosts` records the operation id, the parsed
`alternative` and the effect text. It does not spend mana, deduct life or turn
"life equal to its mana value" into a number from the fixture, and it opens no
`CHOICE_MADE` gate. `EQUIP` with a restriction or cost reduction is recorded in
`state.flags.equipPermissions` as the operation id, the parsed `what` and the
effect text; reductions also appear in `state.flags.costModifiers`. Nothing is
attached, no mana is spent and no target is chosen. A plain `Equip {3}` remains
static keyword text and is never executed. `VENTURE` records an unconditional
"venture into the dungeon" event in `state.flags.ventures` with the operation
id and effect text. It never chooses a dungeon, enters a room or claims a
completed dungeon, and it opens no `CHOICE_MADE` gate. A venture with an
unmodeled trigger, such as "if a creature died this turn, venture into the
dungeon" (*Zombie Ogre*), is recorded with the extracted `condition` and
`conditionMet: null`; the trigger is never assumed to have fired. `EXPLORE` similarly records an unconditional explore in
`state.flags.explores` with the operation id and effect text. It does not reveal
a card, move a card between zones or place a counter: the keyword's rules are
not in the card text, so expanding them here would invent semantics. An explore
with an unmodeled condition, such as *"if the first letter of its name is found
in the name of the city you're in, it explores"* (*The Local Guides*), is
recorded with the extracted `condition` and `conditionMet: null`; the city name
is never guessed and no card or counter is changed. `CLASH` is handled the same
way: `flags.clashes` records the event and its wording, with no opponent chosen,
no revealed cards and no winner. `EXERT` records the permission in
`flags.exerts`, but it never marks a creature as attacking or as exerted.
`WIN_GAME` and `LOSE_GAME` append to `flags.gameResults`. A conditional ending
needs an explicit boolean in `conditionResults: { [operationId]: true }`; the
condition and its outcome are recorded in `flags.gameConditions`, and a false
outcome records no result. A missing or non-boolean outcome stays `unsupported`;
the engine never evaluates the unmodeled board condition itself. `MANIFEST`
records the event in `flags.manifests` with its id, wording and `what`; it does
not reveal the hidden card, create a face-down creature or perform a following
`then` action. A conditional manifest uses the same explicit `conditionResults`
outcome, and a true outcome also closes a `PREVIOUS_NOT_DONE` gate that depends
on it. `PUT_REST_TO_GRAVEYARD` needs `restSources: { [operationId]: [2, 3] }`
with existing library object ids. It moves only those objects to the graveyard
and records them in `flags.restToGraveyard`; an anaphoric "the rest" is never
inferred from the fixture. `EXTRA_COMBAT_PHASE` appends to
`flags.extraCombatPhases` with its id, count and wording. It does not untap
anything, run a combat step or otherwise simulate the turn structure.
`END_PHASE` appends to `flags.endedPhases` with its id, `phase` and wording. It
does not remove attackers or blockers, exile the stack or advance the turn.
`ASSIGN_DAMAGE` records a static assignment rule in `flags.damageAssignments`
with its `who`, `amount`, `ratherThan` and wording. It never changes power,
toughness or damage already assigned, and it does not evaluate a condition such
as "as long as enchanted creature has vigilance". `ASSIGN_AS_UNBLOCKED` records
*"assign its combat damage as though it weren't blocked"* in
`flags.unblockedAssignments` with `what` and the wording. Combat is not
simulated, so no creature is chosen, no blocker is changed and no damage is
assigned. `REPEAT_PROCESS` records the
instruction in `flags.repeatedProcesses` with `what`, `times`, `for` and the
wording. It never repeats earlier operations, resolves `X` through `xPaid` or
guesses a stop condition; a following `THEN` operation can still run because the
instruction itself is now resolved. `OPEN_ATTRACTION` records the count in
`flags.openedAttractions` without choosing or revealing an Attraction.
`TAKE_INITIATIVE` records the player event in `flags.initiativeEvents` without
moving an initiative card or resolving a room trigger. `CLAIM_PRIZE` records
*"claim the prize!"* in `flags.claimedPrizes`; Attractions and prize outcomes are
not modeled, so no token is created, no Attraction is sacrificed or opened and
no choice is marked. `TIME_TRAVEL` records *"time travel"* in
`flags.timeTravelEvents` with its computed count and wording. Suspend, other
permanents with time counters and the add-or-remove choice are not modeled, so
no counter changes and no choice is marked. `DOES_THE_SAME` records *"does the
same"* in `flags.doesTheSameInstructions` with `who`, `what`, `dependsOn` and the
wording. The earlier action is anaphoric, so it is never repeated: no extra
token, draw or player action is inferred and no gate opens. `SKIP_TURN` records
*"you skip your next turn"* in `flags.skippedTurns` with the player and wording. Turn order is not simulated:
the current turn does not end, no player is advanced and no choice is marked, so
a separate extra-turn permission stays independent. `SKIP_DRAW` records the
permission in `flags.skipDrawSteps` with the player and `thisTurn`; draw steps
are not simulated, so no draw is skipped and no choice is marked, including for
a gated *"If you do, you skip your draw step this turn"*. `PAY_LIFE` needs an
explicit boolean in `costPayments: { [operationId]: true }`. `true` deducts the
parsed or explicit amount and marks `CHOICE_MADE`; `false` records the decline
without that mark, so a gated `CHOICE_NOT_MADE` branch stays available. An `X`
cost still needs `xPaid`, and a missing or non-boolean outcome stays
`unsupported`. `COLLECT_EVIDENCE` uses
`createState({ evidenceCollections: { [operationId]: outcome } })`. For a
collect, `outcome` is `{ cards: [id], total }`: the ids must be existing cards
in that player's graveyard and `total` is the caller-supplied total mana value,
which must be at least the parsed threshold. The cards move to exile, the choice
is recorded and `CHOICE_MADE` opens. A decline is `{ declined: true }`: it is
recorded in `flags.collectEvidenceEvents` with `declined: true` and opens no
gate. An `X` threshold still needs `xPaid`; absent, invalid or too-small input
stays `unsupported`. `LOOK_AT_HAND` reuses `lookAtSources`: numbers must be existing
objects in a hand, strings are labels for unmodeled cards, and an anaphoric or
targeted player can be supplied with `playerRefs`. The contents go to
`state.choices` and `flags.lookedAt` and never open `CHOICE_MADE`.
`CHANGE_TARGET` records the instruction in `flags.targetChangeInstructions` with
`what` and the wording. Stack objects and their original targets are not
modeled, so it never changes a bound target, evaluates an "unless ... pays"
clause or assumes an "if that target is you" condition; it also never marks a
choice. `CHOOSE_BOTH` records *"you may choose both instead"* in
`flags.chooseBothPermissions` as an option; neither mode is selected and no
`CHOICE_MADE` mark is written. `BEGIN_GAME_ON_BATTLEFIELD` records *"you may
begin the game with it on the battlefield"* in `flags.beginGameOnBattlefield`
with `what` and `zone`; starting the game is not modeled, so no card moves and
no choice is marked. `TURN_FACE_UP` records the instruction in
`flags.faceUpTurns` with `what`, `optional` and the wording. Face-down identities
and the exiled-card relation are not modeled, so no object is flipped, no hidden
card is revealed and an optional *"you may turn it face up"* does not mark a
choice. `DRAFT_FACE_UP` records *"Draft this card face up"* in
`flags.draftFaceUpInstructions` with `face` and the wording. Drafting is not
modeled, so no card is drafted, offered or revealed and no choice is marked.
`DRAFT` is different: *"you may draft an additional card from that booster pack"*
is a real decision. The caller's yes-or-no answer is recorded in `choiceMade`,
and a yes records `what` and the wording in `flags.draftPermissions`. No card is
drafted, no pack is passed and no card is moved into a pack; a no leaves the
following *"if you do"* branch closed. `TURN_FACE_DOWN` records the gated draft
consequence in `flags.faceDownTurns` with `what`, `then` and the wording. Draft
packs and face-down draft cards are not modeled, so no object is flipped, no
pack is passed and no card is drafted from it. `PUT_INTO_BOOSTER_PACK` records
*"put this card into that booster pack"* in `flags.boosterPackInsertions` with
`what`, `to` and the wording. No pack is modeled, so no card changes zone and no
pack is selected.

Unbound player references use another explicit input:
`createState({ playerRefs: { [operationId]: 'opponent' } })`. It resolves
"that player loses 1 life" and "its controller loses 2 life", plus bare
pronouns such as "Any player may have Browbeat deal 5 damage to them". A ref
must be a key of `state.life`; an unknown name stays `unsupported`. Without a
ref, anaphoric wording is still never silently assigned to "you".

Characteristic-defining abilities use
`createState({ characteristicValues: { [operationId]: { objectId, power, toughness } } })`.
`objectId` selects an existing object when the card itself is absent from the
fixture; `value` supplies one number for both P/T, while `power` and
`toughness` set only what the effect actually defines. A missing object or
value stays `unsupported`, and a definition of power alone never claims its
toughness clause. Split markers that swallow both halves of a definition (for
example *"Its power is equal to that creature's power and its toughness is
equal to that creature's toughness"*) use the same `characteristicValues`; the
referenced creature or printed value is never reconstructed, and a devotion
reference is never computed: the caller supplies the final `power` or
`toughness`. A layer-7a wording that is not a P/T definition, such as *"That
creature's controller gains life equal to its power"*, is instead recorded in
`flags.propertyInstructions` with `who`, `value`, `layer` and the wording; no
life is gained, no card is returned and no gate opens. A layer-7a
alternative-cost definition such as *"Its harmonize cost is equal to its mana
cost"* only records the wording in `flags.costModifiers`. Color
properties with an unresolvable subject take
`createState({ propertyTargetRefs: { [operationId]: [1] } })`, where every id
must be an existing object; `colorless` sets an empty color list. An invalid
ref stays `unsupported`, and mixed or conditional wordings (devotion, printed
values, life gain, mana-value comparisons) remain `unsupported`.

Referential wordings that cannot be resolved alone use two further explicit
inputs. `createState({ amounts: { [operationId]: 3 } })` supplies a finite
number for "equal to its power", "that much damage", "you gain that much life"
and similar amounts in `DAMAGE`, `GAIN_LIFE` and `LOSE_LIFE`; a separate
`plus` term in the parsed effect is added to the supplied base. `NOTE_LIFE`
records the current `state.life` value in `state.flags.notedLifeTotals` with
`player`, `life` and the wording. It does not compare the value with an earlier
note and does not draw a card; the following "if your life total is greater than
or equal to the last noted life total" remains an unmodeled condition.
`DOUBLE_LIFE` doubles the resolved player's `state.life` value and records
`before`, `after` and the wording in `flags.lifeDoublings`. It is not recorded as
life gained and it never evaluates a following threshold such as *"if you have
1,000 or more life"*. `ROLL_MODIFIER` asks the caller which parsed direction to
use and records it in `state.choices[operationId]` and
`flags.rollModifiers` with `direction`, `amount` and the wording. It never
rewrites a stored die result, adds a new result or claims what the modified
number is; the caller's "if you do" decision still controls whether the branch
opens at all. For `PUMP`
the same key takes an object instead:
`createState({ amounts: { [operationId]: { power: -3, toughness: -3 } } })`.
The values are the final signed modifiers; only characteristics the effect
actually changes are applied, so a parsed `+X/+0` keeps toughness untouched.
For token copies with an exception, a random or counted source, a
`copySources` entry alone is not enough: the resulting characteristics must be
supplied with
`createState({ tokenOverrides: { [operationId]: { power, toughness, types, colors } } })`.
The override replaces the copied characteristics; the engine never invents
"not legendary", "4/4 black Zombie" or a chosen source. An optional `count` in
the override creates that many tokens from the supplied source. A separate
`createState({ damageTargetRefs: { [operationId]: 'opponent' } })` supplies a
damage target as a key of `state.life`, an existing object id, or a list of
either. A non-numeric or incomplete amount, an unknown target name or a missing
object id stays `unsupported`; nothing is guessed from the fixture.

In the standard fixture the default totals remain 48,404 applied / 618 skipped /
3,422 unsupported. With `xPaid: 5` they become 48,790 / 616 / 3,038; adding
`manaValue: 4` gives 48,887 / 618 / 2,939; supplying a source for every plain
token copy gives 49,042 / 616 / 2,786; adding spell sources gives 49,186 / 616 /
2,642; the copy permissions bring it to 49,237 / 616 / 2,591; the static
permissions give 49,295 / 616 / 2,533; explicit player refs give 49,424 / 617 /
2,403; explicit characteristics give 49,662 / 617 / 2,165; explicit damage
amounts give 49,969 / 612 / 1,863; adding damage target refs gives 50,096 / 612
/ 1,736; explicit life amounts give 50,312 / 611 / 1,521; supplying player refs
for the remaining anaphoric life loss gives 50,334 / 611 / 1,499; explicit P/T
modifiers give 50,482 / 609 / 1,353; token overrides give 50,633 / 607 / 1,204;
supplying coin outcomes through `choose` gives 50,720 / 583 / 1,141; explicit
outcomes for the remaining flips give 50,736 / 582 / 1,126 and recording
alternate cost permissions give 50,801 / 582 / 1,061; explicit choice candidates
give 50,861 / 582 / 1,001; player refs for anaphoric reveals give 50,866 / 582 /
996; explicit reveal sources give 50,921 / 580 / 943 and explicit counter
targets and counts give 50,961 / 580 / 905, recording equip restrictions gives
50,997 / 580 / 869, recording unconditional ventures gives 51,028 / 580 / 838,
recording look permissions gives 51,051 / 580 / 815, explicit look sources give
51,061 / 580 / 805, explicit status targets give 51,119 / 580 / 747 and explicit
counter splits give 51,151 / 580 / 715, recording explores gives 51,176 / 580 /
690, explicit sticker targets and labels give 51,201 / 580 / 665, recording
clashes gives 51,226 / 580 / 640, recording exerts gives 51,251 / 580 / 615,
explicit game-ending outcomes give 51,283 / 580 / 583, recording manifests gives
51,307 / 581 / 558 and explicit rest sources give 51,330 / 581 / 535, recording extra combat phases
gives 51,352 / 581 / 513, recording damage-assignment rules gives 51,374 / 581 /
491, recording repeat instructions gives 51,397 / 580 / 469, recording
Attraction and initiative events gives 51,439 / 580 / 427, explicit life
payments give 51,472 / 567 / 407, explicit hand looks give 51,492 / 567 / 387,
the safe `PROPERTY` subset gives 51,506 / 567 / 373, recorded target changes
give 51,525 / 567 / 354, recorded choose-both permissions give 51,544 / 567 /
335, recorded counted copies give 51,562 / 567 / 317, recorded begin-the-game
permissions give 51,580 / 567 / 299, explicit reveal-until sequences give
51,598 / 567 / 281, explicit optional reveals give 51,629 / 552 / 265 and
explicit counter moves give 51,645 / 552 / 249, recorded draw-step skips give
51,661 / 552 / 233, recorded top-card looks give 51,676 / 552 / 218, explicit
pile splits give 51,690 / 551 / 204, recorded detentions give 51,704 / 551 /
190, recorded face-up instructions give 51,717 / 551 / 177, recorded face-up
drafts give 51,730 / 551 / 164, explicit counter doubling gives 51,745 / 549 /
151, recorded prize claims give 51,756 / 549 / 140, recorded unblocked
assignments give 51,767 / 549 / 129, recorded conditional options give 51,777 /
549 / 119, explicit opening-hand reveals give 51,795 / 540 / 110 and explicit
combat removals give 51,805 / 539 / 101, explicit transform faces give 51,814 /
539 / 92, recorded turn skips give 51,822 / 539 / 84, recorded time travel gives
51,830 / 539 / 76, explicit suspects give 51,838 / 538 / 69 and explicit
evidence collections give 51,845 / 537 / 63, recorded collective copies give
51,850 / 537 / 58 and recorded anaphoric repeats give 51,855 / 537 / 53 and explicit property values or
recorded property instructions reach 51,860 / 537 / 48 and recorded or explicitly copied `BECOME` effects reach 51,864 / 537 / 44 and recorded rounding notes reach 51,868 / 537 / 40 and recorded conditional ventures reach 51,871 / 537 / 37 and recorded secret-choice reveals reach 51,874 / 537 / 34 and recorded number guesses reach 51,877 / 537 / 31 and recorded life notes reach 51,879 / 537 / 29 and explicit anaphoric counter removals reach 51,881 / 537 / 27 and explicit library rest sources reach 51,883 / 537 / 25 and the optional extra draft opens two gated branches for 51,885 / 535 / 25 and doubled life totals reach 51,887 / 535 / 23 and recorded roll directions reach 51,889 / 535 / 21 and resolved tail-flip no-ops reach 51,891 / 535 / 19 and recorded conditional explores reach 51,892 / 535 / 18 and recorded draft face-down consequences reach 51,893 / 535 / 17 and recorded phase endings reach 51,894 / 535 / 16 and recorded booster-pack insertions reach 51,895 / 535 / 15 and explicit entrance attachments reach the full scenario 51,896 / 535 / 14. Unlike the earlier families, reveals open
`CHOICE_MADE` gates, so fifteen previously skipped *"If you do"* effects now
apply.

A later classification fix keeps `can't <action>` wordings such as *A Good
Thing*'s *"Spells and abilities you control can't destroy, exile, target, or
cause you to sacrifice A Good Thing"* as `RESTRICTION` effects instead of
one-shot `DESTROY` / `EXILE` / `SACRIFICE` operations. The corpus audit now
reports 52,051 applied / 507 skipped / 0 unsupported; the unsupported ranking
is unchanged.

P/T is now derived instead of written by counters: `effectivePT(state, object)`
adds counter values and passive modifiers to the base `power` / `toughness`
fields, which stay untouched. A measured static group wording such as *Magda,
Brazen Outlaw*'s *"Other Dwarves you control get +1/+0"* becomes a `PASSIVE_PT`
effect; it applies to your other Dwarves and not to the source or an opponent's
Dwarf. *Crawling Barrens*'s *"Put two +1/+1 counters on this land. Then you may
have it become a 0/0 Elemental creature until end of turn"* keeps that written
order: counters, type change, then the 0/0 base. The land has no P/T until the
base is set, and finishes as a 2/2 Elemental creature. The corpus audit is
still 52,051 applied / 507 skipped / 0 unsupported.

`buildActivationPlans()` groups the effect graph by ability root instead of
flattening every line into one resolution. *Crawling Barrens* therefore exposes
two independent abilities: `"{T}: Add {C}."` resolves only `ADD_MANA`, while
`"{4}: Put two +1/+1 counters on this land. Then you may have it become a 0/0
Elemental creature until end of turn"` resolves only counters, type change and
base P/T. The viewer lets you pick the ability you are activating; it never
appends the mana ability after the animation ability. This helper is additive:
`buildResolutionPlan()` and `applyPlan()` keep their default corpus behavior.

`stripReminders()` has one narrow exception: Scryfall sometimes prints the
whole mana ability in parentheses, as in *Forest*'s `"({T}: Add {G}.)"`. A
complete parenthesized activated mana ability is kept as a rule instead of
being discarded as reminder text. That covers 51 unique names in the corpus,
including the basic lands, dual lands and triomes.

For cards added through the search box, the viewer builds a card context from
Scryfall data. A permanent is placed on the battlefield as its own source, with
its printed types, subtypes, colors, P/T or loyalty. Wording that explicitly
says `"this creature"`, `"this land"`, `"this artifact"` and so on is bound to
that source; a card that names itself is found by name. The engine does not
invent a missing P/T, target or `you` reference, and the default plan behavior
is unchanged.

The **Setup & inputs** panel exposes those caller values instead of hiding
them in the fixture: life totals, `X paid`, mana value, the source's zone,
tapped state, counters and printed P/T or loyalty, plus per-operation amount,
target object, player, coin outcome, condition and reveal source. Changing a
control posts to `/api/resolve`, which rebuilds that ability's steps with the
explicit overrides. Object ids and player keys are checked against the real
state; an invalid ref is reported as a warning and the previous value is kept.
Target dropdowns use the engine's candidate matcher on the wording in
`params` (or on the action text when no target wording is stored), so
"target creature an opponent controls" does not offer your own creatures. A
`DAMAGE` operation using *"any target"* or *"another target"* applies rule 115.4
on the same matcher: lands and other noncreature permanents are not offered and
an explicit ref to one is rejected as a warning. Added board permanents also
carry plain `hexproof`, `shroud`, `hexproof from ...` and `protection from ...`
lines from Scryfall, and the same matcher hides targets the viewed card cannot
legally choose. `Reset inputs` reloads the card with its original fixture
values.

Search results also have a **+ board** button. It adds that card as a permanent
on the battlefield, with its printed types and P/T from Scryfall and explicit
`controller`, zone, tapped state and counters. Board entries persist in
`localStorage` and are applied through `/api/resolve` only, so `/api/card`
payloads and `applyPlan` defaults stay unchanged. Added permanents flow into
`describeInputs().objects`, and the target dropdowns filter them with the same
wording matcher: `"other creatures you control"` and
`"target creature an opponent controls"` see different sets. `Clear board`
removes every added permanent.

```powershell
node scripts/test-resolution.js   # 324 regression checks
```

The tests cover *Crawling Barrens* (counters → 4 → 7b), *Blizzard Brawl*
(choice → pump → fight), *Gogo, Mysterious Mime* (copy → haste → +2/+0),
*Ruthless Knave*, *Keldon Raider*, *Safewright Quest*, X resolution
(*Yew Spirit*, *Snow Villiers*), *Ionize* (counter → damage the controller),
*Rain of Embers*, *Huatli*, *Fling*, *Massive Raid*, replacement classification
(*Embermaw Hellion*, *Favored Hoplite*, *The Girl in the Fireplace*, *Serra the
Benevolent*), a blocked `CHOICE_MADE` gate, an intentionally unresolved
mana-value `X`, whole-word name matching (*Goblin Barrage*, *Yew Spirit*),
attachments (*Maul of the Skyclaves*, *Ancestral Katana*, *Stolen Uniform*),
announced targets that are reused at resolution and then become illegal
(*Maul of the Skyclaves*), a cast phase that pays kicker before resolving and
skips the guarded damage when the kicker is declined (*Goblin Barrage*),
named counters on entry and put/remove/all (*Divine Intervention*, *Coalition
Relic*), removing more counters than present without going negative,
nonstandard P/T counters (*Tin-Wing Chimera*, *Spirit Shackle*, *Clockwork
Steed*) and counters with punctuation (*The Sayer of Don't*), referential life
gain from a destroyed creature (*Engulfing Slagwurm*) and the
unsupported limits of that rule (*South Wind Avatar*, *Quietus Spike*),
player-aware life loss (*Misery Charm*, *Mage Hunters' Onslaught*,
*Patron of the Nezumi*, *Tattered Mummy*), characteristic-defining P/T
(*Phyrexian Broodstar*, *Melek, Reforged Researcher*), a late `where X is`
clause after a keyword (*Sigardian Zealot*), explicit `X` definitions (*Skanos,
Green Dragon Vassal*, *Tyvar, the Pummeler*, *Loxodon Lifechanter*, *Essence
Pulse*, *Viridian Lorebearers*), duplicate names with an acted-on object and
with an ambiguous reference, read-only reveals and flags (*Game Preserve*,
*Stinging Vitriol*, *Royal Booster*, *Lost Isle Calling*, *Felidar Sovereign*),
hand and library reveals (*Game Trail*, *Counterbalance*, *Scent of Nightshade*,
*Lore Seeker*), coin-flip guards with and without a supplied outcome (*Mana
Crypt*, *Stitch in Time*, *Rakdos, the Showstopper*), reveal-until conditions
(*Yuna's Whistle*, *Skyserpent Seeker*, *Hei Bai, Forest Guardian*), explicit
reveal-until sequences (*Treasure Keeper*, *Old Stickfingers*), status flags (*Maeve, Insidious Singer*,
*Bothersome Quasit*, *The Master, Mesmerist*, *Teferi's Protection*, *Blink
Dog*, *Spectral Adversary*, *Horses of the Bruinen*), option choices (*Mystic
Barrier*, *Pir's Whim*, *Go Nuts!*), paid X (*Enrage*, *End-Blaze Epiphany*,
*Nourishing Shoal*), explicit mana value (*Divine Offering*, *Healing
Technique*, *Kry Shield*, *Stronghold Arena*, *Torrent of Fire*), explicit copy
sources (*Spitting Image*, *Osgood, Operation Double*), recorded spell copies
(*Swarm Intelligence*), counted copy instructions (*Fury Storm*, *Gogo, Master
of Mimicry*), copy permissions (*Flawless Forgery*,
*Jaya, Fiery Negotiator Emblem*), static permissions (*Flailing Manticore*,
*Eldrazi Confluence*), explicit player refs (*Patron of the Nezumi*,
*Corrupted Roots*, *Browbeat*), explicit characteristic values (*Snow Villiers*,
*Ancient Ooze*, *Tarmogoyf*), explicit damage amounts (*Skarrgan Skybreaker*),
explicit damage targets (*Zealot of the God-Pharaoh*), explicit life amounts
(*Mourning Thrull*, *Pest Rescuer*, *Quietus Spike*), explicit P/T modifiers
(*Scent of Nightshade*, *Pyreswipe Hawk*), explicit token overrides (*Yenna,
Redtooth Regent*, *Lazotep Quarry*, *Ran and Shaw*), explicit coin outcomes
(*Rakdos, the Showstopper*, *Zndrsplt, Eye of Wisdom*, *Pandora's Box*,
*Goblin Assassin*), alternate
cost permissions (*Summoning Trap*, *Snuff Out*, *Bolas's Citadel*, *Fist of
Suns*), explicit choice candidates (*Steam Augury*, *Ecological Appreciation*,
*Hall of Gemstone*, *Extract Brain*), explicit reveal sources (*Lore Seeker*,
*Planeswalker's Favor*, *The Fourteenth Doctor*, *A Container of Booster Packs*,
*Defective Detective*), equip restrictions and reductions (*Ace's Baseball Bat*,
*Éowyn, Lady of Rohan*, *Strong Back*, *Transmogrant's Crown*), unconditional
ventures (*Nadaar, Selfless Paladin*) and recorded conditional ventures
(*Zombie Ogre*, *Intrepid Outlander*), look permissions (*Gustha's Scepter*) and explicit look sources
(*Smoke Teller*), explicit status targets (*Spectral Adversary*, *Robe of
Stars*), explicit counter splits (*Abzan Charm*, *Spoils of War*), unconditional
explores (*River Herald Scout*, *The Local Guides*) and explicit stickers (*Costume Shop*, *_____ Bird Gets the
Worm*), recorded clashes (*Research the Deep*) and exerts (*Nef-Crop
Entangler*), explicit game-ending outcomes (*Felidar Sovereign*, *Phage the
Untouchable*) and recorded manifests (*Sultai Emissary*, *Zimone, Mystery
Unraveler*), explicit rest sources (*Benefaction of Rhonas*), recorded extra
combat phases (*Karlach, Fury of Avernus*), recorded phase endings (*Mandate of
Peace*), recorded damage-assignment rules
(*Felothar the Steadfast*), repeat instructions (*Unleash the Flux*, *Another
Round*), Attraction opens (*Complaints Clerk*, *Step Right Up*) and initiative
events (*Explore the Underdark*), explicit life payments (*Necro-Impotence*),
hand looks (*Gitaxian Probe*), split P/T definitions (*Kalitas, Bloodchief of
Ghet*, *Finally! Left-Handed Magic Cards*), recorded cost definitions
(*Songcrafter Mage*), explicit color properties (*Ghostfire*, *Celestial
Dawn*), recorded target changes (*Imp's Mischief*, *Divert*), choose-both
permissions (*Jeska's Will*), begin-the-game permissions (*Leyline of
Anticipation*) and explicit optional reveals that open their gated effects
(*Wandering Graybeard*, *Waterspout Weavers*) and explicit counter moves
(*Star Pupil*, *Fate Transfer*), recorded draw-step skips (*Recycle*, *Elfhame
Sanctuary*), recorded top-card looks (*Galvanoth*) and explicit pile splits
(*Fact or Fiction*, *Whims of the Fates*), recorded detentions (*Lyev
Skyknight*), recorded face-up instructions (*Break Open*, *Hauntwoods
Shrieker*), recorded face-up drafts (*Deal Broker*, *Cogwork Librarian*) and the gated extra
draft (*Cogwork Librarian*, *Leovold's Operative*), its face-down consequence
(*Leovold's Operative*), booster-pack insertions (*Cogwork Librarian*) and
explicit entrance attachments (*Grifter's Blade*), explicit counter doubling
(*The Millennium Calendar*, *Vorel of the Hull Clade*,
*Paradox Zone*), recorded prize claims (*The Superlatorium*, *Pick-a-Beeble*)
and recorded unblocked assignments (*Thorn Elemental*, *Ruxa, Patient Professor*),
recorded conditional options (*Go Nuts!*, *Prophetic Titan*), explicit
opening-hand reveals (*Chancellor of the Forge*), explicit combat removals
(*Labyrinth of Skophos*, *Gollum, Scheming Guide*) and explicit transform faces
(*Seedpod Caretaker*, *Moonmist*), recorded turn skips (*Meditate*,
*Wormfang Manta*), recorded time travel (*Time Beetle*, *The Tenth Doctor*),
explicit suspects (*Nelly Borca, Impulsive Accuser*, *Snarlfang Vermin*) and
explicit evidence collections (*Sample Collector*, *Izoni, Center of the Web*,
*Incinerator of the Guilty*), recorded collective copies (*Eye of the Storm*,
*Finale of Promise*), recorded anaphoric repeats (*Curse of Opulence*, *The
Wedding of River Song*) and explicit property values or recorded property
instructions (*Tymaret, Chosen from Death*, *Captain Marvel, Shooting Star*,
*Vulpine Harvester*) and recorded or explicitly copied `BECOME` effects
(*Sworn Defender*, *Tilonalli's Skinshifter*, *Nog, Ambitious Cadet*) and
recorded rounding notes (*Peer into the Abyss*, *Pox*), recorded conditional
ventures (*Zombie Ogre*, *Intrepid Outlander*), recorded secret-choice reveals
(*Menacing Ogre*, *Call to the Void*) and recorded number guesses (*The Commander
Recommender*, *The Toymaker's Trap*, *The Trivia Mastermind*) and recorded life
notes (*Sigarda's Splendor*) and explicit anaphoric counter removals
(*Rikala, Homarid King*, *Strixhaven Stadium*) and explicit library rest sources
(*Wood Sage*, *Tapping at the Window*), the gated optional draft (*Cogwork
Librarian*, *Leovold's Operative*) and doubled life totals (*A Good Thing*,
*Live Long and Prosper*), recorded roll directions (*Xenosquirrels*, *Night
Shift of the Living Dead*), and trace formatting.

### Current results

- 32,643 cards, 70,573 real effects separated (4,598 reminder-only segments
  are ignored).
- 97.1% of effects recognized (68,526/70,573).
- 2,047 effects remain `UNKNOWN`; no complete normalized shape reaches 8
  repetitions any more. Before batch 8 there were 13 such shapes.
- 94.2% of cards have **no** `UNKNOWN` effect (30,748/32,643). This is the
  metric that matters if a whole card is ever to be automated.
- Of the 1,700 cards with a dependency graph, 1,588 have no `UNKNOWN` node and
  112 still have one or more, but **0** have a broken chain: no `UNKNOWN` node
  is the target of a dependency any more.
- 1,700 cards have at least one dependent effect.
- Dependencies found: `CHOICE_MADE` (1,001), `THEN` (566),
  `PREVIOUS_NOT_DONE` (133), `CHOICE_NOT_MADE` (86), `REPLACEMENT` (1).
  Only one graph carries an explicit `REPLACEMENT` dependency; the other
  deferred effects are recognized from their wording.

### Chart export

`node scripts/export-chart-csv.js` writes `data/cards-status.csv`: one row per
Commander-legal card with card metadata, parser counts, plan bucket counts and
engine trace counts. `size` is the effect count. Suggested RawGraphs packed
bubble mapping: Size = `effects` (or `unsupported_ops`), Color =
`execution_status`, Label = `name`. The export puts the card itself in the
synthetic state, so its engine totals (43,943 applied / 482 skipped / 3,081
unsupported) differ from the all-English fixture quoted above. The file is a
snapshot of that export; later engine-only changes are not written back to it.

### By first-print year

| Period | Cards | Cards with `UNKNOWN` | `UNKNOWN` effects | Recognized |
|---|---:|---:|---:|---:|
| <= 1999 | 4,117 | 4.6% | 204 | 97.2% |
| 2000-2009 | 6,406 | 5.0% | 338 | 97.3% |
| 2010-2014 | 3,668 | 4.0% | 155 | 97.8% |
| 2015-2019 | 5,001 | 4.2% | 223 | 97.8% |
| 2020-2024 | 8,997 | 7.9% | 786 | 96.5% |
| 2025+ | 4,454 | 7.1% | 341 | 96.9% |

The old-card gap is now 0.6 points (97.2% vs 97.8%) and still concentrates in
cards that were **never reprinted**: among cards first printed in <= 1999,
"same period" cards reach 97.0% and cards with a "later reprint" reach 97.4%.
The largest absolute backlog is still 2020-2024: 786 `UNKNOWN` effects, 38% of
the total.

`oracle_cards` hides part of the picture: of 4,117 cards first printed before
2000, only 2,087 still have a representative print from that period; the
other 2,030 appear as newer.

### Design decisions

- Effects are a **flat list with `id` and `dependsOn`**, not a nested tree.
  The graph is the source of truth.
- `Then` and `If you do` are different things: the first requires the
  previous action to have resolved; the second requires the player to have
  made a choice.
- An `if <state>,` at the start of an effect is a **guard**, not a
  dependency. It is stored in the `guard` field.
- Keywords and selectors (`TARGET`, `OPTIONAL`) are stored as secondary
  tokens; they are never the main effect type.
- Pattern verbs accept third-person singular (`shuffle`/`shuffles`,
  `discard`/`discards`, `draw`/`draws`, `search`/`searches`). That is not a
  plural: it is the verbal `s` of subjects such as "each player" or "that
  player".
- `BECOME` stores `into` and `duration`. It comes after the actions: in
  "Whenever this creature becomes tapped, ... gets +X/+X", the main type
  must be `PUMP`.
- `PUMP` keeps `X` as a symbol (`power: "X"`). `xDefinition` expresses
  "where X is ..." with markers (`[POWER]`, `[POWER:that_creature]`,
  `[COUNT:creatures_you_control]`, `[MANA_VALUE]`, `[LIFE_TOTAL]`, …). The
  original English text is kept in `xDefinitionRaw`. Only forms matching a
  known rule are converted: 91% of definitions; the rest stay literal.
  These markers are not resolved yet.
- Parameterized keywords use two generic patterns, not one pattern per
  wording: `KEYWORD_COST` (`Unearth {3}{B}`, `Plainscycling {2}`,
  `Mutate {1}{U}`) and `KEYWORD_VALUE` (`Saddle 3`, `Amass Orcs 1`,
  `Incubate 4`). Both have `type: 'KEYWORD'`; the word lists live in
  `KEYWORDS_WITH_COST` and `KEYWORDS_WITH_VALUE`.
- `PUT_COUNTER`, `REMOVE_COUNTER` and `ENTERS_WITH_COUNTERS` store the counter
  **name** (`charge`, `stun`, `oil`, `loyalty`, `+1/+1`). They do not assume
  every counter is a stat counter.
- `LOSE_LIFE` captures compound subjects (`its controller`, `each opponent
  with no cards in hand`). Being more general, it became the main type of
  five compound effects that previously matched on their second action.
- The **frame is separated from the action**. The text is tried as-is first;
  if no action matches, prefixes (`For each ...,`, `Until ...,`, `As long as
  ...,`) and suffixes (`for each ...`, `for as long as ...`, `, instead`) are
  extracted and matching is retried. Frames are stored in `frames` (`kind`,
  `raw`, `detail`, `position`) and never change the main `type`. Thus
  *"This creature enters with a +1/+1 counter on it for each color of mana
  spent to cast it"* stays `ENTERS_WITH_COUNTERS`.
- New single-pattern families: `MOVE_TO_BATTLEFIELD`
  (*"You may put a land card from your hand onto the battlefield"*),
  `CHOOSE_TARGET`, `CHOOSE_OPTION`, `PREVENT_DAMAGE` (*"prevent that damage"*),
  `SPEND_MANA`, `ACTIVATE_ONLY`, `PLAY_LAND`, `CAST_SPELL`, `OPEN_ATTRACTION`,
  `EXPLORE`, `PAY_LIFE`, `X_CANT_BE` and `MANA_NOT_LOST`.
- Chains were prioritized by **broken node**, not global frequency.
  Families such as `ASSIGNS_NO_DAMAGE` (*"this creature assigns no combat
  damage this turn"*), `MOVE_TO_GRAVEYARD` (*"put it into its owner's
  graveyard"*), `FIGHT` (*"those creatures fight each other"*), `WIN_GAME`,
  `COPY_ABILITY`, `REVEAL_UNTIL`, `DOUBLE_COUNTERS`, `PAY_MANA`, `SUSPECT`
  and `ROLL_MODIFIER` unlock whole graphs even when each shape is rare.
- Keywords were unified into `KEYWORD_LINES`, **one list**, with one pattern
  (`KEYWORD_LINE`) covering three forms: `Haunt`, `Scavenge {6}{B}` and
  `Squad 2` (with an optional subtype, as in `Amass Orcs 1`). The older
  `KEYWORD_COST`/`KEYWORD_VALUE` patterns stay first to preserve verified
  parameters. Previously the same keyword appeared in up to three lists and
  was missing exactly the form used in cards.
- `incomplete-cards.js` changes the criterion: it measures **cards**, not
  effects. 86% of incomplete cards were one `UNKNOWN` away from complete,
  and many of those were keyword lines. That produced batch 7, along with
  generic restrictions (`can't`, `must be blocked if able`) and low-risk
  extensions (`MILL`, `RETURN_TO_BATTLEFIELD`, `ATTACH`, `REGENERATE`).
- Some types are not actions: `RESTRICTION` ("Activate only as a sorcery")
  and `PROPERTY` via `COST_MODIFIER` ("This spell costs {1} less to cast").
  They do not change state, but they condition how the card resolves.
- Batch 8 stopped mining by raw frequency and closed compositional families:
  the same action with a different frame or order. Examples: `SCRY` now keeps
  a `then` field instead of needing a new type; `ROLL_DIE` accepts both `d6`
  and worded faces ("Roll a six-sided die"); `KEYWORD_COST` handles the
  value-plus-cost form ("Reinforce 1—{1}{R}"); `CARD_PT` and `COST_EQUAL`
  turn characteristic lines into `PROPERTY`; `X_DEFINITION` captures
  ", where X is ..." as a late fallback. Imperative/impersonal variants of
  existing actions (`GAIN_CONTROL`, `COPY_CARD`, `DETAIN`, `COLLECT_EVIDENCE`)
  were added next to their existing patterns, not as duplicates. The generic
  `IS_PROPERTY` pattern is deliberately last: "Enchanted land is a Swamp"
  becomes `PROPERTY`, while actions and `BECOME` still win. This took
  recognition from 92.2% to 94.8% and whole-card coverage from 85.1% to 89.9%.
- Batch 9 stopped mining frequency entirely and attacked **broken dependency
  nodes**. The criterion is now a card whose graph has a recognized node
  pointing at an `UNKNOWN` one, not a popular residual shape. Families were
  extended where the wording changed but the action did not: `RETURN_TO_BATTLEFIELD`,
  `PREVENT_DAMAGE`, `MOVE_COUNTERS`, `PUT_COUNTER`, `LOSE_GAME`, `WIN_GAME`,
  `SKIP_DRAW`, `BLOCK_ADDITIONAL`, `HAS_TEXT`, `REVEAL`, `LOOK_AT`, `PLAY_LAND`
  and `ACTIVATE_LIMIT`. Two conjugation bugs mattered more than new patterns:
  `copies?` never matched "copy", and `mill\b` never matched "mills". The short
  follow-up closed repeated frames such as "enters with an additional ... counter",
  "deals double that damage instead", "Players have no maximum hand size" and
  cumulative upkeep. Recognition rose from 94.8% to 96.8%, whole-card coverage
  from 89.9% to 93.6%, and graphs with any `UNKNOWN` fell from 297 to 165. The
  dependency counts did not change.
- Batch 10 corrected the metric itself: a broken chain is an `UNKNOWN` effect
  **with `dependsOn`**, not any `UNKNOWN` inside a graph. Filtering by that
  rule left 31 real broken nodes, and all 31 are now recognized. Most were
  closed by extending existing families rather than adding new ones:
  standalone `X_DEFINITION`, `DRAFT`, `ENTER_AS_COPY`, `CAST_SPELL` with a
  trailing condition, `REPEAT_PROCESS` with "X more times"/"for ...",
  `REMOVE_COUNTER` with "from among", `EXCHANGE_CONTROL` with "the same way",
  `ENTERS_ATTACHED`, `UNATTACH`, `CHOOSE_GENERIC` with a subject, and `PUMP`
  with `-X/-Y`. The last non-English identifier in `vocabulary.js` was renamed
  to `definition`, and `Y` was added to `NUMBERS`. Recognition reached 97.1%,
  whole-card coverage 94.2%, and broken chains 0. Graphs with an `UNKNOWN`
  still number 112, but none of them breaks a dependency.

### Game loop slice (separate from the viewer)

`scripts/serve-game.js` serves a second, independent app on
`http://localhost:4174` (`PORT` overrides the port):

```powershell
node scripts\serve-game.js
node scripts\test-game.js   # 132 game-loop checks
```

The page is a full-screen kitchen table, not a dashboard, for two or four
players (hot-seat). Two players face each other; four players sit at the
corners of a square (you bottom-left, `left` top-left, `across` top-right,
`right` bottom-right, so turn order runs clockwise) around a shared centre
band. Each seat has a stitched playmat in its own dye (indigo for you, oxblood
for the opponent or the player across, moss for the left seat, ochre for the
right seat) with printed zones: a lands row, a row for creatures
and other permanents, a library pile and a graveyard showing its top card. Life
is shown on a d20, the mana pool as pips beside it. The hand of the player who
must act fans out face up at the bottom edge, labelled when it isn't yours;
every other hand stays face down at the edge of its mat. Card faces are the
Scryfall `normal` images already in the corpus; a failed image falls back to a
typed face. Hovering any card shows a large preview on the left.

A toolbar at the top left holds `Undo`, `New game…` and the current seed.
Undo works per gesture: one click, one drop or one multi-step button such as
`Continue` or `End turn` is undone at once, and the button names it (`Undo:
Play Forest`, `Undo: Resolve Lightning Bolt`). `Ctrl+Z` does the same. The
server keeps the history (`game/session.js`, up to 500 gestures; `POST
/api/undo`); a new game clears it.

Each mat's zones column shows the library and graveyard, the command zone in
a Commander game, and an `Exile` pile once something is exiled (face up, the
last exiled card on top). Clicking the graveyard or exile pile opens the zone
viewer over the top half of the table: one tab per player and zone (with the
number of cards and how many can be played now), the cards themselves (most
recent first), and an `×` to close (or `Escape`). A card that can be played or
activated from there (flashback, "you may play it", a suspended card's
ability) is highlighted with a caption (`Flashback {2}{R} · click to cast`,
`Voltaic Visionary · click to play`); one click plays it, or opens the menu
when it has several ways. Playing a card closes the viewer, and so does any
action that needs targets or costs picked on the table. The others are dimmed,
with why they are there when it matters (`Suspended · 4 time counters`,
`May be played · land already played`, 305.2). The `Graveyards & exile` tab of
the side drawer still lists them as text. The hand fan holds only the hand:
cards playable from the graveyard or exile are played from the viewer, and
their pile glows with how many (`1 playable`). A free cast from exile
(cascade, Tibalt's Trickery) opens the exile viewer by itself.

**Auto-pass** (`Auto-pass: on` in the toolbar, remembered) passes priority
for a person with nothing to do, and sends a combat declaration with nothing
to choose (`No attack` without attackers, `No blocks` without blockers). It
stops where a decision makes sense:

- something of another player's on the stack they can respond to (their own
  spell or ability just resolves);
- their own main phases, when they have a play;
- on another player's turn, the end step and combat after attackers are
  declared, when they have an instant-speed play.

`End turn` still goes through every remaining step (500.1: "Each of these
phases takes place every turn, even if nothing happens during the phase";
500.2: every player gets priority in each, so "at the beginning of the end
step" triggers and other players' instants still happen), but it carries on
until the turn is over. Auto-pass no longer stops in that turn's main phases,
declares no attackers (unless one must attack, 508.1d), and stops only for
something on the stack the person can respond to. A computer's pass needs no
pause (60 ms; 650 ms only after a move worth watching): `End turn` from main 1
reaches the computer's main phase in about 2 s, about 0.2 s per step (it took
0.8 s per step and stopped at main 2 before).

Attackers, blockers, answers and targets always wait. "Has a play" comes from
the server (`canAct` in the state, `hasPlay` in `game/ai.js`): an action
besides passing, or a spell that becomes castable once their mana is tapped.
After `Undo` it waits until the person acts again.

Measured against a computer opponent (Auntie Blyte on both sides, the flow
buttons emulated exactly): 10 to 14 flow clicks per turn before (one per step,
because each computer priority stopped `Continue`/`End turn`), 0.5 to 2.5
after. In the browser, a player making no plays needed `Go to combat` and `End
turn` on their own turns and nothing on the computer's.

`+ Card (debug)` (debug only) puts any catalog card into a hand: type a name
(suggestions appear from two letters on; case doesn't matter), pick the hand
(the one shown at the bottom is preselected) and `Add to hand`. The dialog stays
open to add more. The card is built exactly as a deck card would be (faces,
keywords), the log marks it `[debug]`, and it is one undo step (`Undo: Debug:
add …`). Endpoints: `GET /api/debug/card-names?q=` and `POST
/api/debug/add-card` with `{ player, name }`.

#### Static build (no server)

Published at **https://kitchen-table-mtg.pages.dev** (Cloudflare Pages, free
plan, project `kitchen-table-mtg`).

The game also runs entirely in the browser, as a static site for free static
hosting (Cloudflare Pages). Wrangler 4 tries to move Pages projects to Workers;
the project was created once with `pages project create ... --force` so it
stays on Pages, and later deploys need no flag. In PowerShell use `npx.cmd`
(the `npx.ps1` script is blocked by the execution policy):

```powershell
node scripts\build-static.js   # writes dist/
node scripts\serve-static.js   # preview dist/ on http://localhost:4177 (files only, no API)
npx.cmd wrangler pages deploy dist --project-name kitchen-table-mtg --branch main --commit-dirty=true
```

`dist/` holds the page (marked `data-mode="static"`), `game/*.js`, the
resolution core from `src/` (without `catalog.js`, which reads files with
Node), and `catalog.json`: the card fields the game uses, 38,895 cards, about
21 MB (about 4 MB gzipped as served). In static mode the page starts the game
in a Web Worker (`game/worker.js`) and sends it the same requests it sends the
local server; both answer with `game/api.js`, so the rules, the computer
players and undo behave the same. The worker fetches the catalog once, saves
the game in progress (with the last 20 undo steps) in the browser's IndexedDB
and restores it on the next visit. Nothing runs on a server: Cloudflare's
Workers limits (10 ms of CPU per request on the free plan) don't apply, and
Pages' free-plan limits are well above it (25 MiB per file, 20,000 files).

Measured on the preview: the page loads in about 1 s locally, and a Commander
game against the computer plays, and survives a reload, with no console
errors.

#### Computer players

In `New game…` each seat is played by `Human` or `Computer`, in two- and
four-player games alike (all four can be computers, to watch). The choice is
remembered and kept by `Rematch`. A computer seat shows an `AI` tag on its mat.
While it must act, the centre line says `Opponent (AI) is playing…`, nothing on
the table can be played for it, and each of its moves appears as a toast
(`Cast Lightning Bolt → Hill Giant`, `Attacks with Primordial Ooze`, `No
blocks`, `you may pay {1}: yes`). Its hand stays face down: the bottom edge
keeps the hand of the last person who acted (only with every seat a computer
does it show the hand of the seat acting).

The AI (`game/ai.js`, run by the server, no external service) never makes up
a move. Every decision is one of the engine's `legalActions` for its seat, and
its inputs (targets, costs, X, answers, attackers, blockers) are taken from
that action's own options:

- **Choosing a play:** it simulates each candidate on a copy of the game, one
  move ahead, then lets everyone pass until the stack is empty or combat ends.
  It scores the result from life totals, the permanents each side controls
  (power, toughness, keywords, mana value, loyalty), cards in hand, and how
  much damage the opponents could swing back with next turn. It plays only
  moves that beat doing nothing.
- **Targets and costs:** the best-looking plays are tried again with each
  legal target, and with each card or permanent that could pay a discard or
  sacrifice cost.
- **Mana:** the engine wants mana in the pool before a spell is cast, so a
  play is planned as mana abilities plus the spell. It taps the colors the cost
  needs first and avoids leftover mana. Sources that hurt (Ancient Tomb) or
  sacrifice themselves (Treasure) come last. X is as large as the mana allows;
  convoke taps creatures when the mana alone can't pay.
- **Timing:** with an empty stack, it looks for plays in its own main phases
  and during combat, and on someone else's turn at their end step or in
  combat, so instants don't eat its own turn's mana. Anything on the stack can
  be answered at any time.
- **Combat:** attacks are built one creature at a time, and all-in is tried
  too. Defenders in the simulation block with a simple rule (kill and survive,
  walls, chump blocks against lethal). Its own blocks are searched per
  attacker; a menace attacker gets pairs.
- **No search:** mulligans (keep 2 to 5 lands, at most two mulligans, bottom
  the excess lands or the most expensive spells), the land drop (a land from
  exile first, real lands before an MDFC's land face, the colors its hand
  needs), and a commander always going back to the command zone.

Fair play: before simulating, hidden information is redrawn. Every library is
shuffled, and each opponent's hand is replaced by random cards from their hand
plus library. Both are sorted before the shuffle, so a decision is the same
whatever the real order of a library or the real cards in an opponent's hand
(checked by a test).

A decision takes up to 1.5 s. Measured on the Auntie Blyte list on both sides:
three two-player games and one four-player game ran to the end (15 to 34
turns) with 0 illegal moves, about 70 to 370 ms per decision on average.

Its moves are not undo points: `Undo` returns to the last person's move (the AI
then plays again from there). The server applies them with `POST /api/ai/step`,
which plays the computer's mana and one play, or passes until something
resolves, and returns `{ state, applied }`. The page calls it again about 0.65 s
later while a computer seat is to act. `POST /api/new` takes `ai: [seat]`.

#### Decks, shuffling and mulligans

`New game…` opens a dialog: 2 or 4 players, starting life 20 or 40
(Commander, 903.7), an optional shuffle seed and the London mulligan. Each seat
picks a sample deck or pastes a list in the usual export format (`4 Lightning
Bolt`, `4x Lightning Bolt`, `4 Lightning Bolt (M10) 146`; `Deck` / `Commander`
headers are skipped and a `Sideboard` line ends the deck; double-faced cards
also answer to their front face). Pasted lists are checked as you type
(`POST /api/deck/check { text, format }`):

- unknown names are errors and block the start;
- size and copy limits are warnings: constructed decks have at least 60 cards
  and at most four of a non-basic name (100.2a), Commander decks exactly 100
  (903.5a) and one of each (903.5b);
- cards the engine can't cast are listed with the reason (Auras, modal
  spells, unmodelled cost symbols, unrecognized effects). They stay in the
  deck and can be drawn, but are never offered. "Castable" does not promise
  every word of a card is modelled.

The sample decks (`game/decks.js`, `GET /api/decks`) use only cards that were
cast in the engine and checked to do what they say: Mono-Red Burn, Green
Stompy, Blue-Black Fliers, a 60-card Red-Green version of the test cards, and
the 20-card test deck. `Quick test game` keeps the old start (test deck in
fixed order, no shuffle, no mulligan), which the tests rely on.

With chosen decks the libraries are shuffled (103.3) by a seeded generator
whose state lives in the game, so the same seed replays the same shuffles and
undo restores the exact library order; a blank seed picks a random one, shown
in the toolbar. The mulligan follows 103.5: each player in turn order keeps or
declares a mulligan, everyone who declared shuffles their hand back and draws
seven at once, then clicks the cards to put on the bottom (one per mulligan;
with more than two players the first mulligan is free, 103.5c). Rounds repeat
until every hand is kept, then turn 1 starts. When the game ends, `Rematch`
reuses the decks, life and mulligan rule with a new shuffle.

`POST /api/new` takes `{ players, decks?, seed?, startingLife?, mulligan? }`,
with `decks` as `{ [seat]: { sample: id } | { text: list } }`. Without `decks`
it starts the test game.

Measuring cards for the sample decks found three rules gaps, now fixed in
`game/engine.js` with tests:

- 601.2 / 602.2: a spell or ability with a required target and no legal
  choice is no longer offered ("If a player is unable to comply with the
  requirements of a step listed below while performing that step, the casting
  of the spell is illegal"). Counterspell with an empty stack and Naturalize
  with no artifact or enchantment were offered before. "Up to" targets don't
  block it.
- 700.2a: modal spells ("Choose one —") are not cast, since choosing a mode is
  not modelled; Healing Salve used to apply both modes.
- 704.5f: "If a creature has toughness 0 or less, it's put into its owner's
  graveyard." Disfigure on Grizzly Bears used to leave a 0/0 on the
  battlefield. Indestructible doesn't prevent it.

#### Commander

At 40 life the dialog plays Commander, and pasted lists are checked as
Commander decks. The commander is named under a `Commander` line (up to the
next header or blank line), or with a `*CMDR*` / `[Commander]` marker on its
line. Picking one of the two
Commander sample decks switches the dialog to 40 life.

Deck check (`game/decks.js`):

- 903.3: a commander is a legendary creature (or Vehicle, or Spacecraft with
  P/T), or a card that says it can be your commander. A commander that isn't
  eligible is an error.
- 702.124: two commanders need a shared partner ability: both `Partner`, the
  same `Partner—[text]`, `Partner with` each other, `Choose a Background` plus
  a legendary Background enchantment, or `Doctor's companion` plus a Time Lord
  Doctor. A pair that doesn't match is an error.
- 903.5c / 702.124c: every other card must fit the combined color identity of
  the commanders (Scryfall's `color_identity`, now kept by `src/catalog.js`).
  Cards outside it are warnings, like the 100-card size (903.5a) and singleton
  (903.5b) limits. A Commander list with no commander is a warning too; that
  game simply has no command zone.

In the game (`game/engine.js`):

- 903.6: commanders start in their owner's command zone, outside the library.
  Each mat with a commander shows a gold `Command` zone below the library and
  graveyard, with the commanders face up and a crown on them wherever they go.
- 903.8: a commander in the command zone is cast like a hand card (click it or
  drag it onto the table) and costs {2} more for each previous cast from there.
  The zone shows the tax due (`+{2}`). 702.124d: each partner counts only its
  own casts.
- 903.9: when a commander goes to a graveyard or exile, its owner is asked
  whether to put it into the command zone (`Put ... into the command zone` /
  `Leave ... in the graveyard`), before anyone else acts. Moving to a hand or
  library is asked the same way right after the move, standing in for the
  903.9b replacement; nothing else happens between the two in this engine. It
  is always a choice, never automatic.
- 903.10a / 704.6c: combat damage dealt to a player by each commander is
  counted (as the life it took; prevented damage isn't dealt), each partner
  separately. Under the player's d20 a `♛ N/21` tag shows it, red from 15 on.
  21 from one commander loses the game.

The two Commander sample decks are singleton, so their other 63–64 cards were
picked by strict filters (creatures whose text is only modelled keywords;
burn and pump spells whose whole text is one of the measured wordings) and
each one was then cast in the engine and checked:

- **Commander: Rorix Bladewing**: mono-red, Rorix (6/5 flying, haste).
- **Commander: Rograkh + Halana (Partner)**: red-green, two partner
  commanders. Halana's enter trigger is not modelled, and the deck check says
  so.

Not modelled: the "Partner with" search trigger, Background static abilities,
companions, and Commander-specific card text ("commanders you control ...").
The deck check now also lists triggered abilities that never fire ("Triggered
ability not modelled"), and multi-face cards (double-faced, split, adventure)
are reported as not castable. Before, they were played as blank cards.

#### Playing a real list (measured on an Auntie Blyte Commander deck)

The sample `Commander: Auntie Blyte (your list)` is a player's 100-card list
kept as given. Every card was cast or activated in the engine and its result
checked; what follows was built or fixed from those measurements. All of it
lives in `game/engine.js` (applyPlan is unchanged).

**Choices while resolving.** applyPlan asks decisions through a `choose`
callback. The game answers only what isn't a decision (a reference to the
resolving object itself, an empty candidate list, the top N cards of a
library, a coin flip from the seed). Everything else (which card to discard,
"you may", a number, an option, an unbound target) stops the resolution and
asks the player (`answerChoice`); the plan is then resolved again from the
start with the answers. Before, the core's deterministic chooser silently
picked the first option. "You may" text the core applies without asking is
asked first. "You may pay {4}" is a real payment: the core added the cost to
the pool instead of spending it; the game only accepts yes when the pool can
pay, takes the mana, and lets mana abilities be activated while deciding.

While a question waits, the view shows what the instructions before it already
did (608.2c, in order): with Faithless Looting ("Draw two cards, then discard
two cards") the two drawn cards are in the hand when the discard is chosen.
This is only the view (`pendingChoice.preview`, objects carry `previewFrom`);
the state stays as it was, and the answer replays the whole resolution. A
question the core names only by a zone ("hand") shows its instruction
(`Discard two cards`). A discard offers only the discarding player's own hand
(701.9a): the core offered every hand card in the game (measured: the
opponent's Lightning Bolt and Forests).

**Costs.** Activation costs beyond mana and {T}: discard N, sacrifice this /
a type, remove N or X counters (X then sets the effect's X), pay N life or
"life equal to the number of colors in your commanders' color identity"
(903.4f: unpayable without a commander). Additional spell costs ("As an
additional cost to cast this spell, discard a card") are paid while casting
(601.2f) and left out of the resolution; "sacrifice an artifact or discard a
card" offers both ways. "Activate only during your turn / as a sorcery / if
there are seven or more cards in your graveyard / once each turn" are
enforced; any other restriction keeps the ability unavailable. Before, the
non-mana parts of costs were ignored (Fogwell's Gym drew without discarding).

**Triggered abilities (603).** Events (damage with its source and whether it
was combat, a permanent entering, a step beginning, a spell cast, a land
tapped for mana, a permanent becoming tapped) are recorded; damage from a
resolution is read off the difference in life and damage, since applyPlan
records none. Recognized trigger events: "a source you control deals damage
to you", "you're dealt damage", "a source you control deals noncombat damage
to an opponent", "[this] enters", "a nonbasic land an opponent controls
enters", "the beginning of your upkeep / draw step / end step", "the
beginning of the / each upkeep / end step", "a player casts a spell", "you
cast a spell", "you cast an instant or sorcery spell", "a player taps a land
for mana", "[this] becomes tapped". Triggers go on the stack in APNAP order
the next time a player would get priority; a trigger with targets asks its
controller (`putTrigger`), and one with no legal target is removed (603.3d).
"That many" and "that player" are bound from the event. Intervening "if"
conditions (603.4) are checked when it triggers and on resolution, for the
wordings "this artifact is tapped", "it's not their turn", "no creatures are
on the battlefield"; "This ability triggers only once each turn" is honoured.
A trigger with an X, an "unless" or a payment the game can't compute does not
fire. Inside abilities, "if ..." conditions are now evaluated by wording
("there are seven or more time counters on it") instead of being assumed true;
an unrecognized one skips that part. Before, Cursed Recording would have dealt
20 damage on every instant.

**Analyzer gaps fixed in the game layer.** "it deals 2 damage to any target
and 1 damage to you" is split into two damage operations (the core dealt
only the first). "Draw two cards and create two Treasure tokens" and "Draw
two cards, then discard two cards" are split so the tokens and the discard
happen. A line after a trigger ("Equipped creature gets +1/+0") is no longer
part of the trigger. "it deals" names the ability's own source.

**Mana and tokens.** "Add one mana of any color" offers one action per color
(the pool used to receive the text "one mana of any color"). New objects a
resolution creates are tokens; Treasure, Food and Clue get their 111.10
abilities, and tokens leaving the battlefield cease to exist (704.5d).
Powerstone's spending restriction isn't tracked, so its mana ability is left
out. Mana Vault's "doesn't untap during your untap step" is honoured.

**Equipment (702.6).** Equip, Equip legendary creature, Equip—[cost]: sorcery
speed, target creature you control. "Equipped creature gets +N/+M and has
[keywords], can't be blocked, doesn't untap" applies to P/T, keywords, blocks
and untapping; anything else in that text is reported. 704.5n unattaches.

**Replacement effects.** City on Fire (triple), Goldnight Castigator (double to
you and to itself), The Rollercrusher Ride's delirium (double noncombat),
Fortune Thief (life can't drop below 1 from damage), Alhammarret's Archive
(double life gain and non-first draws). Cost reductions: Ruby Medallion and
its color siblings, Blasphemous Act.

**More ways to play cards.** Modal spells: one cast action per legal mode
choice (700.2a), only modes whose operations the game resolves; "choose both
if you control a commander" (Jeska's Will). Flashback (702.34a), cycling
(702.29a). "You may play that card this turn / until the end of your next
turn" lets exiled cards be played (lands use the land drop) until then; they
appear in the hand fan tagged `Exile`, flashback cards tagged `Flashback`.
Modal double-faced cards play either face (a back-face land is played as a
land); adventurer cards cast their Adventure, which is then exiled with
permission to cast the card (715.4). Transforming and split cards are not
modelled.

**X from counters, energy, keyword counters, scripted wordings.**
"where X is the number of [kind] counters on this [permanent]" is counted as
the ability resolves, including counters it put there first (Descent into
Avernus, Primordial Ooze's "{X}" payment). When a payment depends ("Then") on
an earlier layer operation, which applyPlan would process after its choices,
the plan resolves in two stages; "If you don't, tap this creature and it deals
X damage" also taps. Energy (107.14) is kept per player and paid by removing
counters ("you get {E}{E}", "you may pay {E}"); the seat shows `⚡ N`. A keyword
counter gives its keyword (122.1b), so T-45's trample counter and Spectacular
Showdown's double strike counter work. "This creature attacks each combat if
able" is a declare-attackers requirement (508.1d): the creature starts
selected and `No attack` isn't offered. Three wordings the analyzer leaves
incomplete are completed by their own text: Valakut Awakening asks which hand
cards go to the bottom (0 to all) and draws that many plus one; Descent's
"each player creates X Treasure tokens"; T-45's "put your choice of a menace,
trample, or lifelink counter on it" (asked only after paying {E}).

**Reveal until (701.20).** The core moved the wrong objects for these
wordings, so the game resolves them by their exact text. "Reveal cards from
the top of your library until you reveal an artifact card. Put that card onto
the battlefield and the rest on the bottom of your library in a random order.
[Source] deals damage to you equal to the number of cards revealed this way."
(Madcap Experiment, Audacious Reshapers; also creature/enchantment/land/
permanent variants): all revealed cards count, the rest go to the bottom in a
seeded random order, and the damage is a damage event (Auntie Blyte and the
replacements apply). Kaboom!: one cast action per non-empty set of target
players (planeswalkers aren't modelled); with two or more targets the caster
picks the order, then for each target reveals until a nonland card, deals its
mana value, and the caster clicks the order the revealed cards go to the
bottom. If every target is illegal on resolution it doesn't resolve (608.2b).

**The stack as a target.** "target spell" and "target spell or ability" now
target items on the stack (shown by name, 115.5: never itself). The game
carries out, by wording: "Counter target spell." (701.6a: removed from the
stack, a spell to its owner's graveyard, or exile with flashback); "Change the
target of target spell or ability with a single target." (115.7a: only to
another legal target, asked before resolving; none means unchanged); "You may
choose new targets for target spell or ability." (115.7d: each target can be
kept or changed). Tibalt's Trickery is resolved by its whole text: counter,
mill 1-3 at random (seeded), exile until a nonland card with a different name,
then that card's controller may cast it without paying its mana cost
(608.2g: shown in their hand tagged `Free`, or `Don't cast`), and the rest go
to the bottom at random. Deflecting Swat's "If you control a commander, you
may cast this spell without paying its mana cost." is offered as a second way
to cast it (118.9). Untimely Malfunction's change-the-target mode is offered.
Fixed while measuring: a player who isn't active and taps a land for mana
keeps priority (605.3b); before, priority went back to the active player, so
the opponent could never respond with mana.

**Free casts from an effect.** Every "cast ... without paying its mana cost"
offer uses one flow: the candidates are shown in the caster's hand tagged
`Free`, cast one by clicking it (targets and modes are asked as usual), and
`Don't cast` / `Done casting` ends the offer (608.2g: cast during resolution,
then put on the stack). Improvisation Capstone exiles until total mana value 4
or greater and lets you cast any number of them; the rest stay in exile, as
its text says. Its paradigm (702.192a) becomes a delayed offer at the
beginning of each of your precombat main phases: a copy of it from exile,
which ceases to exist if it isn't cast (704.5e). Call Forth the Tempest puts
two cascade triggers on the stack (702.85a: exile until a nonland card with
lesser mana value, may cast it free, the rest on the bottom at random); its
damage counts the total mana value of the other spells you cast this turn.

**Per-player amounts.** Three wordings whose amount differs for each player
are resolved by their exact text; every amount is taken first, then all the
damage is dealt (608.2h). Heartless Hidetsugu: half each player's life total,
rounded down. Incite Rebellion: each player and each creature they control
take damage equal to that player's creature count. Wheel of Misfortune: each
player, in APNAP order, is asked for a number (0 or more); the log doesn't
show it until all are revealed together; the highest number is dealt as
damage to each player who chose it, and everyone who didn't choose the lowest
discards their hand and draws seven (Alhammarret's Archive applies). In hot
seat the number is "secret" only in that nobody else is at the screen.

**Scripted triggers.** Three triggered abilities are resolved by their exact
text. The Rollercrusher Ride's "it deals X damage to each of up to X target
creatures" uses the X paid for the spell (107.3m; 0 if it entered without
being cast); its targets are one "up to X" field: click up to X different
creatures (115.3), then `Put on the stack`. Volcano Hellion asks for the
amount when it resolves and deals it to you and the target creature.
Enchanter's Bane asks the target enchantment's controller whether to
sacrifice it; if not, the enchantment deals damage equal to its mana value to
that player. A target that is no longer legal on resolution makes it do
nothing (608.2b).

**Chaos Warp and Visions of Phyrexia.** Chaos Warp targets a permanent on the
battlefield (the core's own field offered library cards; measured). On
resolution, a commander's owner is asked first whether it goes to the command
zone instead (903.9b); either way the owner shuffles their library (seeded)
and reveals the top card, which is put onto the battlefield if it's a
permanent card. A token shuffled away ceases to exist (111.8). Visions of
Phyrexia's end-step condition "if you didn't play a card from exile this
turn" is tracked: playing a land or casting a card from exile counts; casting
a copy doesn't. Fixed while measuring: "exile the top card of your library"
is answered with the actual top card (the core offered, on the second upkeep,
the card the first one had already exiled), and "create a tapped ... token"
now creates it tapped.

**Restricted mana (106.6).** A Powerstone's "{T}: Add {C}. This mana can't be
spent to cast a nonartifact spell." now works: the mana goes into the pool as
restricted (a pip with a dashed ring; its tooltip says why) and pays for
artifact spells, activated abilities and any other payment, but never for a
nonartifact spell. It is spent before unrestricted mana, so the rest stays
available. The same sentence on any other mana ability is read the same way.

**The rest of the Blyte list.** With these the reference list has no card that
can't be cast and no deck-check note.

- *Protection (702.16)*: "protection from [quality]" now also stops blocking
  by such creatures (702.16f), prevents damage from such sources (702.16e,
  checked wherever damage is dealt, so deathtouch and lifelink only count
  damage really dealt) and equipping by such Equipment (702.16d). Spectrum
  Sentinel's "protection from multicolored" was already a targeting rule.
- *Equipment grants*: "has ward {N}" (ward triggers like the creature's own)
  and "is a [type] in addition to its other types" (kept on the creature while
  attached), for Brotherhood Regalia.
- *Replicate (702.56a)*: when casting, choose how many times to pay it (up to
  what the pool can pay); a cast trigger then puts that many copies on the
  stack, each asking for new targets (Shattering Spree).
- *Goad (701.15) and overload (702.96)*: a goaded creature attacks each combat
  if able, a player other than the goading player if able, until that
  player's next turn. Overload is offered as another way to cast the card, for
  its overload cost, with "target" read as "each" (Spectacular Showdown).
- *Convoke (702.51a)*: casting a convoke spell lets you click untapped
  creatures to tap; each pays {1} or one mana of its color (City on Fire).
- *Suspend (702.62)*: "Suspend N—[cost]" is a special action from the hand;
  each upkeep removes a time counter; the last one lets you cast it for free,
  and a creature cast this way has haste. A suspended card shows in the hand
  fan tagged `Suspended (N)`; Greater Gargadon's sacrifice ability works from
  there.
- *Face down (708)*: morph cards can be cast face down for {3} as a 2/2 with no
  name or text, and turned face up for their morph cost at any time you have
  priority (Fortune Thief); manifest dread puts one of the top two cards onto
  the battlefield face down and the other into the graveyard (Dissection
  Tools, which then attaches to it); a manifested creature card turns face up
  for its mana cost; a face-down card that leaves the battlefield is revealed.
- *Transform (712)*: transforming double-faced cards are cast by their front
  face. Voltaic Visionary's "When you play a card exiled with this creature,
  transform this creature" is carried out (its trigger goes on the stack above
  the spell). Other transform effects are reported as not modelled (Delver of
  Secrets is a plain 1/1 with that note). "This creature can't block." is now
  read as exactly that.
- *Planeswalkers (306, 606)*: Way of the Pyromancer's "empower Jace 2" creates a
  Jace planeswalker token (or adds to yours); loyalty abilities ([−1]: Surveil
  1, [−3]: Draw a card, and "[+1]: Add {R}" granted by Way) are activated at
  sorcery speed, once per turn per planeswalker; damage removes loyalty; 0
  loyalty puts it into the graveyard; opponents can attack it (an `Attack
  Jace` choice when declaring attackers).

Fixed while measuring: "until end of turn" keyword grants never ended
(Witch's Clinic's lifelink stayed); a permanent spell's activated ability
could be read as its spell effect (Greater Gargadon went to the graveyard on
resolving); {T} abilities ignored haste for summoning sickness.

**Control changes.** Humble Defector ("Draw two cards. Target opponent gains
control of this creature.") and Pumpkin Bombs ("Draw three cards, then put a
fuse counter on this artifact. It deals damage equal to the number of fuse
counters on it to target opponent. They gain control of this artifact.") are
resolved by their exact text (the core's plan for Pumpkin Bombs had lost the
draw; measured). The new control lasts indefinitely (613.1b). The permanent
moves to its new controller's side, is removed from combat (506.4) and is
summoning sick until that player's next turn begins (302.6), so it goes back
and forth one turn at a time. Other "gain control" wordings are still not
offered.

**Copies on the stack (707.10).** A copy is a new stack item with the copied
spell's or ability's plan, modes, X and targets, controlled by whoever made
it; it isn't cast (no cast triggers) and, when it resolves or is countered, it
just ceases to exist: the card it copies isn't moved (707.10a). When the
effect lets its controller "choose new targets for the copy" (707.10c), each
target is asked with the current one first (keep it) and the others legal
from the copier's point of view. Return the Favor's spree (702.172a) is
offered as one cast per set of modes, each mode adding its {1} to the cost
(an additional cost, so paid even when cast for free): copy target instant
or sorcery spell, activated or triggered ability; and/or change the target
of a spell or ability with a single target. Cursed Recording's {T} sets up a
delayed trigger (603.7) that copies that player's next instant or sorcery
spell this turn, once. Fixed on the way: a stack item targeted by a spell is
shown by its name on the stack card (it read "item-1").

**Indestructible and Shadowspear.** 702.12b: "A permanent with indestructible
can't be destroyed." The core's DESTROY moved it anyway (measured: Shatter put
Darksteel Ingot into the graveyard); now, when a resolution's only way of
putting permanents into a graveyard is destroying them, indestructible ones
stay on the battlefield as they were. Shadowspear's "{1}: Permanents your
opponents control lose hexproof and indestructible until end of turn." takes
both keywords away from the permanents those opponents control as it
resolves (611.2c: later ones aren't affected), whatever gave them the keyword,
and they come back at cleanup (514.2). Lethal damage now reads indestructible
the same way.

**Safety net.** A spell or ability is not offered when its effect is empty or
uses an operation measured to go wrong in this game (move to battlefield,
shuffle, reveal-until outside the scripted wordings above, generic choices,
casting spells from within an effect and countering or redirecting outside
the wordings above, control changes, manifest, bounce,
goad, library searches, amounts computed from game history or per player).
The deck check lists them. For the Blyte list there are none left. Partially modelled: Spectacular Showdown (no goad, no overload),
Brotherhood Regalia (no ward, no Assassin type), Witch's Clinic (targets only
commanders; the lifelink grant was not verified), Shattering Spree (no replicate), City on Fire (no convoke), Fortune Thief (no
morph), Spectrum Sentinel (no protection from multicolored).

Still unmodelled, found the same way and kept out of the sample decks: Unsummon
(the creature stays on the battlefield) and Mind Rot (the targeted player
keeps every card) resolve without their effect.

Everything that can be done right now is marked in brass: cards in hand that can
be played, permanents with an activated ability (mana-only sources get a thinner
edge), and the player or object a pending choice can pick. Cards are played by
dragging them from the hand onto the table. Where the card is dropped never
chooses anything: a spell with targets then opens the normal selection, even
when it was dropped on a creature or a player. A target with only one legal
choice is filled in automatically, as with a click. Clicking still works: a click runs the
card's only action, or opens a small menu when it has several. Targets, X, ward
payments and combat declarations open a pending selection: legal choices are
highlighted, everything else dims, and the choice is confirmed or cancelled
from the command area. Attackers are dragged onto the mat of the player they
attack (or clicked, using the `Attack <player>` chips to pick the defender);
blockers are dragged onto the attacker they block (or clicked, then the
attacker). Attack and block drags draw an arrow; chosen creatures step toward
the centre line.

Permanents always sit in three printed, centred rows on their controller's mat,
and each permanent is in exactly one of them: creatures (any creature, including
artifact and enchantment creatures, plus planeswalkers and battles) face the
centre of the table; enchantments then artifacts share the middle row; lands sit
at the far edge. They can't be rearranged by hand. Each mat's field is a CSS
size container. An empty row shrinks to a thin strip with its printed name,
and the rows holding cards share the rest of the mat's height; each row also
fits its cards across (a tapped card counts as about 1.4 widths), so it stays
on one line. Cards take the largest size that fits, up to a table-wide
maximum. With two seats, each player's face-down hand overlays the mat's
outer edge instead of taking height from it (the bottom one sits at the
left, clear of the acting player's fan).

Mana follows rule 605.1a: "An activated ability is a mana ability if it meets
all of the following criteria: it doesn't require a target ..., it could add
mana to a player's mana pool when it resolves, it's not a loyalty ability ...,
and its cost and effect don't move any card to or from a library." Such an
ability "doesn't go on the stack" (605.3b), so Ancient Tomb's *"{T}: Add {C}{C}.
This land deals 2 damage to you."* resolves at once, damage included. The
engine decides this itself instead of trusting the client. The resolution core
records added mana as written (`{C}{C}`); the game layer splits a pure run of
symbols into one pool entry per mana, so Sol Ring adds two `{C}` that can pay
generic costs. Wordings that need a choice (`{G} or {U}`, "X mana of any one
color") stay unusable until that choice is modelled.

The card in use never takes board space. While a spell or ability waits for its
targets, and while anything is on the stack, the card is shown large over the
right edge of the table with who controls it and what it targets
(`→ Opponent`); items further down the stack are listed under it in resolution
order. The overlay ignores the pointer, and the centre band keeps its buttons
in the middle so the overlay never covers them.

Cards fly between zones instead of jumping: a played card flies from where it
was released (or from the hand when clicked) to the spotlight, or straight to
its row when it doesn't use the stack; on resolution it flies from the
spotlight to its row on the mat (turning if it enters tapped) or to the
graveyard; drawn cards fly from the library to the acting hand and dying
creatures to the graveyard. Before each new state is drawn the page records
where every card and pile is, then animates a copy of the card image from the
old position to the new one while the real card stays hidden. A dropped card
waits where it was released until the server answers. `prefers-reduced-motion`
turns flights off.

A card that goes from the stack straight to the graveyard (an instant or
sorcery after it resolves, or a countered spell) burns instead of flying: a
glowing edge climbs from the bottom while the card chars and vanishes behind
it, embers rise, and the graveyard pile pulses when it is done.

The card in use points at its targets. For the top of the stack, and for a
spell whose targets are being chosen, a curved arrow runs from the large card on
the right to each target (a permanent on the table or a player's d20), and the
target gets an orange ring. A target chosen several times gets one arrow
labelled `×2`, `×3`, and so on. Arrows are drawn once the card has settled in
the spotlight.

Combat draws arrows too, on the same layer: from the declaration of attackers
to the end of combat damage, a red arrow runs from each attacker to the d20 of
the player it attacks, and a blue arrow from each blocker to the attacker it
blocks. While attackers or blockers are still being chosen, the choices so far
are drawn live. Arrows follow cards that step forward or tap, without replaying
their draw-in.

When a spell or ability with targets resolves and a target actually takes
damage (a player loses life, a permanent is dealt damage, including damage
that kills it; a permanent that is only sacrificed, destroyed or exiled gets
no missile), a fireball
with a trail of sparks flies from the card in the spotlight along a curved path
to that target and bursts on impact. Several hurt targets are hit one after
another. The target's feedback waits for the impact: the d20 keeps showing the
old life until the hit lands, and a creature killed by the shot stays in place
until then. The spell burns only after the volley. Noncombat damage without a
target ("each creature and each player", "to you", Incite Rebellion,
Hidetsugu, Manabarbs) fires the same way: the engine keeps a short feed of the
noncombat damage dealt (`game.damageFeed`: source, what was dealt damage, how
much), and each new entry fires from the source (the card in the spotlight,
or its permanent on the table) to the player or permanent it hit. A target
both chosen and in the feed is fired at once.

The centre line holds the phase track, the combat summary and
one primary button that names what happens next: `Go to combat`, `End turn`,
`Continue`, `Resolve <spell>`, `Choose blockers`, `No blocks`, or the pending
confirmation. Secondary buttons offer `Next step` and `End turn`. Advancing
always stops for a real decision: a combat declaration with choices, a ward
payment, a new stack item or the end of the game. Feedback is short and answers
a change: cards entering slide in, damaged cards shake, P/T changes pop, the
d20 rolls with a floating life delta, resolved items show a toast, and a new
turn shows one banner. `prefers-reduced-motion` turns animation off. The log,
graveyard lists, every legal action and the raw state live in a side drawer.

A creature's P/T label shows its current power and what is left of its
toughness after damage (a 2/2 Grizzly Bears with 1 damage reads `2/1`). Each
number is compared with the printed card: green when it is above it (buffed),
red when it is below it (debuffed or damaged). There is no separate damage
badge; hovering the label shows the printed P/T and the damage marked. The
engine sends the printed values as `printedPower` / `printedToughness` in
`state.game.cards`; the rules never read them.

`game/engine.js` adds the rules *frame* around the existing engine. It does not
change `applyPlan`, `/api/card` or any viewer payload. The frame currently
models:

- two or four players at 20 life (`you`/`opponent`, or `you`/`left`/`across`/
  `right` in turn order), deterministic 20-card decks and a seven-card opening
  hand;
- steps `untap → upkeep → draw → main1 → beginCombat → declareAttackers →
  declareBlockers → assignDamage → combatDamageFirst → combatDamage →
  endCombat → main2 → end → cleanup`. Rule 103.8a: "In a two-player game, the
  player who plays first skips the draw step ... of their first turn." Rule
  103.8c: "In all other multiplayer games, no player skips the draw step of
  their first turn.";
- AP/NAP priority, a LIFO stack, mana payment and one land play per turn;
  lands and non-flash spells are main-phase only, instants follow priority, and
  a land needs an empty stack (532 cards have a standalone `Flash` keyword line
  in the corpus, which is the shape the timing gate recognises);
- mana abilities (`{T}: Add {G}.`) resolving without the stack;
- state-based actions for lethal damage, deathtouch, `life <= 0` and deck-out;
- summoning sickness and restoration of `"until end of turn"` changes at
  cleanup.

Multiplayer follows the free-for-all rules that apply with these decks:

- **Priority.** Rule 117.4: "If all players pass in succession ..., the spell or
  ability on top of the stack resolves or, if the stack is empty, the phase or
  step ends." Priority moves to the next player in turn order who is still in
  the game.
- **Attacking.** Rule 508.1b: "... the game allows the active player to attack
  multiple other players, the active player announces which player ... each of
  the chosen creatures is attacking." Rule 802.2: "all the attacking player's
  opponents are defending players". Each attacker carries `attackTargets[id]`;
  with a single opponent it is filled automatically.
- **Blocking.** Rule 802.4: "each defending player in APNAP order declares
  blockers ... The first defending player declares all their blocks, then the
  second defending player, and so on." Rule 802.4a: "A defending player can
  block only with creatures they control. Those creatures can block only
  creatures attacking that player". Attack triggers that say "defending player"
  use the player that creature attacks (802.2a).
- **Leaving the game.** A player at 0 life or who drew from an empty library
  leaves the game (players who lose at the same time leave together). Rule
  800.4a: "all objects ... owned by that player leave the game", their stack
  objects cease to exist and priority passes to the next player still in the
  game. Their turns are skipped (800.4k). Rule 104.2a: "A player still in the
  game wins the game if that player's opponents have all left the game."; if
  nobody is left, the game is a draw.
- **Perspective.** The resolution core reads "you" as the key `you` and
  "opponent" as `opponent`. Every item now resolves with its controller seated
  as `you` (and, with two players, the other player as `opponent`); the swap is
  undone right after `applyPlan()`. Before this, an opponent's *"You gain 5
  life."* (`Chaplain's Blessing`) went to you, and *"Boltwave deals 3 damage
  to each opponent."* hit the opponent itself.
- **Not modelled with more than two players.** Wordings that the core maps
  onto the single `opponent` key (`opponent`, `each player`, `controller`,
  `half their life`) are not offered and are rejected while more than two
  players are in the game.
- **Targets.** Rule 115.10a: "Unless that object or player is identified by the
  word "target" in the text of that spell or ability ..., it's not a target."
  Only wordings that say "target" open a target choice; before this, *"each
  opponent"* offered the opponent's library and hand cards as targets.

Costs are parsed only into the shapes measured in the corpus: `{N}`, single
colors, `{C}`, hybrids, `{X}`, `{T}` and combinations of them. An unrecognized
symbol makes the action unavailable instead of guessing a payment. Targets are
explicit choices from the engine's `candidateObjectIds()` and from player keys;
an action with an unchosen target is rejected. For damage wordings using
*"any target"* (888 English cards) or *"another target"* (32), the offered
objects are restricted to creatures, planeswalkers and battles per rule 115.4;
lands and other noncreature permanents are not damage targets.

Target legality also uses plain object keyword lines: `hexproof` (89 phrases),
`hexproof from ...` (21), `shroud` (39) and `protection from ...` (221), found
on 368 English cards. The source's controller, colors, types, subtypes and
counters are compared with the object's keywords: hexproof rejects a source
controlled by another player, shroud rejects every source, and the `from ...`
wordings reject a source matching the measured quality. Unmeasured qualities
are conservative rather than accepted by guesswork. Only plain keyword lines
are parsed; other granted and conditional wordings such as *"enchanted creature
has shroud"* or *"as long as it's untapped"* stay unmodeled. Protection's
blocking, damage and attachment effects are outside this slice.

Player targeting was measured before implementation: 10 English cards say
*"You have hexproof."* and 4 say *"You have shroud."* Rule 702.11c says: "Hexproof"
on a player means "You can't be the target of spells or abilities your opponents
control." Rule 702.18a says: "Shroud" means "This permanent or player can't be the
target of spells or abilities." The shared filter now removes a protected player
from player-target choices, explicit player refs and `any target` damage refs;
the source's controller decides whether own-targeting under hexproof is allowed.
The 14 measured card names are embedded in `target-legality.js` so the read-only
viewer can validate player targets without changing `/api/card` payloads. Shroud
also keeps a required target field open when no player is legal, so an
untargetable spell cannot resolve without a target.

Ward was measured before implementation. The English corpus has 249 cards with
`ward {` and 49 with a dashed `Ward—...` cost (26 distinct wordings). The
supported subset has 187 cards: 151 with a mana cost (`{1}` 20 cards, `{2}`
102, `{3}` 21, `{4}` 7, `{8}` 1), 16 with a fixed life cost (`2 life` 6, `3
life` 7, `5 life` 1, `7 life` 1, `9 life` 1), 2 with life equal to the warded
permanent's effective power (*"Pay life equal to this creature's power"*,
`Phyrexian Fleshgorger`; *"Pay life equal to Raubahn's power"*, `Raubahn, Bull
of Ala Mhigo`), 12 with a discard cost: 11 *"Discard a card"* and 1 *"Discard an
enchantment, instant, or sorcery card"* (`Saruman of Many Colors`), and 6 with a
sacrifice cost: *"Sacrifice a creature"* (`Evin, Waterdeep Opportunist`, `Vein
Ripper`), *"Sacrifice a Food"* (`Ygra, Eater of All`), *"Sacrifice a Blood
artifact"* (`The Bloodbile Swarm`), *"Sacrifice a permanent with mana value 1 or
greater"* (`Ulamog's Dreadsire`) and *"Sacrifice a legendary artifact or
legendary creature"* (`Sauron, the Dark Lord`). This includes combined lines such as *"Flying,
ward {3}"* (`Grey Host Reinforcements`) and *"Ward {2} (Whenever this creature
becomes the target ...)"* (`Cactusfolk Sureshot`). Rule 702.21a says: "Ward is a
triggered ability. Ward [cost] means 'Whenever this permanent becomes the target
of a spell or ability an opponent controls, counter that spell or ability unless
that player pays [cost].'" The game loop queues one trigger per targeted
permanent, offers the choice to the spell's or ability's controller when that
trigger resolves, deducts generic mana or life on payment, discards the chosen
card on a discard cost, sacrifices the chosen permanent on a sacrifice cost, and
counters the item on decline. Power-equal life costs use the warded permanent's
current effective power at trigger resolution and require `life >= amount`
(rule 119.4). Subtype sacrifice costs only accept permanents whose printed
subtypes match; continuous effects that add types, such as Ygra's *"Other
creatures are Food artifacts"*, are not modelled. Mana-value sacrifice costs use
the catalog's static mana value (`cmc`); rule 202.3 says: "The mana value of an
object is a number equal to the total amount of mana in its mana cost,
regardless of color." Rule 119.4 says: "If a cost or effect allows a player to
pay an amount of life greater than 0, the player may do so only if their life
total is greater than or equal to the amount of the payment. If a player pays
life, the payment is subtracted from their life total; in other words, the
player loses that much life." Rule 701.9a says: "To discard a card, move it from
its owner's hand to that player's graveyard." Rule 701.21a says: "To sacrifice a
permanent, its controller moves it from the battlefield directly to its owner's
graveyard. A player can't sacrifice something that isn't a permanent, or
something that's a permanent they don't control. Sacrificing a permanent
doesn't destroy it, so regeneration or other effects that replace destruction
can't affect this action." Rule 702.21b says: "Some ward abilities include an X
in their cost and state what X is equal to. This value is determined at the time
the ability resolves, not locked in as the ability triggers." Consequently
`ward {X}`, granted or conditional ward, and the remaining non-mana costs
(multi-permanent or differently filtered sacrifice such as *"Sacrifice three
permanents"*, *"Sacrifice a permanent with mana value 2 or greater"*, poison
counters, filtered or random discard such as *"Discard a card at random"*, and
disjunctive costs such as *"Discard a card or pay {2}"*) stay unsupported,
leaving 10 of the 49 dashed ward cards (10 distinct wordings) outside the
modelled subset. The
read-only viewer and `/api/card` payloads are unchanged.

Deck-out was measured before implementation: 3,636 English cards contain
`draw`, 474 say `you draw`, and 26 say `loses the game`. The plain numeric
wordings implemented here are the measured *"Draw two cards."* (`Divination`),
*"Draw three cards."* (`Harmonize`) and *"each player draws a card."* (51 cards,
such as `Friendly Teddy`). Rule 104.3c says: "If a player is
required to draw more cards than are left in their library, they draw the
remaining cards and then lose the game the next time a player would receive
priority. (This is a state-based action. See rule 704.)" Rule 704.5b says: "If a
player attempted to draw a card from a library with no cards in it since the
last time state-based actions were checked, that player loses the game." Rule
121.2 adds: "Cards may only be drawn one at a time. If a player is instructed to
draw multiple cards, that player performs that many individual card draws." The
engine therefore draws the remaining cards, records one attempt per player and
ends the game at the next priority check. A spell uses its controller's library;
opening hands follow rule 103.5 and do not register a rule 704.5b attempt here.
Attempts live in a module-local `WeakMap`, so neither `/api/card` nor
`serializeGame()` gains a new field. Unresolved counts such as `X`, `that many`
and `up to` stay unsupported rather than being guessed.

Combat was measured before implementation on the 39,404 English cards: 2,626
contain `attacks?`, 924 contain `blocks?`, 2,048 have a `when/whenever ...
attacks` trigger, 579 say `can't be blocked`, 112 say `attacks each
turn/combat if able`, and 19 mention assigning combat damage. The supported
keywords are the standalone keyword lines found in the corpus: `flying` (218),
`trample` (76), `vigilance` (51), `haste` (44), `reach` (41), `lifelink` (37),
`deathtouch` (36), `menace` (32), `defender` (30), `first strike` (22),
`double strike` (12) and `indestructible` (5).

Attack triggers were measured line by line (a sentence-based split undercounts
triggers that follow a keyword on the same line): 1,912 attack-trigger lines,
with `this creature attacks` as the most common clause (323). Four exact
families are implemented, all with numeric values and no cost or choice:

- `Whenever this creature attacks, it gets +N/+N until end of turn.` (23 lines)
  — `PUMP` through `applyPlan()`;
- `Whenever this creature attacks, each opponent loses N life.` (4 lines);
- `Whenever this creature attacks, defending player loses N life.` (1 line);
- `Whenever this creature attacks, you gain N life.` (4 lines).

They are queued on the stack when the creature is declared as an attacker and
resolve after both passes. Player references are bound explicitly from the
attacking creature's controller and from the real life keys, so an opponent's
trigger never falls back to the literal `you`. Combined wordings such as
`Whenever this creature attacks, each opponent loses 1 life and you gain 1
life.` (3 lines) stay unsupported: the resolver parses them as a single
`GAIN_LIFE` operation and would silently drop the loss.

A stricter watcher scan found 786 non-self attack-trigger lines and eight exact
`it gets +N/+N until end of turn` subject shapes. Six are implemented; in all
of them `it` is bound to the attacking creature, never to the watcher source:

- `Whenever a creature you control attacks, ...` (`Fervent Charge`);
- `Whenever another creature you control attacks, ...` (`Glory Bearers`);
- `Whenever a Minotaur you control attacks, ...` (`Kragma Warcaller`);
- `Whenever a creature you control with trample attacks, ...` (`Stonebrow`);
- `Whenever a creature you control with base power and toughness N/N attacks,
  ...` (`Duskana`) — printed P/T, not effective P/T;
- `Whenever a historic creature you control attacks, ...` (`New Argive`) —
  artifact, legendary or Saga from the card's actual type line.

The watcher's controller must match the attacker's controller, and `another`
skips the watcher itself. `Whenever another creature you control with toxic
attacks, ...`, `Whenever this creature or equipped creature attacks, ...` and
`saddled` wordings stay unsupported: toxic, attachments and that extra
draw/token chain are not modelled, so the effects are rejected instead of
being partially applied. `can't block`, `exert ... as it attacks`, `shadow` and
`skulk` also stay unsupported: those cards simply cannot attack or block in
this slice instead of being approximated.

Attackers, blocker groups and the attacker's blocker order are explicit UI
inputs. Damage is then applied as per-event `DAMAGE` and `GAIN_LIFE` operations
through `applyPlan()`. There is still no planeswalker/battle attacking, no
combat-damage triggers, no `can block an additional creature` handling and no
opponent AI.

Combat follows the declaration rules that apply to an empty or tapped board.
Rule 508.8 says: "If no creatures are declared as attackers or put onto the
battlefield attacking, skip the declare blockers and combat damage steps." Rule
509.1a says blockers "must be untapped", so tapped creatures are never blocker
candidates. Rule 702.111b says: "A creature with menace can't be blocked except
by two or more creatures." A single blocker is rejected and no blockers is legal.

Cards still resolve through `applyPlan()` with the same explicit inputs the
viewer uses (targets, `xPaid`, self references and gate defaults). The game
layer only decides when a spell or ability is put on the stack, when both
players have passed, and which state-based actions follow.

Only the card text that the rules allow is run:

- **Permanent spells.** Rule 608.3a says: "If the object that's resolving has
  no targets, it becomes a permanent and enters the battlefield under the
  control of the spell's controller." A creature, artifact, enchantment,
  planeswalker or battle spell therefore only moves to the battlefield. Its text
  is abilities of the permanent, so a mana ability or an ETB draw is not run as a
  spell effect. ETB, death and upkeep triggers are not modelled yet.
- **Activated abilities.** Rule 602.1a says: "The activation cost is everything
  before the colon (:)." Only groups with an activation cost are offered as
  abilities. Static text such as `Glorious Anthem` or the keyword line on
  `Serra Angel` is never an activation.
- **Auras.** Rule 303.4a says: "An Aura spell requires a target, which is
  defined by its enchant ability." Enchant targeting and attachment are not
  modelled, so Aura spells are not offered and are rejected if submitted.
- **Fresh inputs per resolution.** `applyPlan()` keeps any explicit inputs it
  finds in the state it receives (`amounts`, `damageTargetRefs`, `playerRefs`,
  target bindings, resolved ids). The game state persists between resolutions,
  so each spell, ability and combat damage event resolves from a copy with
  those inputs reset. Before this, combat damage left `amounts: {1: 1}` behind
  and a later `Lightning Bolt` dealt 1 instead of 3.
- **Mana pools.** Rule 500.5 says: "As a step or phase ends, ... any unspent mana
  left in a player's mana pool empties." Each step change empties both pools and
  logs the mana that was lost.

## Outputs

- `data/oracle-cards.jsonl.gz`: downloaded data (do not commit).
- `data/first-print-year.json`: 1.4 MB cache of `oracle_id → first year`.
- `data/report.json`: summary and the 20 most common templates.
- `data/report.md`: the same summary in readable Markdown (generated locally,
  not kept in the repository).

## Licensing and intellectual property

The code in this repository is licensed under the GNU Affero General Public
License, version 3 or (at your option) any later version (see `LICENSE`).
Anyone may use, change and share it; a changed version that is distributed,
or offered to users over a network, must make its source available under the
same license (section 13). The published site links to this repository
(`Source` in the corner notice).

The license covers this project's code only. It does not cover Magic: The
Gathering card names, rules text or images, which belong to Wizards of the
Coast, nor the card data and images served by Scryfall.

Card data comes from Scryfall and card text belongs to Wizards of the Coast.
The game is published as free, unofficial Fan Content: no payment, account,
ads or survey stands between anyone and the game, and it shows the notice the
Wizards of the Coast Fan Content Policy asks for:

> "Kitchen table is unofficial Fan Content permitted under the Fan Content
> Policy. Not approved/endorsed by Wizards. Portions of the materials used are
> property of Wizards of the Coast. ©Wizards of the Coast LLC."

The same policy reserves game mechanics ("You cannot incorporate Wizards
patents, game mechanics ... into your Fan Content without our prior written
permission") and lets Wizards ask for a take-down at any time; if asked, the
site comes down. Scryfall's terms are followed too: the data is not paywalled
or republished on its own (the game adds the rules engine), card images are
shown whole and unaltered, and Scryfall is credited next to the notice.

It must not cost money to run: everything runs in the visitor's browser and the
site is static files (see "Static build" above), so no paid service is needed.
