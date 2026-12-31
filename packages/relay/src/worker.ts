import { DurableObject } from 'cloudflare:workers';
import { type RelayRecord, type Signer, b64url, fromB64url, recordHash, signerFromKeyPair } from '@fairpoker/core';
import {
  type Limiter,
  RATE_LIMIT,
  type RecordStore,
  RelayCore,
  type RelayFrame,
  TABLE_ID,
  archiveName,
  mayCreateTable,
  parseFrame,
  withinArchiveLimit,
} from './core';

/**
 * Fair Poker relay: a Cloudflare Worker with one Durable Object per table.
 *
 *   GET /tables/:id/ws   WebSocket into the table (the id is the only access control in v1)
 *   GET /stt-token       A single-use ElevenLabs transcription token for voice commands (the API key
 *                        stays here as a secret), for allowed origins only, rate-limited per visitor
 *
 * Table ids are random 128-bit values chosen by the creating client. Each table's Durable Object
 * has its own Ed25519 key, made on first use and kept in its storage, to countersign records.
 *
 * Records live in the Durable Object's storage; in memory the relay keeps only their hashes and the
 * last record, so a long night doesn't grow it (Workers have 128 MB). Catching up reads records
 * from storage and, for clients that ask, sends them in pages of about 1 MiB.
 *
 * Archive: when an ARCHIVE bucket (R2) is bound, each table's session goes to
 * sessions/<date>/<table name>.json (e.g. friday-night.json; -2, -3... when another table of that
 * day has the same name), the same file as "Export session", which verify-cli checks. A table that has
 * had a computer player goes under bots/ instead (moved there if it was already under sessions/). While the
 * table plays, the new records are saved each minute as small part files beside it
 * (friday-night/000000123.json); once it has been quiet for 10 minutes, and before an idle table
 * is forgotten, the whole file is built from storage and the parts are removed. Nothing reads the
 * archive back: it is the owner's private copy, seen in the Cloudflare dashboard.
 *
 * Practice games aren't archived: while the table is a practice game (made as one, or the host's
 * PRACTICE on, before rules 7), no part is written and whatever was already saved for the table is
 * removed. Once the host starts the real game (PRACTICE off), the whole session is archived as
 * usual, practice hands included, so the file still verifies from its first record.
 *
 * Limits, so a stranger can't run up the archive: a table archives at most 64 MiB (a real night of
 * about 100 hands is 7 MB); past that the archive keeps the session's beginning and stops. And each
 * visitor (by IP) may create only a few tables a minute.
 */

export interface Env {
  TABLES: DurableObjectNamespace<TableRoom>;
  /** Comma-separated origins allowed to connect; unset allows any (local development). */
  ALLOWED_ORIGINS?: string;
  /** ElevenLabs API key (a secret: `wrangler secret put ELEVENLABS_API_KEY`); unset turns tokens off. */
  ELEVENLABS_API_KEY?: string;
  /** Tokens per visitor per minute (Workers rate limiting). */
  STT_LIMIT?: Limiter;
  /** New tables per visitor per minute (Workers rate limiting). */
  TABLE_LIMIT?: Limiter;
  /** Where finished and ongoing sessions are kept (R2); unset turns archiving off. */
  ARCHIVE?: R2Bucket;
  /** Backlog page size in bytes (default 1 MiB; tests set it small: wrangler dev --var). */
  BACKLOG_PAGE_BYTES?: string;
  /** Quiet time in ms before the whole archive file is built (default 10 minutes; tests: short). */
  ARCHIVE_QUIET_MS?: string;
  /** Most bytes of records one table archives (default 64 MiB; tests set it small). */
  ARCHIVE_MAX_BYTES?: string;
}

/** GET /stt-token: a single-use token for ElevenLabs' live transcription. */
async function sttToken(req: Request, env: Env): Promise<Response> {
  const origin = req.headers.get('Origin') ?? '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (origin && originAllowed(req, env)) headers['Access-Control-Allow-Origin'] = origin;
  const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers });
  if (!originAllowed(req, env)) return reply(403, { error: 'origin-not-allowed' });
  if (!env.ELEVENLABS_API_KEY) return reply(503, { error: 'no-key' });
  const visitor = req.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (env.STT_LIMIT && !(await env.STT_LIMIT.limit({ key: visitor })).success) return reply(429, { error: 'rate-limited' });
  try {
    const r = await fetch('https://api.elevenlabs.io/v1/single-use-token/realtime_scribe', {
      method: 'POST',
      headers: { 'xi-api-key': env.ELEVENLABS_API_KEY },
    });
    const body = (await r.json().catch(() => ({}))) as { token?: string };
    if (!r.ok || !body.token) return reply(502, { error: `elevenlabs-${r.status}` });
    return reply(200, { token: body.token });
  } catch {
    return reply(502, { error: 'unreachable' });
  }
}

/** Idle tables are deleted after this long; players keep their own copies. */
const IDLE_MS = 30 * 24 * 60 * 60 * 1000;
/** A change reaches the archive at most this long after it happens (one write per table per minute). */
const ARCHIVE_MS = 60 * 1000;
/** After a failed archive write, try again this much later (and never forget the table meanwhile). */
const ARCHIVE_RETRY_MS = 5 * 60 * 1000;
/** The whole session file is built once the table has been quiet this long. */
const ASSEMBLE_MS = 10 * 60 * 1000;
/** Multipart chunks of the whole file (R2 wants at least 5 MiB for all but the last). */
const PART_BYTES = 6 * 1024 * 1024;
/** Catching up comes in pages of about this much (clients that ask for pages). */
const BACKLOG_PAGE_BYTES = 1024 * 1024;
/** Most bytes of records one table archives (about nine long nights). */
const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

function originAllowed(req: Request, env: Env): boolean {
  if (!env.ALLOWED_ORIGINS) return true;
  const origin = req.headers.get('Origin') ?? '';
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).includes(origin);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/tables\/([^/]+)\/ws$/);
    if (m) {
      const id = m[1]!;
      if (!TABLE_ID.test(id)) return new Response('bad table id', { status: 400 });
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
      if (!originAllowed(req, env)) return new Response('origin not allowed', { status: 403 });
      const stub = env.TABLES.get(env.TABLES.idFromName(id));
      const fwd = new Request(`https://relay/${id}`, req);
      fwd.headers.set('X-Visitor', req.headers.get('CF-Connecting-IP') ?? '');
      return stub.fetch(fwd);
    }
    if (url.pathname === '/stt-token' && req.method === 'GET') return sttToken(req, env);
    if (url.pathname === '/') return new Response('Fair Poker relay\n', { headers: { 'Content-Type': 'text/plain' } });
    return new Response('not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

interface Attachment {
  pub: string | null;
  /** The visitor's IP (for the new-table limit); null when unknown. */
  ip?: string | null;
}

const pad = (seq: number) => String(seq).padStart(9, '0');

/**
 * The table's records in its Durable Object storage: each record under r:<seq>, its hash under
 * x:<seq>, written together. Waking up reads only the hashes.
 */
class TableStore implements RecordStore {
  constructor(private readonly storage: DurableObjectStorage) {}
  async put(rec: RelayRecord, hash: string): Promise<void> {
    await this.storage.put({ [`r:${pad(rec.seq)}`]: rec, [`x:${pad(rec.seq)}`]: hash });
  }
  async read(from: number, to: number): Promise<RelayRecord[]> {
    if (to <= from) return [];
    const map = await this.storage.list<RelayRecord>({ start: `r:${pad(from)}`, end: `r:${pad(to)}` });
    return [...map.values()];
  }
}

export class TableRoom extends DurableObject<Env> {
  private core: RelayCore | null = null;
  /** Envelopes per connection in the current second (lost on hibernation, which is fine). */
  private rate = new WeakMap<WebSocket, { second: number; count: number }>();

  private async load(tableId?: string): Promise<RelayCore> {
    if (this.core) return this.core;
    const storage = this.ctx.storage;
    const stored = (await storage.get<string>('tableId')) ?? tableId;
    if (!stored) throw new Error('table id unknown');
    if (tableId && !(await storage.get('tableId'))) await storage.put('tableId', tableId);
    const hashes = [...(await storage.list<string>({ prefix: 'x:' })).values()];
    // Tables from before hashes were stored: work them out once, a batch at a time.
    const lastKey = [...(await storage.list({ prefix: 'r:', reverse: true, limit: 1 })).keys()][0];
    const count = lastKey ? Number(lastKey.slice(2)) + 1 : 0;
    for (let from = hashes.length; from < count; from += 500) {
      const recs = await new TableStore(storage).read(from, Math.min(count, from + 500));
      const batch: Record<string, string> = {};
      for (const rec of recs) {
        const h = recordHash(rec);
        hashes[rec.seq] = h;
        batch[`x:${pad(rec.seq)}`] = h;
      }
      await storage.put(batch);
    }
    const last = count ? ((await storage.get<RelayRecord>(`r:${pad(count - 1)}`)) ?? null) : null;
    this.core ??= new RelayCore(stored, await this.relayKey(), new TableStore(storage), hashes.slice(0, count), last);
    return this.core;
  }

  /** This table's relay key: made once, kept in the Durable Object's storage (PKCS#8). */
  private async relayKey(): Promise<Signer> {
    const ED = { name: 'Ed25519' };
    const saved = await this.ctx.storage.get<{ pkcs8: string; pub: string }>('relayKey');
    if (saved) {
      const privateKey = await crypto.subtle.importKey('pkcs8', fromB64url(saved.pkcs8), ED, false, ['sign']);
      const publicKey = await crypto.subtle.importKey('raw', fromB64url(saved.pub), ED, true, ['verify']);
      return signerFromKeyPair({ privateKey, publicKey });
    }
    const keys = (await crypto.subtle.generateKey(ED, true, ['sign', 'verify'])) as CryptoKeyPair;
    const pkcs8 = b64url(new Uint8Array((await crypto.subtle.exportKey('pkcs8', keys.privateKey)) as ArrayBuffer));
    const pub = b64url(new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer));
    await this.ctx.storage.put('relayKey', { pkcs8, pub });
    return signerFromKeyPair(keys);
  }

  override async fetch(req: Request): Promise<Response> {
    const tableId = new URL(req.url).pathname.slice(1);
    await this.load(tableId);
    const ip = req.headers.get('X-Visitor') || null;
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ pub: null, ip } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const core = await this.load();
    const frame = parseFrame(raw);
    if ('error' in frame) return send(ws, { t: 'reject', reason: frame.error });
    const att = ws.deserializeAttachment() as Attachment;

    if (frame.t === 'hello') {
      // In the queue: no new record goes out to this socket before its backlog does (a record
      // ahead of the backlog would look like a gap). Presence only: every message a player sends
      // is signed, so claiming a key here grants nothing.
      return this.inOrder(async () => {
        ws.serializeAttachment({ pub: frame.pub, ip: att.ip ?? null } satisfies Attachment);
        send(ws, { t: 'welcome', relayPub: core.relayPub, now: core.now() });
        const pageBytes = frame.pages ? Number(this.env.BACKLOG_PAGE_BYTES) || BACKLOG_PAGE_BYTES : Infinity;
        for await (const page of core.pages(frame.since, pageBytes)) {
          send(ws, frame.pages ? { t: 'backlog', recs: page.recs, more: page.more } : { t: 'backlog', recs: page.recs });
        }
        this.presence();
      });
    }
    if (!att.pub) return send(ws, { t: 'reject', reason: 'say hello first' });

    if (frame.t === 'tick') {
      return this.inOrder(async () => {
        const rec = await core.tick();
        if (rec) await this.commit(rec);
      });
    }
    if (frame.t === 'get') return send(ws, { t: 'got', hash: frame.hash, rec: await core.get(frame.hash) });

    const second = Math.floor(Date.now() / 1000);
    const r = this.rate.get(ws);
    if (r && r.second === second && r.count >= RATE_LIMIT) return send(ws, { t: 'reject', reason: 'slow down' });
    this.rate.set(ws, r && r.second === second ? { second, count: r.count + 1 } : { second, count: 1 });
    if (frame.env?.type === 'CREATE' && core.count === 0 && !(await mayCreateTable(this.env.TABLE_LIMIT, att.ip ?? null))) {
      return send(ws, { t: 'reject', reason: 'too many new tables: try again in a minute' });
    }

    return this.inOrder(async () => {
      const result = await core.accept(frame.env);
      if ('reject' in result) return send(ws, { t: 'reject', reason: result.reject });
      await this.commit(result.rec);
    });
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment | null;
    ws.serializeAttachment({ pub: null, ip: att?.ip ?? null } satisfies Attachment);
    this.presence();
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /**
   * One alarm, three jobs: put new records in the archive (a small part file each time), build the
   * whole session file once the table has been quiet a while, and forget the table once it has
   * been idle for 30 days (archiving it first).
   */
  override async alarm(): Promise<void> {
    const core = await this.load().catch(() => null);
    if (!core) return;
    const last = core.lastTs;
    const now = Date.now();
    const quiet = Number(this.env.ARCHIVE_QUIET_MS) || ASSEMBLE_MS;
    let assembled = true;
    try {
      if (await this.ctx.storage.get<boolean>('practice')) await this.forgetArchive(core);
      else {
        await this.archiveParts(core);
        if (now >= last + quiet) await this.assemble(core);
        else assembled = false;
      }
    } catch (e) {
      console.error('archive failed', core.tableId, e);
      await this.ctx.storage.setAlarm(now + ARCHIVE_RETRY_MS);
      return;
    }
    if (now < last + IDLE_MS) {
      await this.ctx.storage.setAlarm(this.env.ARCHIVE && !assembled ? last + quiet : last + IDLE_MS);
      return;
    }
    // Idle for 30 days: forget the table.
    for (const ws of this.ctx.getWebSockets()) ws.close(1001, 'table expired');
    await this.ctx.storage.deleteAll();
    this.core = null;
  }

  /**
   * Where this table's session goes in the archive, without .json: sessions/, or bots/ for a table
   * that has had a computer player. Chosen once, then kept; if a computer joins a table already
   * archived under sessions/, what's there moves to bots/.
   */
  private async archiveBase(core: RelayCore, bucket: R2Bucket): Promise<string> {
    const folder = (await this.ctx.storage.get<boolean>('bots')) ? 'bots' : 'sessions';
    const saved = await this.ctx.storage.get<string>('archiveBase');
    if (saved?.startsWith(`${folder}/`)) return saved;
    const [first] = await core.store.read(0, 1);
    const day = new Date(first!.ts).toISOString().slice(0, 10);
    const name = archiveName(first, core.tableId);
    // The first free name that day: no file and no parts of another table's under it.
    let base = '';
    for (let n = 1; ; n++) {
      base = `${folder}/${day}/${name}${n > 1 ? `-${n}` : ''}`;
      const whole = await bucket.head(`${base}.json`);
      const parts = await bucket.list({ prefix: `${base}/`, limit: 1, include: ['customMetadata'] });
      const owner = whole?.customMetadata?.table ?? parts.objects[0]?.customMetadata?.table;
      if (!owner || owner === core.tableId) break;
    }
    if (saved) await moveArchive(bucket, core.tableId, saved, base);
    await this.ctx.storage.put('archiveBase', base);
    return base;
  }

  /** A practice game: remove whatever the archive has of this table, and start again from nothing. */
  private async forgetArchive(core: RelayCore): Promise<void> {
    const bucket = this.env.ARCHIVE;
    const base = await this.ctx.storage.get<string>('archiveBase');
    if (!bucket || !base) return;
    let cursor: string | undefined;
    do {
      const listed = await bucket.list({ prefix: `${base}/`, limit: 1000, include: ['customMetadata'], cursor });
      const ours = listed.objects.filter((o) => o.customMetadata?.table === core.tableId).map((o) => o.key);
      if (ours.length) await bucket.delete(ours);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    const whole = await bucket.head(`${base}.json`);
    if (whole?.customMetadata?.table === core.tableId) await bucket.delete(`${base}.json`);
    await this.ctx.storage.delete(['archived', 'assembled', 'archivedBytes', 'archiveEnd']);
  }

  /** How many records the archive keeps: all of them, or fewer once the table reached its limit. */
  private async archiveEnd(core: RelayCore): Promise<number> {
    return Math.min(core.count, (await this.ctx.storage.get<number>('archiveEnd')) ?? Infinity);
  }

  /** The records not archived yet, as one part file (<base>/<first seq>.json), within the limit. */
  private async archiveParts(core: RelayCore): Promise<void> {
    const bucket = this.env.ARCHIVE;
    const count = await this.archiveEnd(core);
    if (!bucket || count === 0) return;
    const from = (await this.ctx.storage.get<number>('archived')) ?? 0;
    if (from >= count) return;
    const max = Number(this.env.ARCHIVE_MAX_BYTES) || ARCHIVE_MAX_BYTES;
    const fit = withinArchiveLimit(await core.store.read(from, count), (await this.ctx.storage.get<number>('archivedBytes')) ?? 0, max);
    const to = from + fit.records.length;
    if (fit.full) {
      console.warn('archive limit reached', core.tableId, to);
      await this.ctx.storage.put('archiveEnd', to);
    }
    if (to > from) {
      const base = await this.archiveBase(core, bucket);
      await bucket.put(`${base}/${pad(from)}.json`, JSON.stringify({ format: 'fairpoker-session-part', table: core.tableId, from, records: fit.records }), {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: { table: core.tableId, from: String(from), to: String(to) },
      });
    }
    await this.ctx.storage.put({ archived: to, archivedBytes: fit.bytes });
  }

  /**
   * The whole session as one file (<base>.json, as Export session saves it), streamed out of storage
   * a batch at a time in multipart chunks, never all in memory. Then the part files go.
   */
  private async assemble(core: RelayCore): Promise<void> {
    const bucket = this.env.ARCHIVE;
    const count = await this.archiveEnd(core);
    if (!bucket || count === 0) return;
    if (((await this.ctx.storage.get<number>('assembled')) ?? 0) >= count) return;
    const limited = count < core.count;
    const base = await this.archiveBase(core, bucket);
    const [last] = await core.store.read(count - 1, count);
    const upload = await bucket.createMultipartUpload(`${base}.json`, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: {
        table: core.tableId,
        records: String(count),
        last: new Date(last!.ts).toISOString(),
        ...(limited ? { limited: `the first ${count} of ${core.count} records` } : {}),
      },
    });
    try {
      const parts: R2UploadedPart[] = [];
      let chunk: string[] = [];
      let size = 0;
      const add = (text: string) => {
        chunk.push(text);
        size += text.length;
      };
      const flush = async () => {
        parts.push(await upload.uploadPart(parts.length + 1, chunk.join('')));
        chunk = [];
        size = 0;
      };
      add(`{"format":"fairpoker-session","v":1,"table":${JSON.stringify(core.tableId)},"records":[`);
      for (let from = 0; from < count; from += 500) {
        for (const rec of await core.store.read(from, Math.min(count, from + 500))) {
          add(`${rec.seq ? ',' : ''}${JSON.stringify(rec)}`);
          if (size >= PART_BYTES) await flush();
        }
      }
      add(']}');
      await flush();
      await upload.complete(parts);
    } catch (e) {
      await upload.abort().catch(() => undefined);
      throw e;
    }
    // The parts are all in the whole file now.
    for (;;) {
      const listed = await bucket.list({ prefix: `${base}/`, limit: 1000 });
      if (listed.objects.length) await bucket.delete(listed.objects.map((o) => o.key));
      if (!listed.truncated) break;
    }
    await this.ctx.storage.put({ assembled: count, archived: count });
  }

  /** Accepting, storing and broadcasting run one message at a time, so records go out in seq order. */
  private order: Promise<unknown> = Promise.resolve();
  private inOrder(fn: () => Promise<void>): Promise<void> {
    const run = this.order.then(fn, fn);
    this.order = run.catch(() => undefined);
    return run;
  }

  /** The record is stored (RelayCore did that); send it to everyone (the sender included). */
  private async commit(rec: RelayRecord): Promise<void> {
    // The host's practice switch decides whether the archive keeps this table (see alarm).
    if (rec.kind === 'env' && rec.env?.type === 'CREATE' && !(await this.ctx.storage.get<string>('host'))) {
      await this.ctx.storage.put('host', rec.env.pub);
      // Rules 7: a table made as a practice game (until the host starts the real one).
      const b = rec.env.body as { practice?: unknown; rules?: unknown } | null;
      if (Number(b?.rules) >= 7) await this.ctx.storage.put('realGame', true);
      if (b?.practice === true && Number(b?.rules) >= 7) await this.ctx.storage.put('practice', true);
    }
    // A computer player sat down: the table is archived under bots/ from now on (see archiveBase).
    if (rec.kind === 'env' && rec.env?.type === 'JOIN' && (rec.env.body as { computer?: unknown } | null)?.computer === true) {
      await this.ctx.storage.put('bots', true);
    }
    if (rec.kind === 'env' && rec.env?.type === 'PRACTICE') {
      const on = (rec.env.body as { on?: unknown } | null)?.on;
      // Rules 7 tables only ever leave practice (the game ignores turning it back on).
      const oneWay = await this.ctx.storage.get<boolean>('realGame');
      if (typeof on === 'boolean' && !(on && oneWay) && rec.env.pub === (await this.ctx.storage.get<string>('host'))) await this.ctx.storage.put('practice', on);
    }
    // Archive within a minute; an alarm already due sooner (an earlier change) stays as it is.
    const soon = Date.now() + (this.env.ARCHIVE ? ARCHIVE_MS : IDLE_MS);
    const due = await this.ctx.storage.getAlarm();
    if (due === null || due > soon || !this.env.ARCHIVE) await this.ctx.storage.setAlarm(soon);
    const frame = JSON.stringify({ t: 'rec', rec } satisfies RelayFrame);
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as Attachment | null)?.pub) trySend(ws, frame);
    }
  }

  private presence(): void {
    const online = new Set<string>();
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      const pub = (ws.deserializeAttachment() as Attachment | null)?.pub;
      if (pub && ws.readyState === WebSocket.OPEN) online.add(pub);
    }
    const frame = JSON.stringify({ t: 'presence', online: [...online] } satisfies RelayFrame);
    for (const ws of sockets) trySend(ws, frame);
  }
}

function send(ws: WebSocket, frame: RelayFrame): void {
  trySend(ws, JSON.stringify(frame));
}

function trySend(ws: WebSocket, data: string): void {
  try {
    ws.send(data);
  } catch {
    // Closed meanwhile: it will catch up from the backlog when it reconnects.
  }
}

/** Move a table's archive (its part files and whole file, whichever there are) from one base to another. */
async function moveArchive(bucket: R2Bucket, table: string, from: string, to: string): Promise<void> {
  const move = async (key: string, toKey: string) => {
    const obj = await bucket.get(key);
    if (!obj || obj.customMetadata?.table !== table) return;
    await bucket.put(toKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
    await bucket.delete(key);
  };
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: `${from}/`, limit: 1000, cursor });
    for (const o of listed.objects) await move(o.key, `${to}/${o.key.slice(from.length + 1)}`);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  await move(`${from}.json`, `${to}.json`);
}
