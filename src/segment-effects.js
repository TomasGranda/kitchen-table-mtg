// Engine step 1: split oracle text into separate effects.
//
// Golden rule of the project: a period separates effects. But not every
// period does:
//   - periods inside parentheses (reminder text)
//   - periods inside quotes (token descriptions)
//   - abbreviations (e.g., i.e., Dr., etc.)
//
// Scryfall also uses line breaks to separate abilities (keyword lines,
// activated abilities, planeswalkers) and "•" for modes.

const ABBREVIATIONS = /(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|st|u\.s\.s)$/i;

// Scryfall prints some mana abilities as the whole parenthesized oracle line,
// e.g. "({T}: Add {G}.)". That is a rule, not reminder text. Keep it narrow:
// only a complete parenthesized activated mana ability is unwrapped.
const PARENTHESIZED_MANA_ABILITY = /^\(\s*((?:\{[^{}]+\}\s*,?\s*){1,4}:\s*Add\b[^()]*)\s*\)$/i;

/** Remove parenthesized reminder text. It is an explanation, not a rule. */
export function stripReminders(text) {
  const raw = String(text ?? '');
  const manaAbility = raw.trim().match(PARENTHESIZED_MANA_ABILITY);
  if (manaAbility) return manaAbility[1].trim();
  let result = raw;
  let previous;
  do {
    previous = result;
    result = result.replace(/\([^()]*\)/g, ' ');
  } while (result !== previous);
  return result.replace(/\s+/g, ' ').trim();
}

/**
 * Split an oracle text into segments.
 * Each segment carries:
 *   raw       -> original text (with reminders)
 *   clean     -> text without reminders, ready to parse
 *   separator -> '.' | 'newline' | 'bullet' | null
 *   start/end -> positions in the original string
 */
export function segmentEffects(oracleText) {
  const text = String(oracleText ?? '').replace(/\r\n?/g, '\n');
  const segments = [];
  let buffer = '';
  let start = 0;
  let parenDepth = 0;
  let openQuote = null;

  const closeSegment = (end, separator) => {
    const raw = buffer.trim();
    if (raw) {
      segments.push({
        index: segments.length,
        raw,
        clean: stripReminders(raw),
        start,
        end,
        separator,
      });
    }
    buffer = '';
    start = end + 1;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    // Inside quotes: a period never separates effects.
    if (openQuote) {
      buffer += ch;
      if (ch === openQuote) openQuote = null;
      continue;
    }
    if (ch === '"' || ch === '\u201C') {
      openQuote = ch === '\u201C' ? '\u201D' : ch;
      buffer += ch;
      continue;
    }

    // Inside parentheses: no separation either (reminder text).
    if (ch === '(') {
      parenDepth++;
      buffer += ch;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      buffer += ch;
      continue;
    }

    if (parenDepth === 0 && ch === '\n') {
      closeSegment(i, 'newline');
      continue;
    }
    if (parenDepth === 0 && ch === '\u2022') {
      closeSegment(i, 'bullet');
      continue;
    }
    if (parenDepth === 0 && ch === '.') {
      const next = text[i + 1];
      const isSentenceEnd = next === undefined || /\s/.test(next);
      const isAbbreviation = ABBREVIATIONS.test(buffer.slice(-8));
      if (isSentenceEnd && !isAbbreviation) {
        buffer += ch; // keep the period in raw
        closeSegment(i, 'period');
        continue;
      }
    }

    buffer += ch;
  }

  closeSegment(text.length, null);
  return segments;
}
