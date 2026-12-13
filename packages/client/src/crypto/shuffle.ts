import { type Remote, wrap } from 'comlink';
import type { CryptoWorkerApi } from './shuffle.worker';

/**
 * The page's handle on the crypto worker: the card protocol's primitives (keygen, verifyKey,
 * shuffle, verifyShuffle, revealToken, verifyRevealToken, unmask, …), all async. One worker per
 * page, started on first use; byte arrays cross by copy.
 */
let worker: Remote<CryptoWorkerApi> | null = null;

export function cryptoWorker(): Remote<CryptoWorkerApi> {
  return (worker ??= wrap<CryptoWorkerApi>(
    new Worker(new URL('./shuffle.worker.ts', import.meta.url), { type: 'module', name: 'fairpoker-crypto' }),
  ));
}
