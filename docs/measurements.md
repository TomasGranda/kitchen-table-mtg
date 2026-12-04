# Playing a real list (measured on an Auntie Blyte Commander deck)

Card-by-card mechanics of the game engine ([engine.md](engine.md)) that were
built or fixed by playing a real 100-card list. The general parts of the same
work (choices while resolving, costs, triggered abilities, mana and tokens, the
safety net) are in [engine.md](engine.md).

The sample `Commander: Auntie Blyte (your list)` is a player's 100-card list
kept as given. Every card was cast or activated in the engine and its result
checked; what follows was built or fixed from those measurements. All of it
lives in `game/engine.js` (applyPlan is unchanged).

Contents:

- [Equipment](#equipment-7026)
- [Replacement effects](#replacement-effects)
- [More ways to play cards](#more-ways-to-play-cards)
- [X from counters, energy, keyword counters, scripted wordings](#x-from-counters-energy-keyword-counters-scripted-wordings)
- [Reveal until](#reveal-until-70120)
- [The stack as a target](#the-stack-as-a-target)
- [Free casts from an effect](#free-casts-from-an-effect)
- [Per-player amounts](#per-player-amounts)
- [Scripted triggers](#scripted-triggers)
- [Chaos Warp and Visions of Phyrexia](#chaos-warp-and-visions-of-phyrexia)
- [The rest of the Blyte list](#the-rest-of-the-blyte-list)
- [Control changes](#control-changes)
- [Copies on the stack](#copies-on-the-stack-70710)
- [Indestructible and Shadowspear](#indestructible-and-shadowspear)

## Equipment (702.6)

**Equipment (702.6).** Equip, Equip legendary creature, Equip—[cost]: sorcery
speed, target creature you control. "Equipped creature gets +N/+M and has
[keywords], can't be blocked, doesn't untap" applies to P/T, keywords, blocks
and untapping; anything else in that text is reported. 704.5n unattaches.

## Replacement effects

**Replacement effects.** City on Fire (triple), Goldnight Castigator (double to
you and to itself), The Rollercrusher Ride's delirium (double noncombat),
Fortune Thief (life can't drop below 1 from damage), Alhammarret's Archive
(double life gain and non-first draws). Cost reductions: Ruby Medallion and
its color siblings, Blasphemous Act.

## More ways to play cards

**More ways to play cards.** Modal spells: one cast action per legal mode
choice (700.2a), only modes whose operations the game resolves; "choose both
if you control a commander" (Jeska's Will). Flashback (702.34a), cycling
(702.29a). "You may play that card this turn / until the end of your next
turn" lets exiled cards be played (lands use the land drop) until then; they
appear in the hand fan tagged `Exile`, flashback cards tagged `Flashback`.
Modal double-faced cards play either face (a back-face land is played as a
land); adventurer cards cast their Adventure, which is then exiled with
permission to cast the card (715.4). Split cards are not modelled;
transforming double-faced cards are cast by their front face, and only one
transform wording is carried out (see *Transform (712)* under
[The rest of the Blyte list](#the-rest-of-the-blyte-list)).

## X from counters, energy, keyword counters, scripted wordings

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

## Reveal until (701.20)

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

## The stack as a target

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

## Free casts from an effect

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

## Per-player amounts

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

## Scripted triggers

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

## Chaos Warp and Visions of Phyrexia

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

## The rest of the Blyte list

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

## Control changes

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

## Copies on the stack (707.10)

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

## Indestructible and Shadowspear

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
