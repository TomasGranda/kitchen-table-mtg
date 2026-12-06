# Static build (no server)

Published at **https://kitchen-table-mtg.pages.dev** (Cloudflare Pages, free
plan, project `kitchen-table-mtg`).

The game also runs entirely in the browser, as a static site for free static
hosting (Cloudflare Pages). Wrangler 4 tries to move Pages projects to Workers;
the project was created once with `pages project create ... --force` so it
stays on Pages, and later deploys need no flag. In PowerShell use `npx.cmd`
(the `npx.ps1` script is blocked by the execution policy):


```powershell
node scripts/build-static.js   # writes dist/ (needs data/oracle-cards.jsonl.gz)
node scripts/serve-static.js   # preview dist/ on http://localhost:4177 (files only, no API; PORT overrides)
npx.cmd wrangler pages deploy dist --project-name kitchen-table-mtg --branch main --commit-dirty=true
```

Deploying needs access to the Cloudflare account that owns the project; for a
fork, create your own Pages project and use its name.

## What `dist/` contains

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

`build-static.js` fails if any file is over 25 MiB and prints the file count,
total size and number of cards. The page's `app.js` and `styles.css` are copied
to the root of `dist/`; every other `game/*.js` goes to `dist/game/`.

## The worker and the save

`game/worker.js` answers the page's messages with `handleApi()` from
`game/api.js`, exactly as `scripts/serve-game.js` does over HTTP, so a change
to the engine or the API needs no separate browser path. The save lives in the
IndexedDB database `kitchen-table` (store `saves`), one per tab under the key
`tab:<id>`, written 600 ms after the last change that moved the game, so two
tabs never overwrite each other's game. The tab's id lives in its
sessionStorage (`kitchen-table-tab`), so a reload finds the same game; each tab
holds a Web Lock named after its id, and a duplicated tab (which copies
sessionStorage) finds the lock taken and picks a new id. A tab with no save of
its own (a new tab or visit) shows the welcome, which offers the most recent
game still in progress (`Resume the last game · turn 9, against the computer`,
via `/api/resume`, answered by the worker only) rather than walking into it:
on a shared computer it may be someone else's. Resumed, it becomes that tab's
own copy;
the newest 6 saves are kept (saves from before this were under `current`).
Each save stores `savedAt`, the seats, the
`New game…` setup, the computer seats, the state and the last 20 history
entries. If storage is blocked (private browsing), the game starts fresh and
is simply not saved. Running the game in a worker also keeps a computer
player's thinking from freezing the page.

## Measured

Measured on the preview: the page loads in about 1 s locally, and a Commander
game against the computer plays, and survives a reload, with no console
errors.
