import { describe, expect, it } from 'vitest';
import { type LedgerEntry, ledgerNet, settle, verifySession } from '../src/index.js';
import { shuffleApi } from '@fairpoker/shuffle-wasm/node';
import { type Harness, setup } from './harness.js';
import { Mental } from './mental.js';

const outcome = (r: Awaited<ReturnType<Harness['send']>>) => (r.kind === 'applied' ? r.outcome : r.kind);
const nets = (h: Harness) => Object.values(h.ps.ledger).map(ledgerNet);

describe('ending the game and settling up', () => {
  it('only the host can end it; a hand in progress is played out, then no more are dealt', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    await m.until('turn');
    expect(outcome(await h.send('p1', 'END', {}))).toBe('IGNORE');
    expect(outcome(await h.send('p0', 'END', {}))).toBe('APPLY');
    expect(h.ps.ending).toBe(true);
    // The hand goes on…
    expect(h.ps.table.hand!.phase).toBe('BET');
    await m.playHand(() => ({ kind: 'fold' }));
    expect(h.ps.table.hand!.phase).toBe('COMPLETE');
    // …and no next hand: nothing to wait for, even long after.
    expect(h.ps.wait).toBeNull();
    h.relay.now += 120_000;
    await h.tick();
    expect(h.ps.table.handNumber).toBe(1);
    expect(h.ps.wait).toBeNull();
  });

  it('the ledger counts buy-ins and rebuys, and nets sum to zero', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    const start = h.ps.table.config.startingStack;
    for (const e of Object.values(h.ps.ledger)) expect(e).toMatchObject({ bought: start, cashed: 0, stack: start });
    for (let i = 0; i < 3; i++) await m.playHand();
    expect(nets(h).reduce((a, b) => a + b, 0)).toBe(0);
    // Somebody lost chips: they top up between hands.
    const loser = Object.entries(h.ps.ledger).find(([, e]) => e.stack < start);
    if (loser) {
      const [pub, before] = loser;
      const seat = h.ps.pubs.indexOf(pub);
      const short = start - before.stack;
      await h.send(`p${seat}`, 'REBUY', {});
      expect(h.ps.ledger[pub]!.bought).toBe(start + short);
      expect(h.ps.ledger[pub]!.stack).toBe(start);
    }
    expect(nets(h).reduce((a, b) => a + b, 0)).toBe(0);
  }, 60_000);

  it('an exported session recomputes the same results and the same payments', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    for (let i = 0; i < 3; i++) await m.playHand();
    await h.send('p0', 'END', {});
    const report = await verifySession(h.client.export(), shuffleApi);
    expect(report.ok).toBe(true);
    const byName = Object.values(h.ps.ledger);
    expect(report.results).toHaveLength(byName.length);
    for (const e of byName) {
      expect(report.results).toContainEqual({ name: e.name, bought: e.bought, ended: e.cashed + e.stack, net: ledgerNet(e) });
    }
    const name = (pub: string) => h.ps.ledger[pub]!.name;
    expect(report.settlement).toEqual(settle(h.ps.ledger).map((t) => ({ from: name(t.from), to: name(t.to), amount: t.amount })));
  }, 120_000);

  it('settles with the fewest payments, largest first', () => {
    const e = (net: number): LedgerEntry => ({ name: '', bought: 1000, cashed: 0, stack: 1000 + net });
    const t = settle({ a: e(-500), b: e(-200), c: e(450), d: e(250) });
    expect(t).toEqual([
      { from: 'a', to: 'c', amount: 450 },
      { from: 'a', to: 'd', amount: 50 },
      { from: 'b', to: 'd', amount: 200 },
    ]);
    // Paying them leaves everyone square.
    const paid: Record<string, number> = { a: -500, b: -200, c: 450, d: 250 };
    for (const x of t) {
      paid[x.from]! += x.amount;
      paid[x.to]! -= x.amount;
    }
    expect(Object.values(paid).every((v) => v === 0)).toBe(true);
    expect(settle({ a: e(0), b: e(0) })).toEqual([]);
  });
});
