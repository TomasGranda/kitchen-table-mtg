# Design decisions (effect vocabulary)

How `src/vocabulary.js` and the effect graph were shaped, batch by batch.
Background for [resolution-core.md](resolution-core.md); the measurements
quoted here are the ones the analysis produced at the time each batch landed.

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
  When this was written the markers were not resolved; `applyPlan` now
  resolves `[POWER:name]`, `[MAX_POWER:...]`, `[LIFE_GAINED]`, `[LIFE_TOTAL]`
  and a few unambiguous COUNT phrases (see
  [resolution-inputs.md](resolution-inputs.md#amounts-players-attachments-and-counters)).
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
