/**
 * Honest players for mental poker tables in tests: each keeps its own hand secrets and answers
 * whatever the table waits for, the way the browser client does. Cheaters are built from these
 * pieces in the tests.
 */
import { type HandKey, readyNode, shuffleApi } from '@fairpoker/shuffle-wasm/node';
import {
  type Bodies,
  type IngestResult,
  type MentalHand,
  b64url,
  fromB64url,
  handContext,
  holePositions,
  eligibleSeats,
  legalActions,
  RULES_VERSION,
} from '../src/index.js';
import { CONFIG, Harness, nameOf } from './harness.js';

readyNode();
export const backend = shuffleApi;

export class Mental {
  /** Hand secrets, by player name and hand number. */
  readonly secrets = new Map<string, HandKey>();

  constructor(readonly h: Harness) {}

  static async setup(players: number, table = 'mtbl', extra: Partial<Bodies['CREATE']> = {}): Promise<Mental> {
    const h = await Harness.create(table, backend);
    await h.send('p0', 'CREATE', { name: 'Mental', config: CONFIG, relayPub: h.relay.key.pub, cards: 'mental', rules: RULES_VERSION, ...extra });
    for (let i = 0; i < players; i++) await h.send(`p${i}`, 'JOIN', { name: `Player ${i}`, seat: i });
    await h.send('p0', 'START', {});
    return new Mental(h);
  }

  get ps() {
    return this.h.ps;
  }
  /** The hand in progress, or else the one that just finished. */
  get mh(): MentalHand {
    return (this.ps.mh ?? this.ps.lastMh)!;
  }
  /** Whoever holds the seat now (p0, p1, … by seat, unless a seat moved to another key). */
  name(seat: number): string {
    const pub = this.ps.pubs[seat];
    return pub ? nameOf(this.h, pub) : `p${seat}`;
  }

  key(name: string, hand: number): HandKey {
    const id = `${name}/${hand}`;
    let k = this.secrets.get(id);
    if (!k) {
      k = shuffleApi.keygen(handContext(this.h.relay.table, hand));
      this.secrets.set(id, k);
    }
    return k;
  }

  async handle(mh: MentalHand = this.mh): Promise<number> {
    return this.h.client.crypto!.sealed(mh.hand, mh.deckId);
  }

  // ---- honest moves ----

  async sendKey(seat: number): Promise<IngestResult> {
    const w = this.ps.wait!;
    const hand = 'hand' in w ? w.hand : this.ps.table.handNumber + 1;
    const k = this.key(this.name(seat), hand);
    return this.h.send(this.name(seat), 'HAND_KEY', { publicKey: b64url(k.public), proof: b64url(k.proof) }, { hand });
  }

  async pass(seat: number): Promise<{ deck: string; proof: string }> {
    const p = shuffleApi.shuffle(await this.handle());
    return { deck: b64url(p.deck), proof: b64url(p.proof) };
  }

  async tokens(seat: number, positions: number[]): Promise<Bodies['SHARE']> {
    const h = await this.handle();
    const k = this.key(this.name(seat), this.mh.hand);
    const player = this.mh.keys.findIndex((x) => x.seat === seat);
    return {
      tokens: positions.map((position) => {
        const t = shuffleApi.revealToken(h, position, k.secret, player);
        return { position, token: b64url(t.token), proof: b64url(t.proof) };
      }),
    };
  }

  /** A seat's own hole cards, opened privately from everyone else's shares plus its own token. */
  async myCards(seat: number): Promise<number[]> {
    const h = await this.handle();
    const k = this.key(this.name(seat), this.mh.hand);
    const player = this.mh.keys.findIndex((x) => x.seat === seat);
    return holePositions(this.mh.order, seat).map((position) => {
      const t = shuffleApi.revealToken(h, position, k.secret, player);
      return shuffleApi.unmaskWith(h, position, player, t.token, t.proof);
    });
  }

  /**
   * Answer whatever the table waits for, honestly. `act` picks betting actions (default: check or
   * call). Returns false when nothing is waited for.
   */
  async step(act: (seat: number) => Bodies['ACT']['action'] = (s) => (legalActions(this.ps.table, s)!.canCheck ? { kind: 'check' } : { kind: 'call' })): Promise<boolean> {
    const w = this.ps.wait;
    if (!w) return false;
    switch (w.kind) {
      case 'start':
        this.h.relay.now = Math.max(this.h.relay.now, w.readyAt);
        await this.sendKey(eligibleSeats(this.ps.table)[0]!);
        return true;
      case 'keys':
        await this.sendKey(w.seats[0]!);
        return true;
      case 'pass':
        await this.h.send(this.name(w.seat), 'SHUFFLE', await this.pass(w.seat));
        return true;
      case 'shares': {
        const [seat, positions] = Object.entries(w.owed)[0]!;
        await this.h.send(this.name(Number(seat)), 'SHARE', await this.tokens(Number(seat), positions));
        return true;
      }
      case 'show':
        await this.h.send(this.name(w.seat), 'SHARE', await this.tokens(w.seat, w.positions));
        return true;
      case 'turn':
        await this.h.send(this.name(w.seat), 'ACT', { action: act(w.seat) });
        return true;
      default:
        throw new Error(`unexpected wait ${(w as { kind: string }).kind}`);
    }
  }

  /** Rules 6, between hands: one seat's hand key for the next hand's deck. */
  async nextKey(seat: number): Promise<IngestResult> {
    const nx = this.ps.next!;
    const k = this.key(this.name(seat), nx.mh.hand);
    return this.h.send(this.name(seat), 'HAND_KEY', { publicKey: b64url(k.public), proof: b64url(k.proof) }, { hand: nx.mh.hand, base: nx.anchorHash });
  }

  /** Rules 6, between hands: the next pass for the next hand's deck, from whoever's turn it is. */
  async nextPass(): Promise<IngestResult> {
    const nx = this.ps.next!;
    const seat = nx.mh.order[nx.mh.passes]!;
    const p = shuffleApi.shuffle(await this.handle(nx.mh));
    return this.h.send(this.name(seat), 'SHUFFLE', { deck: b64url(p.deck), proof: b64url(p.proof) }, { hand: nx.mh.hand, base: nx.passBase });
  }

  /** Rules 6, between hands: build the next hand's deck honestly (every key, then `passes` passes; all by default). */
  async buildNext(passes = Infinity): Promise<void> {
    const nx = this.ps.next!;
    for (const seat of nx.mh.order) if (!nx.mh.keys.some((k) => k.seat === seat)) await this.nextKey(seat);
    for (let i = 0; i < passes && this.ps.next!.mh.passes < nx.mh.order.length; i++) await this.nextPass();
  }

  /** Play honestly until the current (or next) hand is over. */
  async playHand(act?: (seat: number) => Bodies['ACT']['action']): Promise<void> {
    // The hand in progress, or the next one.
    const t = this.ps.table;
    const target = t.hand && t.hand.phase !== 'COMPLETE' ? t.hand.number : t.handNumber + 1;
    for (let i = 0; i < 200; i++) {
      const hand = this.ps.table.hand;
      if (hand && hand.number >= target && hand.phase === 'COMPLETE') return;
      if (!(await this.step(act))) return;
    }
    throw new Error('hand did not finish');
  }

  /** Answer until the wait is of `kind` (or nothing is waited for). */
  async until(kind: string, act?: (seat: number) => Bodies['ACT']['action']): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const w = this.ps.wait;
      if (!w || w.kind === kind) return;
      await this.step(act);
    }
    throw new Error(`never waited for ${kind}`);
  }
}

export { CONFIG, fromB64url };
