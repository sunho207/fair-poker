import type { Hand } from '@fairpoker/core';
import { breakdown } from '../components/Chips';

/**
 * The chips in the middle, as they were bet: each player's bet for a street goes in as the chips it
 * was drawn with (never changed for fewer, larger chips), and antes as they were posted. Worked out
 * from the hand's log, so it's the same live and after a reload. Bets go in when the next street
 * begins, or as soon as every bet on the table is back to nothing (the round is over). If the chips
 * don't add up to `total` (the pot), the fewest chips for it instead.
 */
export function potChips(hand: Hand, total: number): number[] {
  const chips: number[] = [];
  let bets = new Map<number, number>();
  const sweep = () => {
    for (const amount of bets.values()) if (amount > 0) chips.push(...breakdown(amount));
    bets = new Map();
  };
  for (const e of hand.log) {
    if (e.t === 'post') {
      if (e.kind === 'ante') chips.push(...breakdown(e.amount));
      else bets.set(e.seat, (bets.get(e.seat) ?? 0) + e.amount);
    } else if (e.t === 'act') {
      if (e.kind !== 'fold' && e.kind !== 'check') bets.set(e.seat, e.to);
    } else if (e.t === 'street') sweep();
  }
  // The round is over (the engine has swept the bets) before the next street's cards are out.
  if (hand.players.every((p) => !p || p.streetBet === 0)) sweep();
  const sum = chips.reduce((a, b) => a + b, 0);
  return sum === total ? chips : breakdown(total);
}

/**
 * The bets of the betting round that just ended, by seat, as they finally stood (including the call
 * that ended it, which comes in the same step as the sweep). Empty while a round is still on.
 */
export function sweptBets(hand: Hand): Map<number, number> {
  let bets = new Map<number, number>();
  let swept = new Map<number, number>();
  for (const e of hand.log) {
    if (e.t === 'post') {
      if (e.kind !== 'ante') bets.set(e.seat, (bets.get(e.seat) ?? 0) + e.amount);
    } else if (e.t === 'act') {
      if (e.kind !== 'fold' && e.kind !== 'check') bets.set(e.seat, e.to);
    } else if (e.t === 'street') {
      swept = bets;
      bets = new Map();
    }
  }
  if (hand.players.every((p) => !p || p.streetBet === 0) && bets.size) swept = bets;
  return new Map([...swept].filter(([, amount]) => amount > 0));
}
