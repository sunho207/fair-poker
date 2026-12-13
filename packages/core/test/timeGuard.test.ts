import { describe, expect, it } from 'vitest';
import { TIME_TOLERANCE_MS, TimeGuard } from '../src/index.js';

/**
 * This device and a relay whose clock reads `offset` ms ahead of it. A constant offset is harmless
 * (every deadline is relative to a record the same relay stamped), so the guard must allow it.
 */
function scene(offset = 1_234_000) {
  const g = new TimeGuard();
  let local = 10_000;
  let n = 0;
  const s = {
    g,
    offset,
    get local() {
      return local;
    },
    /** Let `ms` pass on this device. */
    wait(ms: number) {
      local += ms;
    },
    /** Connect: hello goes up in `up` ms, the relay answers with its time. */
    connect(up = 40, down = 40) {
      g.reset();
      const asked = local;
      local += up;
      const now = local + offset;
      local += down;
      g.relayTime(now, asked);
    },
    /** Someone else's record (or a tick), stamped `skew` ms off true relay time, arriving after `delay`. */
    record(opts: { skew?: number; delay?: number } = {}) {
      const ts = local + offset + (opts.skew ?? 0);
      local += opts.delay ?? 0;
      return g.record(ts, local);
    },
    /**
     * This browser sends a message (answering a wait closing at `deadline`, if given); it reaches
     * the relay after `up`, is held there for `hold`, stamped (`skew` off true time) and back after `down`.
     */
    roundTrip(opts: { up?: number; hold?: number; down?: number; skew?: number; deadline?: number } = {}) {
      const id = `m${n++}`;
      g.sent(id, local, opts.deadline ?? null);
      local += (opts.up ?? 40) + (opts.hold ?? 0);
      const ts = local + offset + (opts.skew ?? 0);
      local += opts.down ?? 40;
      return g.record(ts, local, id);
    },
  };
  s.connect();
  return s;
}

describe('holding the relay to real time', () => {
  it('honest play never trips it, however records are delayed on the way', () => {
    const s = scene();
    for (let i = 0; i < 500; i++) {
      s.wait(200 + ((i * 7919) % 3000));
      // Records may arrive very late (a stalled connection, a frozen tab): that only makes them look behind.
      expect(s.record({ delay: (i * 104729) % 60_000 })).toBeNull();
      if (i % 5 === 0) expect(s.roundTrip({ up: (i * 31) % 3000, down: (i * 17) % 3000 })).toBeNull();
    }
  });

  it('a burst of old records after a frozen tab, then honest play: no false alarm', () => {
    const s = scene();
    s.wait(1000);
    expect(s.roundTrip()).toBeNull();
    // Frozen for a minute; records stamped meanwhile arrive all at once.
    const stamped = s.local + s.offset;
    s.wait(60_000);
    for (let i = 0; i < 20; i++) expect(s.g.record(stamped + i * 2000, s.local)).toBeNull();
    for (let i = 0; i < 20; i++) {
      s.wait(1000);
      expect(s.record({ delay: 30 })).toBeNull();
      expect(s.roundTrip()).toBeNull();
    }
  });

  it('a constant offset (even an hour) is allowed', () => {
    const s = scene(-3_600_000);
    for (let i = 0; i < 50; i++) {
      s.wait(1000);
      expect(s.record({ delay: 100 })).toBeNull();
      expect(s.roundTrip()).toBeNull();
    }
  });

  it('a tick stamped 30 s ahead, to time a player out early, halts the table', () => {
    const s = scene();
    s.wait(2000);
    expect(s.record({ delay: 80 })).toBeNull(); // the turn opens
    s.wait(5000);
    expect(s.record({ skew: 30_000, delay: 80 })?.reason).toMatch(/relay clock ran ahead/);
  });

  it('a relay that creeps ahead a little at a time is caught once it gains more than the tolerance', () => {
    const s = scene();
    let skew = 0;
    let caught = -1;
    for (let i = 0; i < 40 && caught < 0; i++) {
      s.wait(1000);
      skew += 1500; // 1.5 s further ahead each record, its stamps on our own messages included
      if (s.record({ skew, delay: 50 }) || s.roundTrip({ skew })) caught = skew;
    }
    expect(caught).toBeGreaterThan(0);
    expect(caught).toBeLessThanOrEqual(TIME_TOLERANCE_MS + 1500);
  });

  it('a relay that lies about its time when we connect gains nothing', () => {
    const s = scene();
    // The welcome says 40 s later than it is: the bound is only ever lowered, so the honest round
    // trips that follow set it, and a 30 s jump is still caught.
    s.g.reset();
    s.g.relayTime(s.local + s.offset + 40_000, s.local);
    s.wait(1000);
    expect(s.roundTrip()).toBeNull();
    s.wait(1000);
    expect(s.record({ skew: 30_000, delay: 50 })?.reason).toMatch(/relay clock ran ahead/);
  });

  it('a move sent with time to spare, then closed out by a tick before it is stamped, halts', () => {
    const s = scene();
    s.wait(1000);
    expect(s.record({ delay: 50 })).toBeNull(); // the turn opens…
    const deadline = s.local + s.offset + 30_000; // …with 30 s to act
    s.wait(10_000);
    s.g.sent('my-move', s.local, deadline); // answered with 20 s to spare; the relay sits on it
    s.wait(21_000);
    expect(s.record({ delay: 50 })?.reason).toMatch(/relay held back a message/);
  });

  it('a move sent with time to spare but stamped past the deadline halts', () => {
    const s = scene();
    s.wait(1000);
    s.record({ delay: 50 });
    const deadline = s.local + s.offset + 30_000;
    s.wait(10_000);
    expect(s.roundTrip({ deadline, hold: 21_000 })?.reason).toMatch(/relay held back a message/);
  });

  it('a move sent at the last moment that lands after the deadline is an honest timeout, not a halt', () => {
    const s = scene();
    s.wait(1000);
    s.record({ delay: 50 });
    const deadline = s.local + s.offset + 30_000;
    s.wait(28_000); // 2 s left: within the tolerance
    expect(s.roundTrip({ deadline, up: 2500 })).toBeNull();
  });

  it('a move stamped in time is done with: later records past its deadline are fine', () => {
    const s = scene();
    s.wait(1000);
    s.record({ delay: 50 });
    const deadline = s.local + s.offset + 30_000;
    s.wait(5000);
    expect(s.roundTrip({ deadline })).toBeNull();
    s.wait(40_000);
    expect(s.record({ delay: 50 })).toBeNull();
  });

  it('a message the relay refused is not waited for', () => {
    const s = scene();
    s.wait(1000);
    s.record({ delay: 50 });
    const deadline = s.local + s.offset + 30_000;
    s.g.sent('refused', s.local, deadline);
    s.g.forgetSent();
    s.wait(40_000);
    expect(s.record({ delay: 50 })).toBeNull();
  });
});
