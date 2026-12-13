import { DurableObject } from 'cloudflare:workers';
import { type RelayRecord, type Signer, b64url, fromB64url, signerFromKeyPair } from '@fairpoker/core';
import { RATE_LIMIT, RelayCore, type RelayFrame, TABLE_ID, parseFrame } from './core';

/**
 * Fair Poker relay: a Cloudflare Worker with one Durable Object per table.
 *
 *   GET /tables/:id/ws   WebSocket into the table (the id is the only access control in v1)
 *   GET /stt-token       A single-use ElevenLabs transcription token for voice commands (the API key
 *                        stays here as a secret), for allowed origins only, rate-limited per visitor
 *
 * Table ids are random 128-bit values chosen by the creating client. Each table's Durable Object
 * has its own Ed25519 key, made on first use and kept in its storage, to countersign records.
 */

export interface Env {
  TABLES: DurableObjectNamespace<TableRoom>;
  /** Comma-separated origins allowed to connect; unset allows any (local development). */
  ALLOWED_ORIGINS?: string;
  /** ElevenLabs API key (a secret: `wrangler secret put ELEVENLABS_API_KEY`); unset turns tokens off. */
  ELEVENLABS_API_KEY?: string;
  /** Tokens per visitor per minute (Workers rate limiting). */
  STT_LIMIT?: { limit(o: { key: string }): Promise<{ success: boolean }> };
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

  override async alarm(): Promise<void> {
    // Idle for 30 days: forget the table.
    for (const ws of this.ctx.getWebSockets()) ws.close(1001, 'table expired');
    await this.ctx.storage.deleteAll();
    this.core = null;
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
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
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
