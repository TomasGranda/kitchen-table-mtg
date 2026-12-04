// Read-only card catalog used by the game loop. It keeps the Scryfall fields
// the game needs to pay costs and build resolution plans; no rule text is
// rewritten here.
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';

export async function loadCatalog(file) {
  const cards = new Map();
  const lines = createInterface({
    input: createReadStream(file).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line) continue;
    const card = JSON.parse(line);
    if (card.lang !== 'en' || !card.name || cards.has(card.name)) continue;
    cards.set(card.name, {
      name: card.name,
      mana_cost: card.mana_cost ?? '',
      cmc: card.cmc ?? 0,
      type_line: card.type_line ?? '',
      oracle_text: card.oracle_text ?? '',
      power: card.power ?? null,
      toughness: card.toughness ?? null,
      loyalty: card.loyalty ?? null,
      colors: Array.isArray(card.colors) ? [...card.colors] : [],
      // Scryfall's color identity (903.4: mana symbols in cost and rules text,
      // color indicator, both faces) and keyword list, for Commander deck checks.
      color_identity: Array.isArray(card.color_identity) ? [...card.color_identity] : [],
      keywords: Array.isArray(card.keywords) ? [...card.keywords] : [],
      // Double-faced cards keep their rules text on the faces.
      faces_text: Array.isArray(card.card_faces)
        ? card.card_faces.map((face) => face.oracle_text ?? '').join('\n')
        : '',
      layout: card.layout ?? 'normal',
      faces: Array.isArray(card.card_faces)
        ? card.card_faces.map((face) => ({
          name: face.name ?? '',
          mana_cost: face.mana_cost ?? '',
          type_line: face.type_line ?? '',
          oracle_text: face.oracle_text ?? '',
          power: face.power ?? null,
          toughness: face.toughness ?? null,
          colors: Array.isArray(face.colors) ? [...face.colors] : null,
          image: face.image_uris?.normal ?? null,
        }))
        : null,
      image: card.image_uris?.normal ?? card.card_faces?.[0]?.image_uris?.normal ?? null,
    });
  }
  return cards;
}
