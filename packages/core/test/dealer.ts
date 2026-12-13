import { type Card, fullDeck } from '../src/cards.js';
import type { EngineEvent, TableState } from '../src/types.js';

/** Returns a uniformly random integer in [0, n). */
export type RandomInt = (n: number) => number;

/** Seeded PRNG (mulberry32) for tests and simulations. Not for real games. */
export function seededRandom(seed: number): RandomInt {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const x = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.floor(x * n);
  };
}

/** Cryptographically random integers via Web Crypto, without modulo bias. */
export const cryptoRandom: RandomInt = (n: number) => {
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0]! < limit) return buf[0]! % n;
  }
};

export function shuffle(random: RandomInt): Card[] {
  const deck = fullDeck();
  for (let i = deck.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [deck[i], deck[j]] = [deck[j]!, deck[i]!];
  }
  return deck;
}

/**
 * A trusted in-memory dealer: stands in for the mental poker protocol in tests
 * and local play. It knows every card, so it must never be used where players
 * are not fully trusted.
 *
 * Deal order matches the spec: hole cards one at a time starting left of the
 * button, then burn + flop, burn + turn, burn + river.
 */
export class TrustedDealer {
  private deck: Card[] = [];
  private next = 0;
  private handNumber = -1;
  private pending: { key: string; event: EngineEvent | null } | null = null;

  constructor(private readonly random: RandomInt = cryptoRandom) {}

  /** Forget the current deck (call when switching to a different table). */
  reset(): void {
    this.handNumber = -1;
    this.pending = null;
  }

  /**
   * The dealer event the table is waiting for, or null if it is waiting on a
   * player (or not in a hand).
   */
  nextEvent(state: TableState): EngineEvent | null {
    const hand = state.hand;
    if (!hand) return null;
    if (hand.number !== this.handNumber) {
      this.handNumber = hand.number;
      this.deck = shuffle(this.random);
      this.next = 0;
    }
    // Idempotent: asking twice in the same state gives the same cards.
    const key = `${hand.number}:${hand.phase}:${hand.street}:${hand.board.length}`;
    if (this.pending?.key !== key) this.pending = { key, event: this.compute(state) };
    return this.pending.event;
  }

  private compute(state: TableState): EngineEvent | null {
    const hand = state.hand!;
    switch (hand.phase) {
      case 'SHUFFLE':
        return { type: 'DECK_READY' };
      case 'DEAL_HOLE': {
        const n = state.config.maxSeats;
        const order = Array.from({ length: n }, (_, i) => (hand.button + 1 + i) % n).filter(
          (seat) => hand.players[seat] !== null,
        );
        const holes: (Card[] | null)[] = Array.from({ length: n }, () => null);
        for (let round = 0; round < 2; round++) {
          for (const seat of order) (holes[seat] ??= []).push(this.draw());
        }
        return { type: 'DEAL_HOLE', holes };
      }
      case 'REVEAL': {
        this.draw(); // burn
        const count = hand.street === 'flop' ? 3 : 1;
        return { type: 'REVEAL', cards: Array.from({ length: count }, () => this.draw()) };
      }
      default:
        return null;
    }
  }

  private draw(): Card {
    const c = this.deck[this.next++];
    if (c === undefined) throw new Error('deck exhausted');
    return c;
  }
}
