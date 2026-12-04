# Resolution core and template mining (`src/`)

The project started as a proof of concept for measuring how many Magic cards
can be implemented **without AI**, by detecting repeated rules text and
turning it into templates. That analysis is still here, and its output (the
effect graph, the resolution plan and `applyPlan`) is what the game engine in
`game/` runs card text through. The core itself does not run turns, priority
or combat: see [engine.md](engine.md) for that.

Contents:

- [Template mining](#template-mining)
- [Effect engine](#effect-engine)
- [Conceptual resolution plan](#conceptual-resolution-plan)
- [Minimal application](#minimal-application)
- [Local resolution viewer](#local-resolution-viewer)
- [Regression tests](#regression-tests)
- [Current results](#current-results), [Chart export](#chart-export),
  [By first-print year](#by-first-print-year), [Outputs](#outputs)

Related: [resolution-inputs.md](resolution-inputs.md) (every operation
handler and explicit input of `applyPlan`, with the corpus totals) and
[design-decisions.md](design-decisions.md) (how the vocabulary was built,
batch by batch).

## Template mining

Requires Node.js 22 or newer (CI uses Node 22; developed on Node 26) and the Scryfall bulk file.

```powershell
node scripts/fetch-scryfall.js      # download ~26 MB of Scryfall data (not kept in the repository)
node scripts/analyze-templates.js   # generate data/report.json and data/report.md
```

The same commands exist as `npm run fetch`, `npm run analyze` and
`npm run run` (both). If PowerShell's execution policy blocks `npm` ("script
execution is disabled"), run `node scripts/...` directly or use `npm.cmd`.

1. `scripts/fetch-scryfall.js` queries the Scryfall API and downloads the
   *Oracle Cards* bulk file (compressed JSONL, one card per Oracle ID) to
   `data/oracle-cards.jsonl.gz`.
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

`npm run probe` and `npm run patterns` are shortcuts for the first two scripts.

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

Operation handlers, the explicit inputs passed through `createState(...)`
(`xPaid`, `amounts`, `copySources`, `playerRefs`, `revealSources`, ...) and
how each family moved the corpus totals are documented in
[resolution-inputs.md](resolution-inputs.md).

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

## Local resolution viewer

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

## Regression tests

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

## Current results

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

## Chart export

`node scripts/export-chart-csv.js` writes `data/cards-status.csv`: one row per
Commander-legal card with card metadata, parser counts, plan bucket counts and
engine trace counts. `size` is the effect count. Suggested RawGraphs packed
bubble mapping: Size = `effects` (or `unsupported_ops`), Color =
`execution_status`, Label = `name`. The export puts the card itself in the
synthetic state, so its engine totals (43,943 applied / 482 skipped / 3,081
unsupported) differ from the all-English fixture quoted above. The file is a
snapshot of that export; later engine-only changes are not written back to it.

## By first-print year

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

## Outputs

- `data/oracle-cards.jsonl.gz`: downloaded data (do not commit).
- `data/first-print-year.json`: 1.4 MB cache of `oracle_id → first year`.
- `data/report.json`: summary and the 20 most common templates.
- `data/report.md`: the same summary in readable Markdown (generated locally,
  not kept in the repository).
- `data/patterns.json`: optional, written by `find-patterns.js --out`.
- `data/cards-status.csv`: written by `export-chart-csv.js` (see above).
