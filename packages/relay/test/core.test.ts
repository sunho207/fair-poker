import { describe, expect, it } from 'vitest';
import {
  type Bodies,
  type MsgType,
  type Signer,
  Chain,
  DEFAULT_CONFIG,
  PROTOCOL_VERSION,
  newSigner,
  recordHash,
  signEnvelope,
} from '@fairpoker/core';
import { MemoryStore, RelayCore, TICK_INTERVAL_MS, mayCreateTable, parseFrame, withinArchiveLimit } from '../src/core';

async function relay(clock: () => number = Date.now) {
  return new RelayCore('t', await newSigner(), new MemoryStore(), [], null, clock);
}

function env<T extends MsgType>(signer: Signer, type: T, body: Bodies[T], base: string, table = 't') {
  return signEnvelope(signer, { v: PROTOCOL_VERSION, table, hand: 0, base, type, body });
}

async function create(core: RelayCore, host: Signer) {
  const r = await core.accept(await env(host, 'CREATE', { name: 'x', config: DEFAULT_CONFIG, relayPub: core.relayPub, cards: 'mental' }, ''));
  if (!('rec' in r)) throw new Error(r.reject);
  return r.rec;
}

describe('relay core', () => {
  it('sequences, links and countersigns envelopes, with time that never goes back', async () => {
    let clock = 1000;
    const core = await relay(() => clock);
    const alice = await newSigner();
    const first = await create(core, alice);
    expect(first).toMatchObject({ seq: 0, prev: '', ts: 1000, kind: 'env' });
    clock = 500; // the wall clock jumps back
    const r = await core.accept(await env(alice, 'JOIN', { name: 'A', seat: 0 }, recordHash(first)));
    expect(r).toMatchObject({ rec: { seq: 1, ts: 1000, prev: recordHash(first) } });
    // A client accepts the relay's records.
    const chain = new Chain('t');
    for (const rec of (core.store as MemoryStore).records) expect(await chain.append(rec)).toMatchObject({ ok: true });
    expect(await core.get(recordHash(first))).toEqual(first);
    expect(await core.get('nope')).toBeNull();
  });

  it('checks structure and signatures, never game rules', async () => {
    const core = await relay();
    const a = await newSigner();
    expect(await core.accept(await env(a, 'JOIN', { name: 'A', seat: 0 }, ''))).toEqual({ reject: 'no such table' });
    expect(await core.accept(await env(a, 'CREATE', { name: 'x', config: DEFAULT_CONFIG, relayPub: 'someone-else', cards: 'mental' }, ''))).toEqual({
      reject: 'CREATE names another relay key',
    });
    const first = await create(core, a);
    const base = recordHash(first);
    expect(await core.accept(await env(a, 'CREATE', { name: 'x', config: DEFAULT_CONFIG, relayPub: core.relayPub, cards: 'mental' }, ''))).toEqual({ reject: 'table exists' });
    expect(await core.accept(await env(a, 'JOIN', { name: 'A', seat: 0 }, base, 'x'))).toEqual({ reject: 'wrong table' });
    expect(await core.accept(await env(a, 'JOIN', { name: 'A', seat: 0 }, 'unknown'))).toEqual({ reject: 'base names no record of this table' });
    const tampered = { ...(await env(a, 'JOIN', { name: 'A', seat: 0 }, base)), body: { name: 'B', seat: 0 } };
    expect(await core.accept(tampered)).toEqual({ reject: 'bad signature' });
    // Game rules are the clients' business: an absurd raise still becomes a record.
    expect('rec' in (await core.accept(await env(a, 'ACT', { action: { kind: 'raise', to: 1e9 } }, base)))).toBe(true);
  });

  it('gives concurrent envelopes distinct seqs', async () => {
    const core = await relay();
    const a = await newSigner();
    const first = await create(core, a);
    const results = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => core.accept(await env(a, 'JOIN', { name: `P${i}`, seat: i }, recordHash(first)))),
    );
    const seqs = results.map((r) => ('rec' in r ? r.rec.seq : -1)).sort((x, y) => x - y);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const chain = new Chain('t');
    for (const rec of (core.store as MemoryStore).records) expect('ok' in (await chain.append(rec))).toBe(true);
  });

  it('rate-limits ticks', async () => {
    let clock = 0;
    const core = await relay(() => clock);
    expect(await core.tick()).toBeNull(); // no table yet
    await create(core, await newSigner());
    expect(await core.tick()).not.toBeNull();
    clock += TICK_INTERVAL_MS - 1;
    expect(await core.tick()).toBeNull();
    clock += 1;
    expect(await core.tick()).toMatchObject({ kind: 'tick', seq: 2 });
  });

  it('parses frames defensively', () => {
    expect(parseFrame('nope')).toEqual({ error: 'not JSON' });
    expect(parseFrame(JSON.stringify({ t: 'hello', pub: 'short' }))).toEqual({ error: 'bad key' });
    expect(parseFrame('x'.repeat(70_000))).toEqual({ error: 'frame too large' });
    expect(parseFrame(JSON.stringify({ t: 'get', hash: 'abc' }))).toEqual({ t: 'get', hash: 'abc' });
  });
});

describe('archiveName', () => {
  it('starts with the table name', async () => {
    const { archiveName } = await import('../src/core');
    const core = await relay();
    const host = await newSigner();
    await core.accept(await env(host, 'CREATE', { name: 'Friday Night Poker!', config: DEFAULT_CONFIG, relayPub: core.relayPub, cards: 'mental' }, ''));
    expect(archiveName((core.store as MemoryStore).records[0], 't')).toBe('friday-night-poker');
  });


  it('falls back to the default table name', async () => {
    const { archiveName } = await import('../src/core');
    const core = await relay();
    await core.accept(await env(await newSigner(), 'CREATE', { name: '', config: DEFAULT_CONFIG, relayPub: core.relayPub, cards: 'mental' }, ''));
    expect(archiveName((core.store as MemoryStore).records[0], 't')).toBe('poker-night');
  });
});

describe('records kept in storage', () => {
  async function table(n: number) {
    const core = await relay();
    const host = await newSigner();
    let base = recordHash(await create(core, host));
    for (let i = 0; i < n; i++) {
      const r = await core.accept(await env(host, 'START', {}, base));
      if (!('rec' in r)) throw new Error(r.reject);
      base = recordHash(r.rec);
    }
    return core;
  }

  it('catches up in pages of about the size asked, in order, with nothing missed', async () => {
    const core = await table(30);
    const all = (core.store as MemoryStore).records;
    const size = JSON.stringify(all[5]).length * 4;
    const pages = [];
    for await (const p of core.pages(3, size)) pages.push(p);
    expect(pages.length).toBeGreaterThan(3);
    expect(pages.slice(0, -1).every((p) => p.more)).toBe(true);
    expect(pages.at(-1)!.more).toBe(false);
    expect(pages.flatMap((p) => p.recs)).toEqual(all.slice(3));
    // One page when not paging; one empty page when there is nothing new.
    const whole = [];
    for await (const p of core.pages(0, Infinity)) whole.push(p);
    expect(whole).toEqual([{ recs: all, more: false }]);
    const none = [];
    for await (const p of core.pages(all.length, size)) none.push(p);
    expect(none).toEqual([{ recs: [], more: false }]);
  });

  it('a relay woken from its stored hashes carries on the same chain', async () => {
    const core = await table(5);
    const store = core.store as MemoryStore;
    const hashes = store.records.map(recordHash);
    const woken = new RelayCore('t', core.key, store, hashes, store.records.at(-1)!);
    expect(woken.count).toBe(store.records.length);
    const host = await newSigner();
    // Building on an old record is still accepted (it's in the hashes); the new one links on.
    const r = await woken.accept(await env(host, 'START', {}, hashes[2]!));
    expect('rec' in r && r.rec.seq).toBe(hashes.length);
    expect('rec' in r && r.rec.prev).toBe(hashes.at(-1));
    expect(await woken.get(hashes[1]!)).toEqual(store.records[1]);
  });
});

describe('relay limits', () => {
  const limiter = (allow: number) => {
    const seen = new Map<string, number>();
    return {
      async limit({ key }: { key: string }) {
        seen.set(key, (seen.get(key) ?? 0) + 1);
        return { success: seen.get(key)! <= allow };
      },
    };
  };

  it('lets each visitor create a few tables, then refuses', async () => {
    const l = limiter(2);
    expect(await mayCreateTable(l, '203.0.113.7')).toBe(true);
    expect(await mayCreateTable(l, '203.0.113.7')).toBe(true);
    expect(await mayCreateTable(l, '203.0.113.7')).toBe(false);
    expect(await mayCreateTable(l, '198.51.100.1')).toBe(true);
  });

  it('never limits this machine, an unknown visitor, or a relay without the binding', async () => {
    const l = limiter(0);
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', null]) expect(await mayCreateTable(l, ip)).toBe(true);
    expect(await mayCreateTable(undefined, '203.0.113.7')).toBe(true);
    expect(await mayCreateTable(l, '203.0.113.7')).toBe(false);
  });

  it('archives records while they fit the limit, then stops for good', async () => {
    const core = await relay();
    const host = await newSigner();
    await create(core, host);
    for (let i = 0; i < 5; i++) await core.tick().catch(() => null);
    const recs = await core.store.read(0, core.count);
    const sizes = recs.map((r) => JSON.stringify(r).length);
    const all = withinArchiveLimit(recs, 0, Infinity);
    expect(all).toEqual({ records: recs, bytes: sizes.reduce((a, b) => a + b, 0), full: false });
    const first = withinArchiveLimit(recs, 100, 100 + sizes[0]! + 1);
    expect(first.records).toEqual(recs.slice(0, 1));
    expect(first.bytes).toBe(100 + sizes[0]!);
    expect(first.full).toBe(recs.length > 1);
    expect(withinArchiveLimit(recs, 0, sizes[0]! - 1)).toEqual({ records: [], bytes: 0, full: true });
  });
});
