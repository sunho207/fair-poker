import { type Card, rankOf, suitOf } from './cards.js';

/**
 * Hand categories, weakest to strongest.
 */
export enum Category {
  HighCard = 0,
  Pair = 1,
  TwoPair = 2,
  Trips = 3,
  Straight = 4,
  Flush = 5,
  FullHouse = 6,
  Quads = 7,
  StraightFlush = 8,
}

export const CATEGORY_NAMES = [
  'High card',
  'Pair',
  'Two pair',
  'Three of a kind',
  'Straight',
  'Flush',
  'Full house',
  'Four of a kind',
  'Straight flush',
] as const;

/**
 * A hand score: higher is better, equal means a tie. Layout (24 bits):
 * category << 20 | r1 << 16 | r2 << 12 | r3 << 8 | r4 << 4 | r5, where r1… are
 * the tiebreak ranks (0 = deuce … 12 = ace) in significance order.
 */
export type HandScore = number;

const ACE_LOW_MASK = 0b1_0000_0000_1111; // A, 5, 4, 3, 2

function score(category: Category, ranks: readonly number[]): HandScore {
  let s = category << 20;
  for (let i = 0; i < 5; i++) s |= (ranks[i] ?? 0) << (16 - 4 * i);
  return s;
}

/** Highest rank of a straight contained in a 13-bit rank mask, or -1. */
function straightHigh(mask: number): number {
  for (let high = 12; high >= 4; high--) {
    const m = 0b11111 << (high - 4);
    if ((mask & m) === m) return high;
  }
  return (mask & ACE_LOW_MASK) === ACE_LOW_MASK ? 3 : -1;
}

/** Ranks present in a mask, highest first. */
function ranksDesc(mask: number): number[] {
  const out: number[] = [];
  for (let r = 12; r >= 0; r--) if (mask & (1 << r)) out.push(r);
  return out;
}

/**
 * Score the best 5-card hand from 5 to 7 cards.
 */
export function evaluate(cards: readonly Card[]): HandScore {
  if (cards.length < 5 || cards.length > 7) {
    throw new Error(`evaluate needs 5–7 cards, got ${cards.length}`);
  }
  const counts = new Array<number>(13).fill(0);
  const suitMasks = [0, 0, 0, 0];
  const suitCounts = [0, 0, 0, 0];
  let mask = 0;
  for (const c of cards) {
    const r = rankOf(c);
    const s = suitOf(c);
    counts[r]!++;
    suitMasks[s]! |= 1 << r;
    suitCounts[s]!++;
    mask |= 1 << r;
  }

  const flushSuit = suitCounts.findIndex((n) => n >= 5);
  if (flushSuit >= 0) {
    const sf = straightHigh(suitMasks[flushSuit]!);
    if (sf >= 0) return score(Category.StraightFlush, [sf]);
  }

  const quads: number[] = [];
  const trips: number[] = [];
  const pairs: number[] = [];
  for (let r = 12; r >= 0; r--) {
    const n = counts[r]!;
    if (n === 4) quads.push(r);
    else if (n === 3) trips.push(r);
    else if (n === 2) pairs.push(r);
  }

  if (quads.length > 0) {
    const q = quads[0]!;
    const kicker = ranksDesc(mask & ~(1 << q))[0]!;
    return score(Category.Quads, [q, kicker]);
  }

  if (trips.length > 0 && (trips.length > 1 || pairs.length > 0)) {
    const t = trips[0]!;
    const p = Math.max(trips[1] ?? -1, pairs[0] ?? -1);
    return score(Category.FullHouse, [t, p]);
  }

  if (flushSuit >= 0) {
    return score(Category.Flush, ranksDesc(suitMasks[flushSuit]!).slice(0, 5));
  }

  const st = straightHigh(mask);
  if (st >= 0) return score(Category.Straight, [st]);

  if (trips.length > 0) {
    const t = trips[0]!;
    return score(Category.Trips, [t, ...ranksDesc(mask & ~(1 << t)).slice(0, 2)]);
  }

  if (pairs.length >= 2) {
    const [p1, p2] = pairs as [number, number];
    const kicker = ranksDesc(mask & ~(1 << p1) & ~(1 << p2))[0]!;
    return score(Category.TwoPair, [p1, p2, kicker]);
  }

  if (pairs.length === 1) {
    const p = pairs[0]!;
    return score(Category.Pair, [p, ...ranksDesc(mask & ~(1 << p)).slice(0, 3)]);
  }

  return score(Category.HighCard, ranksDesc(mask).slice(0, 5));
}

export function categoryOf(s: HandScore): Category {
  return (s >> 20) as Category;
}

const RANK_WORDS = [
  'Twos',
  'Threes',
  'Fours',
  'Fives',
  'Sixes',
  'Sevens',
  'Eights',
  'Nines',
  'Tens',
  'Jacks',
  'Queens',
  'Kings',
  'Aces',
] as const;
const RANK_WORD = [
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Jack',
  'Queen',
  'King',
  'Ace',
] as const;

function tiebreak(s: HandScore, i: number): number {
  return (s >> (16 - 4 * i)) & 0xf;
}

/** Human-readable description, e.g. "Full house, Kings full of Sevens". */
export function describe(s: HandScore): string {
  const r = (i: number) => tiebreak(s, i);
  switch (categoryOf(s)) {
    case Category.StraightFlush:
      return r(0) === 12 ? 'Royal flush' : `Straight flush, ${RANK_WORD[r(0)]} high`;
    case Category.Quads:
      return `Four of a kind, ${RANK_WORDS[r(0)]}`;
    case Category.FullHouse:
      return `Full house, ${RANK_WORDS[r(0)]} full of ${RANK_WORDS[r(1)]}`;
    case Category.Flush:
      return `Flush, ${RANK_WORD[r(0)]} high`;
    case Category.Straight:
      return `Straight, ${RANK_WORD[r(0)]} high`;
    case Category.Trips:
      return `Three of a kind, ${RANK_WORDS[r(0)]}`;
    case Category.TwoPair:
      return `Two pair, ${RANK_WORDS[r(0)]} and ${RANK_WORDS[r(1)]}`;
    case Category.Pair:
      return `Pair of ${RANK_WORDS[r(0)]}`;
    default:
      return `${RANK_WORD[r(0)]} high`;
  }
}

/** Every k-element combination of items (small inputs only). */
export function combinations<T>(items: readonly T[], k: number): T[][] {
  const out: T[][] = [];
  const pick: T[] = [];
  const go = (start: number) => {
    if (pick.length === k) {
      out.push([...pick]);
      return;
    }
    for (let i = start; i <= items.length - (k - pick.length); i++) {
      pick.push(items[i]!);
      go(i + 1);
      pick.pop();
    }
  };
  go(0);
  return out;
}

/** The five cards that make the best hand (for highlighting in the UI). */
export function bestFive(cards: readonly Card[]): Card[] {
  const target = evaluate(cards);
  if (cards.length === 5) return [...cards];
  for (const combo of combinations(cards, 5)) {
    if (evaluate(combo) === target) return combo;
  }
  throw new Error('unreachable: no 5-card subset matches the best score');
}
