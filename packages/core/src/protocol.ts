import { type Card, fullDeck } from './cards.js';
import type { RelayRecord, SignedEnvelope } from './chain.js';
import { apply, createTable, eligibleSeats, handInProgress, legalActions, nextDealOrder, validateConfig } from './engine.js';
import { type CryptoRequest, type CryptoVerdict, NeedCrypto } from './cardcrypto.js';
import { canonicalize, hashOf } from './sig.js';
import type { Action, EngineEvent, HandResult, TableConfig, TableState } from './types.js';

/**
 * The table protocol: every client replays the same relay records through `applyRecord`, so every
 * client reaches the same state without trusting anyone else's view of the game.
 *
 * Records reach this module only after `Chain` has checked them (relay signature, links, time, seat
 * signatures), so here every envelope is known to come from its `pub`. This module decides what each
 * record means for the game (spec: Record classification):
 *
 * 1. Equivocation: a second, different envelope from the same seat for the same decision → FAULT.
 * 2. `base`: an action or shuffle must name the record that opened the decision it answers → else IGNORE.
 * 3. Authorization: out of turn, not seated, illegal amount… → IGNORE.
 * 4. Otherwise APPLY.
 *
 * Cards: mental poker (spec M5), always. Nobody ever holds the deck: each player sends a hand key,
 * shuffles in turn with a proof, and every card is opened by players' reveal tokens (shares); proofs
 * are checked through `CryptoRequest`s (see cardcrypto.ts). There is no other way to deal: a table
 * must be created as a mental poker table, and a deck sent in the clear is never accepted.
 *
 * Deterministic: no clock, no randomness. Time enters only through records' `ts`.
 */

export const PROTOCOL_VERSION = 2;

/**
 * The game's rules: what each record means for the chips. Bump it whenever that changes. A table is
 * played under the rules it was created with (CREATE says which), and a browser with other rules
 * won't play at it: two browsers applying different rules to the same moves could disagree on the
 * money. Tables made before this existed are rules 0.
 */
export const RULES_VERSION = 7;

/** Rules 6: the next hand's deck is built between hands, while the last result is shown. */
const EARLY_DECK_RULES = 6;
/**
 * Rules 7: a table may start as a practice game (CREATE says so), and the host's PRACTICE off starts
 * the real game, once: everyone seated goes back to the starting stack, the ledger starts again from
 * them, and the results count from the next hand. Practice can't be turned back on.
 */
const REAL_GAME_RULES = 7;

/** Time between one hand ending and the next shuffle (relay time). */
export const DEFAULT_NEXT_HAND_MS = 5000;
/**
 * Rules 6: time between one hand ending and the earliest the next can be dealt. The deck is built
 * meanwhile, and browsers deal once their screens have shown the result and the shuffle.
 */
export const EARLY_DECK_NEXT_HAND_MS = 3000;
/** Time between the host starting the game and the first shuffle. */
export const FIRST_HAND_MS = 1200;

export interface Bodies {
  /** First record of a table: its settings, the relay's key, and optionally a hand record to resume from. */
  CREATE: {
    name: string;
    config: TableConfig;
    relayPub: string;
    nextHandMs?: number;
    resume?: Resume;
    readyCheck?: boolean;
    /** Mental poker (M5), the only way cards are dealt. A CREATE without it is ignored. */
    cards: 'mental';
    /** The rules this table is played under (RULES_VERSION of the browser that made it). */
    rules?: number;
    /** Rules 7: a practice game until the host starts the real one (PRACTICE off). */
    practice?: boolean;
  };
  /** Take a seat. */
  /** `computer`: a computer player, run by someone's browser with its own keys (shown as one; its table is archived under bots/). */
  JOIN: { name: string; seat: number; computer?: boolean };
  /** Host only: start dealing. */
  START: Record<string, never>;
  /**
   * Clear tables: the shuffler's deck for the next hand. Mental tables: this seat's shuffle pass,
   * the re-masked deck and its Bayer–Groth proof (base64url, arkworks compressed).
   */
  SHUFFLE: { deck: Card[] } | { deck: string; proof: string };
  /** Mental: this seat's hand key and ownership proof (base64url), bound to the hand's context. */
  HAND_KEY: { publicKey: string; proof: string };
  /** Mental: reveal tokens (decryption shares) with DLEQ proofs for exactly the positions owed now. */
  SHARE: { tokens: { position: number; token: string; proof: string }[] };
  /** Mental, showdown: decline to show (the same decision as a showdown SHARE). */
  MUCK: Record<string, never>;
  /**
   * Mental, a seat that has folded: its tokens (with proofs) for every board card still to come,
   * all at once, so it owes nothing more this hand and can go. Safe: a card still opens only once
   * every player's token for it is in.
   */
  FOLD_SHARES: { tokens: { position: number; token: string; proof: string }[] };
  /**
   * Mental, the hand just won without a showdown (everyone else folded): the winner chooses to show
   * their cards, with their own tokens (and proofs) for them. Changes no chips; only before the next
   * hand's keys.
   */
  SHOW_CARDS: { tokens: { position: number; token: string; proof: string }[] };
  ACT: { action: Action };
  SIT_OUT: Record<string, never>;
  BACK: Record<string, never>;
  REBUY: Record<string, never>;
  LEAVE: Record<string, never>;
  /** A receipt: this seat agrees on the hand record with this hash. */
  SIGN_HAND: { hand: number; hash: string };
  /** Ready check tables: this seat is ready for hand `hand` (the next one). */
  READY: { hand: number };
  /** Ready check tables: not ready after all for hand `hand` (the next one; before it's dealt). */
  UNREADY: { hand: number };
  /** Ready check tables, host only: deal now, sitting out whoever isn't ready (at least two are). */
  DEAL_NOW: Record<string, never>;
  /** Host only: the blinds from the next hand on (the current ones cancel a change not yet dealt). */
  SET_BLINDS: { smallBlind: number; bigBlind: number };
  /**
   * Rules 6: deal the next hand now (at or after its start time), from the deck built for it between
   * hands. Any seat that would be dealt in may send it; the first one deals.
   */
  DEAL: Record<string, never>;
  /**
   * Host only: a practice game (or not). The relay doesn't keep a practice game in its archive.
   * Before rules 7 a switch that changes nothing about the play. Rules 7: only `on: false`, once,
   * at a practice table: the real game starts (after the hand in progress, if any; see goLive).
   */
  PRACTICE: { on: boolean };
  /** Host only: end the game. A hand in progress is played out; no more are dealt. */
  END: Record<string, never>;
  /** Not seated: this is the player at `seat`, on a new device. The host must allow it. */
  MOVE_SEAT: { seat: number };
  /** Host only: allow or refuse a MOVE_SEAT from `pub`. */
  ANSWER_MOVE: { pub: string; allow: boolean };
}

/** What one player brought to the table and took away, for settling up. By key. */
export interface LedgerEntry {
  name: string;
  /** Chips bought: each seat taken (the starting stack, or a resumed stack) and each rebuy's top-up. */
  bought: number;
  /** Chips taken away by leaving the table. */
  cashed: number;
  /** Chips in front of them now (0 once they've left). */
  stack: number;
}

/** A player's result: what they have (cashed out and in front of them) less what they bought. */
export function ledgerNet(e: LedgerEntry): number {
  return e.cashed + e.stack - e.bought;
}

/**
 * The ledger as it stands if the game stopped now: the bets of a hand still in progress go back to
 * the players who made them, as when a hand is void. Results and payments come from this, so they
 * always add up, even mid-hand.
 */
export function ledgerNow(ps: ProtocolState): Record<string, LedgerEntry> {
  const out = structuredClone(ps.ledger);
  const hand = ps.table.hand;
  if (hand && handInProgress(ps.table)) {
    hand.players.forEach((p, seat) => {
      const pub = ps.pubs[seat];
      if (p && pub && out[pub]) out[pub].stack += p.committed;
    });
  }
  return out;
}

/**
 * Who pays whom to settle up: the fewest payments, largest first, from those down to those up.
 * Amounts are chips; nets must sum to zero (they do: chips only move between players).
 */
export function settle(ledger: Record<string, LedgerEntry>): { from: string; to: string; amount: number }[] {
  const down = Object.entries(ledger).map(([pub, e]) => ({ pub, left: -ledgerNet(e) })).filter((x) => x.left > 0).sort((a, b) => b.left - a.left || (a.pub < b.pub ? -1 : 1));
  const up = Object.entries(ledger).map(([pub, e]) => ({ pub, left: ledgerNet(e) })).filter((x) => x.left > 0).sort((a, b) => b.left - a.left || (a.pub < b.pub ? -1 : 1));
  const out: { from: string; to: string; amount: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < down.length && j < up.length) {
    const amount = Math.min(down[i]!.left, up[j]!.left);
    out.push({ from: down[i]!.pub, to: up[j]!.pub, amount });
    down[i]!.left -= amount;
    up[j]!.left -= amount;
    if (down[i]!.left === 0) i++;
    if (up[j]!.left === 0) j++;
  }
  return out;
}

export type MsgType = keyof Bodies;

/** What a seat signs. */
export interface Envelope<T extends MsgType = MsgType> {
  v: typeof PROTOCOL_VERSION;
  table: string;
  /** Hand number this envelope is about (the next hand for SHUFFLE). */
  hand: number;
  /** Hash of the record this builds on: the one that opened the decision, for ACT and SHUFFLE. */
  base: string;
  /** Sender's Ed25519 public key (base64url): their identity at the table. */
  pub: string;
  type: T;
  body: Bodies[T];
}

/**
 * What every client computes when a hand ends. Its hash is the hand's receipt: each seat signs it
 * (SIGN_HAND), and the next hand record links to it, so a session's hands form one chain.
 */
export interface HandRecord {
  v: 1;
  table: string;
  hand: number;
  /** Hash of the previous hand record ('' for a new table's first hand). */
  prev: string;
  /** Hash of the record that ended the hand. */
  last: string;
  outcome: HandResult['outcome'];
  reason: string | null;
  /** Seats at fault (FORFEIT/VOID). */
  faults: number[];
  pots: { amount: number; winners: { seat: number; amount: number }[] }[];
  /** Every seated player's stack after the hand, with the key they play under. */
  stacks: { seat: number; pub: string; name: string; stack: number }[];
}

/** Starting a table from another session's last hand record (spec: Settlement and resuming). */
export interface Resume {
  record: HandRecord;
  /** SIGN_HAND envelopes for it: who agreed to this record. */
  receipts: SignedEnvelope[];
}

/** What the table is waiting for, and until when. */
export type Wait =
  | {
      kind: 'turn';
      seat: number;
      /** Seq, hash and ts of the record that opened this decision. */
      anchor: number;
      anchorHash: string;
      since: number;
      deadline: number;
      key: string;
    }
  /** Mental: the next hand starts with the first hand key sent at or after `readyAt`. */
  | { kind: 'start'; hand: number; anchor: number; anchorHash: string; since: number; readyAt: number; deadline: number; key: string }
  /** Mental: seats still to send a hand key; one seat's shuffle pass; seats owing shares; a seat to show or muck. */
  | { kind: 'keys'; hand: number; seats: number[]; anchor: number; anchorHash: string; since: number; deadline: number; key: string }
  | { kind: 'pass'; hand: number; seat: number; anchor: number; anchorHash: string; since: number; deadline: number; key: string }
  | {
      kind: 'shares';
      hand: number;
      /** Seat → the positions it owes now; only seats that haven't sent them. */
      owed: Record<number, number[]>;
      anchor: number;
      anchorHash: string;
      since: number;
      deadline: number;
      key: string;
    }
  | { kind: 'show'; hand: number; seat: number; positions: number[]; anchor: number; anchorHash: string; since: number; deadline: number; key: string };

/** A mental hand's public crypto state. */
export interface MentalHand {
  hand: number;
  /** Accepted hand keys in order: a seat's index here is its ziffle player index. */
  keys: { seat: number; publicKey: string }[];
  /** Shuffle passes accepted; seat `order[passes]` shuffles next. */
  passes: number;
  /** Seats dealt in, from left of the button: the shuffle order, and the deal order. */
  order: number[];
  /** Seats that have sent the shares owed in the current phase (keyed by phase). */
  shared: Record<string, number[]>;
  /** Rules 6: a deck built between hands is named by the seq of the record that started it. */
  deckId?: number;
}

/**
 * Rules 6: the next hand's deck, built between hands while the last result is shown. Its players
 * send their hand keys, then shuffle in order, with no deadline (nothing is owed yet). The hand is
 * dealt from it if the same players are dealt in; if anyone sits out, leaves, joins or comes back
 * first, it's thrown away and a new one is started for the new players.
 */
export interface NextDeck {
  mh: MentalHand;
  /** The record that started it: hand keys for it name it as their `base`. */
  anchorHash: string;
  /** The record after which the next pass is due (the last key or pass): that pass names it as its `base`. */
  passBase: string;
  /** Keys plus passes accepted, as of `passBase`. */
  steps: number;
}

export interface ProtocolState {
  tableId: string;
  name: string;
  /** Creator's key; null until CREATE. */
  host: string | null;
  /** The relay's key, as the host recorded it at creation. */
  relayPub: string | null;
  /** The rules the table is played under (0: made before tables said). */
  rules: number;
  started: boolean;
  nextHandMs: number;
  /**
   * Ready check: after the first hand, the next one is dealt only once every seat that would be
   * dealt in has sent READY for it (time to talk between hands).
   */
  readyCheck: boolean;
  /** Keys ready for the next hand. Cleared when it is dealt. */
  ready: string[];
  /** Mental: the current hand's keys, passes and shares. */
  mh: MentalHand | null;
  /** Mental: the last finished hand's, until the next one starts (for a winner who shows after it). */
  lastMh: MentalHand | null;
  /** Rules 6: the next hand's deck, being built between hands; null when none is. */
  next: NextDeck | null;
  /** The host made this a practice game: the relay doesn't archive it. */
  practice: boolean;
  /** Rules 7: the host started the real game during a hand; it starts when that hand ends. */
  goLive: boolean;
  /** Rules 7: the first hand of the real game (0: no practice before it). Results count from it. */
  realFrom: number;
  table: TableState;
  /** Sender key per seat. */
  pubs: (string | null)[];
  wait: Wait | null;
  /** Hand records so far, oldest first, with their hashes. */
  handRecords: { hash: string; record: HandRecord }[];
  /** Hash of the last hand record (the next one's `prev`). */
  lastHandHash: string;
  /** Receipts: per hand number, the keys that signed the matching hand record. */
  receipts: Record<number, string[]>;
  /** Signed bodies by (type, sender, decision), to catch equivocation. Pruned as hands go by. */
  signed: Record<string, { hand: number; body: string }>;
  /** Resumed table: stacks to restore, by key. */
  resume: Record<string, { seat: number; stack: number }> | null;
  /** The relay misbehaved: the table stops here. */
  halted: string | null;
  /** The host ended the game: no more hands are dealt (one in progress is played out). */
  ending: boolean;
  /** Buy-ins, cash-outs and stacks by key, for settling up. */
  ledger: Record<string, LedgerEntry>;
  /** Seat moves waiting for the host: a new device's key, and the seat it says is theirs. */
  moves: { pub: string; seat: number }[];
  lastSeq: number;
  lastTs: number;
}

export type Outcome = 'APPLY' | 'IGNORE' | 'FAULT';

/** One engine event and the state after it: clients play these back with animation. */
export interface Step {
  event: EngineEvent;
  state: TableState;
}

export interface RecordResult {
  state: ProtocolState;
  outcome: Outcome;
  /** Why it was ignored or faulted. */
  reason?: string;
  steps: Step[];
}

/** Placeholder config until CREATE arrives. */
const EMPTY_CONFIG: TableConfig = {
  smallBlind: 1,
  bigBlind: 2,
  ante: 0,
  startingStack: 100,
  maxSeats: 2,
  turnTimerMs: 30_000,
  cryptoTimerMs: 30_000,
};

export function initialProtocolState(tableId: string): ProtocolState {
  return {
    tableId,
    name: '',
    host: null,
    relayPub: null,
    rules: 0,
    started: false,
    nextHandMs: DEFAULT_NEXT_HAND_MS,
    readyCheck: false,
    ready: [],
    mh: null,
    lastMh: null,
    next: null,
    practice: false,
    goLive: false,
    realFrom: 0,
    table: createTable(EMPTY_CONFIG),
    pubs: [],
    wait: null,
    handRecords: [],
    lastHandHash: '',
    receipts: {},
    signed: {},
    resume: null,
    halted: null,
    ending: false,
    ledger: {},
    moves: [],
    lastSeq: -1,
    lastTs: 0,
  };
}

/** The seat this key holds, or null. */
export function seatOf(ps: ProtocolState, pub: string): number | null {
  const i = ps.pubs.indexOf(pub);
  return i < 0 ? null : i;
}

class Ignore extends Error {}

function ignore(reason: string): never {
  throw new Ignore(reason);
}

/**
 * Apply one record that `Chain` has accepted. `hash` is its hash. Records must come in seq order;
 * anything else is a bug in the caller and throws.
 */
export function applyRecord(prev: ProtocolState, rec: RelayRecord, hash: string, verdicts: readonly CryptoVerdict[] = []): RecordResult {
  if (rec.seq !== prev.lastSeq + 1) throw new Error(`record ${rec.seq} out of order (expected ${prev.lastSeq + 1})`);
  if (rec.ts < prev.lastTs) throw new Error(`record ${rec.seq} goes back in time`);

  const ps: ProtocolState = structuredClone(prev);
  ps.lastSeq = rec.seq;
  ps.lastTs = rec.ts;
  const steps: Step[] = [];
  if (ps.halted) return { state: ps, outcome: 'IGNORE', reason: 'table halted', steps };

  const run = (event: EngineEvent) => {
    const r = apply(ps.table, event);
    if (!r.ok) ignore(`${event.type}: ${r.error}`);
    ps.table = r.state;
    steps.push({ event, state: r.state });
  };
  // Mental: proof checks, answered from `verdicts` in the order they're asked (see cardcrypto.ts).
  let asked = 0;
  let cryptoFault: string | null = null;
  const crypto: Crypto = {
    check(req) {
      return this.checkAll([req])[0]!;
    },
    checkAll(reqs) {
      const have = verdicts.slice(asked, asked + reqs.length);
      if (have.length < reqs.length) throw new NeedCrypto(reqs.slice(have.length));
      asked += reqs.length;
      return have;
    },
    fault(seat, why) {
      cryptoFault = why;
      // A bad proof for the next hand's deck, between hands: sit the seat out (the deck is then rebuilt without it).
      if (!handInProgress(ps.table)) run({ type: 'SIT_OUT', seat });
      else run({ type: 'FAULT', seats: [seat], reason: why });
    },
  };
  const handBefore = ps.table.hand;
  const wasLive = !!handBefore && handBefore.phase !== 'COMPLETE';

  // Time first: a record at or past the deadline means the deadline passed
  // before whatever the record carries (so a late action is ignored).
  if (ps.wait && rec.ts >= ps.wait.deadline) {
    steps.push(...expire(ps, ps.wait));
    advance(ps, steps);
    rewait(ps, rec, hash);
  }

  let outcome: Outcome = 'APPLY';
  let reason: string | undefined;
  if (rec.kind === 'env' && rec.env) {
    // Equivocation is judged on everything a seat signed, even messages that end up ignored, so it is
    // recorded before the copy below.
    const fault = equivocation(ps, rec.env);
    // Work on a copy so an ignored envelope leaves no trace beyond the timeout above.
    const before = structuredClone(ps);
    const mark = steps.length;
    try {
      if (fault === 'duplicate') ignore('duplicate');
      if (fault) {
        outcome = 'FAULT';
        reason = fault;
        punish(ps, rec.env.pub, fault, steps);
      } else {
        envelope(ps, rec.env, run, crypto);
        if (cryptoFault) {
          outcome = 'FAULT';
          reason = cryptoFault;
        }
      }
      advance(ps, steps);
      rewait(ps, rec, hash);
    } catch (e) {
      if (!(e instanceof Ignore)) throw e;
      Object.assign(ps, before);
      steps.length = mark;
      outcome = 'IGNORE';
      reason = e.message;
    }
  }

  const hand = ps.table.hand;
  if (wasLive && hand && hand.number === handBefore!.number && hand.phase === 'COMPLETE') recordHand(ps, hash);
  // The real game was started during that hand: it starts now (after its record, which keeps its stacks).
  if (ps.goLive && !handInProgress(ps.table) && !ps.halted) {
    goLive(ps, (event) => {
      const r = apply(ps.table, event);
      if (!r.ok) throw new Error(`protocol step ${event.type} failed: ${r.error}`);
      ps.table = r.state;
      steps.push({ event, state: r.state });
    });
  }
  nextDeck(ps, rec, hash);
  updateLedger(prev, ps, steps);
  return { state: ps, outcome, reason, steps };
}

/** The relay misbehaved: void the hand in progress (nobody at fault) and stop the table. */
export function haltTable(prev: ProtocolState, reason: string): RecordResult {
  const ps: ProtocolState = structuredClone(prev);
  const steps: Step[] = [];
  if (handInProgress(ps.table)) {
    const r = apply(ps.table, { type: 'VOID', reason: `Relay halted: ${reason}` });
    if (r.ok) {
      ps.table = r.state;
      steps.push({ event: { type: 'VOID', reason }, state: r.state });
    }
  }
  ps.halted = reason;
  ps.wait = null;
  ps.mh = null;
  // The void gave everyone their bets back, and freed the seats of players who were leaving: the
  // ledger follows the table (and those players are cashed out with what they had).
  ps.pubs = ps.pubs.map((p, i) => (ps.table.seats[i] ? p : null));
  updateLedger(prev, ps, steps);
  return { state: ps, outcome: 'APPLY', reason, steps };
}

/** Types where a seat answers one decision once, and the key that decision is known by. */
function decisionKey(env: SignedEnvelope | Envelope, rules: number): string | null {
  switch (env.type) {
    case 'ACT':
    case 'SHUFFLE':
      return `${env.type}|${env.pub}|${env.base}`;
    case 'SIGN_HAND':
      return `${env.type}|${env.pub}|${(env.body as Bodies['SIGN_HAND']).hand}`;
    case 'HAND_KEY':
      // Rules 6: a key for a deck that was thrown away is sent again for the new one (the same key,
      // naming the new deck's start as its base): a decision per deck.
      return rules >= EARLY_DECK_RULES ? `${env.type}|${env.pub}|${env.hand}|${env.base}` : `${env.type}|${env.pub}|${env.hand}`;
    // SHOW_CARDS isn't one either: nothing is at stake after the hand, and once shown, another is ignored.
    // FOLD_SHARES isn't a decision: a seat's token for a card is always the same, every one is
    // proven, and once sent nothing more is owed (a second message is ignored).
    // A showdown share and a muck answer the same decision.
    case 'SHARE':
    case 'MUCK':
      return `SHARE|${env.pub}|${env.base}`;
    default:
      return null;
  }
}

/**
 * A second, different signed answer to the same decision is a fault. Returns the reason,
 * 'duplicate' for an exact repeat, or null.
 */
function equivocation(ps: ProtocolState, env: Envelope): string | null {
  const key = decisionKey(env, ps.rules);
  if (!key) return null;
  let body: string;
  try {
    body = canonicalize(env.body ?? null);
  } catch {
    return null; // not canonical: it will be ignored as malformed
  }
  const seen = ps.signed[key];
  if (!seen) {
    ps.signed[key] = { hand: env.hand, body };
    return null;
  }
  if (seen.body === body) return 'duplicate';
  return `equivocation: two different signed ${env.type} messages for the same decision`;
}

/** A faulting seat: forfeits the hand in progress if it's in it, and is sat out. */
function punish(ps: ProtocolState, pub: string, reason: string, steps: Step[]): void {
  const seat = seatOf(ps, pub);
  if (seat === null) ignore('fault by someone not seated');
  const hand = ps.table.hand;
  const event: EngineEvent =
    hand && handInProgress(ps.table) && hand.players[seat]
      ? { type: 'FAULT', seats: [seat], reason }
      : { type: 'SIT_OUT', seat };
  if (event.type === 'SIT_OUT' && ps.table.seats[seat]!.sittingOut) return;
  const r = apply(ps.table, event);
  if (!r.ok) throw new Error(`fault ${event.type} failed: ${r.error}`);
  ps.table = r.state;
  steps.push({ event, state: r.state });
}

/** How an envelope handler asks for proof checks, and faults a seat whose proof fails. */
interface Crypto {
  check(req: CryptoRequest): CryptoVerdict;
  /** Several checks at once (one round trip to the worker instead of one apiece). */
  checkAll(reqs: CryptoRequest[]): CryptoVerdict[];
  fault(seat: number, why: string): void;
}

function envelope(ps: ProtocolState, env: Envelope, run: (e: EngineEvent) => void, crypto: Crypto): void {
  if (env.v !== PROTOCOL_VERSION) ignore('unknown protocol version');
  if (env.table !== ps.tableId) ignore('wrong table');
  const body = (env.body ?? {}) as Record<string, unknown>;

  if (env.type === 'CREATE') {
    if (ps.host !== null) ignore('table already created');
    const b = body as unknown as Bodies['CREATE'];
    try {
      validateConfig(b.config);
    } catch (e) {
      ignore(`bad config: ${(e as Error).message}`);
    }
    if (typeof b.relayPub !== 'string') ignore('no relay key');
    ps.host = env.pub;
    ps.relayPub = b.relayPub;
    ps.rules = Number.isSafeInteger(b.rules) ? b.rules! : 0;
    ps.name = String(b.name ?? '').slice(0, 40) || 'Poker night';
    const gap = Number(b.nextHandMs);
    ps.nextHandMs = Number.isFinite(gap) && gap >= 500 && gap <= 60_000 ? gap : ps.rules >= EARLY_DECK_RULES ? EARLY_DECK_NEXT_HAND_MS : DEFAULT_NEXT_HAND_MS;
    ps.readyCheck = b.readyCheck === true;
    ps.practice = ps.rules >= REAL_GAME_RULES && b.practice === true;
    if (b.cards !== 'mental') ignore('only mental poker tables exist');
    ps.table = createTable(b.config);
    ps.pubs = Array.from({ length: b.config.maxSeats }, () => null);
    if (b.resume) startFrom(ps, b.resume);
    return;
  }
  if (ps.host === null) ignore('table not created yet');

  const seat = seatOf(ps, env.pub);

  switch (env.type) {
    case 'JOIN': {
      if (seat !== null) ignore('already seated');
      const b = body as unknown as Bodies['JOIN'];
      if (!Number.isInteger(b.seat) || ps.pubs[b.seat] !== null || ps.table.seats[b.seat]) ignore('seat taken');
      // One name per player: results and payments are by name, so two "Ben"s would be ambiguous.
      if (nameTaken(ps, String(b.name ?? ''), env.pub)) ignore('name taken');
      // Resumed table: a player from the record gets their stack back (once).
      const restored = ps.resume?.[env.pub];
      run({ type: 'SIT', seat: b.seat, name: String(b.name ?? ''), ...(restored ? { stack: restored.stack } : {}), ...(b.computer === true ? { computer: true } : {}) });
      if (restored) delete ps.resume![env.pub];
      ps.pubs[b.seat] = env.pub;
      ps.moves = ps.moves.filter((m) => m.pub !== env.pub);
      // A seat bought (again, if they left before: what they took then stays cashed out).
      const sat = ps.table.seats[b.seat]!;
      const was = ps.ledger[env.pub];
      ps.ledger[env.pub] = { name: sat.name, bought: (was?.bought ?? 0) + sat.stack, cashed: was?.cashed ?? 0, stack: sat.stack };
      return;
    }
    case 'START':
      if (env.pub !== ps.host) ignore('only the host can start');
      if (ps.started) ignore('already started');
      ps.started = true;
      return;
    case 'SHUFFLE':
      return mentalPass(ps, env, seat, run, crypto);
    case 'DEAL':
      return mentalDeal(ps, env, seat, run);
    case 'ACT': {
      if (seat === null) ignore('not seated');
      const w = ps.wait;
      if (w?.kind !== 'turn' || w.seat !== seat) ignore('not your turn');
      if (env.hand !== ps.table.handNumber || env.base !== w.anchorHash) ignore('stale action');
      run({ type: 'ACT', seat, action: (body as unknown as Bodies['ACT']).action });
      return;
    }
    case 'SIT_OUT':
      if (seat === null) ignore('not seated');
      if (ps.table.seats[seat]!.sittingOut) ignore('already sitting out');
      run({ type: 'SIT_OUT', seat });
      return;
    case 'BACK':
      if (seat === null) ignore('not seated');
      if (!ps.table.seats[seat]!.sittingOut) ignore('not sitting out');
      run({ type: 'SIT_IN', seat });
      return;
    case 'REBUY': {
      if (seat === null) ignore('not seated');
      const before = ps.table.seats[seat]!.stack;
      run({ type: 'REBUY', seat });
      const entry = ps.ledger[env.pub];
      if (entry) entry.bought += ps.table.seats[seat]!.stack - before;
      return;
    }
    case 'PRACTICE': {
      if (env.pub !== ps.host) ignore('only the host can change practice mode');
      const on = (body as unknown as Bodies['PRACTICE']).on;
      if (typeof on !== 'boolean') ignore('malformed');
      if (ps.rules >= REAL_GAME_RULES) {
        if (on) ignore('practice starts with the table');
        if (!ps.practice || ps.goLive) ignore('the real game has started');
        if (handInProgress(ps.table)) ps.goLive = true;
        else goLive(ps, run);
        return;
      }
      if (on === ps.practice) ignore(on ? 'already practice' : 'already not practice');
      ps.practice = on;
      return;
    }
    case 'SET_BLINDS': {
      if (env.pub !== ps.host) ignore('only the host can change the blinds');
      const b = body as unknown as Bodies['SET_BLINDS'];
      run({ type: 'SET_BLINDS', smallBlind: Number(b.smallBlind), bigBlind: Number(b.bigBlind) });
      return;
    }
    case 'END':
      if (env.pub !== ps.host) ignore('only the host can end the game');
      if (ps.ending) ignore('already ending');
      ps.ending = true;
      return;
    case 'LEAVE':
      if (seat === null) ignore('not seated');
      run({ type: 'LEAVE', seat });
      return;
    case 'MOVE_SEAT': {
      if (seat !== null) ignore('already seated');
      const to = (body as unknown as Bodies['MOVE_SEAT']).seat;
      if (!Number.isInteger(to) || !ps.pubs[to]) ignore('nobody in that seat');
      if (ps.pubs[to] === ps.host) ignore("the host's seat can't move");
      ps.moves = ps.moves.filter((m) => m.pub !== env.pub);
      if (ps.moves.length >= MAX_MOVES) ignore('too many seat moves waiting');
      ps.moves.push({ pub: env.pub, seat: to });
      return;
    }
    case 'ANSWER_MOVE': {
      if (env.pub !== ps.host) ignore('only the host can move a seat');
      const b = body as unknown as Bodies['ANSWER_MOVE'];
      const req = ps.moves.find((m) => m.pub === b.pub);
      if (!req) ignore('no such seat move');
      ps.moves = ps.moves.filter((m) => m !== req);
      if (b.allow !== true) return;
      moveSeat(ps, req.seat, req.pub);
      return;
    }
    case 'HAND_KEY':
      return mentalKey(ps, env, seat, run, crypto);
    case 'SHARE':
      return mentalShare(ps, env, seat, run, crypto);
    case 'FOLD_SHARES':
      return mentalFoldShares(ps, env, seat, run, crypto);
    case 'SHOW_CARDS':
      return mentalShowCards(ps, env, seat, crypto);
    case 'MUCK': {
      const w = ps.wait;
      if (w?.kind !== 'show' || w.seat !== seat || env.base !== w.anchorHash) ignore('not your turn to show');
      run({ type: 'MUCK', seat });
      return;
    }
    case 'READY': {
      if (seat === null) ignore('not seated');
      if (!ps.readyCheck) ignore('no ready check at this table');
      if (handInProgress(ps.table)) ignore('a hand is in progress');
      if ((body as unknown as Bodies['READY']).hand !== ps.table.handNumber + 1) ignore('stale ready');
      if (ps.ready.includes(env.pub)) ignore('already ready');
      ps.ready.push(env.pub);
      return;
    }
    case 'UNREADY': {
      if (seat === null) ignore('not seated');
      if (!ps.readyCheck) ignore('no ready check at this table');
      if (handInProgress(ps.table)) ignore('a hand is in progress');
      if ((body as unknown as Bodies['UNREADY']).hand !== ps.table.handNumber + 1) ignore('stale ready');
      if (!ps.ready.includes(env.pub)) ignore('not ready');
      ps.ready = ps.ready.filter((p) => p !== env.pub);
      return;
    }
    case 'DEAL_NOW': {
      if (env.pub !== ps.host) ignore('only the host can deal now');
      if (!ps.readyCheck || !ps.started || handInProgress(ps.table)) ignore('nothing to deal now');
      const unready = notReady(ps);
      if (unready.length === 0) ignore('everyone is ready');
      if (eligibleSeats(ps.table).length - unready.length < 2) ignore('fewer than two players are ready');
      for (const s of unready) run({ type: 'SIT_OUT', seat: s });
      return;
    }
    case 'SIGN_HAND': {
      const b = body as unknown as Bodies['SIGN_HAND'];
      const hr = ps.handRecords.find((h) => h.record.hand === b.hand);
      if (!hr) ignore('no such hand record');
      if (!hr.record.stacks.some((s) => s.pub === env.pub)) ignore('not a player in that hand record');
      // A receipt for a different record is ignored: receipts never change results.
      if (b.hash !== hr.hash) ignore('receipt for a different hand record');
      (ps.receipts[b.hand] ??= []).push(env.pub);
      return;
    }
    default:
      ignore('unknown message type');
  }
}

/** Whether another player (seated now, or in the ledger from earlier) already uses this name. */
export function nameTaken(ps: ProtocolState, name: string, pub: string | null): boolean {
  const want = name.trim().toLowerCase();
  return Object.entries(ps.ledger).some(([k, e]) => k !== pub && e.name.trim().toLowerCase() === want);
}

/** Most seat moves waiting at once (each new key may ask once). */
const MAX_MOVES = 16;

/**
 * Hand `seat` to a new key: same player, new device. Its chips, buy-ins and readiness go with it;
 * the old key is no longer seated. Only between that seat's hands: the old device holds the keys
 * for a hand in progress, and a new one can't open those cards.
 */
function moveSeat(ps: ProtocolState, seat: number, pub: string): void {
  const old = ps.pubs[seat];
  if (!old) ignore('nobody in that seat');
  if (seatOf(ps, pub) !== null) ignore('already seated');
  const hand = ps.table.hand;
  if (hand && handInProgress(ps.table) && hand.players[seat]) ignore('that seat is in a hand: move it after the hand');
  const from = ps.ledger[old];
  const into = ps.ledger[pub];
  if (from) {
    ps.ledger[pub] = into
      ? { name: from.name, bought: into.bought + from.bought, cashed: into.cashed + from.cashed, stack: from.stack }
      : { ...from };
    delete ps.ledger[old];
  }
  ps.ready = ps.ready.map((p) => (p === old ? pub : p));
  ps.pubs[seat] = pub;
  // Anyone else asking for this seat was asking for the old key's seat.
  ps.moves = ps.moves.filter((m) => m.seat !== seat);
}

/** A resumed table starts from another session's hand record: its hand number, chain link and stacks. */
function startFrom(ps: ProtocolState, resume: Resume): void {
  const r = resume.record;
  if (!r || r.v !== 1 || !Number.isInteger(r.hand) || !Array.isArray(r.stacks)) ignore('bad resume record');
  ps.lastHandHash = hashOf(r);
  ps.table.handNumber = r.hand;
  ps.resume = {};
  for (const s of r.stacks) {
    if (typeof s.pub === 'string' && Number.isSafeInteger(s.stack) && s.stack >= 0) ps.resume[s.pub] = { seat: s.seat, stack: s.stack };
  }
}

/** Forget equivocation records more than a hand old. */
function pruneSigned(ps: ProtocolState): void {
  const keep = ps.table.handNumber - 1;
  for (const [k, v] of Object.entries(ps.signed)) if (v.hand < keep) delete ps.signed[k];
}

/**
 * Keep the ledger's stacks current. A player whose seat emptied in this record left with the stack
 * they had last (after any payout in the same record): it's cashed out.
 */
function updateLedger(prev: ProtocolState, ps: ProtocolState, steps: Step[]): void {
  prev.pubs.forEach((pub, seat) => {
    const entry = pub ? ps.ledger[pub] : undefined;
    if (!pub || !entry || ps.pubs[seat] === pub) return;
    let last = prev.table.seats[seat]?.stack ?? 0;
    for (const st of steps) {
      const p = st.state.seats[seat];
      if (p) last = p.stack;
      else {
        // Left between hands: they take the stack they had. Otherwise the step that ended a hand
        // also freed the seat of a player who left during it, and may have moved their chips (a
        // penalty, a pot): what they leave with is the hand's result.
        if (st.event.type === 'LEAVE') break;
        const hand = st.state.hand;
        const hs = hand?.result ? hand.players[seat] : null;
        if (hs) last = hs.startStack + hand!.result!.net[seat]!;
        break;
      }
    }
    entry.cashed += last;
    entry.stack = 0;
  });
  ps.pubs.forEach((pub, seat) => {
    const p = ps.table.seats[seat];
    const entry = pub ? ps.ledger[pub] : undefined;
    if (p && entry) entry.stack = p.stack;
  });
}

/**
 * Rules 7, between hands: practice is over. Everyone seated goes back to the starting stack, the
 * ledger starts again from them (players who left during practice drop out of it), and the results
 * count from the next hand.
 */
/**
 * A hand's number as players see it. Hands keep their protocol number for life (receipts, keys and
 * decks are keyed by it), but once a practice table starts the real game (`realFrom`, the first real
 * hand) the real hands are shown counting from 1, and the practice hands before them as "Practice #n".
 */
export function handLabel(hand: number, realFrom: number): string {
  if (!realFrom) return `#${hand}`;
  return hand >= realFrom ? `#${hand - realFrom + 1}` : `Practice #${hand}`;
}

function goLive(ps: ProtocolState, run: (e: EngineEvent) => void): void {
  run({ type: 'RESET_STACKS' });
  const ledger: Record<string, LedgerEntry> = {};
  ps.pubs.forEach((pub, seat) => {
    const p = ps.table.seats[seat];
    if (pub && p) ledger[pub] = { name: p.name, bought: p.stack, cashed: 0, stack: p.stack };
  });
  ps.ledger = ledger;
  ps.practice = false;
  ps.goLive = false;
  ps.realFrom = ps.table.handNumber + 1;
}

/** The hand just ended: compute its record, chained to the previous one. */
function recordHand(ps: ProtocolState, lastHash: string): void {
  const hand = ps.table.hand!;
  const result = hand.result!;
  const record: HandRecord = {
    v: 1,
    table: ps.tableId,
    hand: hand.number,
    prev: ps.lastHandHash,
    last: lastHash,
    outcome: result.outcome,
    reason: result.reason,
    faults: result.faultSeats,
    pots: result.pots.map((p) => ({ amount: p.amount, winners: p.winners })),
    stacks: ps.table.seats.flatMap((p, seat) =>
      p && ps.pubs[seat] ? [{ seat, pub: ps.pubs[seat]!, name: p.name, stack: p.stack }] : [],
    ),
  };
  const hash = hashOf(record);
  ps.handRecords.push({ hash, record });
  ps.lastHandHash = hash;
}

/** Apply what a passed deadline means. */
function expire(ps: ProtocolState, w: Wait): Step[] {
  const steps: Step[] = [];
  const step = (event: EngineEvent) => {
    const r = apply(ps.table, event);
    if (!r.ok) throw new Error(`timeout ${event.type} failed: ${r.error}`);
    ps.table = r.state;
    steps.push({ event, state: r.state });
  };
  if (w.kind === 'turn') {
    step({ type: 'TIMEOUT', seat: w.seat });
  } else if (w.kind === 'start') {
    // Nobody sent a hand key: nobody is there. Sit everyone out until they're back.
    for (const seat of eligibleSeats(ps.table)) step({ type: 'SIT_OUT', seat });
  } else if (w.kind === 'keys') {
    step({ type: 'FAULT', seats: w.seats, reason: 'no hand key in time' }); // before the deal: VOID
  } else if (w.kind === 'pass') {
    step({ type: 'FAULT', seats: [w.seat], reason: 'no shuffle in time' }); // before the deal: VOID
  } else if (w.kind === 'shares') {
    step({ type: 'FAULT', seats: Object.keys(w.owed).map(Number), reason: 'shares not sent in time' });
  } else if (w.kind === 'show') {
    step({ type: 'TIMEOUT', seat: w.seat }); // a showdown share not sent in time is a muck
  }
  return steps;
}

/**
 * Run everything that follows without anyone's input: folding (or checking) for players who left.
 * Cards and showdowns come only from players' shares (mental poker).
 */
function advance(ps: ProtocolState, steps: Step[]): void {
  for (let guard = 0; guard < 64; guard++) {
    const t = ps.table;
    const hand = t.hand;
    let event: EngineEvent | null = null;
    if (hand && handInProgress(t)) {
      if (hand.phase === 'BET' && hand.toAct !== null && t.seats[hand.toAct]?.leaving) {
        const legal = legalActions(t, hand.toAct)!;
        event = { type: 'ACT', seat: hand.toAct, action: legal.canCheck ? { kind: 'check' } : { kind: 'fold' } };
      }
    }
    if (!event) break;
    const r = apply(t, event);
    if (!r.ok) throw new Error(`protocol step ${event.type} failed: ${r.error}`);
    ps.table = r.state;
    steps.push({ event, state: r.state });
  }
  // Players who left are gone once their hand ends.
  ps.pubs = ps.pubs.map((p, i) => (ps.table.seats[i] ? p : null));
  ps.moves = ps.moves.filter((m) => ps.pubs[m.seat]);
  if (!handInProgress(ps.table) && ps.mh) {
    ps.lastMh = ps.mh;
    ps.mh = null;
  }
}

/** Recompute what the table waits for; a new decision starts its clock at this record. */
function rewait(ps: ProtocolState, rec: RelayRecord, hash: string): void {
  const next = computeWait(ps, rec, hash);
  const old = ps.wait;
  // Same decision, same clock (and the same anchor, which messages answering it name as `base`);
  // what's still owed may have shrunk.
  if (next && old && next.key === old.key) {
    ps.wait = { ...next, anchor: old.anchor, anchorHash: old.anchorHash, since: old.since, deadline: old.deadline } as Wait;
    return;
  }
  ps.wait = next;
}

function computeWait(ps: ProtocolState, rec: RelayRecord, hash: string): Wait | null {
  const t = ps.table;
  const hand = t.hand;
  const cfg = t.config;
  if (hand && handInProgress(t)) {
    if (hand.phase === 'BET' && hand.toAct !== null) {
      return {
        kind: 'turn',
        seat: hand.toAct,
        anchor: rec.seq,
        anchorHash: hash,
        since: rec.ts,
        deadline: rec.ts + cfg.turnTimerMs,
        key: `turn:${hand.number}:${hand.toAct}:${hand.log.length}`,
      };
    }
    return mentalWait(ps, rec, hash);
  }
  if (!ps.started || ps.ending || eligibleSeats(t).length < 2) return null;
  // Ready check: between hands, wait for everyone; then deal after a short beat.
  const readyGate = ps.readyCheck && t.hand !== null;
  if (readyGate && notReady(ps).length > 0) return null;
  const gap = t.hand && !readyGate ? ps.nextHandMs : FIRST_HAND_MS;
  const handNo = t.handNumber + 1;
  return {
    kind: 'start',
    hand: handNo,
    anchor: rec.seq,
    anchorHash: hash,
    since: rec.ts,
    readyAt: rec.ts + gap,
    deadline: rec.ts + gap + cfg.cryptoTimerMs,
    key: `start:${handNo}`,
  };
}

/** Ready check: seats that would be dealt in but haven't said they're ready. */
export function notReady(ps: ProtocolState): number[] {
  return eligibleSeats(ps.table).filter((seat) => {
    const pub = ps.pubs[seat];
    return !pub || !ps.ready.includes(pub);
  });
}

// ---- mental poker (M5) -----------------------------------------------------------------------

/** Seats dealt in, starting left of the button: the shuffle order and the deal order. */
function dealOrder(t: TableState): number[] {
  const hand = t.hand!;
  const n = t.config.maxSeats;
  return Array.from({ length: n }, (_, i) => (hand.button + 1 + i) % n).filter((s) => hand.players[s] !== null);
}

/**
 * Deck positions, in the spec's deal order: hole cards one at a time from left of the button (seat
 * `order[i]` gets positions i and i + k), then burn + flop, burn + turn, burn + river.
 */
export function holePositions(order: readonly number[], seat: number): number[] {
  const i = order.indexOf(seat);
  return i < 0 ? [] : [i, i + order.length];
}
export function streetPositions(order: readonly number[], street: 'flop' | 'turn' | 'river'): number[] {
  const base = 2 * order.length;
  return street === 'flop' ? [base + 1, base + 2, base + 3] : street === 'turn' ? [base + 5] : [base + 7];
}

/** The share phase now ('hole' or a street), or null. */
function sharePhase(t: TableState): 'hole' | 'flop' | 'turn' | 'river' | null {
  const hand = t.hand;
  if (!hand || !handInProgress(t)) return null;
  if (hand.phase === 'DEAL_HOLE') return 'hole';
  if (hand.phase === 'REVEAL' && hand.street !== 'preflop') return hand.street;
  return null;
}

/**
 * Positions each seat owes in the current share phase: for the hole cards, every seat's tokens for
 * everyone else's cards (the owner keeps its own); for a street, every seat in the hand, folded or not.
 */
function owedNow(ps: ProtocolState): Record<number, number[]> | null {
  const phase = sharePhase(ps.table);
  const mh = ps.mh;
  if (!phase || !mh) return null;
  const done = mh.shared[phase] ?? [];
  const owed: Record<number, number[]> = {};
  for (const seat of mh.order) {
    if (done.includes(seat)) continue;
    owed[seat] =
      phase === 'hole'
        ? mh.order.filter((o) => o !== seat).flatMap((o) => holePositions(mh.order, o)).sort((a, b) => a - b)
        : streetPositions(mh.order, phase);
  }
  return owed;
}

function playerIndex(mh: MentalHand, seat: number): number {
  return mh.keys.findIndex((k) => k.seat === seat);
}

function isB64(x: unknown, max = 16_384): x is string {
  return typeof x === 'string' && x.length > 0 && x.length <= max && /^[A-Za-z0-9_-]+$/.test(x);
}

/**
 * HAND_KEY: the first at or after the deal time starts the hand; each seat dealt in sends one.
 * Rules 6: between hands, a key for the next hand's deck (naming the deck's start as its base).
 */
function mentalKey(ps: ProtocolState, env: Envelope, seat: number | null, run: (e: EngineEvent) => void, crypto: Crypto): void {
  if (seat === null) ignore('not seated');
  const b = env.body as Bodies['HAND_KEY'];
  if (!isB64(b?.publicKey, 100) || !isB64(b?.proof, 400)) ignore('malformed hand key');
  const w = ps.wait;
  const next = ps.next;
  if (w?.kind === 'start' && env.hand === w.hand && ps.lastTs >= w.readyAt) {
    if (!eligibleSeats(ps.table).includes(seat)) ignore('not dealt in');
    dealHand(ps, run);
    // Its key may already be in, from the deck built between hands.
    if (ps.mh!.keys.some((k) => k.seat === seat)) return;
  } else if (next && env.hand === next.mh.hand && env.base === next.anchorHash) {
    if (!next.mh.order.includes(seat)) ignore('not in the next hand');
    if (next.mh.keys.some((k) => k.seat === seat)) ignore('already sent');
    return addKey(next.mh, seat, b, crypto);
  } else if (next && env.hand === next.mh.hand) {
    ignore('for a deck that was replaced');
  } else if (w?.kind === 'start' && env.hand === w.hand) {
    ignore('too early for the next hand');
  } else if (w?.kind !== 'keys' || env.hand !== w.hand || !w.seats.includes(seat)) {
    ignore('not waiting for your hand key');
  }
  addKey(ps.mh!, seat, b, crypto);
}

function addKey(mh: MentalHand, seat: number, b: Bodies['HAND_KEY'], crypto: Crypto): void {
  const v = crypto.check({ op: 'key', hand: mh.hand, deckId: mh.deckId, publicKey: b.publicKey, proof: b.proof });
  if (!v.ok) return crypto.fault(seat, `bad hand key: ${v.error}`);
  mh.keys.push({ seat, publicKey: b.publicKey });
}

/**
 * Start the next hand. Rules 6: from the deck built between hands if the same seats are dealt in
 * (what's still missing is then owed as usual, with the usual deadlines), else from a new one.
 */
function dealHand(ps: ProtocolState, run: (e: EngineEvent) => void): void {
  run({ type: 'START_HAND' });
  ps.ready = [];
  const order = dealOrder(ps.table);
  const next = ps.next;
  ps.next = null;
  if (next && next.mh.hand === ps.table.handNumber && sameSeats(next.mh.order, order)) {
    ps.mh = next.mh;
    if (ps.mh.passes === order.length) run({ type: 'DECK_READY' });
  } else {
    ps.mh = { hand: ps.table.handNumber, keys: [], passes: 0, order, shared: {} };
  }
  pruneSigned(ps);
}

function sameSeats(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** DEAL (rules 6): the next hand's start, from a seat that will be dealt in, at or after its time. */
function mentalDeal(ps: ProtocolState, env: Envelope, seat: number | null, run: (e: EngineEvent) => void): void {
  if (ps.rules < EARLY_DECK_RULES) ignore('not on this table');
  if (seat === null) ignore('not seated');
  const w = ps.wait;
  if (w?.kind !== 'start' || env.hand !== w.hand) ignore('not dealing now');
  if (ps.lastTs < w.readyAt) ignore('too early for the next hand');
  if (!eligibleSeats(ps.table).includes(seat)) ignore('not dealt in');
  dealHand(ps, run);
}

/**
 * Rules 6, after every record: keep the next hand's deck in step with who would be dealt in. Built
 * only between hands, on a table that will deal again; started again whenever the seats change.
 */
function nextDeck(ps: ProtocolState, rec: RelayRecord, hash: string): void {
  if (ps.rules < EARLY_DECK_RULES) return;
  const t = ps.table;
  const order = ps.started && !ps.ending && !ps.halted && !handInProgress(t) ? nextDealOrder(t) : [];
  if (order.length < 2) {
    ps.next = null;
    return;
  }
  const hand = t.handNumber + 1;
  const next = ps.next;
  if (!next || next.mh.hand !== hand || !sameSeats(next.mh.order, order)) {
    ps.next = { mh: { hand, keys: [], passes: 0, order, shared: {}, deckId: rec.seq }, anchorHash: hash, passBase: hash, steps: 0 };
    return;
  }
  const steps = next.mh.keys.length + next.mh.passes;
  if (steps !== next.steps) {
    next.steps = steps;
    next.passBase = hash;
  }
}

/**
 * SHUFFLE on a mental table: the next pass in order, proven against the current deck. Rules 6:
 * between hands, the next pass for the next hand's deck (naming the record it followed as its base).
 */
function mentalPass(ps: ProtocolState, env: Envelope, seat: number | null, run: (e: EngineEvent) => void, crypto: Crypto): void {
  const w = ps.wait;
  const next = ps.next;
  let mh: MentalHand;
  if (next && env.hand === next.mh.hand && w?.kind !== 'pass') {
    mh = next.mh;
    if (mh.keys.length < mh.order.length) ignore('not every key is in yet');
    if (mh.passes >= mh.order.length || mh.order[mh.passes] !== seat) ignore('not your shuffle');
    if (env.base !== next.passBase) ignore('stale shuffle');
  } else {
    if (w?.kind !== 'pass' || w.seat !== seat) ignore('not your shuffle');
    if (env.hand !== w.hand || env.base !== w.anchorHash) ignore('stale shuffle');
    mh = ps.mh!;
  }
  const b = env.body as { deck?: unknown; proof?: unknown };
  if (!isB64(b?.deck, 6000) || !isB64(b?.proof, 9000)) ignore('malformed shuffle');
  const v = crypto.check({ op: 'shuffle', hand: mh.hand, deckId: mh.deckId, deck: b.deck, proof: b.proof });
  if (!v.ok) return crypto.fault(seat!, `bad shuffle: ${v.error}`);
  mh.passes += 1;
  // Every pass is in: the deck is final, the blinds go in, and hole-card shares are owed (for the
  // next hand's deck, once it's dealt).
  if (mh === ps.mh && mh.passes === mh.order.length) run({ type: 'DECK_READY' });
}

/** SHARE: tokens for exactly the positions owed now, each with a valid proof. */
function mentalShare(ps: ProtocolState, env: Envelope, seat: number | null, run: (e: EngineEvent) => void, crypto: Crypto): void {
  if (seat === null) ignore('not seated');
  const w = ps.wait;
  const mh = ps.mh;
  if (!mh || !w || env.hand !== mh.hand || env.base !== w.anchorHash) ignore('stale share');
  let positions: number[];
  if (w.kind === 'shares') {
    const owed = w.owed[seat];
    if (!owed) ignore('no shares owed');
    positions = owed;
  } else if (w.kind === 'show' && w.seat === seat) {
    positions = w.positions;
  } else ignore('no shares owed');

  if (!checkTokens(mh, env, seat, positions, crypto)) return;

  if (w.kind === 'show') {
    run({ type: 'SHOW', seat, cards: openCards(mh, positions, crypto) });
    return;
  }
  const phase = sharePhase(ps.table)!;
  (mh.shared[phase] ??= []).push(seat);
  phaseDone(ps, run, crypto);
}

/** Check a seat's tokens for exactly `positions`. False if one is bad (the seat is faulted). */
function checkTokens(mh: MentalHand, env: Envelope, seat: number, positions: number[], crypto: Crypto): boolean {
  const tokens = (env.body as Bodies['SHARE'])?.tokens;
  if (!Array.isArray(tokens) || tokens.length !== positions.length) ignore('wrong number of shares');
  const sorted = [...tokens].sort((a, b) => a.position - b.position);
  if (sorted.some((t, i) => t.position !== positions[i] || !isB64(t.token, 100) || !isB64(t.proof, 300)))
    ignore('shares for the wrong positions');
  const player = playerIndex(mh, seat);
  const checks = crypto.checkAll(
    sorted.map((t) => ({ op: 'token' as const, hand: mh.hand, deckId: mh.deckId, position: t.position, player, token: t.token, proof: t.proof })),
  );
  const bad = checks.findIndex((v) => !v.ok);
  if (bad >= 0) {
    const v = checks[bad] as { error: string };
    crypto.fault(seat, `bad share for position ${sorted[bad]!.position}: ${v.error}`);
    return false;
  }
  return true;
}

function openCards(mh: MentalHand, positions: number[], crypto: Crypto): Card[] {
  return crypto.checkAll(positions.map((position) => ({ op: 'unmask' as const, hand: mh.hand, deckId: mh.deckId, position }))).map((v) => {
    if (!v.ok || v.card === undefined) throw new Error(`unmask failed after every share verified: ${v.ok ? 'no card' : v.error}`);
    return v.card as Card;
  });
}

/** If every seat is in for the current share phase, deal the hole cards or open the street. */
function phaseDone(ps: ProtocolState, run: (e: EngineEvent) => void, crypto: Crypto): void {
  const mh = ps.mh!;
  const phase = sharePhase(ps.table);
  if (!phase || mh.order.some((s) => !(mh.shared[phase] ?? []).includes(s))) return;
  if (phase === 'hole') {
    // Nobody's hole cards become public: each owner opens its own from these shares, privately.
    run({ type: 'DEAL_HOLE', holes: Array.from({ length: ps.table.config.maxSeats }, () => null) });
  } else {
    run({ type: 'REVEAL', cards: openCards(mh, streetPositions(mh.order, phase), crypto) });
  }
}

/** Streets whose cards aren't out yet and that `seat` hasn't sent its tokens for. */
export function streetsStillOwed(t: TableState, mh: MentalHand, seat: number): ('flop' | 'turn' | 'river')[] {
  const board = t.hand?.board.length ?? 0;
  const need = { flop: 3, turn: 4, river: 5 } as const;
  return (['flop', 'turn', 'river'] as const).filter((st) => board < need[st] && !(mh.shared[st] ?? []).includes(seat));
}

/**
 * The winner of a hand everyone else folded to shows their cards anyway. Only for that hand, before
 * the next one's keys (the cards' verified state is still the last hand's then). Display only: the
 * cards go into the finished hand's record of what was shown.
 */
function mentalShowCards(ps: ProtocolState, env: Envelope, seat: number | null, crypto: Crypto): void {
  if (seat === null) ignore('not seated');
  const mh = ps.lastMh;
  const hand = ps.table.hand;
  if (ps.mh || !mh || !hand || hand.phase !== 'COMPLETE' || hand.number !== mh.hand || env.hand !== mh.hand) ignore('too late to show');
  const hs = hand.players[seat];
  if (!hs || hs.folded || hs.shown || hs.mucked) ignore('nothing to show');
  if (hand.result?.outcome !== 'NORMAL') ignore('nothing to show');
  // Won without a showdown: everyone else dealt in folded.
  if (hand.players.some((p) => p && p.seat !== seat && !p.folded)) ignore('only after everyone else folded');
  const positions = holePositions(mh.order, seat);
  const tokens = (env.body as Bodies['SHOW_CARDS'])?.tokens;
  if (!Array.isArray(tokens) || tokens.length !== positions.length) ignore('wrong number of shares');
  const sorted = [...tokens].sort((a, b) => a.position - b.position);
  if (sorted.some((t, i) => t.position !== positions[i] || !isB64(t.token, 100) || !isB64(t.proof, 300))) ignore('shares for the wrong positions');
  const player = playerIndex(mh, seat);
  const checks = crypto.checkAll(
    sorted.map((t) => ({ op: 'token' as const, hand: mh.hand, deckId: mh.deckId, position: t.position, player, token: t.token, proof: t.proof })),
  );
  // A bad proof after the hand: nothing is at stake, so it's simply not shown.
  if (checks.some((v) => !v.ok)) ignore('bad share');
  const cards = openCards(mh, positions, crypto);
  hs.shown = cards;
  hand.log.push({ t: 'show', seat, cards });
}

/** A folded seat sends its tokens for the rest of the board now, and owes nothing more this hand. */
function mentalFoldShares(ps: ProtocolState, env: Envelope, seat: number | null, run: (e: EngineEvent) => void, crypto: Crypto): void {
  if (seat === null) ignore('not seated');
  const mh = ps.mh;
  const hand = ps.table.hand;
  if (!mh || !hand || !handInProgress(ps.table) || env.hand !== mh.hand) ignore('stale share');
  if (!hand.players[seat]?.folded || !mh.order.includes(seat)) ignore('only a seat that has folded sends its board shares early');
  const streets = streetsStillOwed(ps.table, mh, seat);
  if (streets.length === 0) ignore('no shares owed');
  const positions = streets.flatMap((st) => streetPositions(mh.order, st)).sort((a, b) => a - b);
  if (!checkTokens(mh, env, seat, positions, crypto)) return;
  for (const st of streets) (mh.shared[st] ??= []).push(seat);
  phaseDone(ps, run, crypto);
}

function mentalWait(ps: ProtocolState, rec: RelayRecord, hash: string): Wait | null {
  const t = ps.table;
  const hand = t.hand!;
  const mh = ps.mh!;
  const at = { anchor: rec.seq, anchorHash: hash, since: rec.ts, deadline: rec.ts + t.config.cryptoTimerMs };
  if (hand.phase === 'SHUFFLE') {
    const missing = mh.order.filter((s) => !mh.keys.some((k) => k.seat === s));
    if (missing.length) return { kind: 'keys', hand: mh.hand, seats: missing, ...at, key: `keys:${mh.hand}` };
    const seat = mh.order[mh.passes]!;
    return { kind: 'pass', hand: mh.hand, seat, ...at, key: `pass:${mh.hand}:${mh.passes}` };
  }
  const owed = owedNow(ps);
  if (owed) return { kind: 'shares', hand: mh.hand, owed, ...at, key: `shares:${mh.hand}:${sharePhase(t)}` };
  if (hand.phase === 'SHOWDOWN' && hand.toAct !== null) {
    const seat = hand.toAct;
    return { kind: 'show', hand: mh.hand, seat, positions: holePositions(mh.order, seat), ...at, key: `show:${mh.hand}:${seat}` };
  }
  return null;
}
