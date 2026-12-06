# The table UI (`game/app.js`, `game/index.html`, `game/styles.css`)

The page is plain JavaScript with no framework and no build step. It renders
the state the API returns (`serializeGame()` via `sessionView()`) and sends
actions back; it never decides rules itself (see
[architecture.md](architecture.md)).

Contents:

- [Welcome (first visit)](#welcome-first-visit)
- [New game dialog](#new-game-dialog)
- [Hot-seat: passing the screen](#hot-seat-passing-the-screen)
- [Layout](#layout)
- [Playing cards, targets and combat](#playing-cards-targets-and-combat)
- [The stack spotlight, flights and arrows](#the-stack-spotlight-flights-and-arrows)
- [Centre line, feedback and the side drawer](#centre-line-feedback-and-the-side-drawer)
- [Toolbar and undo](#toolbar-and-undo)
- [Zone viewer (graveyard, exile)](#zone-viewer-graveyard-exile)
- [Auto-pass](#auto-pass)
- [Debug: add a card](#debug-add-a-card)
- [Keyboard](#keyboard)

## Welcome (first visit)

Until a game has been set up or played in the session (`view.welcome`, from
`session.started` in `game/session.js`; saved with the game in the browser
build), the table is empty and one panel asks for a deck list. The first-use
goal (see `PRODUCT.md`) is the visitor's own list playing the computer within
about two minutes, so the panel holds only that path:

- A paste box. The list is checked as it is typed (`/api/deck/check`). When the
  list marks a commander (a `Commander` line or `*CMDR*`; the report's
  `listsCommander`), it is checked again as a Commander deck and the button
  becomes `Play the computer · Commander, 40 life`.
- `The computer plays`: a sample deck of the same format (Rorix Bladewing for a
  Commander list, Mono-Red Burn otherwise), changeable.
- `Play the computer` starts a two-player game: the list against the computer,
  London mulligan, a random seed. It is disabled while the list has errors.
- `No deck handy? Try a sample deck`: Mono-Red Burn against Green Stompy, 20
  life.
- `More options` opens the full `New game…` dialog (friends at one computer,
  four players, seeds).

While the welcome is up, the toolbar and the table are hidden and auto-pass
never passes (nothing is being played yet).

## New game dialog

Each seat is played by `Human` or `Computer`; with no saved choice every seat
but yours is a computer. Pasting a list that marks a commander switches the
game to 40 life, and changing the starting life swaps computer seats' sample
decks to the matching format (Rorix Bladewing / Mono-Red Burn), so a
Commander list never meets a 60-card deck by default. Each seat's deck check
is one line (size, commander, problems to fix), with errors listed in full,
a deck of the wrong size said in full (`Commander decks have exactly 100
cards, commanders included (903.5a); this one has 14: after the opening hand,
7 cards left to draw`), and the other warnings, cards that can't be cast yet
and partly modelled cards folded under a count. `Start game` is disabled while a seat's list is empty or has errors.

Seats the current game doesn't have (going from two players to four) start as
computers, and a seat with no deck chosen yet gets the format's default sample
(Rorix Bladewing at 40 life, Mono-Red Burn at 20). A person's seat has a name
field (`Ana`; kept on this device; a computer seat keeps its seat name), used
everywhere the seat is named (`Ana to act`, `Ana: choose attackers…`). With a
game in progress the dialog says so (`A game is in progress: starting a new
one ends it, and Undo can't bring it back.`) and its button reads `End this
game and start`.

## Hot-seat: passing the screen

With two or more people at the table, the hand of the person who must act is
not shown until they take the screen. When a different person must act (the
next player keeping their opening hand, a blocker, a response), the hand band
shows a panel instead (`Beto to act · Pass the screen to Beto. The hand stays
hidden until then. · Show Beto's hand`), the prompt says `Beto to act: pass the
screen, then show the hand.`, and there are no buttons to click for them until
it is revealed. The first opening hand of a game is covered too, since nobody
has taken the screen yet. While priority only bounces between people for
automatic passes, nothing changes hands: a panel that is up stays up until its
person shows their hand (the hand of the person before them never comes back
in between, measured every 30 ms through an end of turn), or until the person
before them gets a real decision. The page remembers, for the tab's session,
whose hand was last shown, so neither Undo nor a reload shows a hand to the
wrong person. Games with one person against computers never show the panel.

When the panel only asks for a response on someone else's turn or spell (a
plain priority stop, not a required decision), it says so (`Beto may respond ·
Ask Beto: any response to Shock? If not, click "Beto says no". To respond,
pass Beto the screen.`), and `Beto says no` is its primary button: the answer
is given across the table and the game goes on without the screen changing
hands twice. `Show Beto's hand` is there for a response. Whether this panel
comes up never depends on what Beto could play: while his hand is hidden, he
gets the same stops (per the `Stops` setting) with or without an instant and
open mana, so the panel tells the others nothing about his hand; once he has
the screen, auto-pass passes for him as usual. After `Beto says no` nobody is
waiting for the screen: the person who has it keeps it (their own beat or
stop follows), instead of a panel asking for Beto. While any panel is
up, Undo (and Ctrl+Z) is off, since it would bring the previous person's
decision, and their hand, back to whoever has the screen; the Undo label uses
seat names (`Undo: Pass (Beto)`). When a person shows their hand, the "Since your last
move" box tells them what happened since they last had the screen (`Life: Beto
17 → 14 · Ana cast Lava Spike.`), as it does after a computer's turn.

A button one person clicks (`Continue`, `Go to combat`, `End turn`, `Next
step`, `Resolve …`) never passes priority, or declares blockers with choices,
for another person: the loop stops when priority reaches them. Auto-pass then
passes for them if they have nothing to do; otherwise they decide, or say
`… passes` on the panel. (Before this, one person's `Continue` passed for
everyone, so the other never got a chance to respond, and the panel flashed
for a frame between passes.)

When the turn passes to someone else, the hand of the person who had the
screen goes away at once (the band reads `The turn moves on…`) until the next
person's panel comes up, so it can't be seen by whoever takes the screen
early. After `Show … hand` with nothing to do, the turn goes on by itself; and the
page never shows `… nothing to do here, passing…` without a pass on its way
(each redraw checks). The turn banner and the main-phase prompt use the seat's
name in hot-seat (`Ana's turn`, `Ana's main phase`), never "Your".

With two or more people, an unnamed person's seat is `Player 1…4` (in turn
order), since `You` and `Left` say nothing about who is who. The names are
only for that: a game with one person against computers says `You`, whatever
names a hot-seat game left on this device. During a mulligan, the prompt to
put cards on the bottom says why it comes before the next keep-or-mulligan
(`This is part of the mulligan you took (rule 103.5); then you keep this hand
or take another mulligan.`). The log uses the
same names (`Ana draws a card`, `Turn 3 · Ana · main1`) and hides priority
passes unless `Show priority passes` is clicked.

Nothing else on screen names a covered card: the prompt under the panel names
no plays, and the `Don't stop for …` chips appear only while the hand on
screen belongs to the person who has priority (not while someone else's hand
is shown because this person only passes). A person's own turn never passes
unseen: their first main phase waits for them to take the screen, even with
nothing to play. The drawer's `All actions` and `Raw state` tabs, which show
every hand and library, exist only with `?debug` in the address.

## Layout

The page is a full-screen kitchen table, not a dashboard, for two or four
players (hot-seat). Two players face each other; four players sit at the
corners of a square (you bottom-left, `left` top-left, `across` top-right,
`right` bottom-right, so turn order runs clockwise) around a shared centre
band. Each seat has a stitched playmat in its own dye (indigo for you, oxblood
for the opponent or the player across, moss for the left seat, ochre for the
right seat) with printed zones: a lands row, a row for creatures
and other permanents, a library pile and a graveyard showing its top card. Life
is shown on a d20, the mana pool as pips beside it. The hand of the player who
must act fans out face up at the bottom edge, labelled when it isn't yours,
showing about two thirds of each card (name, cost, art and type line).
Pointing at a hand card (or focusing it) lifts it a little (only on a real
pointer move, so a hand that re-fans under a still pointer lifts nothing a
second click could play) and shows it up
close over itself: about 250px wide, where its printed text is readable, with
its bottom at the window's edge and never taller than 60% of the window. That
close-up ignores clicks, so the cards next to it stay clickable through it
(moving onto one shows that card instead), and like the table preview it
opens only on a real pointer move. While the opening hand is being kept or
mulliganed (and while cards are put on the bottom), the whole hand is lifted
and spread so every card can be read at once. Every other hand stays face
down at the edge of its mat. The page never scrolls: the root hides its
overflow and the body, exactly as tall as the window, clips its own content.
The Fan Content notice in the bottom-right corner sits above the hand, on its
own dark backing, at 10px (its links 11px) and above 4.5:1 contrast. Card faces are the Scryfall `normal` images already in the corpus; a
failed image falls back to a typed face. Pointing at any other card (on the
table, a pile, the command zone or the zone viewer) shows a large preview
beside it, placed where it covers the least of the "Since your last move"
box, the life dice, the stack spotlight, the prompt and the buttons. It opens
only when the pointer really moves onto a card: a redraw that slides a card
under a still pointer opens nothing. It closes when the card is clicked, and
when the table redraws with the pointer no longer on that card.

Permanents always sit in three printed, centred rows on their controller's mat,
and each permanent is in exactly one of them: creatures (any creature, including
artifact and enchantment creatures, plus planeswalkers and battles) face the
centre of the table; enchantments then artifacts share the middle row; lands sit
at the far edge. They can't be rearranged by hand. Each mat's field is a CSS
size container. An empty row shrinks to a thin strip with its printed name,
and the rows holding cards share the rest of the mat's height: a row of many
cards, limited by the mat's width, gets only the height its cards can use,
and what it leaves goes to the others by weight (creatures 1.5, enchantments
and artifacts 1, lands 1), so the cards being fought over are the largest;
each row also
fits its cards across (a tapped card counts as about 1.4 widths), so it stays
on one line. Cards take the largest size that fits, up to a table-wide
maximum. With two seats, each player's face-down hand overlays the mat's
outer edge instead of taking height from it (the bottom one sits at the
left, clear of the acting player's fan).

Identical noncreature tokens (Treasures, Food, Clues) and identical lands
(nine Mountains) with nothing on them (no counters, damage or attachments)
and the same tapped state share one card with a brass `×N` count, so fourteen
Treasures or nine Mountains take one slot and the lands row stays readable.
Using the stack uses one of its objects. Creatures (tokens or creature lands)
are never stacked, since each one attacks and blocks on its own.

The hand band glows softly in its owner's dye, and `Beto's hand` sits on its
own backing above the cards, so in hot-seat a hand at the bottom of the table
reads as the top seat's when that seat acts. Zone labels (`Library`,
`Graveyard`), seat tags (`Active`, `Priority`) and step names are 11px at
4.5:1 or more on every dye, card badges 11px, and the phase track keeps to one
line (its column is never narrower than the track). Above the track, always in
view, is whose turn it is and which (`Turn 9 · Opponent's`, `Turn 1 · yours`),
in the active seat's dye. Each seat's tags include how many cards it holds
(`Hand 7`), since a face-down fan at a mat's edge can run off the window, and
commander damage taken reads with its source (`♛ Rorix 12/21`), so it can't be
mistaken for damage dealt. Tags on a permanent (`⚔ Loxodon Warhammer`,
`Sick`, counters, `Attacks …`, `Blocks …`) keep to the card's own width, cut
short with "…" and whole in their tooltip (`Sick`: "Summoning sick: it can't
attack, or use {T} abilities, until its controller's next turn (302.6)"), so
they never cover the next card or its P/T (measured on a full board at
1280×813: 6 tags over neighbours and 3 over a P/T before, none after). An
Equipment or Aura doesn't repeat its host's name: the host's `⚔` tag says it
(and the card's accessible name, `… · attached to Hill Giant`). The combat
summary on the right gives each attacker's power and toughness (`Serra Angel
4/4 attacks`), and the top side's attackers stay in their row instead of
dropping toward the prompt. Attack and target arrows pass behind the prompt and
buttons (which sit above the arrow layer, on their own backing while arrows
are drawn), and the turn banner shows over the upper mat, so neither hides
the buttons of the moment. The recap's column keeps a
floor (210px, or 20% of the window if less), and a long choice
(`Put Auntie Blyte, Bad Influence into the command zone`) wraps inside its
button instead of pushing the recap off the table. A disabled primary
(`Attack with 0`, `Confirm` before a pick) drops the brass entirely, so it
can't be mistaken for a live one. `Undo: …` keeps one width in the toolbar,
with the whole gesture in its tooltip. A big hand
tightens its fan so it stays clear of the Fan Content notice in the bottom
right (measured with 11 cards: 0–2% of a card's box under it at 1024–1920
wide, against 21% and 37% of the last two at 1280×813 before); a hand of 7
is laid out as before. On a Commander mat that also has an exile pile,
the command zone and exile share the second row of the zones column, so the
column stays within the mat.

## Playing cards, targets and combat

Everything that can be done right now is marked in brass: cards in hand that can
be played, permanents with an activated ability (mana-only sources get a thinner
edge), and the player or object a pending choice can pick.

Mana is tapped for you. The engine only lists a spell once its mana is in the
pool, so the server also sends `payable`: plays that become legal by tapping
untapped sources, each confirmed by finding the taps (`payableActions` in
`game/ai.js`, the computer player's own mana planner). The page offers them
like any other action; when one is played, `actInSession` taps the sources
(`autoPayTaps`: the colors the cost needs first, no mana left over, sources that
hurt or sacrifice themselves last) and plays it as one undo step. Tapping lands
by hand still works and is used first. "You may pay {X}" answered yes is paid
the same way. The seat of the person to act shows their mana (`Mana 5 · R G
C`: at most how much their untapped sources and floating mana make, and in
which colors; `manaAvailable` in the session view, from `untappedMana` in
`game/ai.js`, which applies each mana ability as the auto-payer does).
Clicking a card in hand that can't be played says why: `You already played a
land this turn.`, `… can only be cast in your main phase, with the stack
empty.`, `Shivan Dragon costs {4}{R}{R} (6 mana); you have 5 untapped mana.`,
`Counterspell costs {U}{U}; your untapped mana can't make {U}.`, or, when the
mana is there, `… the mana is there, so it needs a legal target (or another
cost it asks for).` A land with a choice as it enters (a shock land: pay 2
life or enter tapped) opens a menu of its plays.

Targets: the player chips list the other players first and the caster last.
A spell or ability with a target always shows it before it goes: with a
single legal target it is chosen already and the primary button names it
(`Cast Giant Growth → Grizzly Bears`), so one click on Tibalt's Trickery
can't counter the only spell on the stack unseen. Picking a target the
person chose sends the action at once, except one's own seat: then the
button waits, saying so (`Cast Shock → Ana (yourself)`). Cards are played by
dragging them from the hand onto the table. Where the card is dropped never
chooses anything: a spell with targets then opens the normal selection, even
when it was dropped on a creature or a player. A target with only one legal
choice is filled in automatically, as with a click. Clicking still works: a click runs the
card's only action, or opens a small menu when it has several. A permanent's
ability that would happen at once (not mana, no target or choice to make, such
as Heartless Hidetsugu's `{T}: … half that player's life total`) also opens
the menu, with its text, so it takes a second click: one click to see what a
card does never fires it. Targets, X, ward
payments and combat declarations open a pending selection: legal choices are
highlighted, everything else dims, and the choice is confirmed or cancelled
from the command area. Attackers are dragged onto the mat of the player they
attack (or clicked, using the `Attack <player>` chips to pick the defender);
blockers are dragged onto the attacker they block (or clicked, then the
attacker). Attack and block drags draw an arrow; chosen creatures step toward
the centre line. While attackers or blockers are being chosen, the primary
button is `Attack with N` / `Block with N`, disabled until one is chosen;
`No attack` / `No blocks` is the secondary one (absent when a creature must
attack), so a second click where `Choose attackers` was can't skip combat.
Choices offered as chips (players, modes, cards to discard)
and the command buttons wrap within the centre of the table; while the
spotlight is up they keep a spotlight-wide margin on both sides, so no choice
runs under it. A chosen chip is filled in brass with a check mark.

## The stack spotlight, flights and arrows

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

## Centre line, feedback and the side drawer

The centre line holds the phase track, the combat summary and
one primary button that names what happens next: `Go to combat`, `End turn`,
`Continue`, `Resolve <spell>`, `Choose blockers`, `No blocks`, or the pending
confirmation. Secondary buttons offer `Next step` and `End turn`. Advancing
always stops for a real decision: a combat declaration with choices, a ward
payment, a new stack item or the end of the game. Feedback is short and answers
a change: cards entering slide in, damaged cards shake, P/T changes pop, the
d20 rolls with a floating life delta, resolved items show a toast, and a new
turn shows one banner. `prefers-reduced-motion` turns animation off. The log,
graveyard lists, and (with `?debug` only, since they show hidden cards) every
legal action and the raw state live in a side drawer.

A creature's P/T label shows its current power and what is left of its
toughness after damage (a 2/2 Grizzly Bears with 1 damage reads `2/1`). Each
number is compared with the printed card: green when it is above it (buffed),
red when it is below it (debuffed or damaged). There is no separate damage
badge; hovering the label shows the printed P/T and the damage marked. The
engine sends the printed values as `printedPower` / `printedToughness` in
`state.game.cards`; the rules never read them.

## Toolbar and undo

A toolbar at the top left holds `Undo`, `New game…`, `Auto-pass`, `Stops`, a
`?` and the current seed. `?` opens "How this table works": six lines on what
the brass edge means, the centre line, auto-pass, stops, undo and saved
answers, and hot-seat (the game waits while it is open).
Undo works per gesture: one click, one drop or one multi-step button such as
`Continue` or `End turn` is undone at once, and the button names it (`Undo:
Play Forest`, `Undo: Resolve Lightning Bolt`). `Ctrl+Z` does the same. The
server keeps the history (`game/session.js`, up to 500 gestures; `POST
/api/undo`); a new game clears it.

Computer moves are not undo points; see
[computer-player.md](computer-player.md).

## Zone viewer (graveyard, exile)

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

## Auto-pass

**Auto-pass** (`Auto-pass: on` in the toolbar, remembered) passes priority
for a person with nothing to do, and sends a combat declaration with nothing
to choose (`No attack` without attackers, `No blocks` without blockers). It
stops where a decision makes sense:

- something of another player's on the stack they can respond to (their own
  spell or ability just resolves);
- their own main phases, when they have a play;
- on another player's turn, the end step and combat after attackers are
  declared, when they have an instant-speed play.

At each stop the centre line says why: `Your main phase: cards you can play
glow. Click one to play it; mana is tapped for you.`, `Opponent is attacking:
you can respond before blockers are declared, or continue.`, `Opponent's end
step: you can cast an instant or use an ability now, or continue.`, and so on.
"Has a play" counts plays payable by tapping mana (see Playing cards).

While auto-pass is about to pass, the centre line shows `You: nothing to do
here, passing…` instead of buttons that would vanish before they could be
used. Leaving one's own main phase is not instant: for 1.4 seconds the centre
line reads `Ana: nothing left to play, moving on…` with `Stay in this phase`,
which keeps the phase (to attack, or to hold mana) until the person acts, and
`Move on now`, which skips the rest of the beat. When it leaves the person's own main phase because nothing is left to
play, it says so once per turn (`Nothing left to play: on to combat. Undo to
go back to your main phase.` from main 1, `… your turn ends …` from main 2)
and that pass is an undo point (`Undo: Auto-pass (end of turn)`), so one
click brings the main phase back. That note, and every note on why a click did
nothing, is a brass-edged line in the centre line's right column (at the top
of the "Since your last move" box when one shows), where it takes no layout
space: a note appearing or clearing never moves the buttons. It stays until
the person's next click or key, or until a later step gives them a decision
of their own. The prompt line is always two lines tall and the button row
keeps its height while the computer plays, so the buttons don't move under the
cursor between states. Toasts (a computer's moves, a resolved spell, a player
who lost) appear below the toolbar, not over it.

**Since your last move.** When a computer seat starts acting, the page keeps
the table as the person left it and collects the computer's moves. As soon as
the person has a real decision again (not a stop auto-pass is about to skip), a
compact box beside the controls (the centre line's summary column, so the
centre line and the mats keep their height) says what happened:

- first, every life total that changed (`Life: You 40 → 37`);
- then the events in order, read from the log since that moment (the engine's
  `logSeq` counts every message, so entries past the log's 300-line cap are
  still found) and put in players' words, with their cause: `Opponent cast
  Hulking Bugbear.`, `Opponent: Attacks with Hulking Bugbear.`, `Hulking
  Bugbear hit you for 3.`, `Volcanic Hammer dealt 3 damage to Heartless
  Hidetsugu.`, `Heartless Hidetsugu died.`, sacrifices and discards;
- last, any of the person's permanents that left in a way the log didn't say
  (`Your … was exiled.`).

The latest four events show; `Show N earlier` opens the whole list over the
table (its slot keeps the closed height). While a spell is held up in the
stack spotlight, which floats over that column, the box moves to the top of
the spotlight instead (as wide as the spotlight, so the card stays whole, and
up to about a third of the window's height), so it is never hidden exactly when the computer is
acting. It stays through the person's own clicks (answering a trigger no
longer wipes it) and goes away once the turn has moved past its viewer's own
turn (seen at the computer's end step, it lasts through the viewer's turn), or
with its `×`. A later recap with nothing new doesn't replace it.

Each stop on another player's turn names what makes it worth stopping:
`Opponent is attacking: you can respond before blockers are declared, or
continue. You can play: Laughing Mad, Abrade.` Combat stops only when there
are attackers (`declares 0 attackers` is no reason to stop). Under such a stop,
up to three `Don't stop for …` chips (`Don't stop for Auntie Blyte's ability`)
tell auto-pass to ignore that play on other players' turns for the rest of the
game (a new game, with a new seed, starts with none); it can still be played
at any stop.

A yes/no a card asks (`Mana Vault: "you may pay {4}"`, Angelheart Vial)
offers `Always Yes for …` / `Always No for …` chips: for the rest of the game
that card's question is answered by itself (a remembered Yes becomes No when
it can't be paid). Each time, a note says so (`T-45 Power Armor: answered No
by itself (a saved answer). To change it: Log › Saved answers.`); the Log
drawer lists the saved answers with a `Forget` for each. They are kept for the
tab's session, so a reload keeps them. A "you may pay" that can't be paid even by tapping every
untapped source (the session view marks it `cantPay`, trying the same taps as
auto-pay) offers only `No (not enough mana to pay)`, instead of a Yes that
would fail. When leaving one's main phase loses cards still playable from
exile this turn (Jeska's Will), the beat lasts 4 seconds and names them.

`Stops: when it matters` (the default) / `Stops: all` (toolbar, remembered)
chooses how often auto-pass stops on other players' turns. With `when it matters` it
stops only when the person is attacked, or when someone else's spell or
ability targets them or something they control; the end step and untargeted
spells pass by (in one measured game against Mono-Red Burn, 9 stops became 6,
all of them burn aimed at the person or attacks).

Combat declarations say what is at stake, from the table only (power on the
battlefield, not predicted damage): `Opponent attacks you with 2 creatures (6
power) against your 20 life. You: choose blockers, or take the damage.` When
the power reaches the life total it adds `: unblocked, that is lethal`, and
when an attacking commander would reach 21 commander damage (903.10a) it says
so (`Unblocked, Rorix Bladewing reaches 21 commander damage (15 so far):
lethal.`); either way the sentence turns red. While blockers are chosen the
prompt keeps a live tally (`Unblocked: 3 damage, you'd be at 2.`, red while
it is lethal), and before attacking the swing-back note turns red too when the
other side's power reaches the attacker's life (`…; you have 14 life: that is
lethal if nothing blocks.`). With
nothing to choose, why: `Your only creature is tapped.`, `You have no
creatures to block with.` or `You have no creature that can block these
attackers.` Before attacking: `You: choose attackers, or skip combat. The
other side has 2 creatures (5 power) to swing back; you have 37 life.` (all of
their creatures, since they untap on their turn). The end of a game says how
and when: `Opponent went to 0 life. You won, after 13 turns.` (the turn count
is the table's, both players' turns); the losing mat shows a `Lost` tag on its
top edge, clear of its cards, and the combat arrows and combat list clear.
With the decks known, `Rematch (same decks, new shuffle)` is the primary
button and `New game…` the secondary one.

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

## Debug: add a card

The button only shows with `?debug` in the address (for example
`http://localhost:4174/?debug`). `+ Card (debug)` puts any catalog card into a hand: type a name
(suggestions appear from two letters on; case doesn't matter), pick the hand
(the one shown at the bottom is preselected) and `Add to hand`. The dialog stays
open to add more. The card is built exactly as a deck card would be (faces,
keywords), the log marks it `[debug]`, and it is one undo step (`Undo: Debug:
add …`). Endpoints: `GET /api/debug/card-names?q=` and `POST
/api/debug/add-card` with `{ player, name }`.

## Keyboard

One `keydown` handler in `game/app.js` (ignored while the `New game…` dialog
is open, which handles its own keys):

- `Ctrl+Z` (or `Cmd+Z`): undo the last gesture.
- `Escape`: cancels the first of these that applies: a drag in progress, the
  open card menu, the zone viewer, a pending selection (targets, costs,
  combat).
- `Enter` / `Space` on a focused, selectable player picks that player as a
  target.

Settings kept in `localStorage`: the auto-pass toggle and the last `New
game…` choices (key `kitchen-table-new-game`).
