/**
 * The card protocol's primitives over ziffle, as plain bytes in and out: what the crypto worker
 * exposes (via Comlink) and what Node (tests, verify-cli) calls directly. Every function is
 * synchronous once `ready()` (or `readyNode()`) has resolved; across the worker they become async.
 *
 * A hand's verified state lives in WASM, behind a numeric handle from `openHand`: players' keys,
 * the joint key, the current verified deck and verified reveal tokens. Nothing unverified is
 * ever stored there, so `unmask` works on checked data only. Release a hand with `closeHand`.
 *
 * Randomness: every call that needs it takes an optional 32-byte seed, drawn from
 * crypto.getRandomValues when omitted. Fixed seeds are only for test vectors.
 *
 * Errors throw (and reject across the worker) with ziffle's reason: "malformed deck",
 * "non-canonical shuffle proof", "shuffle proof is invalid", "reveal token proof is invalid", …
 */
import { KeyPair, Table, keygen as wasmKeygen } from './pkg/fairpoker_shuffle.js';

/** Card positions in a deck, and the serialized sizes (arkworks compressed). */
export const CARDS = 52;
export const PUBLIC_KEY_BYTES = 33;
export const DECK_BYTES = 66 * CARDS;
export const SHUFFLE_PROOF_BYTES = 5547;
export const TOKEN_BYTES = 33;
export const TOKEN_PROOF_BYTES = 98;

export interface HandKey {
  /** The secret scalar: never leaves this client. */
  secret: Uint8Array;
  public: Uint8Array;
  /** Proof of owning `public`, bound to the hand's context. */
  proof: Uint8Array;
}
export interface ShufflePass {
  deck: Uint8Array;
  proof: Uint8Array;
}
export interface RevealToken {
  token: Uint8Array;
  proof: Uint8Array;
}

export function randomSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** The context every proof is bound to: one table, one hand (spec: "fairpoker/v2/<table>/<hand>"). */
export function handContext(tableId: string, hand: number): Uint8Array {
  return new TextEncoder().encode(`fairpoker/v2/${tableId}/${hand}`);
}

const hands = new Map<number, Table>();
let nextHandle = 1;

function hand(h: number): Table {
  const t = hands.get(h);
  if (!t) throw new Error('no such hand');
  return t;
}

/** A hand key bound to `ctx`. */
export function keygen(ctx: Uint8Array, seed: Uint8Array = randomSeed()): HandKey {
  const k: KeyPair = wasmKeygen(seed, ctx);
  try {
    return { secret: k.secret, public: k.public, proof: k.proof };
  } finally {
    k.free();
  }
}

/** Start a hand's verified state. Returns its handle. */
export function openHand(ctx: Uint8Array): number {
  const h = nextHandle++;
  hands.set(h, new Table(ctx));
  return h;
}

export function closeHand(h: number): void {
  hands.get(h)?.free();
  hands.delete(h);
}

/** Check a player's ownership proof and add their key. Returns the player's index (order added). */
export function verifyKey(h: number, publicKey: Uint8Array, proof: Uint8Array): number {
  return hand(h).addKey(publicKey, proof);
}

/** Fix the set of players and compute the joint key (returned, for the log). */
export function sealKeys(h: number): Uint8Array {
  return hand(h).sealKeys();
}

/**
 * Shuffle and re-mask the current verified deck (the open deck on the first pass: the spec's
 * `shuffleInitial`). Publish the result; everyone, the shuffler included, then applies it with
 * `verifyShuffle`.
 */
export function shuffle(h: number, seed: Uint8Array = randomSeed()): ShufflePass {
  const out = hand(h).shuffle(seed);
  return { deck: out.slice(0, DECK_BYTES), proof: out.slice(DECK_BYTES) };
}

/** Verify a pass against the current deck; on success it becomes the current deck. */
export function verifyShuffle(h: number, deck: Uint8Array, proof: Uint8Array): void {
  hand(h).verifyShuffle(deck, proof);
}

/** This player's reveal token (decryption share) for a position, with its DLEQ proof. */
export function revealToken(
  h: number,
  position: number,
  secret: Uint8Array,
  player: number,
  seed: Uint8Array = randomSeed(),
): RevealToken {
  const out = hand(h).revealToken(seed, position, secret, player);
  return { token: out.slice(0, TOKEN_BYTES), proof: out.slice(TOKEN_BYTES) };
}

/** Verify a player's reveal token for a position and keep it. */
export function verifyRevealToken(h: number, position: number, player: number, token: Uint8Array, proof: Uint8Array): void {
  hand(h).addToken(position, player, token, proof);
}

/** Open a position once every player's verified token is in: the card, 0–51 (2c, 2d, 2h, 2s, 3c, … As). */
export function unmask(h: number, position: number): number {
  return hand(h).open(position);
}

/**
 * Open a position with one extra token that is verified but not stored: a hole card's owner opens
 * its own card from the others' tokens and its own, keeping its token private.
 */
export function unmaskWith(h: number, position: number, player: number, token: Uint8Array, proof: Uint8Array): number {
  return hand(h).openWith(position, player, token, proof);
}

/** Everything above, as one object: what the worker exposes. */
export const shuffleApi = {
  keygen,
  openHand,
  closeHand,
  verifyKey,
  sealKeys,
  shuffle,
  verifyShuffle,
  revealToken,
  verifyRevealToken,
  unmask,
  unmaskWith,
};
export type ShuffleApi = typeof shuffleApi;
