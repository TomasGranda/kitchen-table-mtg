## Summary

<!-- What does this change and why? Link the issue: Fixes #123 -->

## Rule citations

<!-- For rules work: quote the Comprehensive Rules verbatim, in English, with the rule number (e.g. 608.2c).
     Write "n/a" if this PR does not touch rules behaviour. -->

## How I measured it

<!-- The script or test that reproduced the behaviour before the change. -->

## Checklist

- [ ] I reproduced the behaviour first (script or test); nothing is guessed
- [ ] Behaviour changes have a check in `scripts/test-game.js` (or `scripts/test-resolution.js` for the core)
- [ ] `node scripts/test-game.js` passes
- [ ] `node scripts/test-resolution.js` passes
- [ ] README / `docs/` updated for behaviour changes
- [ ] Unmodelled mechanics are not offered to the player (nothing invented or half-applied)
- [ ] The AI still only chooses among legal actions and reads no hidden information
- [ ] No Scryfall data, `dist/`, or personal data committed
- [ ] Code, comments, docs and UI text are in English
- [ ] I agree my contribution is licensed under AGPL-3.0-or-later
