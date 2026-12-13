/// <reference lib="webworker" />
/**
 * The crypto worker: ziffle's WASM runs here, off the UI thread (spec: "Crypto work runs in a Web
 * Worker so the UI never stutters"), exposed through Comlink. Each call waits for the module to
 * load first, so callers never have to.
 */
import { expose } from 'comlink';
import { type ShuffleApi, type ShuffleVectors, checkVectors, ready, shuffleApi } from '@fairpoker/shuffle-wasm';

type Async<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never };

const api = Object.fromEntries(
  Object.entries(shuffleApi).map(([name, fn]) => [
    name,
    async (...args: unknown[]) => {
      await ready();
      return (fn as (...a: unknown[]) => unknown)(...args);
    },
  ]),
) as Async<ShuffleApi>;

export const workerApi = {
  ...api,
  /** Check the shared test vectors with this worker's module. */
  async checkVectors(v: ShuffleVectors) {
    await ready();
    return checkVectors(shuffleApi, v);
  },
};
export type CryptoWorkerApi = typeof workerApi;

expose(workerApi);
