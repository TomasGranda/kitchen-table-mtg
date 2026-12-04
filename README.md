# Kitchen table: Magic: The Gathering in the browser

A Magic: The Gathering kitchen table that runs in the browser: a rules engine
that reads real card text, computer players, two- or four-player games, and
Commander. It is free, unofficial fan content with no accounts and no ads.

**Play it:** https://kitchen-table-mtg.pages.dev

The engine is deterministic: no AI service reads the cards. Card text is split
into effects by a pattern vocabulary, turned into a resolution plan and run by
the game's rules frame. A card the engine can't model is reported and not
offered, rather than played wrong.

## Quick start

Requires Node.js 22 or newer (CI uses Node 22; developed on Node 26). There are no npm
dependencies.

```powershell
git clone https://github.com/TomasGranda/kitchen-table-mtg.git
cd kitchen-table-mtg
node scripts/fetch-scryfall.js   # downloads data/oracle-cards.jsonl.gz (~26 MB)
node scripts/serve-game.js       # http://localhost:4174
```

`data/oracle-cards.jsonl.gz` (Scryfall's *Oracle Cards* bulk file) is
required by the game, the tests and the static build, and is **not** kept in
git: fetch it once after cloning. `PORT` overrides the port.

Tests:

```powershell
node scripts/test-game.js         # 135 checks, ~10 s: game engine, session, decks, computer players
node scripts/test-resolution.js   # 324 checks, ~5 min: the card-text resolution core
npm test                          # both
```

If PowerShell blocks `npm`/`npx` scripts, use `node` directly as above, or
`npm.cmd` / `npx.cmd`.

## What works

- Two players face to face, or four at the corners of a square (hot-seat),
  each seat played by a person or by the computer.
- Turns and steps, priority, the stack, mana abilities and costs, triggered
  abilities, combat (with the common keywords, multiplayer attacks and
  blocks), state-based actions, ward, hexproof, shroud and protection.
- Commander: command zone, commander tax, partners, color identity, commander
  damage, 40 life.
- Deck lists pasted in the usual export format, checked as you type; sample
  decks, seeded shuffles, the London mulligan, undo per gesture.
- A browser build with no server: the whole game runs in a Web Worker and is
  saved in IndexedDB.

## Known limits

- Not every card plays. The deck check lists each card the engine can't cast
  and why (Auras, split cards, unmodelled cost symbols, effects measured to go
  wrong, triggers that never fire). Such cards stay in the deck and can be
  drawn, but are never offered.
- "Castable" doesn't promise every word of a card is modelled.
- Not modelled: Aura enchant targeting, split cards, most transform effects,
  companions, the "Partner with" search trigger, Background static abilities,
  "dies" triggers, attacking battles.
- Hot-seat only: there is no online multiplayer.

Details: [docs/engine.md](docs/engine.md).

## Project layout

```text
game/      the game: rules engine, computer players, session/undo, API, table UI, Web Worker
src/       the resolution core: card text → effects → resolution plan → applyPlan
app/       a separate developer viewer that replays one card's plan step by step
scripts/   servers, tests, static build, Scryfall fetch, template-mining analysis
data/      downloaded and generated data (mostly not in git)
docs/      documentation
```

## Documentation

- [docs/README.md](docs/README.md): index of all docs.
- [docs/architecture.md](docs/architecture.md): how the pieces fit together.
- [docs/adding-a-card.md](docs/adding-a-card.md): making a card play.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to contribute.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Licensing and intellectual property

The code in this repository is licensed under the GNU Affero General Public
License, version 3 or (at your option) any later version (see `LICENSE`).
Anyone may use, change and share it; a changed version that is distributed,
or offered to users over a network, must make its source available under the
same license (section 13). The published site links to this repository
(`Source` in the corner notice).

The license covers this project's code only. It does not cover Magic: The
Gathering card names, rules text or images, which belong to Wizards of the
Coast, nor the card data and images served by Scryfall.

Card data comes from Scryfall and card text belongs to Wizards of the Coast.
The game is published as free, unofficial Fan Content: no payment, account,
ads or survey stands between anyone and the game, and it shows the notice the
Wizards of the Coast Fan Content Policy asks for:

> "Kitchen table is unofficial Fan Content permitted under the Fan Content
> Policy. Not approved/endorsed by Wizards. Portions of the materials used are
> property of Wizards of the Coast. ©Wizards of the Coast LLC."

The same policy reserves game mechanics ("You cannot incorporate Wizards
patents, game mechanics ... into your Fan Content without our prior written
permission") and lets Wizards ask for a take-down at any time; if asked, the
site comes down. Scryfall's terms are followed too: the data is not paywalled
or republished on its own (the game adds the rules engine), card images are
shown whole and unaltered, and Scryfall is credited next to the notice.

It must not cost money to run: everything runs in the visitor's browser and the
site is static files (see [docs/static-build.md](docs/static-build.md)), so no
paid service is needed.
