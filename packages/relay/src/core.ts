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
  /** `pages`: this client takes the backlog in pages (newer clients); older ones get one frame. */
  | { t: 'hello'; pub: string; since: number; pages?: boolean }
  | { t: 'env'; env: SignedEnvelope }
  | { t: 'tick' }
  | { t: 'get'; hash: string };

/** Relay → client frames. */
export type RelayFrame =
  | { t: 'welcome'; relayPub: string; now: number }
  /** `more`: further pages follow (only to clients that asked for pages). */
  | { t: 'backlog'; recs: RelayRecord[]; more?: boolean }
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
      return {
        t: 'hello',
        pub: f.pub,
        since: Number.isInteger(f.since) && (f.since as number) >= 0 ? (f.since as number) : 0,
        pages: f.pages === true,
      };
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

/**
 * Where a table's records are kept (the Durable Object's storage; memory in tests). The relay keeps
 * only each record's hash and the last record in memory, so a long night doesn't grow its memory:
 * catching up and fork checks read records from here.
 */
export interface RecordStore {
  /** Keep a new record (and its hash) for good, before it is sent to anyone. */
  put(rec: RelayRecord, hash: string): Promise<void>;
  /** Records `from` up to (not including) `to`. */
  read(from: number, to: number): Promise<RelayRecord[]>;
}

/** A RecordStore in memory (tests). */
export class MemoryStore implements RecordStore {
  readonly records: RelayRecord[] = [];
  async put(rec: RelayRecord): Promise<void> {
    this.records[rec.seq] = rec;
  }
  async read(from: number, to: number): Promise<RelayRecord[]> {
    return this.records.slice(from, to);
  }
}

/** Records read from the store at a time while catching someone up. */
const READ_BATCH = 200;

export class RelayCore {
  private lastTick = -Infinity;
  private readonly index = new Map<string, number>();
  private last: RelayRecord | null;
  /** Appends run one at a time: signing is async, and two records must never share a seq. */
  private queue: Promise<unknown> = Promise.resolve();

  /** `hashes`: every record's hash so far, in order; `last`: the last record (null for none). */
  constructor(
    readonly tableId: string,
    readonly key: Signer,
    readonly store: RecordStore,
    hashes: readonly string[] = [],
    last: RelayRecord | null = null,
    private readonly clock: () => number = Date.now,
  ) {
    hashes.forEach((h, seq) => this.index.set(h, seq));
    this.last = last;
    if (last?.kind === 'tick') this.lastTick = last.ts;
  }

  get relayPub(): string {
    return this.key.pub;
  }

  /** Records so far. */
  get count(): number {
    return this.index.size;
  }

  /** Relay time of the last record (0 before any). */
  get lastTs(): number {
    return this.last?.ts ?? 0;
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
      if (creating ? this.count > 0 : this.count === 0) {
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
      if (this.count === 0) return null;
      const now = this.now();
      if (now - this.lastTick < TICK_INTERVAL_MS) return null;
      this.lastTick = now;
      return this.append({ kind: 'tick' });
    });
  }

  /**
   * The records from `since` on, read from the store a batch at a time and handed out in pages of
   * about `maxBytes` (one page if it's Infinity). Always at least one page, empty if nothing is new.
   */
  async *pages(since: number, maxBytes: number): AsyncGenerator<{ recs: RelayRecord[]; more: boolean }> {
    const end = this.count;
    let page: RelayRecord[] = [];
    let bytes = 0;
    for (let from = Math.max(0, since); from < end; from += READ_BATCH) {
      for (const rec of await this.store.read(from, Math.min(end, from + READ_BATCH))) {
        page.push(rec);
        bytes += JSON.stringify(rec).length;
        if (bytes >= maxBytes && rec.seq < end - 1) {
          yield { recs: page, more: true };
          page = [];
          bytes = 0;
        }
      }
    }
    yield { recs: page, more: false };
  }

  /** A record by hash (clients use this to check for forks). */
  async get(hash: string): Promise<RelayRecord | null> {
    const seq = this.index.get(hash);
    if (seq === undefined) return null;
    return (await this.store.read(seq, seq + 1))[0] ?? null;
  }

  private async append(r: Pick<RelayRecord, 'kind' | 'env'>): Promise<RelayRecord> {
    const last = this.last;
    const rec = await signRecord(this.key, {
      table: this.tableId,
      seq: this.count,
      prev: last ? recordHash(last) : '',
      ts: this.now(),
      ...r,
    });
    const hash = recordHash(rec);
    await this.store.put(rec, hash);
    this.index.set(hash, rec.seq);
    this.last = rec;
    return rec;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** The archive's file name for a session: the table's name as a lower-case slug (friday-night). */
export function archiveName(first: RelayRecord | undefined, tableId: string): string {
  const create = first?.env?.type === 'CREATE' ? first.env : undefined;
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

/** Workers rate limiting (a `[[ratelimits]]` binding). */
export interface Limiter {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}

/**
 * May this visitor create another table? Each visitor (by IP) gets a few new tables a minute. A
 * visitor on this machine (wrangler dev, the browser tests) isn't limited: deployed, Cloudflare
 * never reports a loopback address.
 */
export async function mayCreateTable(limiter: Limiter | undefined, ip: string | null): Promise<boolean> {
  if (!limiter || !ip || /^(127\.|::1$|::ffff:127\.)/.test(ip)) return true;
  return (await limiter.limit({ key: ip })).success;
}

/**
 * The records that fit the archive's limit for one table: from `from` on, while the archived bytes
 * (`bytes` so far) stay within `max`. `full` once a record didn't fit: nothing more is archived.
 */
export function withinArchiveLimit(records: readonly RelayRecord[], bytes: number, max: number): { records: RelayRecord[]; bytes: number; full: boolean } {
  const fit: RelayRecord[] = [];
  for (const rec of records) {
    const size = JSON.stringify(rec).length;
    if (bytes + size > max) return { records: fit, bytes, full: true };
    fit.push(rec);
    bytes += size;
  }
  return { records: fit, bytes, full: false };
}
