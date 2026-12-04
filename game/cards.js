// Small, deterministic decks for the game loop. Every card name must exist in
// the Scryfall catalog; the order is fixed instead of shuffled so tests and
// the UI always start from the same hand.
const CYCLE = [
  "Sol Ring",
  "Forest",
  "Mountain",
  "Llanowar Elves",
  "Grizzly Bears",
  "Lightning Bolt",
  // {R} instant: "Scorching Spear deals 1 damage to any target."
  "Scorching Spear",
];

function deck() {
  return Array.from({ length: 20 }, (_, index) => ({
    name: CYCLE[index % CYCLE.length],
    count: 1,
  }));
}

/**
 * Seats in turn order. With four players they sit at the corners of a square
 * ("you" bottom-left, then left, across and right, clockwise).
 */
export const SEATS = {
  2: ["you", "opponent"],
  4: ["you", "left", "across", "right"],
};

export const PLAYERS = SEATS[2];

export function decksFor(players) {
  return Object.fromEntries(players.map((player) => [player, deck()]));
}

export const DECKS = decksFor(PLAYERS);

export const STARTING_LIFE = 20;
export const OPENING_HAND = 7;
