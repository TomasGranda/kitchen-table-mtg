# Documentation

Start with [architecture.md](architecture.md), then the doc for the part you
are changing. The project overview and quick start are in the
[top-level README](../README.md); how to contribute is in
[CONTRIBUTING.md](../CONTRIBUTING.md).

| Doc | What it covers |
|---|---|
| [architecture.md](architecture.md) | The layers (`src/` core, `game/` engine, UI, viewer), the data flow of one action, and the browser build's Web Worker. |
| [engine.md](engine.md) | The game engine: turns and steps, priority, the stack, costs and mana, targets and ward, choices while resolving, triggers, combat, state-based actions, decks and mulligans, Commander, the safety net for unmodelled text, undo and the API. |
| [measurements.md](measurements.md) | Card-by-card mechanics built by playing a real Auntie Blyte Commander list (Equipment, replacement effects, flashback, the stack as a target, free casts, planeswalkers, protection, morph, copies, ...). |
| [computer-player.md](computer-player.md) | The computer players in `game/ai.js`: how they choose, fair play with hidden information, speed. |
| [adding-a-card.md](adding-a-card.md) | A practical guide: find why a card doesn't play, measure, cite the rule, fix the smallest thing, add a check. |
| [ui.md](ui.md) | The table UI: layout, hand and drag-and-drop, the stack spotlight, animations and missiles, zone viewer, auto-pass, debug add-card, keyboard. |
| [static-build.md](static-build.md) | `build-static.js`, `serve-static.js`, the Web Worker and IndexedDB save, deploying to Cloudflare Pages. |
| [resolution-core.md](resolution-core.md) | The project's origin: the `src/` resolution core, template mining, the local resolution viewer, reports, chart export and results. |
| [resolution-inputs.md](resolution-inputs.md) | Reference for `applyPlan`: every operation handler, the explicit `createState` inputs, and how each moved the corpus totals. |
| [design-decisions.md](design-decisions.md) | How the effect vocabulary was designed, batch by batch. |
