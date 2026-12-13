import type { HandSeat } from './types.js';

export interface Pot {
  amount: number;
  /** Non-folded seats that contributed up to this pot's level, ascending. */
  eligible: number[];
}

/**
 * Split everything committed this hand into a main pot and side pots.
 *
 * Each distinct contribution level forms a layer; consecutive layers with the
 * same eligible seats are merged. A layer only one seat is eligible for is that
 * seat's uncalled bet, which it simply wins back. Folded seats' chips stay in
 * the layers they reached but make them eligible for nothing.
 */
export function computePots(players: readonly (HandSeat | null)[]): Pot[] {
  const seats = players.filter((p): p is HandSeat => p !== null && p.committed > 0);
  const levels = [...new Set(seats.map((p) => p.committed))].sort((a, b) => a - b);
  const pots: Pot[] = [];
  let carry = 0;
  let prev = 0;
  for (const level of levels) {
    let amount = carry;
    carry = 0;
    for (const p of seats) amount += Math.min(p.committed, level) - Math.min(p.committed, prev);
    const eligible = seats
      .filter((p) => !p.folded && p.committed >= level)
      .map((p) => p.seat)
      .sort((a, b) => a - b);
    prev = level;
    if (eligible.length === 0) {
      // Only folded seats reached this level (not possible in normal play).
      // Give the chips to the pot below; if none, carry them upward.
      const last = pots[pots.length - 1];
      if (last) last.amount += amount;
      else carry = amount;
      continue;
    }
    const last = pots[pots.length - 1];
    if (last && sameSeats(last.eligible, eligible)) last.amount += amount;
    else pots.push({ amount, eligible });
  }
  if (carry > 0) {
    // Everything was committed by folded seats only; nobody can win it.
    throw new Error('computePots: chips with no eligible seat');
  }
  return pots;
}

function sameSeats(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((s, i) => s === b[i]);
}

/**
 * Split `amount` equally among `seats`; leftover chips go one at a time to the
 * seats in `order` (clockwise from the left of the button).
 */
export function splitChips(amount: number, seats: readonly number[], order: readonly number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (seats.length === 0) return out;
  const share = Math.floor(amount / seats.length);
  let odd = amount - share * seats.length;
  for (const s of seats) out.set(s, share);
  for (const s of order) {
    if (odd === 0) break;
    if (out.has(s)) {
      out.set(s, out.get(s)! + 1);
      odd--;
    }
  }
  return out;
}
