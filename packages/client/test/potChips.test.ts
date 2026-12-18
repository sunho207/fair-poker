import { describe, expect, it } from 'vitest';
import type { Hand, HandSeat, LogEntry } from '@fairpoker/core';
import { potChips } from '../src/game/potChips';
import { breakdown } from '../src/components/Chips';

const seat = (s: number, streetBet = 0): HandSeat => ({ seat: s, name: `P${s}`, startStack: 1000, folded: false, allIn: false, streetBet, committed: 0, hole: null, shown: null, mucked: false, lastAction: null });
const hand = (log: LogEntry[], bets: number[]): Hand => ({ log, players: bets.map((b, i) => seat(i, b)) }) as unknown as Hand;

describe('the chips in the pot', () => {
  it('are the chips that were bet, not changed for fewer larger ones', () => {
    // Three players each put in 50¢ preflop; the round is over (bets swept).
    const log: LogEntry[] = [
      { t: 'post', seat: 1, kind: 'sb', amount: 25 },
      { t: 'post', seat: 2, kind: 'bb', amount: 50 },
      { t: 'act', seat: 0, kind: 'call', amount: 50, to: 50 },
      { t: 'act', seat: 1, kind: 'call', amount: 25, to: 50 },
      { t: 'act', seat: 2, kind: 'check', amount: 0, to: 50 },
    ];
    const chips = potChips(hand(log, [0, 0, 0]), 150);
    expect([...chips].sort()).toEqual([...breakdown(50), ...breakdown(50), ...breakdown(50)].sort());
    // Not the fewest chips for $1.50.
    expect(chips.length).toBeGreaterThan(breakdown(150).length);
  });

  it('leave the bets still out on the table, and take antes as posted', () => {
    const log: LogEntry[] = [
      { t: 'post', seat: 0, kind: 'ante', amount: 5 },
      { t: 'post', seat: 1, kind: 'ante', amount: 5 },
      { t: 'post', seat: 0, kind: 'sb', amount: 10 },
      { t: 'post', seat: 1, kind: 'bb', amount: 25 },
    ];
    // Preflop, blinds still in front of the players: only the antes are in the middle.
    expect(potChips(hand(log, [10, 25]), 10)).toEqual([5, 5]);
  });

  it('fall back to the fewest chips if they would not add up', () => {
    expect(potChips(hand([], [0, 0]), 75)).toEqual(breakdown(75));
  });
});
