/**
 * Cards are indices 0–51 in canonical order 2c, 2d, 2h, 2s, 3c, …, As
 * (index = rank * 4 + suit). The same table is used by the shuffle protocol.
 */
export type Card = number;

export const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'] as const;
export const SUITS = ['c', 'd', 'h', 's'] as const;

export type Rank = (typeof RANKS)[number];
export type Suit = (typeof SUITS)[number];

/** Rank value 0 (deuce) … 12 (ace). */
export function rankOf(card: Card): number {
  return card >> 2;
}

/** Suit value 0 (clubs) … 3 (spades). */
export function suitOf(card: Card): number {
  return card & 3;
}

export function cardToString(card: Card): string {
  assertCard(card);
  return RANKS[rankOf(card)]! + SUITS[suitOf(card)]!;
}

export function parseCard(text: string): Card {
  if (text.length !== 2) throw new Error(`bad card: ${text}`);
  const rank = RANKS.indexOf(text[0]!.toUpperCase() as Rank);
  const suit = SUITS.indexOf(text[1]!.toLowerCase() as Suit);
  if (rank < 0 || suit < 0) throw new Error(`bad card: ${text}`);
  return rank * 4 + suit;
}

export function parseCards(text: string): Card[] {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(parseCard);
}

export function isCard(value: unknown): value is Card {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < 52;
}

export function assertCard(value: unknown): asserts value is Card {
  if (!isCard(value)) throw new Error(`not a card: ${String(value)}`);
}

export function fullDeck(): Card[] {
  return Array.from({ length: 52 }, (_, i) => i);
}
