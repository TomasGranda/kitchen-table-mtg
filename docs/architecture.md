# Architecture

Kitchen table is plain JavaScript (ES modules, Node 22+), with no
dependencies and no build step for development. There are four layers:

| Layer | Where | What it does |
|---|---|---|
| Resolution core | `src/` | Turns one card's Oracle text into effects, a dependency graph and a resolution plan, and applies a plan to a small state. Knows nothing about turns. |
| Game engine | `game/engine.js` and friends | The rules frame: turns and steps, priority, the stack, costs and mana, triggers, combat, state-based actions, Commander. Calls the core to resolve card text. |
| Table UI | `game/app.js`, `game/index.html`, `game/styles.css` | Renders the state and sends actions. No rules logic. |
| Resolution viewer | `app/`, `scripts/serve-app.js` | A separate developer tool that replays one card's plan step by step. Not part of the game. |

The project began as the resolution core plus template-mining scripts
([resolution-core.md](resolution-core.md)); the game was built on top of it
without changing the core's defaults.

## The resolution core (`src/`)

| File | Role |
|---|---|
| `catalog.js` | `loadCatalog()`: reads `data/oracle-cards.jsonl.gz` into a `Map` of name → card fields (Node only). |
| `segment-effects.js` | Splits rules text into effect segments; `stripReminders()`. |
| `vocabulary.js` | Pattern vocabulary; `analyzeCard()` builds the effect graph (`id`, `type`, `dependsOn`, `guard`, `frames`, ...). |
| `resolution.js` | `buildResolutionPlan()`: layers, immediate actions, static text, definitions, replacements, excluded. |
| `activation-plans.js` | `buildActivationPlans()`: one plan per ability root. |
| `apply-resolution.js` | `createState()`, `applyPlan()`, `announceTargets()`, `castPlan()`, `candidateObjectIds()`, `effectivePT()`, `deterministicChoose`. |
| `target-legality.js` | Hexproof, shroud, `hexproof from` and protection checks for targets. |
| `ward.js` | Ward cost parsing. |

Details: [resolution-core.md](resolution-core.md),
[resolution-inputs.md](resolution-inputs.md).

## The game layer (`game/`)

| File | Role |
|---|---|
| `engine.js` | `createGame()`, `legalActions()`, `applyAction()`, `serializeGame()`, `stateBasedActions()`, `processTriggers()`, `cardSupport()`, ... (see [engine.md](engine.md)). |
| `session.js` | One game plus its undo history; runs computer seats (`aiStepInSession`); `sessionView()` adds `canAct` for auto-pass. |
| `api.js` | `handleApi()`: every `/api/*` request. Used by both the Node server and the browser worker. No network or file access. |
| `ai.js` | Computer players ([computer-player.md](computer-player.md)). |
| `decks.js` | Sample decks, deck-list parsing and `checkDeck()`. |
| `cards.js` | Seats (`SEATS`), the fixed test decks, `STARTING_LIFE`, `OPENING_HAND`. |
| `worker.js` | Browser build only: runs the session in a Web Worker ([static-build.md](static-build.md)). |
| `app.js`, `index.html`, `styles.css` | The table UI ([ui.md](ui.md)). |

## Data flow of one action

1. **UI.** The player clicks or drags; `game/app.js` builds an action from
   the `legalActions` list it received (it never invents one) and calls
   `api('/api/action', { action })`.
2. **Transport.** Locally, that is an HTTP `POST` to `scripts/serve-game.js`
   (port 4174). In the static build (`data-mode="static"`), the same request
   is posted to the Web Worker `game/worker.js`. Both call `handleApi()` in
   `game/api.js`.
3. **Session.** `handleApi` calls `actInSession()` in `game/session.js`, which
   calls `applyAction()` and, if the action is the first of a user gesture
   (`checkpoint`, the default; the page sends `checkpoint: false` for the
   later actions of a multi-step button), pushes the previous state onto the
   undo history.
4. **Engine.** `applyAction(state, action)` never mutates the state it is
   given. It applies the action (cast, activate, pass, declare attackers,
   answer a choice, ...) or returns `{ state, error }` with the state
   unchanged when the action is not legal. When all players have passed, the
   top of the stack resolves; state-based actions are checked
   (`stateBasedActions`), and pending triggers are put on the stack before a
   player would receive priority (`processTriggers`, 603.3).
5. **Resolution through `src/`.** Resolving a spell or ability takes the
   card's plan (`plansFor()`: `analyzeCard` → `buildResolutionPlan` /
   `buildActivationPlans`, cached per card), seats the item's controller as
   `you`, and calls `applyPlan()` on a copy of the state with fresh explicit
   inputs (targets, `xPaid`, amounts). Decisions the core asks for through
   `choose` either have a forced answer or stop the resolution and become a
   pending question for the player (`answerChoice`). Wordings the core gets
   wrong are carried out by the engine's own scripts by exact text (see
   [adding-a-card.md](adding-a-card.md)).
6. **State back.** The new state is stored in the session; `sessionView()`
   returns `serializeGame(state)` plus the legal actions, undo label and
   `canAct`. The page diffs card positions, animates, and redraws.

Computer seats use the same path: the page calls `POST /api/ai/step`, and
`aiStepInSession()` asks `decide()` in `game/ai.js` for actions from the same
`legalActions` list, then applies them with `applyAction()`.

## The browser build

`scripts/build-static.js` copies the page, `game/*.js` and `src/*.js` (except
`catalog.js`) into `dist/` and writes `catalog.json` from the Scryfall file.
In the page, `app.js` detects `data-mode="static"`, starts
`new Worker('/game/worker.js?tab=<id>', { type: 'module' })` (the tab's own
id), and sends it the same requests it would send the server. The worker loads
`catalog.json`, restores the tab's save from IndexedDB (or the latest one),
answers with `handleApi()`, and saves after every change, under the tab's key. Nothing runs on a server. See [static-build.md](static-build.md).

## Tests

- `node scripts/test-resolution.js`: 324 checks on the core (`src/`).
- `node scripts/test-game.js`: 139 checks on the engine, session, decks and AI.

Both read `data/oracle-cards.jsonl.gz` and take minutes.
