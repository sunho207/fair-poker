/**
 * ziffle in the browser: the card protocol's primitives (see api.ts) and the shared test vectors
 * (vectors.ts). Call `ready()` once before anything else; in Node, import
 * `@fairpoker/shuffle-wasm/node` and call `readyNode()` instead.
 *
 * Wire format: arkworks compressed bytes. A shuffle pass is a deck (3,432 B) and a proof (5,547 B);
 * a reveal token is 33 B with a 98 B DLEQ proof.
 */
import init from './pkg/fairpoker_shuffle.js';

export * from './api.js';
export * from './vectors.js';
/** The raw wasm-bindgen classes, for the benchmark. */
export { KeyPair, Table, keygen as wasmKeygen } from './pkg/fairpoker_shuffle.js';

let loading: Promise<unknown> | null = null;
/** Load and compile the module (once). Pass the .wasm bytes or URL to load it from somewhere else. */
export function ready(source?: BufferSource | URL | string): Promise<unknown> {
  return (loading ??= source === undefined ? init() : init({ module_or_path: source }));
}

/** @deprecated name kept for the benchmark: use `randomSeed`. */
export { randomSeed as seed } from './api.js';
