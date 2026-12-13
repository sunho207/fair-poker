import { type ShuffleVectors, handContext } from '@fairpoker/shuffle-wasm';
import vectorsJson from '../../../../test-vectors/shuffle-v1.json';
import { cryptoWorker } from './shuffle';

/**
 * crypto-check.html: runs through the production crypto worker (1) the shared test vectors, which
 * must reproduce and verify byte for byte as in Node and native Rust, and (2) a full 6-player hand:
 * keys, 6 proven passes, all 52 cards opened. Result on `window.__check` for automated runs.
 */
const root = document.getElementById('check')!;
root.innerHTML = `<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#0c1a14;color:#e9efe9}
main{max-width:640px;margin:0 auto;padding:24px 18px}.ok{color:#7fd69a}.bad{color:#ff8a7a}small{color:#7f9286}</style>
<main><h1>Crypto check</h1><div id="out">Running in the crypto worker…</div></main>`;
const out = root.querySelector<HTMLDivElement>('#out')!;

interface CheckResult {
  vectors: { ok: boolean; passed: number; failures: string[] };
  hand: { ok: boolean; cards: number[]; ms: number; error?: string };
}

async function sixPlayerHand(): Promise<CheckResult['hand']> {
  const w = cryptoWorker();
  const t0 = performance.now();
  const ctx = handContext('crypto-check', 1);
  try {
    const keys = await Promise.all(Array.from({ length: 6 }, () => w.keygen(ctx)));
    const hs = await Promise.all(keys.map(() => w.openHand(ctx)));
    for (const h of hs) {
      for (const k of keys) await w.verifyKey(h, k.public, k.proof);
      await w.sealKeys(h);
    }
    for (const shuffler of hs) {
      const pass = await w.shuffle(shuffler);
      for (const h of hs) await w.verifyShuffle(h, pass.deck, pass.proof);
    }
    const cards: number[] = [];
    for (let pos = 0; pos < 52; pos++) {
      const tokens = await Promise.all(keys.map((k, p) => w.revealToken(hs[p]!, pos, k.secret, p)));
      const opened = new Set<number>();
      for (const h of hs) {
        for (const [p, t] of tokens.entries()) await w.verifyRevealToken(h, pos, p, t.token, t.proof);
        opened.add(await w.unmask(h, pos));
      }
      if (opened.size !== 1) throw new Error(`players disagree on position ${pos}`);
      cards.push([...opened][0]!);
    }
    for (const h of hs) await w.closeHand(h);
    const ok = new Set(cards).size === 52 && cards.every((c) => c >= 0 && c < 52);
    return { ok, cards, ms: performance.now() - t0 };
  } catch (e) {
    return { ok: false, cards: [], ms: performance.now() - t0, error: String((e as Error)?.message ?? e) };
  }
}

const vectors = await cryptoWorker().checkVectors(vectorsJson as ShuffleVectors);
const hand = await sixPlayerHand();
const result: CheckResult = { vectors, hand };
out.innerHTML = `
  <p>Test vectors: <b class="${vectors.ok ? 'ok' : 'bad'}">${vectors.ok ? `✓ ${vectors.passed} checks` : '✗ failed'}</b></p>
  ${vectors.failures.map((f) => `<div class="bad"><small>${f}</small></div>`).join('')}
  <p>6-player hand in the worker: <b class="${hand.ok ? 'ok' : 'bad'}">${hand.ok ? '✓ all 52 cards opened once' : `✗ ${hand.error ?? 'bad deck'}`}</b>
  <small>${(hand.ms / 1000).toFixed(1)} s, every player simulated</small></p>
  <p><small>${navigator.userAgent}</small></p>`;
(window as unknown as { __check?: CheckResult }).__check = result;
