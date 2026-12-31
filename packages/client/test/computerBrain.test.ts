import { describe, expect, it } from 'vitest';
import { type Card, DEFAULT_CONFIG, type TableState, applyOrThrow, createTable, legalActions, parseCards } from '@fairpoker/core';
import { decide, equity } from '../src/game/computerBrain';

/** A seeded generator, so the tests don't depend on luck. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Three players, a hand dealt: seat 0 holds `mine`, the others' cards unknown (as a player sees it). */
function dealt(mine: string): TableState {
  let s = createTable({ ...DEFAULT_CONFIG, smallBlind: 50, bigBlind: 100, startingStack: 10_000, maxSeats: 3 });
  for (const [seat, name] of ['Ava', 'Ben', 'Cal'].entries()) s = applyOrThrow(s, { type: 'SIT', seat, name });
  s = applyOrThrow(s, { type: 'START_HAND' });
  s = applyOrThrow(s, { type: 'DECK_READY' });
  const holes: (Card[] | null)[] = [parseCards(mine), null, null];
  return applyOrThrow(s, { type: 'DEAL_HOLE', holes });
}

/** Play calls until it's seat 0's turn. */
function toSeat0(s: TableState): TableState {
  while (s.hand!.toAct !== 0) s = applyOrThrow(s, { type: 'ACT', seat: s.hand!.toAct!, action: { kind: 'call' } });
  return s;
}

describe('a computer player', () => {
  it('knows aces are strong and seven-deuce is weak', () => {
    const rng = seeded(1);
    expect(equity(parseCards('As Ah'), [], 1, 2000, rng)).toBeGreaterThan(0.8);
    expect(equity(parseCards('7c 2d'), [], 1, 2000, rng)).toBeLessThan(0.4);
    // The nuts on the river can't lose.
    expect(equity(parseCards('Ah Kh'), parseCards('Qh Jh Th 2c 3d'), 3, 300, rng)).toBe(1);
  });

  it('only ever makes a legal move', () => {
    for (let seed = 0; seed < 200; seed++) {
      const rng = seeded(seed);
      const hands = ['As Ah', '7c 2d', 'Kd Qd', '9s 8s', 'Tc Td', 'Ah 5c'];
      const s = toSeat0(dealt(hands[seed % hands.length]!));
      for (const style of ['tight', 'balanced', 'loose'] as const) {
        const move = decide(s, 0, style, rng)!;
        expect(move).not.toBeNull();
        const legal = legalActions(s, 0)!;
        if (move.kind === 'check') expect(legal.canCheck).toBe(true);
        if (move.kind === 'bet' || move.kind === 'raise') {
          expect(legal.canBetOrRaise).toBe(true);
          expect(move.to).toBeGreaterThanOrEqual(legal.minTo);
          expect(move.to).toBeLessThanOrEqual(legal.maxTo);
        }
        // The engine takes it.
        expect(() => applyOrThrow(s, { type: 'ACT', seat: 0, action: move })).not.toThrow();
      }
    }
  });

  it('raises aces and folds seven-deuce to a raise, most of the time', () => {
    let raisedAces = 0;
    let foldedJunk = 0;
    for (let seed = 0; seed < 100; seed++) {
      const rng = seeded(seed);
      const aces = toSeat0(dealt('As Ah'));
      if (['raise', 'bet', 'allin'].includes(decide(aces, 0, 'balanced', rng)!.kind)) raisedAces++;
      // Facing a pot-sized raise from the player before.
      let junk = dealt('7c 2d');
      // Seat 0 limps if it's first; the next player raises; anyone else calls, back round to seat 0.
      if (junk.hand!.toAct === 0) junk = applyOrThrow(junk, { type: 'ACT', seat: 0, action: { kind: 'call' } });
      junk = applyOrThrow(junk, { type: 'ACT', seat: junk.hand!.toAct!, action: { kind: 'raise', to: 400 } });
      junk = toSeat0(junk);
      if (decide(junk, 0, 'tight', rng)!.kind === 'fold') foldedJunk++;
    }
    expect(raisedAces).toBeGreaterThan(70);
    expect(foldedJunk).toBeGreaterThan(85);
  });

  it('decides nothing when it is not its turn', () => {
    const s = dealt('As Ah');
    const other = s.hand!.toAct === 0 ? 1 : 0;
    expect(decide(s, other === 0 ? 1 : other, 'balanced')).toBeNull();
  });
});
