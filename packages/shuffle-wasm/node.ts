/**
 * Node entry (tests, verify-cli): the same API as the browser entry, loaded from the .wasm file
 * on disk instead of fetched.
 */
import { readFileSync } from 'node:fs';
import { initSync } from './pkg/fairpoker_shuffle.js';

export * from './api.js';
export * from './vectors.js';

let loaded = false;
export function readyNode(): void {
  if (loaded) return;
  initSync({ module: readFileSync(new URL('./pkg/fairpoker_shuffle_bg.wasm', import.meta.url)) });
  loaded = true;
}
