/**
 * Shuffle test vectors: fixed seeds, the exact bytes they must produce, and cases that must be
 * rejected with a given reason. The same file (`/test-vectors/shuffle-v1.json`) is checked by
 * native Rust (cargo test), Node (Vitest, verify-cli) and every browser (the crypto worker), so all
 * builds agree byte for byte: same keys, same shuffles, same proofs, same tokens, same cards.
 *
 * All bytes are lowercase hex.
 */
import type { ShuffleApi } from './api.js';

/** The API, called directly (sync) or across the worker (async). */
export type AnyShuffleApi = {
  [K in keyof ShuffleApi]: (...a: Parameters<ShuffleApi[K]>) => ReturnType<ShuffleApi[K]> | Promise<ReturnType<ShuffleApi[K]>>;
};

/** Byte edits: [offset, new byte value]. */
export type Patch = [number, number][];

export type RejectCase =
  | { kind: 'key'; name: string; public: string; proof: string; error: string }
  /** Verify a pass after the first `after` good passes were accepted. */
  | { kind: 'pass'; name: string; after: number; deck: string | Patch; proof: string | Patch; error: string }
  /** Verify a token once every good pass is in; `deck`/`proof` patch the good token for that slot. */
  | { kind: 'token'; name: string; position: number; player: number; token: string | Patch; proof: string | Patch; error: string };

export interface ShuffleVectors {
  format: 'fairpoker-shuffle-vectors';
  v: 1;
  note: string;
  ctx: string;
  keys: { seed: string; secret: string; public: string; proof: string }[];
  jointKey: string;
  passes: { player: number; seed: string; deck: string; proof: string }[];
  tokens: { position: number; player: number; seed: string; token: string; proof: string }[];
  /** Card (0–51) at each final deck position. */
  cards: number[];
  rejects: RejectCase[];
}

export function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
export function unhex(s: string): Uint8Array {
  if (s.length % 2 || /[^0-9a-f]/.test(s)) throw new Error('bad hex');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

async function seedOf(label: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`fairpoker/test-vectors/v1/${label}`)));
}

function patched(base: Uint8Array, edit: string | Patch): Uint8Array {
  if (typeof edit === 'string') return unhex(edit);
  const out = base.slice();
  for (const [at, v] of edit) out[at] = v;
  return out;
}

/** Flip a bit at `at` (as a patch on `base`). */
function flip(base: Uint8Array, at: number, bit = 1): Patch {
  return [[at, base[at]! ^ bit]];
}

/** Generate the vectors from their fixed seeds. Run by `npm run vectors -w @fairpoker/shuffle-wasm`. */
export async function buildVectors(api: AnyShuffleApi, players = 3): Promise<ShuffleVectors> {
  const ctxText = 'fairpoker/v2/test-vectors/1';
  const ctx = new TextEncoder().encode(ctxText);
  const keys = [];
  for (let p = 0; p < players; p++) {
    const seed = await seedOf(`key/${p}`);
    keys.push({ seed, ...(await api.keygen(ctx, seed)) });
  }
  const h = await api.openHand(ctx);
  for (const k of keys) await api.verifyKey(h, k.public, k.proof);
  const jointKey = await api.sealKeys(h);
  const passes = [];
  for (let p = 0; p < players; p++) {
    const seed = await seedOf(`pass/${p}`);
    const pass = await api.shuffle(h, seed);
    await api.verifyShuffle(h, pass.deck, pass.proof);
    passes.push({ player: p, seed, ...pass });
  }
  const tokens = [];
  const cards: number[] = [];
  for (let pos = 0; pos < 52; pos++) {
    for (let p = 0; p < players; p++) {
      const seed = await seedOf(`token/${pos}/${p}`);
      const t = await api.revealToken(h, pos, keys[p]!.secret, p, seed);
      await api.verifyRevealToken(h, pos, p, t.token, t.proof);
      tokens.push({ position: pos, player: p, seed, ...t });
    }
    cards.push(await api.unmask(h, pos));
  }
  await api.closeHand(h);

  // Something valid from another hand, to replay here.
  const otherCtx = new TextEncoder().encode('fairpoker/v2/test-vectors/2');
  const otherKey = await api.keygen(otherCtx, await seedOf('other/key'));
  const oh = await api.openHand(otherCtx);
  const otherKeys = [];
  for (let p = 0; p < players; p++) otherKeys.push(await api.keygen(otherCtx, await seedOf(`other/key/${p}`)));
  for (const k of otherKeys) await api.verifyKey(oh, k.public, k.proof);
  await api.sealKeys(oh);
  const otherPass = await api.shuffle(oh, await seedOf('other/pass'));
  await api.closeHand(oh);

  const p1 = passes[1]!;
  const t = tokens.find((x) => x.position === 7 && x.player === 1)!;
  const tOther = tokens.find((x) => x.position === 8 && x.player === 1)!;
  const swap: Patch = [];
  for (let i = 0; i < 66; i++) swap.push([5 * 66 + i, p1.deck[9 * 66 + i]!], [9 * 66 + i, p1.deck[5 * 66 + i]!]);
  const dup: Patch = [];
  for (let i = 0; i < 66; i++) dup.push([66 + i, p1.deck[i]!]);
  const k0 = keys[0]!;
  const rejects: RejectCase[] = [
    { kind: 'key', name: 'ownership proof for another key', public: hex(k0.public), proof: hex(keys[1]!.proof), error: 'ownership proof is invalid' },
    { kind: 'key', name: 'key from another hand', public: hex(otherKey.public), proof: hex(otherKey.proof), error: 'ownership proof is invalid' },
    { kind: 'key', name: 'spare flag bit set in the key', public: hex(patched(k0.public, flip(k0.public, 32))), proof: hex(k0.proof), error: 'non-canonical public key' },
    { kind: 'key', name: 'truncated key', public: hex(k0.public.slice(0, 32)), proof: hex(k0.proof), error: 'malformed public key' },
    { kind: 'pass', name: 'two cards swapped', after: 1, deck: swap, proof: [], error: 'shuffle proof is invalid' },
    { kind: 'pass', name: 'a card duplicated', after: 1, deck: dup, proof: [], error: 'shuffle proof is invalid' },
    { kind: 'pass', name: 'a deck byte changed', after: 1, deck: flip(p1.deck, 1000, 4), proof: [], error: 'deck' },
    { kind: 'pass', name: 'a spare flag bit set in the deck', after: 1, deck: flip(p1.deck, 65), proof: [], error: 'non-canonical deck' },
    { kind: 'pass', name: 'a proof byte changed', after: 1, deck: [], proof: flip(p1.proof, 2000, 8), error: 'shuffle proof' },
    { kind: 'pass', name: 'the last proof byte changed', after: 1, deck: [], proof: flip(p1.proof, p1.proof.length - 1), error: 'shuffle proof' },
    { kind: 'pass', name: 'a pass applied out of order', after: 0, deck: [], proof: [], error: 'shuffle proof is invalid' },
    { kind: 'pass', name: 'a valid pass replayed from another hand', after: 0, deck: hex(otherPass.deck), proof: hex(otherPass.proof), error: 'shuffle proof is invalid' },
    { kind: 'pass', name: 'a proof cut short', after: 1, deck: [], proof: hex(p1.proof.slice(0, -1)), error: 'malformed shuffle proof' },
    { kind: 'token', name: 'a token for another card', position: 7, player: 1, token: hex(tOther.token), proof: hex(tOther.proof), error: 'reveal token proof is invalid' },
    { kind: 'token', name: 'a token attributed to another player', position: 7, player: 2, token: hex(t.token), proof: hex(t.proof), error: 'reveal token proof is invalid' },
    { kind: 'token', name: 'a token byte changed', position: 7, player: 1, token: flip(t.token, 10), proof: [], error: 'reveal token' },
    { kind: 'token', name: 'a token proof byte changed', position: 7, player: 1, token: [], proof: flip(t.proof, 50), error: 'reveal token' },
  ];
  return {
    format: 'fairpoker-shuffle-vectors',
    v: 1,
    note: 'Generated from fixed seeds by packages/shuffle-wasm/scripts/make-vectors.ts. Seeds are SHA-256("fairpoker/test-vectors/v1/" + label). Bytes are hex, arkworks compressed.',
    ctx: ctxText,
    keys: keys.map((k) => ({ seed: hex(k.seed), secret: hex(k.secret), public: hex(k.public), proof: hex(k.proof) })),
    jointKey: hex(jointKey),
    passes: passes.map((p) => ({ player: p.player, seed: hex(p.seed), deck: hex(p.deck), proof: hex(p.proof) })),
    tokens: tokens.map((x) => ({ position: x.position, player: x.player, seed: hex(x.seed), token: hex(x.token), proof: hex(x.proof) })),
    cards,
    rejects,
  };
}

export interface VectorReport {
  ok: boolean;
  /** Number of individual checks that passed. */
  passed: number;
  failures: string[];
}

/**
 * Check the vectors: (1) the seeds reproduce every key, pass and token byte for byte; (2) a
 * receiver verifies them all and opens the expected cards; (3) every reject case fails with its
 * reason, and the good item for the same slot is still accepted after it.
 */
export async function checkVectors(api: AnyShuffleApi, v: ShuffleVectors): Promise<VectorReport> {
  const failures: string[] = [];
  let passed = 0;
  const expect = (cond: boolean, what: string) => (cond ? passed++ : failures.push(what));
  const same = (a: Uint8Array, b: string, what: string) => expect(hex(a) === b, `${what}: bytes differ`);
  const ctx = new TextEncoder().encode(v.ctx);
  const players = v.keys.length;
  const handles: number[] = [];

  // A receiver's state with keys sealed and the first `passes` passes verified.
  const stateAfter = async (passes: number) => {
    const h = await api.openHand(ctx);
    handles.push(h);
    for (const k of v.keys) await api.verifyKey(h, unhex(k.public), unhex(k.proof));
    await api.sealKeys(h);
    for (const p of v.passes.slice(0, passes)) await api.verifyShuffle(h, unhex(p.deck), unhex(p.proof));
    return h;
  };
  const rejected = async (fn: () => unknown, error: string, what: string) => {
    try {
      await fn();
      expect(false, `${what}: accepted`);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      expect(msg.includes(error), `${what}: rejected as "${msg}", expected "${error}"`);
    }
  };
  const accepted = async (fn: () => unknown, what: string) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failures.push(`${what}: ${String((e as Error)?.message ?? e)}`);
    }
  };

  try {
    // 1. Reproduce.
    for (const [i, k] of v.keys.entries()) {
      const got = await api.keygen(ctx, unhex(k.seed));
      same(got.secret, k.secret, `key ${i} secret`);
      same(got.public, k.public, `key ${i} public`);
      same(got.proof, k.proof, `key ${i} proof`);
    }
    {
      const h = await stateAfter(0);
      for (const [i, p] of v.passes.entries()) {
        const got = await api.shuffle(h, unhex(p.seed));
        same(got.deck, p.deck, `pass ${i} deck`);
        same(got.proof, p.proof, `pass ${i} proof`);
        await api.verifyShuffle(h, got.deck, got.proof);
      }
      for (const t of v.tokens) {
        const got = await api.revealToken(h, t.position, unhex(v.keys[t.player]!.secret), t.player, unhex(t.seed));
        same(got.token, t.token, `token ${t.position}/${t.player}`);
        same(got.proof, t.proof, `token ${t.position}/${t.player} proof`);
      }
    }

    // 2. Verify as a receiver.
    {
      const h = await api.openHand(ctx);
      handles.push(h);
      for (const [i, k] of v.keys.entries()) expect((await api.verifyKey(h, unhex(k.public), unhex(k.proof))) === i, `key ${i} index`);
      same(await api.sealKeys(h), v.jointKey, 'joint key');
      for (const [i, p] of v.passes.entries()) await accepted(() => api.verifyShuffle(h, unhex(p.deck), unhex(p.proof)), `pass ${i}`);
      for (const t of v.tokens)
        await accepted(() => api.verifyRevealToken(h, t.position, t.player, unhex(t.token), unhex(t.proof)), `token ${t.position}/${t.player}`);
      const cards = [];
      for (let pos = 0; pos < 52; pos++) cards.push(await api.unmask(h, pos));
      expect(cards.join() === v.cards.join(), 'opened cards differ');
      expect(new Set(cards).size === 52 && cards.every((c) => c >= 0 && c < 52), 'cards are not a permutation of 0–51');
    }

    // 3. Rejects.
    for (const r of v.rejects) {
      const what = `reject "${r.name}"`;
      if (r.kind === 'key') {
        const h = await api.openHand(ctx);
        handles.push(h);
        await rejected(() => api.verifyKey(h, unhex(r.public), unhex(r.proof)), r.error, what);
      } else if (r.kind === 'pass') {
        const h = await stateAfter(r.after);
        const good = v.passes[1]!;
        await rejected(
          () => api.verifyShuffle(h, patched(unhex(good.deck), r.deck), patched(unhex(good.proof), r.proof)),
          r.error,
          what,
        );
        // Rejection leaves the state as it was: the right next pass still goes in.
        const next = v.passes[r.after]!;
        await accepted(() => api.verifyShuffle(h, unhex(next.deck), unhex(next.proof)), `${what}, then the good pass`);
      } else {
        const h = await stateAfter(players);
        const good = v.tokens.find((t) => t.position === r.position && t.player === r.player)!;
        const base = good ?? v.tokens.find((t) => t.position === r.position)!;
        await rejected(
          () => api.verifyRevealToken(h, r.position, r.player, patched(unhex(base.token), r.token), patched(unhex(base.proof), r.proof)),
          r.error,
          what,
        );
        await accepted(
          () => api.verifyRevealToken(h, r.position, r.player, unhex(base.token), unhex(base.proof)),
          `${what}, then the good token`,
        );
      }
    }
  } catch (e) {
    failures.push(`stopped: ${String((e as Error)?.message ?? e)}`);
  } finally {
    for (const h of handles) await api.closeHand(h);
  }
  return { ok: failures.length === 0, passed, failures };
}
