import { DurableObject } from 'cloudflare:workers';
import { type RelayRecord, type SessionFile, type Signer, b64url, fromB64url, signerFromKeyPair } from '@fairpoker/core';
import { RATE_LIMIT, RelayCore, type RelayFrame, TABLE_ID, archiveName, parseFrame } from './core';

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
 * Archive: when an ARCHIVE bucket (R2) is bound, each table's whole session (the same file as
 * "Export session", which verify-cli checks) is written to sessions/<date>/<table name>.json (e.g.
 * friday-night.json; -2, -3... when another table of that day has the same name) at most a
 * minute after a change, and once more before an idle table is forgotten. Nothing reads it back:
 * it is the owner's private copy, seen in the Cloudflare dashboard.
 */

export interface Env {
  TABLES: DurableObjectNamespace<TableRoom>;
  /** Comma-separated origins allowed to connect; unset allows any (local development). */
  ALLOWED_ORIGINS?: string;
  /** ElevenLabs API key (a secret: `wrangler secret put ELEVENLABS_API_KEY`); unset turns tokens off. */
  ELEVENLABS_API_KEY?: string;
  /** Tokens per visitor per minute (Workers rate limiting). */
  STT_LIMIT?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  /** Where finished and ongoing sessions are kept (R2); unset turns archiving off. */
  ARCHIVE?: R2Bucket;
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

/** The archive's name for a session: the day it was created (UTC), then the table's name (see archiveName). */
function archiveKey(records: readonly RelayRecord[], tableId: string, n: number): string {
  const day = new Date(records[0]!.ts).toISOString().slice(0, 10);
  return `sessions/${day}/${archiveName(records, tableId)}${n > 1 ? `-${n}` : ''}.json`;
}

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
      return stub.fetch(new Request(`https://relay/${id}`, req));
    }
    if (url.pathname === '/stt-token' && req.method === 'GET') return sttToken(req, env);
    if (url.pathname === '/') return new Response('Fair Poker relay\n', { headers: { 'Content-Type': 'text/plain' } });
    return new Response('not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

interface Attachment {
  pub: string | null;
}

export class TableRoom extends DurableObject<Env> {
  private core: RelayCore | null = null;
  /** Envelopes per connection in the current second (lost on hibernation, which is fine). */
  private rate = new WeakMap<WebSocket, { second: number; count: number }>();

  private async load(tableId?: string): Promise<RelayCore> {
    if (this.core) return this.core;
    const stored = (await this.ctx.storage.get<string>('tableId')) ?? tableId;
    if (!stored) throw new Error('table id unknown');
    if (tableId && !(await this.ctx.storage.get('tableId'))) await this.ctx.storage.put('tableId', tableId);
    const map = await this.ctx.storage.list<RelayRecord>({ prefix: 'r:' });
    this.core ??= new RelayCore(stored, await this.relayKey(), [...map.values()]);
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
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ pub: null } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const core = await this.load();
    const frame = parseFrame(raw);
    if ('error' in frame) return send(ws, { t: 'reject', reason: frame.error });
    const att = ws.deserializeAttachment() as Attachment;

    if (frame.t === 'hello') {
      // Presence only: every message a player sends is signed, so claiming a key here grants nothing.
      ws.serializeAttachment({ pub: frame.pub } satisfies Attachment);
      send(ws, { t: 'welcome', relayPub: core.relayPub, now: core.now() });
      send(ws, { t: 'backlog', recs: core.backlog(frame.since) });
      this.presence();
      return;
    }
    if (!att.pub) return send(ws, { t: 'reject', reason: 'say hello first' });

    if (frame.t === 'tick') {
      return this.inOrder(async () => {
        const rec = await core.tick();
        if (rec) await this.commit(rec);
      });
    }
    if (frame.t === 'get') return send(ws, { t: 'got', hash: frame.hash, rec: core.get(frame.hash) });

    const second = Math.floor(Date.now() / 1000);
    const r = this.rate.get(ws);
    if (r && r.second === second && r.count >= RATE_LIMIT) return send(ws, { t: 'reject', reason: 'slow down' });
    this.rate.set(ws, r && r.second === second ? { second, count: r.count + 1 } : { second, count: 1 });

    return this.inOrder(async () => {
      const result = await core.accept(frame.env);
      if ('reject' in result) return send(ws, { t: 'reject', reason: result.reject });
      await this.commit(result.rec);
    });
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    ws.serializeAttachment({ pub: null } satisfies Attachment);
    this.presence();
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /**
   * One alarm does two jobs: archive the session if records were added since the last write, and
   * forget the table once it has been idle for 30 days (archiving it first).
   */
  override async alarm(): Promise<void> {
    const core = await this.load().catch(() => null);
    if (!core) return;
    const last = core.records.at(-1)?.ts ?? 0;
    try {
      await this.archive(core);
    } catch (e) {
      console.error('archive failed', core.tableId, e);
      await this.ctx.storage.setAlarm(Date.now() + ARCHIVE_RETRY_MS);
      return;
    }
    if (Date.now() < last + IDLE_MS) {
      await this.ctx.storage.setAlarm(last + IDLE_MS);
      return;
    }
    // Idle for 30 days: forget the table.
    for (const ws of this.ctx.getWebSockets()) ws.close(1001, 'table expired');
    await this.ctx.storage.deleteAll();
    this.core = null;
  }

  /** Write the whole session to the archive, unless it already holds every record. */
  private async archive(core: RelayCore): Promise<void> {
    const bucket = this.env.ARCHIVE;
    const count = core.records.length;
    if (!bucket || count === 0) return;
    if (((await this.ctx.storage.get<number>('archived')) ?? 0) >= count) return;
    const records = core.records.slice(0, count);
    const file: SessionFile = { format: 'fairpoker-session', v: 1, table: core.tableId, records };
    const old = await this.ctx.storage.get<string>('archiveKey');
    // The first free name: unused, or already this table's (its metadata names the table).
    let key = '';
    for (let n = 1; ; n++) {
      key = archiveKey(records, core.tableId, n);
      if (key === old) break;
      const head = await bucket.head(key);
      if (!head || head.customMetadata?.table === core.tableId) break;
    }
    await bucket.put(key, JSON.stringify(file), {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { table: core.tableId, records: String(count), last: new Date(records.at(-1)!.ts).toISOString() },
    });
    await this.ctx.storage.put({ archived: count, archiveKey: key });
  }

  /** Accepting, storing and broadcasting run one message at a time, so records go out in seq order. */
  private order: Promise<unknown> = Promise.resolve();
  private inOrder(fn: () => Promise<void>): Promise<void> {
    const run = this.order.then(fn, fn);
    this.order = run.catch(() => undefined);
    return run;
  }

  /** Store a record, then send it to everyone (the sender included). */
  private async commit(rec: RelayRecord): Promise<void> {
    await this.ctx.storage.put(`r:${String(rec.seq).padStart(9, '0')}`, rec);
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
