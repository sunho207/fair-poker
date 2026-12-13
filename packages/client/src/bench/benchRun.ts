import { DECK_BYTES, TOKEN_BYTES, type KeyPair, Table, handContext, wasmKeygen as keygen, ready, seed } from '@fairpoker/shuffle-wasm';

/**
 * M0 shuffle spike, run in a Web Worker: the whole mental poker flow for a table of players,
 * every player's view simulated in this one worker, with each operation timed.
 *
 *   keygen → every player verifies every key → each player shuffles in turn, everyone verifies
 *   each pass → every position opened with every player's verified reveal token.
 *
 * Reports progress through `post`.
 */

export interface BenchResult {
  players: number;
  /** Median ms per operation. */
  ms: Record<Op, number>;
  /** Card index (0–51) at each deck position, as opened; identical for every player. */
  cards: number[];
  /** All 52 cards present exactly once. */
  permutation: boolean;
  /** Hand setup time at this table size (keys, every pass in turn, hole cards), excluding network round trips. */
  setupMs: number;
  /** Compiled module load time. */
  loadMs: number;
  totalMs: number;
  userAgent: string;
}

type Op = 'keygen' | 'verifyKey' | 'prove' | 'verifyShuffle' | 'revealToken' | 'verifyToken' | 'open';


function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : NaN;
}

export async function run(players: number, post: (m: unknown) => void = () => {}): Promise<BenchResult> {
  const t0 = performance.now();
  await ready();
  const loadMs = performance.now() - t0;
  const times: Record<Op, number[]> = {
    keygen: [], verifyKey: [], prove: [], verifyShuffle: [], revealToken: [], verifyToken: [], open: [],
  };
  const time = <T>(op: Op, fn: () => T): T => {
    const s = performance.now();
    const r = fn();
    times[op].push(performance.now() - s);
    return r;
  };
  const ctx = handContext('m0-bench', 1);

  post({ type: 'progress', text: `Generating ${players} hand keys…` });
  const keys: KeyPair[] = [];
  for (let i = 0; i < players; i++) keys.push(time('keygen', () => keygen(seed(), ctx)));
  const tables = keys.map(() => new Table(ctx));
  for (const t of tables) {
    for (const k of keys) time('verifyKey', () => t.addKey(k.public, k.proof));
    t.sealKeys();
  }

  for (let j = 0; j < players; j++) {
    post({ type: 'progress', text: `Shuffle pass ${j + 1} of ${players}…` });
    const pass = time('prove', () => tables[j]!.shuffle(seed()));
    const deck = pass.slice(0, DECK_BYTES);
    const proof = pass.slice(DECK_BYTES);
    for (const t of tables) time('verifyShuffle', () => t.verifyShuffle(deck, proof));
  }

  post({ type: 'progress', text: 'Opening all 52 cards…' });
  const cards: number[] = [];
  for (let pos = 0; pos < 52; pos++) {
    const tokens = keys.map((k, p) => time('revealToken', () => tables[p]!.revealToken(seed(), pos, k.secret, p)));
    const opened = new Set<number>();
    for (const t of tables) {
      tokens.forEach((tok, p) =>
        time('verifyToken', () => t.addToken(pos, p, tok.slice(0, TOKEN_BYTES), tok.slice(TOKEN_BYTES))),
      );
      opened.add(time('open', () => t.open(pos)));
    }
    if (opened.size !== 1) throw new Error(`players disagree on position ${pos}`);
    cards.push([...opened][0]!);
  }
  for (const t of tables) t.free();
  for (const k of keys) k.free();

  const ms = Object.fromEntries(Object.entries(times).map(([k, v]) => [k, median(v)])) as Record<Op, number>;
  const permutation = new Set(cards).size === 52 && cards.every((c) => c >= 0 && c < 52);
  // Hand setup is a chain: each shuffler must verify the previous pass before proving its own, so
  // the wait is players × (prove + verify), after keys are exchanged; then hole cards: each player
  // makes its tokens for the others' cards (in parallel), and verifies theirs for its own two.
  const others = players - 1;
  const setupMs =
    ms.keygen +
    players * ms.verifyKey +
    players * (ms.prove + ms.verifyShuffle) +
    2 * others * ms.revealToken +
    2 * (others * ms.verifyToken + ms.revealToken + ms.verifyToken + ms.open);
  return {
    players,
    ms,
    cards,
    permutation,
    setupMs,
    loadMs,
    totalMs: performance.now() - t0,
    userAgent: navigator.userAgent,
  };
}

