import {
  PROTOCOL_VERSION,
  type RelayRecord,
  type SignedEnvelope,
  type Signer,
  canonicalize,
  recordHash,
  signRecord,
  verifyEnvelope,
} from '@fairpoker/core';

/**
 * The relay's logic, independent of Cloudflare so it can be tested in Node.
 *
 * The relay is untrusted and has no game logic. It checks structure and seat signatures, gives each
 * accepted envelope the next seq and a timestamp, links it to the previous record and countersigns
 * it with its own key. Whose turn it is, legal amounts and stale messages are judged by the clients,
 * which ignore what doesn't fit: a relay that rejected on game rules could censor players.
 */

export const MAX_FRAME_BYTES = 64 * 1024;
/** At most one tick record per this many ms. */
export const TICK_INTERVAL_MS = 2000;
/** Envelopes per second per connection. */
export const RATE_LIMIT = 20;

/** Client → relay frames. */
export type ClientFrame =
  | { t: 'hello'; pub: string; since: number }
  | { t: 'env'; env: SignedEnvelope }
  | { t: 'tick' }
  | { t: 'get'; hash: string };

/** Relay → client frames. */
export type RelayFrame =
  | { t: 'welcome'; relayPub: string; now: number }
  | { t: 'backlog'; recs: RelayRecord[] }
  | { t: 'rec'; rec: RelayRecord }
  | { t: 'got'; hash: string; rec: RelayRecord | null }
  | { t: 'reject'; reason: string }
  | { t: 'presence'; online: string[] };

export const TABLE_ID = /^[A-Za-z0-9_-]{22}$/;
const PUB = /^[A-Za-z0-9_-]{43}$/;

export function parseFrame(raw: string | ArrayBuffer): ClientFrame | { error: string } {
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
  if (text.length > MAX_FRAME_BYTES) return { error: 'frame too large' };
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    return { error: 'not JSON' };
  }
  if (!frame || typeof frame !== 'object') return { error: 'not an object' };
  const f = frame as Record<string, unknown>;
  switch (f.t) {
    case 'hello':
      if (typeof f.pub !== 'string' || !PUB.test(f.pub)) return { error: 'bad key' };
      return { t: 'hello', pub: f.pub, since: Number.isInteger(f.since) && (f.since as number) >= 0 ? (f.since as number) : 0 };
    case 'env':
      return { t: 'env', env: f.env as SignedEnvelope };
    case 'tick':
      return { t: 'tick' };
    case 'get':
      return typeof f.hash === 'string' ? { t: 'get', hash: f.hash } : { error: 'bad hash' };
    default:
      return { error: 'unknown frame' };
  }
}

export class RelayCore {
  private lastTick = -Infinity;
  private readonly index = new Map<string, number>();
  /** Appends run one at a time: signing is async, and two records must never share a seq. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly tableId: string,
    readonly key: Signer,
    readonly records: RelayRecord[],
    private readonly clock: () => number = Date.now,
  ) {
    for (const r of records) {
      if (r.kind === 'tick') this.lastTick = r.ts;
      this.index.set(recordHash(r), r.seq);
    }
  }

  get relayPub(): string {
    return this.key.pub;
  }

  private get lastTs(): number {
    return this.records.at(-1)?.ts ?? 0;
  }

  /** Relay time: wall clock, but never earlier than the last record. */
  now(): number {
    return Math.max(this.clock(), this.lastTs);
  }

  /** Structural and signature checks; returns the new record or why it was refused. */
  accept(env: SignedEnvelope): Promise<{ rec: RelayRecord } | { reject: string }> {
    return this.serial(async () => {
      if (!env || typeof env !== 'object') return { reject: 'no envelope' };
      if (env.v !== PROTOCOL_VERSION) return { reject: 'unsupported protocol version' };
      if (env.table !== this.tableId) return { reject: 'wrong table' };
      if (typeof env.type !== 'string' || env.type.length > 16) return { reject: 'bad type' };
      if (!Number.isInteger(env.hand) || env.hand < 0) return { reject: 'bad hand' };
      try {
        canonicalize(env);
      } catch {
        return { reject: 'not canonical JSON' };
      }
      const creating = env.type === 'CREATE';
      if (creating ? this.records.length > 0 : this.records.length === 0) {
        return { reject: creating ? 'table exists' : 'no such table' };
      }
      if (creating) {
        if (env.base !== '') return { reject: 'CREATE builds on nothing' };
        // The host records this relay's key in the table's first record; clients hold the relay to it.
        if ((env.body as { relayPub?: unknown })?.relayPub !== this.relayPub) return { reject: 'CREATE names another relay key' };
      } else if (!this.index.has(env.base)) {
        return { reject: 'base names no record of this table' };
      }
      if (!(await verifyEnvelope(env))) return { reject: 'bad signature' };
      return { rec: await this.append({ kind: 'env', env }) };
    });
  }

  /** A tick record if the last one was long enough ago; otherwise null. */
  tick(): Promise<RelayRecord | null> {
    return this.serial(async () => {
      if (this.records.length === 0) return null;
      const now = this.now();
      if (now - this.lastTick < TICK_INTERVAL_MS) return null;
      this.lastTick = now;
      return this.append({ kind: 'tick' });
    });
  }

  backlog(since: number): RelayRecord[] {
    return this.records.slice(since);
  }

  /** A record by hash (clients use this to check for forks). */
  get(hash: string): RelayRecord | null {
    const seq = this.index.get(hash);
    return seq === undefined ? null : this.records[seq]!;
  }

  private async append(r: Pick<RelayRecord, 'kind' | 'env'>): Promise<RelayRecord> {
    const last = this.records.at(-1);
    const rec = await signRecord(this.key, {
      table: this.tableId,
      seq: this.records.length,
      prev: last ? recordHash(last) : '',
      ts: this.now(),
      ...r,
    });
    this.records.push(rec);
    this.index.set(recordHash(rec), rec.seq);
    return rec;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** The archive's file name for a session: the table's name as a lower-case slug (friday-night). */
export function archiveName(records: readonly RelayRecord[], tableId: string): string {
  const create = records[0]?.env?.type === 'CREATE' ? records[0].env : undefined;
  // The default matches the rules' (a CREATE without a name is "Poker night").
  return slugify(String((create?.body as { name?: unknown })?.name ?? '').slice(0, 40) || 'Poker night') || tableId;
}

/** Lower case, accents dropped, anything but letters and digits (any script) turned into dashes. */
function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}
