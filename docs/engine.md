# Game engine (`game/engine.js`)

The game engine adds the rules *frame* (turns, priority, the stack, costs,
combat, triggers, state-based actions, Commander) around the resolution core
in `src/` ([resolution-core.md](resolution-core.md)). Card text still resolves
through `applyPlan()`; the engine decides when a spell or ability is put on the
stack, when all players have passed, what each resolution is given, and which
state-based actions follow. How the pieces connect is in
[architecture.md](architecture.md).

```powershell
node scripts/serve-game.js   # http://localhost:4174 (PORT overrides the port)
node scripts/test-game.js    # 142 game-loop checks (about 10 s)
```

The engine does not change `applyPlan`, `/api/card` or any viewer payload.
Card-by-card mechanics that were built while measuring real decks (Equipment,
replacement effects, flashback, the stack as a target, free casts,
planeswalkers, protection, morph, ...) are in [measurements.md](measurements.md).

Contents:

- [Players, turns and steps](#players-turns-and-steps)
- [Multiplayer](#multiplayer)
- [Which card text runs](#which-card-text-runs)
- [Costs and mana](#costs-and-mana)
- [Targets, hexproof, shroud and ward](#targets-hexproof-shroud-and-ward)
- [Choices while resolving](#choices-while-resolving)
- [Triggered abilities](#triggered-abilities)
- [Combat](#combat)
- [State-based actions and deck-out](#state-based-actions-and-deck-out)
- [Decks, shuffling and mulligans](#decks-shuffling-and-mulligans)
- [Commander](#commander)
- [Safety net for unmodelled text](#safety-net-for-unmodelled-text)
- [Undo and the session](#undo-and-the-session)

## Players, turns and steps

The frame currently models:

- two or four players (`you`/`opponent`, or `you`/`left`/`across`/`right` in
  turn order), starting at 20 life, or 40 in Commander (903.7; the API also
  accepts 30). `Quick test game` / `POST /api/new` without `decks` deals the
  fixed 20-card test deck in order with no shuffle; chosen decks are
  shuffled from a seed (see [Decks](#decks-shuffling-and-mulligans)). Each
  player draws a seven-card opening hand;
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
  cleanup. Summoning sickness follows 302.6 ("unless the creature has been
  under its controller's control continuously since their most recent turn
  began"): `turnEntered` holds the turn a creature arrived or changed control,
  `turnBegan` each player's most recent turn, and `summoningSick` compares
  them. A creature that arrives on its controller's turn can't use a {T}
  ability during the other players' turns that follow either; until this was
  measured it could (only "entered this turn" was checked). Games saved
  without `turnBegan` keep the old check.

The step list is `STEPS` in `game/engine.js`.

Rule 500.5 says: "As a step or phase ends, ... any unspent mana left in a
player's mana pool empties." Each step change empties both pools and logs the
mana that was lost.

## Multiplayer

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

## Which card text runs

Cards still resolve through `applyPlan()` with the same explicit inputs the
viewer uses (targets, `xPaid`, self references and gate defaults). The game
layer only decides when a spell or ability is put on the stack, when all
players have passed, and which state-based actions follow.

Only the card text that the rules allow is run:

- **Permanent spells.** Rule 608.3a says: "If the object that's resolving has
  no targets, it becomes a permanent and enters the battlefield under the
  control of the spell's controller." A creature, artifact, enchantment,
  planeswalker or battle spell therefore only moves to the battlefield. Its text
  is abilities of the permanent, so a mana ability or an ETB draw is not run as a
  spell effect. Its triggered abilities fire only through the recognized
  events in [Triggered abilities](#triggered-abilities) ("enters" and
  beginning-of-step triggers are among them; "dies" triggers are not).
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

## Costs and mana

Costs are parsed only into the shapes measured in the corpus: `{N}`, single
colors, `{C}`, hybrids, `{X}`, `{T}` and combinations of them (`parseCost()`,
paid by `paymentPlan()`). An unrecognized symbol makes the action unavailable
instead of guessing a payment.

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

Mana follows rule 605.1a: "An activated ability is a mana ability if it meets
all of the following criteria: it doesn't require a target ..., it could add
mana to a player's mana pool when it resolves, it's not a loyalty ability ...,
and its cost and effect don't move any card to or from a library." Such an
ability "doesn't go on the stack" (605.3b), so Ancient Tomb's *"{T}: Add {C}{C}.
This land deals 2 damage to you."* resolves at once, damage included. The
engine decides this itself instead of trusting the client. The resolution core
records added mana as written (`{C}{C}`); the game layer splits a pure run of
symbols into one pool entry per mana, so Sol Ring adds two `{C}` that can pay
generic costs.

**Mana with a choice.** A mana ability that lets the player choose as the mana
is added (605.3b: it doesn't use the stack, so the choice is made then) offers
one action per choice, labelled with what it adds: "Add one mana of any color"
(`Birds of Paradise: {T}: Add one mana of any color → {G}`), "Add {R} or {G}"
and "Add {R}, {G}, or {W}" (dual and tri lands, 395 lands), "Add three mana of
any one color" (`→ {G}{G}{G}`), and "one mana of any color in your commander's
color identity" (Command Tower, Arcane Signet; 903.4f: nothing without a
commander). The pool used to receive the words ("{R} or {G}"), which paid for
nothing. A mana ability written as reminder text (`({T}: Add {R} or {G}.)`,
shock lands) is that line alone: the analyzer used to group the next line ("As
this land enters, you may pay 2 life") with it, and the ability then refused
to resolve.

**Lands entering tapped.** A land's own text about how it enters is applied as
it is played: "This land enters tapped."; "enters tapped unless" you control N
or more / N or fewer other lands, N or more basic lands, a basic land, a
[subtype] or a [subtype] (check lands, "a planeswalker"), a player has N or less
life, you have N or more opponents, or your opponents control N or more lands;
"If you control N or more other lands, this land enters tapped." Shock lands
("As this land enters, you may pay 2 life. If you don't, it enters tapped.")
offer two plays, `Play Stomping Ground, paying 2 life (untapped)` (only with
the life, 119.4) and `Play Stomping Ground tapped`; snarls ("you may reveal a
Mountain or Forest card from your hand") offer `…, revealing Mountain
(untapped)` when the hand holds one. Any other wording about the land entering
tapped (`If you were the starting player, this land enters tapped.`) makes it
enter tapped, and the deck check says `Enters tapped: condition not modelled`.
Lands put onto the battlefield by an effect (not played) don't read this text.

**Mana and tokens.** "Add one mana of any color" offers one action per color
(see above). New objects a
resolution creates are tokens; Treasure, Food and Clue get their 111.10
abilities, and tokens leaving the battlefield cease to exist (704.5d).
Powerstone's spending restriction isn't tracked, so its mana ability is left
out. Mana Vault's "doesn't untap during your untap step" is honoured.

The Powerstone sentence above predates restricted mana, which now works:

**Restricted mana (106.6).** A Powerstone's "{T}: Add {C}. This mana can't be
spent to cast a nonartifact spell." now works: the mana goes into the pool as
restricted (a pip with a dashed ring; its tooltip says why) and pays for
artifact spells, activated abilities and any other payment, but never for a
nonartifact spell. It is spent before unrestricted mana, so the rest stays
available. The same sentence on any other mana ability is read the same way.

## Targets, hexproof, shroud and ward

Targets are explicit choices from the engine's `candidateObjectIds()` and
from player keys; an action with an unchosen target is rejected. For damage
wordings using *"any target"* (888 English cards) or *"another target"* (32),
the offered objects are restricted to creatures, planeswalkers and battles per
rule 115.4; lands and other noncreature permanents are not damage targets.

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

The ward cost parser is `src/ward.js`; the hexproof/shroud/protection filter is
`src/target-legality.js`.

## Choices while resolving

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

**Analyzer gaps fixed in the game layer.** "it deals 2 damage to any target
and 1 damage to you" is split into two damage operations (the core dealt
only the first). "Draw two cards and create two Treasure tokens" and "Draw
two cards, then discard two cards" are split so the tokens and the discard
happen. A line after a trigger ("Equipped creature gets +1/+0") is no longer
part of the trigger. "it deals" names the ability's own source.

## Triggered abilities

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

`triggerEventModelled()` is the check the deck report uses; a few triggers
are carried out by their exact text instead (`TRIGGER_SCRIPTS`, see
[measurements.md](measurements.md#scripted-triggers) and
[adding-a-card.md](adding-a-card.md)).

## Combat

Combat was measured before implementation on the 39,404 English cards: 2,626
contain `attacks?`, 924 contain `blocks?`, 2,048 have a `when/whenever ...
attacks` trigger, 579 say `can't be blocked`, 112 say `attacks each
turn/combat if able`, and 19 mention assigning combat damage. The supported
keywords are the standalone keyword lines found in the corpus: `flying` (218),
`trample` (76), `vigilance` (51), `haste` (44), `reach` (41), `lifelink` (37),
`deathtouch` (36), `menace` (32), `defender` (30), `first strike` (22),
`double strike` (12) and `indestructible` (5).

Keywords printed together on one line are read too (`keywordsFrom`): a line
that is a comma-separated list of keyword phrases (`Flying, haste` on Rorix
Bladewing and Goldnight Castigator) gives each modelled keyword in it, and a
list with unmodelled ones (`Flying, ward {2}`, `Flying, protection from
black`) gives only the modelled ones. A line with any part that isn't a
keyword phrase (a sentence, a level or station line such as `9+ | Flying,
first strike`) gives none. Measured on the 38,895-card catalog: 944 cards have
a list made only of modelled keywords and 182 more mix them with others (1,078
creatures in all); before this, all of them lost those keywords.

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
inputs. Damage is then applied as per-event `DAMAGE` and `GAIN_LIFE`
operations through `applyPlan()`. Planeswalkers can be attacked (508.1b; see
[measurements.md](measurements.md#the-rest-of-the-blyte-list)); battles cannot.
There is no `can block an additional creature` handling. Computer opponents
are described in [computer-player.md](computer-player.md).

Combat follows the declaration rules that apply to an empty or tapped board.
Rule 508.8 says: "If no creatures are declared as attackers or put onto the
battlefield attacking, skip the declare blockers and combat damage steps." Rule
509.1a says blockers "must be untapped", so tapped creatures are never blocker
candidates. Rule 702.111b says: "A creature with menace can't be blocked except
by two or more creatures." A single blocker is rejected and no blockers is legal.

## State-based actions and deck-out

State-based actions cover lethal damage, deathtouch, `life <= 0`, deck-out,
toughness 0 or less (704.5f, below), tokens that left the battlefield (704.5d),
Equipment that is no longer legally attached (704.5n), planeswalkers with 0
loyalty, and commander damage (704.6c, see [Commander](#commander)). The
function is `stateBasedActions()`.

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

## Decks, shuffling and mulligans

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

## Commander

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

## Safety net for unmodelled text

A spell or ability is not offered when its effect is empty or uses an
operation measured to go wrong in this game. The list is
`UNSAFE_OPERATION_TYPES` in `game/engine.js` (move to battlefield, shuffle,
reveal-until, move to a library zone, generic choices, casting spells from
within an effect, countering, changing targets, control changes, manifest,
bounce, goad, copying spells, choose-both, transform), checked by
`unsafePlan()`, which also rejects library searches, per-player amounts and
amounts computed from game history. Wordings the game carries out itself by
exact text (the scripted wordings in [measurements.md](measurements.md)) are
exempt: a spell or ability with a script skips the check, and
`gameHandledIds()` removes the operations the game performs itself. The deck check lists every card affected (see
[adding-a-card.md](adding-a-card.md)).

For the Auntie Blyte list there are none left. Before the work described in
[measurements.md](measurements.md#the-rest-of-the-blyte-list) these were
reported as partially modelled: Spectacular Showdown (no goad, no overload),
Brotherhood Regalia (no ward, no Assassin type), Witch's Clinic (targets only
commanders; the lifelink grant was not verified), Shattering Spree (no
replicate), City on Fire (no convoke), Fortune Thief (no morph), Spectrum
Sentinel (no protection from multicolored).

Still unmodelled when measured, and kept out of the sample decks: Unsummon
(the creature stays on the battlefield) and Mind Rot (the targeted player
keeps every card) resolved without their effect. Note that `cardSupport()`
currently reports both as playable with no notes, which is the "castable
does not promise every word is modelled" caveat in action: measure them again
before relying on either.

## Undo and the session

`game/session.js` holds one game plus its undo history. The engine never
mutates a state it was given (`applyAction` clones first), so history entries
are plain references, up to 500 gestures (`HISTORY_LIMIT`). Undo works per
gesture: one click, one drop or one multi-step button such as `Continue` or
`End turn` is one entry (`POST /api/undo`); a new game clears the history.
Computer moves are not undo points (see
[computer-player.md](computer-player.md)). The browser build keeps the last 20
undo steps across a reload ([static-build.md](static-build.md)).

API (`game/api.js`, shared by the Node server and the browser worker):
`GET /api/state`, `POST /api/new`, `GET /api/decks`, `POST /api/deck/check`,
`POST /api/action`, `POST /api/undo`, `POST /api/ai/step`,
`GET /api/debug/card-names`, `POST /api/debug/add-card`.
