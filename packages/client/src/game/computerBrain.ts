import { type Action, type Card, type TableState, evaluate, legalActions, potTotal } from '@fairpoker/core';

/**
 * How a computer player chooses its move: its chance of winning against the hands still in (by
 * simulation, from its own two cards and the board only), weighed against the price of calling, with
 * a style's appetite for raising and a little bluffing so it isn't predictable.
 *
 * It sees exactly what its seat sees: its own cards, the board, the bets. Nothing else is passed in.
 */

export type ComputerStyle = 'tight' | 'balanced' | 'loose';

interface StyleParams {
  /** Raise with at least this many times an average hand's chance of winning. */
  raiseAt: number;
  /** Call when the chance of winning is at least the pot odds times this. */
  callMargin: number;
  /** How often to bet or raise without the hand for it. */
  bluff: number;
  /** Bet sizes, as fractions of the pot. */
  sizes: number[];
}

const STYLES: Record<ComputerStyle, StyleParams> = {
  tight: { raiseAt: 1.85, callMargin: 1.2, bluff: 0.03, sizes: [0.5, 0.66, 0.75] },
  balanced: { raiseAt: 1.6, callMargin: 1.05, bluff: 0.07, sizes: [0.5, 0.66, 0.75, 1] },
  loose: { raiseAt: 1.4, callMargin: 0.9, bluff: 0.12, sizes: [0.66, 0.75, 1, 1.25] },
};

export const COMPUTER_STYLES: ComputerStyle[] = ['tight', 'balanced', 'loose'];

/**
 * The chance that `hole` wins against `opponents` random hands, the board completed at random
 * (a tie counts as a share). Cards already seen are never dealt.
 */
export function equity(hole: Card[], board: Card[], opponents: number, iterations = 400, rng: () => number = Math.random): number {
  if (opponents <= 0) return 1;
  const known = new Set([...hole, ...board]);
  const deck: Card[] = [];
  for (let c = 0; c < 52; c++) if (!known.has(c)) deck.push(c);
  const need = 5 - board.length + opponents * 2;
  let won = 0;
  for (let i = 0; i < iterations; i++) {
    // A partial Fisher–Yates: the first `need` cards of a shuffled copy.
    for (let k = 0; k < need; k++) {
      const j = k + Math.floor(rng() * (deck.length - k));
      [deck[k], deck[j]] = [deck[j]!, deck[k]!];
    }
    const full = [...board, ...deck.slice(0, 5 - board.length)];
    const mine = evaluate([...hole, ...full]);
    let best = true;
    let ties = 0;
    for (let o = 0; o < opponents; o++) {
      const at = 5 - board.length + o * 2;
      const theirs = evaluate([deck[at]!, deck[at + 1]!, ...full]);
      if (theirs > mine) {
        best = false;
        break;
      }
      if (theirs === mine) ties++;
    }
    if (best) won += 1 / (ties + 1);
  }
  return won / iterations;
}

/** The move for `seat`, or null when it isn't this seat's turn (or its cards aren't known yet). */
export function decide(state: TableState, seat: number, style: ComputerStyle, rng: () => number = Math.random): Action | null {
  const legal = legalActions(state, seat);
  const hand = state.hand;
  const me = hand?.players[seat];
  if (!legal || !hand || !me?.hole || me.hole.length !== 2) return null;
  const p = STYLES[style];
  const opponents = hand.players.filter((x) => x && x.seat !== seat && !x.folded).length;
  const win = equity(me.hole, hand.board, opponents, 400, rng);
  // 1 is an average hand against this many opponents; 2 wins twice as often as average.
  const strength = win * (opponents + 1);
  const pot = potTotal(hand);
  const stack = state.seats[seat]!.stack;
  const unit = Math.max(1, state.config.smallBlind);

  const aggressive = (): Action => {
    const frac = p.sizes[Math.floor(rng() * p.sizes.length)]!;
    // The pot after calling, times the size: the bet on top of the call.
    const raiseBy = Math.round(((pot + legal.callAmount) * frac) / unit) * unit;
    const to = Math.min(legal.maxTo, Math.max(legal.minTo, hand.currentBet + raiseBy));
    // Close to everything anyway: go all in.
    if (to >= legal.maxTo || to - me.streetBet >= stack * 0.8) return { kind: 'allin' };
    return legal.isBet ? { kind: 'bet', to } : { kind: 'raise', to };
  };

  if (legal.canBetOrRaise && (strength >= p.raiseAt || rng() < p.bluff)) {
    // A monster sometimes just calls (slow play); otherwise it raises.
    if (!(strength >= p.raiseAt * 1.4 && rng() < 0.2)) return aggressive();
  }
  if (legal.canCheck) return { kind: 'check' };
  const odds = legal.callAmount / (pot + legal.callAmount);
  if (win >= odds * p.callMargin) return legal.callIsAllIn ? { kind: 'allin' } : { kind: 'call' };
  return { kind: 'fold' };
}

/** Friendly names for computer players (computing pioneers). */
export const COMPUTER_NAMES = ['Ada', 'Alan', 'Grace', 'Margaret', 'Edsger', 'Barbara', 'Donald', 'Hedy'];
