# Computer players (`game/ai.js`)

## At the table

In `New game…` each seat is played by `Human` or `Computer`, in two- and
four-player games alike (all four can be computers, to watch). The choice is
remembered and kept by `Rematch`. A computer seat shows an `AI` tag on its mat.
While it must act, the centre line says what it is doing as it goes
(`Opponent (AI): Cast Raging Goblin`, then `Opponent (AI): Attacks with Raging
Goblin`; `Opponent (AI) is playing…` until its first move worth showing), nothing on the table can be played for it, and each of its moves
appears as a toast below the toolbar
(`Cast Lightning Bolt → Hill Giant`, `Attacks with Primordial Ooze`, `No
blocks`, `you may pay {1}: yes`). Its hand stays face down: the bottom edge
keeps the hand of the last person who acted (only with every seat a computer
does it show the hand of the seat acting).

## How it decides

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
  sacrifice themselves (Treasure) come last, but a source that can't make a
  color the cost still needs is never tapped first (measured: Tarnished
  Citadel was tapped for its painless {C} when Lightning Bolt needed its
  painful {R}, and the Bolt couldn't be paid). X is as large as the mana
  allows; convoke taps creatures when the mana alone can't pay. The same
  planner pays for people: `payableActions` lists the plays a person could make
  by tapping, and `autoPayTaps` taps for the one they play (see
  [ui.md](ui.md#playing-cards-targets-and-combat)).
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

The entry point is `decide(state, player, { budgetMs = 1500 })`; it routes to
an answer search (`answerChoice` actions), attack and block searches for
combat declarations, or a play search, all bounded by a `Search` with a
deadline. `evaluate(state, player)` is the scoring function. `hasPlay(state,
player)` is what auto-pass asks (the session exposes it to the page as
`canAct`), and `fallback(state)` is the move used when a search can't
produce one.

## Fair play

Fair play: before simulating, hidden information is redrawn. Every library is
shuffled, and each opponent's hand is replaced by random cards from their hand
plus library. Both are sorted before the shuffle, so a decision is the same
whatever the real order of a library or the real cards in an opponent's hand
(checked by a test).

## Speed and measurements

A decision takes up to 1.5 s. Measured on the Auntie Blyte list on both sides:
three two-player games and one four-player game ran to the end (15 to 34
turns) with 0 illegal moves, about 70 to 370 ms per decision on average.

## How its moves are applied

Its moves are not undo points: `Undo` returns to the last person's move (the AI
then plays again from there). The server applies them with `POST /api/ai/step`,
which plays the computer's mana and one play, or passes until something
resolves, and returns `{ state, applied }`. The page calls it again about 0.65 s
later while a computer seat is to act. `POST /api/new` takes `ai: [seat]`.

On the page the pause between computer moves is 650 ms after a move worth
watching and 60 ms after a pass (`AI_DELAY_MS`, `AI_PASS_DELAY_MS` in
`game/app.js`); see [ui.md](ui.md#auto-pass). The browser build runs the same
code inside the Web Worker ([static-build.md](static-build.md)).
