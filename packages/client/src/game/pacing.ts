import { getSettings } from '../settings';

/** How the player's game-speed setting scales animations and pauses. */
export const SPEED_FACTOR = { relaxed: 1.45, normal: 1, fast: 0.45 } as const;

export function speedFactor(): number {
  return SPEED_FACTOR[getSettings().speed];
}

/**
 * The shuffle on the felt: the deck flies in, then riffle cycles loop while the deck is being
 * prepared (always finishing the cycle in progress), then it flies back. Base times at normal
 * speed; the table waits `shuffleMs()` before dealing, which covers fly-in and one full cycle.
 */
export const SHUFFLE = { inMs: 420, cycleMs: 1600, outMs: 300 } as const;

export function shuffleMs(): number {
  return (SHUFFLE.inMs + SHUFFLE.cycleMs) * speedFactor();
}

/**
 * Dealing, one card at a time as a dealer does: the gap between cards going round the table, how
 * long one takes to fly to its seat, and the burn card's trip to the discard pile before each
 * street (the street's cards come off the deck after it). Base times at normal speed.
 */
export const DEAL = { cardMs: 170, flyMs: 460, burnMs: 420 } as const;

export function dealCardMs(): number {
  return DEAL.cardMs * speedFactor();
}

/** From the first hole card leaving the deck to the last one landing. */
export function holeDealMs(players: number): number {
  return (Math.max(0, players * 2 - 1) * DEAL.cardMs + DEAL.flyMs) * speedFactor();
}

export function burnMs(): number {
  return DEAL.burnMs * speedFactor();
}

/**
 * How long a street's cards take to turn face up once dealt (the flop fans out first). These card
 * animations keep their length at every speed, so only the burn before them is scaled.
 */
const TURN_UP_MS = 550;
function boardFlipMs(cards: number, flipMs = TURN_UP_MS): number {
  return (cards >= 3 ? 760 + 2 * 110 : 520) + flipMs;
}

/** A street on the felt: the burn, then its cards off the deck and turned face up. */
export function streetMs(cards: number): number {
  return DEAL.burnMs * speedFactor() + boardFlipMs(cards);
}

/**
 * An all-in runout, for drama: hands are turned up one by one, then each remaining street waits
 * `pauseMs` before it comes, and its cards turn over slowly (`flipMs`). Base times at normal speed.
 */
export const RUNOUT = { pauseMs: 1300, flipMs: 1100, flipWaitMs: 600 } as const;

export function runoutPauseMs(): number {
  return RUNOUT.pauseMs * speedFactor();
}

/** A runout street on the felt: the usual burn and deal, plus the slower, later turn-over. */
export function runoutStreetMs(cards: number): number {
  return (DEAL.burnMs + RUNOUT.flipWaitMs) * speedFactor() + boardFlipMs(cards, RUNOUT.flipMs) + 150;
}
