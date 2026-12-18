import { b64url, fromB64url, utf8 } from './sig.js';

/**
 * Mental poker (spec: Cryptographic protocol) without crypto in the reducer.
 *
 * `applyRecord` must stay pure and synchronous, but checking an ownership proof, a shuffle proof or
 * a reveal token (and opening a card) is ziffle's WASM, which runs in a worker. So when the reducer
 * reaches a check it asks for a `CryptoVerdict` it doesn't have yet by throwing `NeedCrypto`; the
 * session performs the check with its `CardCryptoBackend`, and applies the record again with the
 * verdicts so far. Verdicts depend only on the bytes, so every client, and verify-cli, gets the same.
 *
 * The backend keeps each hand's verified state (keys, current deck, tokens) behind a handle. The
 * reducer only asks for a check once everything else about the envelope is in order, and any failed
 * check ends the hand (VOID or FORFEIT), so that state never holds anything the game didn't accept.
 */

export type CryptoRequest = (
  /** A hand key and its ownership proof; the player's index is the order keys were accepted. */
  | { op: 'key'; hand: number; publicKey: string; proof: string }
  /** The next shuffle pass against the current verified deck (the first seals the keys). */
  | { op: 'shuffle'; hand: number; deck: string; proof: string }
  /** A player's reveal token for a deck position. */
  | { op: 'token'; hand: number; position: number; player: number; token: string; proof: string }
  /** Open a position once every player's token is in: the card. */
  | { op: 'unmask'; hand: number; position: number }
) & {
  /**
   * Which of the hand's decks (rules 6+): a deck built between hands is named by the record that
   * started it, so one thrown away (the players changed) is never mixed with the next.
   */
  deckId?: number;
};

export type CryptoVerdict = { ok: true; card?: number } | { ok: false; error: string };

/** The reducer needs these checks (in order) before it can go on. Checks asked together run together. */
export class NeedCrypto extends Error {
  constructor(readonly requests: CryptoRequest[]) {
    super(`needs ${requests.map((r) => r.op).join(', ')}`);
  }
}

/** The shuffle API (packages/shuffle-wasm), called directly in Node or across the crypto worker. */
export interface CardCryptoBackend {
  openHand(ctx: Uint8Array): number | Promise<number>;
  closeHand(h: number): void | Promise<void>;
  verifyKey(h: number, publicKey: Uint8Array, proof: Uint8Array): number | Promise<number>;
  sealKeys(h: number): Uint8Array | Promise<Uint8Array>;
  verifyShuffle(h: number, deck: Uint8Array, proof: Uint8Array): void | Promise<void>;
  verifyRevealToken(h: number, position: number, player: number, token: Uint8Array, proof: Uint8Array): void | Promise<void>;
  unmask(h: number, position: number): number | Promise<number>;
}

/** Every proof in a hand is bound to it (spec: "fairpoker/v2/" + tableId + "/" + handNumber). */
export function handContext(tableId: string, hand: number): Uint8Array {
  return utf8(`fairpoker/v2/${tableId}/${hand}`);
}

/**
 * Runs requests against a backend. Keeps two verified decks open: the last hand's (a winner may
 * still show after it) and the next one's, which is built while that hand's result is shown. A
 * newer deck for the same hand replaces the older one. Used by `TableSession`.
 */
export class CryptoRunner {
  private decks: { hand: number; deckId: number | undefined; handle: number; sealed: boolean }[] = [];

  constructor(
    readonly backend: CardCryptoBackend,
    readonly tableId: string,
  ) {}

  /** Opening and closing decks one at a time (the client asks for handles outside the request queue). */
  private opening: Promise<unknown> = Promise.resolve();
  private deck(hand: number, deckId?: number): Promise<{ hand: number; deckId: number | undefined; handle: number; sealed: boolean }> {
    const next = this.opening.then(() => this.deckNow(hand, deckId));
    this.opening = next.catch(() => {});
    return next;
  }

  private async deckNow(hand: number, deckId?: number) {
    const found = this.decks.find((d) => d.hand === hand && d.deckId === deckId);
    if (found) return found;
    // A late ask for a deck that was thrown away (a shuffle started just before the players changed)
    // must not replace the one that took its place. A hand's own deck (no id) is always the newest.
    const rank = (id: number | undefined) => id ?? Infinity;
    if (this.decks.some((d) => d.hand === hand && rank(d.deckId) > rank(deckId))) throw new Error(`hand ${hand}: that deck was replaced`);
    // A deck for this hand that was thrown away, and anything older than the last hand, are done with.
    for (const d of [...this.decks]) {
      if (d.hand === hand || d.hand < hand - 1) await this.close(d);
    }
    while (this.decks.length >= 2) await this.close(this.decks.reduce((a, b) => (b.hand < a.hand ? b : a)));
    const d = { hand, deckId, handle: await this.backend.openHand(handContext(this.tableId, hand)), sealed: false };
    this.decks.push(d);
    return d;
  }

  private async close(d: (typeof this.decks)[number]): Promise<void> {
    this.decks = this.decks.filter((x) => x !== d);
    await this.backend.closeHand(d.handle);
  }

  /** The verified state of `hand`'s deck, for the client's own shuffles and tokens. */
  async handle(hand: number, deckId?: number): Promise<number> {
    return (await this.deck(hand, deckId)).handle;
  }

  /** Requests run one after another (checks change the hand's state), but can be sent at once. */
  private queue: Promise<unknown> = Promise.resolve();
  run(req: CryptoRequest): Promise<CryptoVerdict> {
    const next = this.queue.then(() => this.runNow(req));
    this.queue = next.catch(() => {});
    return next;
  }

  private async runNow(req: CryptoRequest): Promise<CryptoVerdict> {
    const d = await this.deck(req.hand, req.deckId);
    const h = d.handle;
    try {
      switch (req.op) {
        case 'key':
          await this.backend.verifyKey(h, fromB64url(req.publicKey), fromB64url(req.proof));
          return { ok: true };
        case 'shuffle':
          if (!d.sealed) {
            await this.backend.sealKeys(h);
            d.sealed = true;
          }
          await this.backend.verifyShuffle(h, fromB64url(req.deck), fromB64url(req.proof));
          return { ok: true };
        case 'token':
          await this.backend.verifyRevealToken(h, req.position, req.player, fromB64url(req.token), fromB64url(req.proof));
          return { ok: true };
        case 'unmask':
          return { ok: true, card: await this.backend.unmask(h, req.position) };
      }
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e) };
    }
  }

  /** Seal the keys now if no shuffle has yet (the shuffler needs it before making the first pass). */
  async sealed(hand: number, deckId?: number): Promise<number> {
    const d = await this.deck(hand, deckId);
    if (!d.sealed) {
      await this.backend.sealKeys(d.handle);
      d.sealed = true;
    }
    return d.handle;
  }
}

