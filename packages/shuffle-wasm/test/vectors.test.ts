import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { type ShuffleVectors, checkVectors, readyNode, shuffleApi } from '../node.js';

const vectors = JSON.parse(
  readFileSync(new URL('../../../test-vectors/shuffle-v1.json', import.meta.url), 'utf8'),
) as ShuffleVectors;

beforeAll(() => readyNode());

describe('shuffle test vectors (Node)', () => {
  it('reproduces every key, pass and token, verifies them, opens the cards, and rejects every bad case', async () => {
    const r = await checkVectors(shuffleApi, vectors);
    expect(r.failures).toEqual([]);
    expect(r.passed).toBeGreaterThan(500);
  });

  it('notices a vector that is off by one byte', async () => {
    const bad = structuredClone(vectors);
    const p = bad.passes[2]!;
    p.proof = p.proof.slice(0, 100) + (p.proof[100] === '0' ? '1' : '0') + p.proof.slice(101);
    const r = await checkVectors(shuffleApi, bad);
    expect(r.ok).toBe(false);
    expect(r.failures.join('\n')).toMatch(/pass 2 proof: bytes differ/);
  });
});

describe('shuffle API', () => {
  it('runs a 6-player hand and opens all 52 cards once', () => {
    const ctx = new TextEncoder().encode('fairpoker/v2/node-test/1');
    const keys = Array.from({ length: 6 }, () => shuffleApi.keygen(ctx));
    const hs = keys.map(() => shuffleApi.openHand(ctx));
    for (const h of hs) {
      keys.forEach((k, i) => expect(shuffleApi.verifyKey(h, k.public, k.proof)).toBe(i));
      shuffleApi.sealKeys(h);
    }
    for (const shuffler of hs) {
      const pass = shuffleApi.shuffle(shuffler);
      for (const h of hs) shuffleApi.verifyShuffle(h, pass.deck, pass.proof);
    }
    const cards = new Set<number>();
    for (let pos = 0; pos < 52; pos++) {
      const tokens = keys.map((k, p) => shuffleApi.revealToken(hs[p]!, pos, k.secret, p));
      const opened = new Set(
        hs.map((h) => {
          tokens.forEach((t, p) => shuffleApi.verifyRevealToken(h, pos, p, t.token, t.proof));
          return shuffleApi.unmask(h, pos);
        }),
      );
      expect(opened.size).toBe(1);
      cards.add([...opened][0]!);
    }
    expect(cards.size).toBe(52);
    for (const h of hs) shuffleApi.closeHand(h);
    expect(() => shuffleApi.unmask(hs[0]!, 0)).toThrow('no such hand');
  });
});
