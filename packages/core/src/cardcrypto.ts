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

export type CryptoRequest =
  /** A hand key and its ownership proof; the player's index is the order keys were accepted. */
  | { op: 'key'; hand: number; publicKey: string; proof: string }
  /** The next shuffle pass against the current verified deck (the first seals the keys). */
  | { op: 'shuffle'; hand: number; deck: string; proof: string }
  /** A player's reveal token for a deck position. */
  | { op: 'token'; hand: number; position: number; player: number; token: string; proof: string }
  /** Open a position once every player's token is in: the card. */
  | { op: 'unmask'; hand: number; position: number };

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
 * Runs requests against a backend, keeping one verified hand open at a time (opening the next
 * closes the last). Used by `TableSession`.
 */
export class CryptoRunner {
  private open: { hand: number; handle: number; sealed: boolean } | null = null;

  constructor(
    readonly backend: CardCryptoBackend,
    readonly tableId: string,
  ) {}

  /** The verified state of `hand`, for the client's own shuffles and tokens. */
  async handle(hand: number): Promise<number> {
    if (this.open?.hand === hand) return this.open.handle;
    if (this.open) await this.backend.closeHand(this.open.handle);
    this.open = { hand, handle: await this.backend.openHand(handContext(this.tableId, hand)), sealed: false };
    return this.open.handle;
  }

  /** Requests run one after another (checks change the hand's state), but can be sent at once. */
  private queue: Promise<unknown> = Promise.resolve();
  run(req: CryptoRequest): Promise<CryptoVerdict> {
    const next = this.queue.then(() => this.runNow(req));
    this.queue = next.catch(() => {});
    return next;
  }

  private async runNow(req: CryptoRequest): Promise<CryptoVerdict> {
    const h = await this.handle(req.hand);
    try {
      switch (req.op) {
        case 'key':
          await this.backend.verifyKey(h, fromB64url(req.publicKey), fromB64url(req.proof));
          return { ok: true };
        case 'shuffle':
          if (!this.open!.sealed) {
            await this.backend.sealKeys(h);
            this.open!.sealed = true;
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
  async sealed(hand: number): Promise<number> {
    const h = await this.handle(hand);
    if (!this.open!.sealed) {
      await this.backend.sealKeys(h);
      this.open!.sealed = true;
    }
    return h;
  }
}

