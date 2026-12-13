/// <reference lib="webworker" />
import { run } from './benchRun';

/** Runs the M0 shuffle spike off the main thread. Posts { type: 'progress' | 'done' | 'error' }. */
const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

self.onmessage = async (e: MessageEvent<{ players: number }>) => {
  try {
    post({ type: 'done', result: await run(e.data.players, post) });
  } catch (err) {
    post({ type: 'error', text: String((err as Error)?.message ?? err) });
  }
};
