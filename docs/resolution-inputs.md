# Resolution core: operation handlers and explicit inputs

Reference for `src/apply-resolution.js` (`applyPlan`, `createState`). The
overview is in [resolution-core.md](resolution-core.md). The rule throughout:
an operation the state cannot resolve on its own is recorded as `unsupported`
(or recorded in a `flags.*` list without acting) instead of being guessed; the
caller can supply the missing decision or value through an explicit
`createState({ ... })` input keyed by operation id.

Contents:

- [Unsupported operations](#unsupported-operations)
- [Amounts, players, attachments and counters](#amounts-players-attachments-and-counters)
- [Reveals and looks](#reveals-and-looks)
- [Coin flips](#coin-flips)
- [Reveal until](#reveal-until)
- [Status marks and stickers](#status-marks-and-stickers)
- [Choices and piles](#choices-and-piles)
- [X paid, mana value, copies and transform](#x-paid-mana-value-copies-and-transform)
- [Recorded permissions and events](#recorded-permissions-and-events)
- [Player refs, characteristics and referential amounts](#player-refs-characteristics-and-referential-amounts)
- [Corpus totals by input family](#corpus-totals-by-input-family)

## Unsupported operations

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

## Amounts, players, attachments and counters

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

## Reveals and looks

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

## Coin flips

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

## Reveal until

`REVEAL_UNTIL` walks the library in order and records every card revealed up to
and including the card that ends the reveal. Conditions are accepted from an
explicit whitelist: card types, type pairs, `nonland permanent`, `historic`,
`basic land`, `non-Human creature`, `nonlegendary creature`, colors and the
subtypes `Shrine`, `Aura`, `Saga`, `Equipment`, `Elf` and `Elemental`. Counts can
be one, two or three. Conditions that need mana value, an unresolved `X`, a
chosen kind, a reference to another object or an unmodeled property (such as
`shiny`) stay `unsupported`. The reveal itself is read-only and does not set
`choiceMade`, so it cannot open a `CHOICE_MADE` gate.

## Status marks and stickers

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

## Choices and piles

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

## X paid, mana value, copies and transform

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

## Recorded permissions and events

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

## Player refs, characteristics and referential amounts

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

## Corpus totals by input family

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
