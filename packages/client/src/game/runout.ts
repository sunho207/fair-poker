import type { TableState } from '@fairpoker/core';

/**
 * In an all-in runout the river card ends the hand in the same engine step: nobody can bet, so the
 * hand settles at once. To keep the suspense, the table first shows the river with the result
 * held back (pot not yet paid, no winner), and only once the card has turned over, the result.
 * Returns that in-between view, or null when the step needs none.
 */
export function riverBeforeResult(before: TableState, after: TableState): TableState | null {
  const h = after.hand;
  const b = before.hand;
  if (!h || !b || !h.runout || h.phase !== 'COMPLETE' || b.phase === 'COMPLETE' || b.number !== h.number) return null;
  if (h.board.length === b.board.length) return null; // the hand ended some other way
  const street = h.log.map((l) => l.t).lastIndexOf('street');
  return {
    ...after,
    seats: before.seats,
    hand: { ...h, phase: 'SHOWDOWN', toAct: null, result: null, log: h.log.slice(0, street + 1) },
  };
}
