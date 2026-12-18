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

/**
 * At a showdown the last hand shown (or mucked, or timed out) settles the hand in the same engine
 * step. So that the winner isn't declared the instant the cards flip, the table first shows that
 * last show or muck with the result held back, and only after a beat, who won. Returns that
 * in-between view, or null when the step needs none.
 */
export function showBeforeResult(before: TableState, after: TableState): TableState | null {
  const h = after.hand;
  const b = before.hand;
  if (!h || !b || h.phase !== 'COMPLETE' || b.phase !== 'SHOWDOWN' || b.number !== h.number || !h.result) return null;
  return {
    ...after,
    seats: before.seats,
    hand: { ...h, phase: 'SHOWDOWN', toAct: null, result: null },
  };
}

/** The beat between the last cards shown and the winner being declared (normal speed). */
export const RESULT_BEAT_MS = 500;

/** How long a player has to tap Show or Muck at a showdown (or Show after winning uncontested) before the default. */
export const SHOWDOWN_CHOICE_MS = 3000;
