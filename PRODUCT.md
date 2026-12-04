# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Primary: a Magic: The Gathering player testing their own deck against the computer.** They already know the rules. They bring a list they built (often Commander, exported from Moxfield, Arena or MTGO) and want to see how it plays, alone, against computer opponents.
- **Secondary: friends playing at one computer.** Two or four people share a screen and take turns (hot-seat), with or without computer seats.
- Both arrive on a desktop or laptop with a mouse. Phones are out of scope for now.

## Product Purpose

A Magic kitchen table in the browser: a rules engine that reads real Oracle text, computer players, two- or four-player games and Commander. Success is the primary user's first win of value: **their own pasted list on the table, playing against the computer, within about two minutes of arriving.**

## Positioning

- Runs entirely in the visitor's browser: free, no account, no install, no server, no ads.
- Plays real card text through a deterministic rules engine and is honest about its limits: a card the engine can't model is reported when the deck is checked and is never offered half-applied.
- The computer plays fair: it chooses only among legal actions and never reads hidden information.

## Operating Context

- Entry is the published site (https://kitchen-table-mtg.pages.dev) or a local server.
- Deck input is a pasted text list (one card per line, as exported by deck builders) or one of the sample decks; the list is checked as it is typed (unknown names, cards the engine can't cast, size limits).
- A game has a shuffle seed that can be set or shared to reproduce it.
- The game in progress is saved in the browser and restored on the next visit, with undo.

## Capabilities and Constraints

- 2 or 4 seats; each seat is Human or Computer. Starting life 20 or 40 (Commander). London mulligan.
- UI, code and copy are in English.
- Must stay free to run: no paid services or external APIs.
- Desktop first; touch and phone layouts are not required now.
- Card images come from Scryfall and must be shown whole and unaltered (no cropping of the artist/copyright line).
- Not every card is playable yet; the deck check lists the ones that aren't.

## Brand Commitments

- Name: **Kitchen table**.
- The Wizards of the Coast Fan Content Policy notice must stay visible, verbatim, with the Scryfall credit and the link to the source code (AGPL-3.0).
- No Wizards of the Coast logos or trademarks as branding.

## Evidence on Hand

- The published site and the open-source repository (https://github.com/TomasGranda/kitchen-table-mtg).
- Sample decks in `game/decks.js`, including a real 100-card Commander list (Auntie Blyte).
- No user research, testimonials, usage numbers or reviews exist; none may be invented.

## Product Principles

1. **Their deck, on the table, fast.** Every step between arriving and playing one's own list against the computer has to earn its place.
2. **Honest about the rules.** Never pretend a card works; say clearly what isn't supported and why.
3. **Free and local.** Nothing to sign up for, nothing that costs money to run.
4. **Respect players who know Magic.** Use the game's own terms and flow; explain the interface, not the rules.
