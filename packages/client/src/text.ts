import {
  type Card,
  type LogEntry,
  type TableState,
  Category,
  bestFive,
  categoryOf,
  evaluate,
  handLabel,
  rankOf,
  suitOf,
} from '@fairpoker/core';
import type { Fmt } from './format';

/** Card names are capitalized everywhere: "Ten of Hearts", "Ace of Spades". */
const SUIT_WORDS = ['Clubs', 'Diamonds', 'Hearts', 'Spades'];
const RANK_WORDS = ['Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Jack', 'Queen', 'King', 'Ace'];

export function cardWords(c: Card): string {
  return `${RANK_WORDS[rankOf(c)]} of ${SUIT_WORDS[suitOf(c)]}`;
}

/** One log entry as a plain sentence, for screen-reader announcements. */
export function logSentence(state: TableState, e: LogEntry, fmt: Fmt, realFrom = 0): string {
  const name = (seat: number) => state.seats[seat]?.name ?? state.hand?.players[seat]?.name ?? `Seat ${seat + 1}`;
  switch (e.t) {
    case 'start':
      return `Hand ${handLabel(e.hand, realFrom).replace('#', '')}. ${name(e.button)} has the button.`;
    case 'post':
      return `${name(e.seat)} posts ${e.kind === 'sb' ? 'the small blind' : e.kind === 'bb' ? 'the big blind' : 'an ante'}, ${fmt(e.amount)}.`;
    case 'act':
      switch (e.kind) {
        case 'fold':
          return `${name(e.seat)} folds${e.timeout ? ' (timed out)' : ''}.`;
        case 'check':
          return `${name(e.seat)} checks${e.timeout ? ' (timed out)' : ''}.`;
        case 'call':
          return `${name(e.seat)} calls ${fmt(e.amount)}.`;
        case 'bet':
          return `${name(e.seat)} bets ${fmt(e.to)}.`;
        case 'raise':
          return `${name(e.seat)} raises to ${fmt(e.to)}.`;
        case 'allin':
          return `${name(e.seat)} is all-in for ${fmt(e.to)}.`;
      }
      return '';
    case 'street':
      return `${e.street[0]!.toUpperCase()}${e.street.slice(1)}: ${e.cards.map(cardWords).join(', ')}.`;
    case 'show':
      return `${name(e.seat)} shows ${e.cards.map(cardWords).join(' and ')}.`;
    case 'muck':
      return `${name(e.seat)} mucks.`;
    case 'fault':
      return `${e.seats.map(name).join(', ')} failed to respond.`;
  }
}

/**
 * The cards that actually make a hand's category (the pair, both pairs, the
 * straight…), without kickers. Used to highlight what you've got.
 */
export function madeCards(cards: Card[]): Card[] {
  if (cards.length < 5) return [];
  const five = bestFive(cards);
  const cat = categoryOf(evaluate(cards));
  if (cat === Category.HighCard) return [];
  if (cat === Category.Straight || cat === Category.Flush || cat === Category.StraightFlush || cat === Category.FullHouse) {
    return five;
  }
  const counts = new Map<number, number>();
  for (const c of five) counts.set(rankOf(c), (counts.get(rankOf(c)) ?? 0) + 1);
  return five.filter((c) => (counts.get(rankOf(c)) ?? 0) >= 2);
}
