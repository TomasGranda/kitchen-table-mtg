# Contributing to Kitchen table

Thanks for your interest! Kitchen table is a Magic: The Gathering kitchen table that runs in the browser: a rules engine, computer players, 2 or 4 players, Commander. It is plain JavaScript (ES modules) with no dependencies and no build step except the static build.

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to help

- **Report a card that plays wrong.** This is the most valuable contribution. See [Reporting a card that misbehaves](#reporting-a-card-that-misbehaves).
- **Add support for a card or mechanic.** See [docs/adding-a-card.md](docs/adding-a-card.md).
- **Improve the computer player.** See [docs/computer-player.md](docs/computer-player.md).
- **Improve the UI.** See [docs/ui.md](docs/ui.md).
- **Improve the docs.** Typos, unclear explanations and missing examples are all welcome.

Look for issues labelled `good first issue` and `help wanted`.

## Setup

You need Node.js 22 or newer (CI uses Node 22; the project is developed on Node 26). There is nothing to `npm install`.

```
git clone https://github.com/TomasGranda/kitchen-table-mtg.git
cd kitchen-table-mtg
node scripts/fetch-scryfall.js     # or: npm run fetch
node scripts/serve-game.js         # http://localhost:4174
```

`fetch-scryfall.js` downloads Scryfall's Oracle Cards file (about 24 MB) to `data/oracle-cards.jsonl.gz`. It is required and is not in git. Other entry points:

- `node scripts/serve-app.js`: the read-only resolution viewer (port 4173).
- `node scripts/build-static.js`: writes the static site to `dist/`. `node scripts/serve-static.js` previews it on port 4177. See [docs/static-build.md](docs/static-build.md).

## Running the tests

```
node scripts/test-game.js          # 132 checks, about 10 seconds
node scripts/test-resolution.js    # 324 checks, about 5 minutes
npm test                           # both
```

Each script prints one `PASS`/`FAIL` line per check and sets a non-zero exit code if anything fails. Both suites must pass before a PR can be merged. CI runs them on every pull request. The check counts grow over time; the numbers above are a snapshot.

## Project rules

These rules exist because the project is about getting Magic's rules right and staying honest about what is and is not modelled.

1. **Measure before implementing.** Reproduce the behaviour with a script or a test first. Never guess what the engine does or what a card needs.
2. **Cite the rules.** Rules work quotes the Magic Comprehensive Rules verbatim, in English, with the rule number (for example `608.2c`), both in code comments and in the PR description. Rules: <https://magic.wizards.com/en/rules>. The hyperlinked copy at <https://yawgatog.com/resources/magic-rules/> is handy for looking things up.
3. **Never invent X values, choices or outcomes.** If a mechanic isn't modelled, it must not be offered to the player rather than being half-applied. The engine has a safety net that filters out unsafe plans; don't work around it.
4. **The AI plays fair.** It only ever chooses among the engine's legal actions, and it must never read hidden information (opponents' hands, library order).
5. **Fix things in the game layer.** Fixes go in `game/engine.js`, keyed by the card's exact Oracle wording. Don't change `applyPlan`'s defaults or the viewer's `/api/card` payloads.
6. **Everything is in English.** Code, comments, docs, UI and console text. Issues and PRs in English are preferred; Spanish is welcome too.
7. **Every behaviour change comes with a check.** Add it to `scripts/test-game.js` (or `scripts/test-resolution.js` for the core in `src/`). Both suites must pass.
8. **Keep the docs current.** Update the README and the relevant file in `docs/` when behaviour changes.
9. **The game stays free to run.** No paid services, no external APIs; everything runs in the browser.
10. **Keep data and personal information out of git.** Don't commit `data/oracle-cards.jsonl.gz`, `dist/`, or any Scryfall data dump (Scryfall's terms don't allow republishing their data). Don't include personal data (paths, names, emails, tokens) in code, tests, logs or screenshots.

## Workflow

1. **Open or discuss an issue first** for anything non-trivial (new mechanics, engine or AI changes, UI redesigns). Small fixes and typos can go straight to a PR.
2. **Fork** the repository and create a branch from `main` with a descriptive name (`fix-ward-on-copies`, `docs-static-build`).
3. **Reproduce, then change.** Write the failing check or script first.
4. **Keep the PR small and focused.** One behaviour or one card family per PR is much easier to review than a bundle.
5. **Run both test suites** locally and fill in the pull request template (summary, rule citations, checklist).
6. **CI must pass.** The `Tests` workflow runs both suites.
7. **Review.** A maintainer will review; expect questions about rule citations and edge cases. Push follow-up commits to the same branch.

### Commit messages

Short, imperative subject line (about 50-72 characters), no trailing period. Add a body when the *why* isn't obvious, and cite rule numbers there if relevant.

```
Fix ward cost payment when the spell is copied

Cites rule 702.21a (quote the exact rule text here, verbatim).
```

## Reporting a card that misbehaves

Open an issue with the **Card or rule plays wrong** form. Please include:

- **Card name** (exactly as printed) and its current **Oracle text**.
- **What the rules say should happen**, quoting the Comprehensive Rules verbatim with the rule number.
- **What actually happened**, including any error in the browser console.
- **The shuffle seed and steps.** Set a seed in the "New game…" dialog; the seed in use is shown in the toolbar. With the same seed, decks and seats, the game shuffles identically, so a maintainer can reproduce your game. List the decks, seats and the actions you took.
- **Where you played**: the published site (<https://kitchen-table-mtg.pages.dev>) or a local server, plus your browser or Node version.

If you can, add a failing check to `scripts/test-game.js` yourself. That is the best bug report there is.

## Where things live

- `src/`: the resolution core. It parses Oracle text into resolution plans and applies them.
- `game/`: the game. `engine.js` is the rules engine (turns, priority, stack, combat, costs, triggers, state-based actions), `ai.js` is the computer player, `session.js` holds a game with its undo history and AI seats, `api.js` is the request handler shared by the Node server and the browser worker, `worker.js` is the browser build, and `app.js`, `index.html` and `styles.css` are the UI.
- `app/`: the read-only resolution viewer.
- `scripts/`: data download, servers, the static build, the test suites and analysis scripts.

Documentation index: [docs/README.md](docs/README.md). Start with [docs/architecture.md](docs/architecture.md), then:

- [docs/engine.md](docs/engine.md): the rules engine
- [docs/resolution-core.md](docs/resolution-core.md): Oracle text to resolution plans
- [docs/computer-player.md](docs/computer-player.md): the AI
- [docs/adding-a-card.md](docs/adding-a-card.md): supporting a new card or mechanic
- [docs/ui.md](docs/ui.md): the interface
- [docs/static-build.md](docs/static-build.md): the static build and deployment

## Licensing

The project's code is licensed under [AGPL-3.0-or-later](LICENSE). By submitting a contribution you agree that it is licensed under the same terms.

The license covers the project's code only. Card names, rules text and images are the property of Wizards of the Coast; card data and images come from Scryfall. Kitchen table is unofficial Fan Content permitted under the Wizards of the Coast Fan Content Policy and is not approved or endorsed by Wizards. Quoting a card's Oracle text in a test or a code comment is fine (rules work needs it); don't add card images, bulk card data or Scryfall downloads to the repository.
