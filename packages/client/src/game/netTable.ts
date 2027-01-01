import {
  type Action,
  type Bodies,
  type EngineEvent,
  type Halt,
  type MsgType,
  type ProtocolState,
  type RelayRecord,
  type Resume,
  type SessionFile,
  type SignedEnvelope,
  type Signer,
  type Step,
  type TableConfig,
  type TableState,
  type VerifyReport,
  type Wait,
  TimeGuard,
  PROTOCOL_VERSION,
  RULES_VERSION,
  TableSession,
  type Card,
  b64url,
  couldWinAPot,
  streetPositions,
  streetsStillOwed,
  handContext,
  holePositions,
  legalActions,
  eligibleSeats,
  handInProgress,
  notReady,
  seatOf,
  signEnvelope,
  ledgerNet,
  ledgerNow,
  tableNotices,
  type TableNotice,
  nameTaken,
  settle,
  verifySession,
} from '@fairpoker/core';
import { RESULT_BEAT_MS, SHOWDOWN_CHOICE_MS, riverBeforeResult, showBeforeResult } from './runout';
import { holeDealMs, runoutPauseMs, runoutStreetMs, streetMs, speedFactor, shuffleMs } from './pacing';
import { seatSigner } from './seatKey';
import { cryptoWorker } from '../crypto/shuffle';
import { type StoredHandKey, loadHandKey, saveHandKey } from './handKeys';
import { dropCheckpoint, loadCheckpoint, saveCheckpoint } from './checkpointStore';
import { StoredVerdicts } from './verdictCache';
import type { PreAction, TableController, TableSnapshot } from './controller';

/**
 * An online table: every player's browser connects to the relay, sends its own
 * moves, and replays every record through the shared protocol, so all browsers
 * agree on the game without any one of them being in charge.
 *
 * Every message is signed with this browser's seat key, and every record the relay sends back is
 * checked (relay signature, chain link, time, seat signatures) before the game sees it. If the relay
 * cheats, the table halts with a downloadable proof.
 *
 * Records are applied to the real state at once; what the screen shows trails
 * it by a short animation queue (dealing, board cards, showdowns).
 */

export interface OnlineInfo {
  tableId: string;
  link: string;
  status: 'connecting' | 'live' | 'reconnecting';
  isHost: boolean;
  started: boolean;
  /** Whether this browser holds a seat. */
  seated: boolean;
  /** Seats whose player isn't connected right now. */
  offline: number[];
  /** Seats free to take. */
  freeSeats: number[];
  /** Whether the host could start now (two or more seated). */
  canStart: boolean;
  readyCheck: boolean;
  /** A practice game: the relay doesn't archive it. */
  practice: boolean;
  /** The host started the real game during a hand: it starts when the hand ends. */
  goLive: boolean;
  /** The first hand of the real game, after practice (0: none). Results and history count from it. */
  realFrom: number;
  /** The table was made under rules that start the real game once, from practice (not a switch). */
  oneWayPractice: boolean;
  /** Practice just ended: the screen has shown everyone going back to the buy-in, and the first real
   * hand hasn't started. The felt is cleared and says the game is starting. */
  gameStarting: boolean;
  /** Between hands with a ready check: seats not yet ready (empty once everyone is). Null otherwise. */
  waitingForReady: number[] | null;
  /** Seats that pressed Ready for the next hand. */
  readyCount: number;
  /** The table doesn't exist (wrong link). */
  missing: boolean;
  /** The relay misbehaved and the table stopped: why, and the proof to download. */
  halt: { reason: string; proof: string } | null;
  /** Hand number → how many of its players signed its record. */
  receipts: Record<number, { signed: number; players: number }>;
  /** The host ended the game: this is the last hand (or there are no more). */
  ending: boolean;
  /** The game is over: no hand in progress and none to come. */
  ended: boolean;
  /** Everyone who played: what they bought in, took away and have now, and their net. */
  ledger: { pub: string; name: string; bought: number; cashed: number; stack: number; net: number; me: boolean }[];
  /** To settle up: the fewest payments, by name. */
  settlement: { from: string; to: string; amount: number; fromMe: boolean; toMe: boolean }[];
  /**
   * Players back on a new device, asking for their seat (the host allows or refuses). `afterHand`:
   * that seat is in the hand in progress, so it can only move once the hand ends.
   */
  moves: { pub: string; seat: number; name: string; mine: boolean; afterHand: boolean }[];
  /** Seats a player on a new device could ask for (everyone's but the host's). */
  movableSeats: number[];
  /** Ready check tables: this browser says it's ready by itself after every hand. */
  autoReady: boolean;
  /**
   * The table is played under other rules than this page's, so this page won't play at it: 'page'
   * if this page is older (reload it), 'table' if the table was made by an older version.
   */
  outdated: 'page' | 'table' | null;
}

export interface CreateTable {
  name: string;
  config: TableConfig;
  heroName: string;
  /** Pause between hands; tests shorten it. */
  nextHandMs?: number;
  /** Start from another session's last hand record. */
  resume?: Resume;
  /** After the first hand, deal only once everyone is ready. */
  readyCheck?: boolean;
  /** A practice game until the host starts the real one. */
  practice?: boolean;
}

export interface NetOptions {
  tableId: string;
  /** Present when this browser is creating the table. */
  create?: CreateTable;
  /** A computer player, run in its own Web Worker (computer.worker.ts). */
  computer?: ComputerSeat;
}

/**
 * What a computer player brings instead of this browser's: its own seat key and its own crypto module
 * (in its worker). It keeps nothing in the browser's storage: its hand keys live in its worker's
 * memory, and it never saves a checkpoint.
 */
export interface ComputerSeat {
  signer: Signer;
  crypto: ReturnType<typeof cryptoWorker>;
}

/** How long the relay gets to produce a record an envelope builds on before we call it a fork. */
const FORK_CHECK_MS = 10_000;

/** Wait this long after a deadline (relay time) before asking the relay for a tick. */
const TICK_GRACE_MS = 1000;
const TICK_RETRY_MS = 1500;

const DELAYS: Partial<Record<EngineEvent['type'], number>> = {
  DEAL_HOLE: 250,
  REVEAL: 850,
  SHOW: 900,
  MUCK: 900,
};


export function relayUrl(): string {
  const configured = import.meta.env.VITE_RELAY_URL as string | undefined;
  if (configured) return configured.replace(/\/$/, '');
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/relay`;
}

export function newTableId(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

export function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Messages this browser signed for decisions (an action, a deck, a receipt), kept across reloads. Signing
 * two different answers to one decision is a fault, so after a reload we resend the same message
 * instead of signing a new one.
 */
class SentLog {
  private readonly key: string;
  private entries: Record<string, SignedEnvelope>;
  constructor(tableId: string) {
    this.key = `fairpoker.sent.${tableId}`;
    try {
      this.entries = JSON.parse(localStorage.getItem(this.key) ?? '{}');
    } catch {
      this.entries = {};
    }
  }
  get(decision: string): SignedEnvelope | undefined {
    return this.entries[decision];
  }
  has(decision: string): boolean {
    return this.get(decision) !== undefined;
  }

  put(decision: string, env: SignedEnvelope): void {
    this.entries[decision] = env;
    const keys = Object.keys(this.entries);
    for (const k of keys.slice(0, Math.max(0, keys.length - 60))) delete this.entries[k];
    try {
      localStorage.setItem(this.key, JSON.stringify(this.entries));
    } catch {
      // Storage full or unavailable: kept for this page only.
    }
  }
}

/** The history (newest first, the last 50) with this finished hand in it, if it isn't already. */
function withHand(history: TableSnapshot['history'], state: TableState): TableSnapshot['history'] {
  const result = state.hand!.result!;
  if (history.some((h) => h.result.hand === result.hand)) return history;
  return [{ result, state }, ...history].sort((x, y) => y.result.hand - x.result.hand).slice(0, 50);
}


/** A DEAL the table refused as too early is sent again after this long. */
const DEAL_RETRY_MS = 1000;
/** The dealer deals by this long after the start time even if its screen hasn't shown the shuffle; the backups start then. */
const DEAL_ANYWAY_MS = 6000;
/** Between one backup dealer and the next. */
const DEAL_BACKUP_MS = 3000;

/** Auto ready leaves a hand's result on screen at least this long before saying ready. */
const RESULT_MIN_MS = 3000;

/** How long a join, rebuy or leave notice stays up for everyone. */
const NOTICE_MS = 6000;

/** The decision a message answers, for types where a seat answers once. */
function decisionOf(type: MsgType, base: string, body: unknown, hand: number): string | null {
  if (type === 'ACT' || type === 'SHUFFLE') return `${type}|${base}`;
  // Resent as signed (proofs are randomised); one per hand and set of positions.
  if (type === 'FOLD_SHARES') return `${type}|${hand}|${(body as Bodies['FOLD_SHARES']).tokens.map((t) => t.position).join(',')}`;
  if (type === 'SIGN_HAND') return `${type}|${(body as Bodies['SIGN_HAND']).hand}`;
  if (type === 'HAND_KEY') return null; // the stored hand key itself makes a resend identical
  if (type === 'SHARE' || type === 'MUCK') return `SHARE|${base}`;
  return null;
}

export function tableLink(tableId: string): string {
  return `${shareOrigin()}${location.pathname}#/t/${tableId}`;
}

/**
 * The origin friends can open. A localhost link means nothing on another device, so on the dev
 * server it is swapped for this machine's network address.
 */
function shareOrigin(): string {
  const lan = import.meta.env.VITE_LAN_HOST as string | undefined;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  return local && lan ? `${location.protocol}//${lan}${location.port ? `:${location.port}` : ''}` : location.origin;
}

/** Hide other players' hole cards unless they were shown: the screen only gets what you may see. */
function redact(state: TableState, hero: number): TableState {
  const hand = state.hand;
  if (!hand) return state;
  return {
    ...state,
    hand: {
      ...hand,
      players: hand.players.map((p) => (p && p.seat !== hero && p.hole ? { ...p, hole: null } : p)),
    },
  };
}

/**
 * This device's clock for the relay clock check: wall time, but never slower than the monotonic
 * clock (so setting the system clock back can't make the relay look fast), and still counting
 * through sleep (when the monotonic clock may pause).
 */
const wall0 = Date.now();
const mono0 = performance.now();
function localClock(): number {
  return wall0 + Math.max(Date.now() - wall0, performance.now() - mono0);
}

/** The wait each message answers. */
const DUTIES: Partial<Record<MsgType, Wait['kind']>> = {
  ACT: 'turn',
  HAND_KEY: 'keys',
  SHUFFLE: 'pass',
  SHARE: 'shares',
  MUCK: 'show',
};

/** Is this wait waiting on `seat`? */
function owes(w: Wait, seat: number | null): boolean {
  if (seat === null) return false;
  switch (w.kind) {
    case 'turn':
    case 'pass':
    case 'show':
      return w.seat === seat;
    case 'keys':
      return w.seats.includes(seat);
    case 'shares':
      return (w.owed[seat]?.length ?? 0) > 0;
    default:
      return false;
  }
}

export class NetTable implements TableController {
  readonly tableId: string;
  private session: TableSession;
  private verdicts: StoredVerdicts;
  private signer: Signer | null = null;
  private sent: SentLog;
  /** Incoming frames are handled one at a time (checking a record is async). */
  private inbox: Promise<void> = Promise.resolve();
  /** A `get` in flight for a fork check. */
  private pendingGet: { hash: string; resolve: (rec: RelayRecord | null) => void } | null = null;
  private relayPub: string | null = null;
  private halt: Halt | null = null;
  private snapshot: TableSnapshot;
  private listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  private pub: string | null = null;
  private online = new Set<string>();
  /** Relay clock minus local clock. */
  private offset = 0;
  /** Holds the relay to real time: its clock can't run ahead, and it can't hold back a move sent in time. */
  private timeGuard = new TimeGuard();
  /** When this connection said hello (the relay's welcome answers it). */
  private helloAt = 0;
  private status: OnlineInfo['status'] = 'connecting';
  private missing = false;
  private create: CreateTable | undefined;
  private destroyed = false;
  private retry = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private loop: ReturnType<typeof setInterval>;
  /** Steps waiting to be shown, and when the next one is due. */
  /** Steps waiting to be shown; a null event is a held-back result (see `riverBeforeResult`). */
  private queue: { event: EngineEvent | null; state: TableState }[] = [];

  /** Queue engine steps for display, splitting a runout's river from its result. */
  private enqueue(steps: Step[]): void {
    for (const step of steps) {
      const prev = this.queue.at(-1)?.state ?? this.snapshot.state;
      const t = step.event.type;
      const suspense =
        t === 'REVEAL'
          ? riverBeforeResult(prev, step.state)
          : t === 'SHOW' || t === 'MUCK' || t === 'TIMEOUT'
            ? showBeforeResult(prev, step.state)
            : null;
      if (suspense) this.queue.push({ event: step.event, state: suspense }, { event: null, state: step.state });
      else this.queue.push(step);
    }
  }
  private queueTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTickAsk = 0;
  /** Mental: duties already done (by wait key), one in progress, and this seat's own hole cards. */
  private dutiesDone = new Set<string>();
  private dutyBusy = false;
  /** Joins, rebuys, leaves and seat moves, for the hand history and a brief notice. */
  private notices: NonNullable<TableSnapshot['notices']> = [];
  private liveNotice: TableSnapshot['notice'] = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private foldBusy = false;
  private myHole: { hand: number; cards: Card[] } | null = null;
  /** When the shuffle on the felt started (mental: it lasts while keys and passes go round). */
  private shuffleShownAt = 0;
  private sentFor: string | null = null;
  private preTimer: ReturnType<typeof setTimeout> | null = null;
  /** Development only: turn timeouts seen, by seat (for tests). */
  private timeouts: number[] = [];
  /** Receipts sent this page (the relay echo makes them count). */
  private receiptSent = new Set<number>();
  /** The bet a pre-selected "Call" is for. */
  private preCallTo: number | null = null;
  /** The host's name, to take seat 0 once CREATE is in. */
  private pendingJoin: string | null = null;
  /**
   * Checkpoints (checkpointStore.ts): the record count this page started from (null: from the
   * start), whether the relay's records have been seen to link onto it yet, the records stored so
   * far, and the last hand saved.
   */
  restoredFrom: number | null = null;
  private restoreUnconfirmed = false;
  private savedSeq = 0;
  private savedHand = -1;
  private saving: Promise<unknown> = Promise.resolve();
  /** A computer player (see ComputerSeat), or null for the person at this browser. */
  private readonly computer: ComputerSeat | null;
  /** The crypto module: the page's worker, or a computer player's own. */
  private readonly cw: ReturnType<typeof cryptoWorker>;
  /** A computer player's hand keys, in memory. */
  private memoryKeys = new Map<string, StoredHandKey>();

  constructor(opts: NetOptions) {
    this.tableId = opts.tableId;
    this.create = opts.create;
    this.computer = opts.computer ?? null;
    this.cw = this.computer?.crypto ?? cryptoWorker();
    if (this.computer) this.autoReady = true;
    // Mental poker tables check every proof in the crypto worker (clear tables never call it).
    try {
      if (!this.computer) this.autoReady = localStorage.getItem(`fairpoker.autoReady.${opts.tableId}`) === '1';
    } catch {
      // Storage unavailable: off.
    }
    this.verdicts = new StoredVerdicts(opts.tableId);
    this.session = new TableSession(opts.tableId, this.cw, this.verdicts);
    this.sent = new SentLog(opts.tableId);
    this.snapshot = {
      state: this.ps.table,
      hero: -1,
      deadline: null,
      turnMs: 30_000,
      history: [],
      preAction: null,
      shuffling: false,
      online: this.info(),
    };
    // Load the seat key, then connect (on a later tick: a table created and dropped at once, as in
    // React's dev double mount, never dials).
    // Pick up from this browser's checkpoint, if it has one (only newer records are then fetched).
    void Promise.all([this.computer?.signer ?? seatSigner(), this.computer ? null : this.restoreCheckpoint()]).then(([signer]) => {
      this.signer = signer;
      this.pub = signer.pub;
      setTimeout(() => this.connect(), 0);
    });
    if (import.meta.env.DEV && !this.computer) (window as unknown as { __fairpoker?: NetTable }).__fairpoker = this;
    this.loop = setInterval(() => this.housekeeping(), 250);
    if (!this.computer) window.addEventListener('beforeunload', this.onUnload);
  }

  /**
   * Mental poker: while this seat is in a hand it still owes shares for, leaving forfeits the hand,
   * so the browser asks first (spec: "Leaving now forfeits this hand"). A seat that has folded and
   * sent its shares for the rest of the board owes nothing, and can go.
   */
  private onUnload = (e: BeforeUnloadEvent): void => {
    const seat = this.mySeat();
    const hand = this.ps.table.hand;
    const mh = this.ps.mh;
    if (seat === null || !hand || !handInProgress(this.ps.table) || !hand.players[seat]) return;
    if (hand.players[seat]!.folded && mh && hand.phase !== 'DEAL_HOLE' && streetsStillOwed(this.ps.table, mh, seat).length === 0) return;
    e.preventDefault();
    e.returnValue = 'Leaving now forfeits this hand.';
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): TableSnapshot => this.snapshot;

  private get ps(): ProtocolState {
    return this.session.ps;
  }

  /** Everything needed to check this session offline (download it as JSON). */
  exportSession(): SessionFile {
    return this.session.export();
  }

  /** Re-check the whole session from scratch, as verify-cli would. */
  verify(): Promise<VerifyReport> {
    return verifySession(this.session.export(), this.cw);
  }

  // ---- player actions -------------------------------------------------------

  act(action: Action): string | null {
    const seat = this.mySeat();
    const w = this.ps.wait;
    if (seat === null || w?.kind !== 'turn' || w.seat !== seat || this.queue.length) return 'Not your turn';
    if (this.sentFor === w.key) return null;
    const legal = legalActions(this.ps.table, seat);
    if (!legal) return 'Not your turn';
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return 'Reconnecting…';
    this.sentFor = w.key;
    void this.send('ACT', { action }, w.anchorHash);
    return null;
  }

  setPreAction(preAction: PreAction): void {
    // "Call" is for the bet on the screen now.
    this.preCallTo = preAction === 'call' ? (this.snapshot.state.hand?.currentBet ?? null) : null;
    this.update({ preAction });
    this.maybePreAct();
  }

  sitOut(): void {
    void this.send('SIT_OUT', {});
  }

  sitIn(): void {
    void this.send('BACK', {});
  }

  /** Ready check: ready for the next hand. */
  ready(): void {
    void this.send('READY', { hand: this.ps.table.handNumber + 1 });
  }

  /** Ready check tables: not ready after all (before the next hand is dealt). Turns auto ready off too. */
  unready(): void {
    if (this.autoReady) this.setAutoReady(false);
    void this.send('UNREADY', { hand: this.ps.table.handNumber + 1 });
  }

  /** Ready check tables: say ready by itself after every hand (this table, this browser). */
  private autoReady = false;
  /** The hand auto ready last said ready for (once each). */
  private autoReadyFor = 0;
  /** When this screen showed a hand's result: auto ready leaves it up at least RESULT_MIN_MS. */
  private resultShown: { hand: number; at: number } | null = null;
  /** The step that ended practice (everyone back to the buy-in) has been shown. */
  private startShown = false;

  setAutoReady(on: boolean): void {
    this.autoReady = on;
    try {
      if (on) localStorage.setItem(`fairpoker.autoReady.${this.tableId}`, '1');
      else localStorage.removeItem(`fairpoker.autoReady.${this.tableId}`);
    } catch {
      // Storage unavailable: on for this page only.
    }
    this.maybeAutoReady();
    this.refresh();
  }

  /**
   * Auto ready: between hands at a ready check table, once this screen has shown the last hand to
   * the end (so the result is seen), say ready for the next one, once.
   */
  private maybeAutoReady(): void {
    const ps = this.ps;
    const seat = this.mySeat();
    if (!this.autoReady || this.status !== 'live' || seat === null || this.queue.length) return;
    if (!ps.readyCheck || !ps.started || ps.ending || ps.table.hand === null || handInProgress(ps.table)) return;
    const next = ps.table.handNumber + 1;
    if (this.autoReadyFor === next || !notReady(ps).includes(seat)) return;
    // Everyone on auto ready would deal the next hand at once: the result stays up a while first.
    const shown = this.resultShown;
    if (!shown || shown.hand !== ps.table.hand.number || Date.now() - shown.at < RESULT_MIN_MS) return;
    this.autoReadyFor = next;
    // Not sent (e.g. reconnecting): try again on the next round.
    void this.send('READY', { hand: next }).then((sent) => {
      if (!sent && this.autoReadyFor === next) this.autoReadyFor = 0;
    });
  }

  /** Ready check, host: deal now, sitting out whoever isn't ready. */
  dealNow(): void {
    void this.send('DEAL_NOW', {});
  }

  setBlinds(smallBlind: number, bigBlind: number): void {
    void this.send('SET_BLINDS', { smallBlind, bigBlind });
  }

  setPractice(on: boolean): void {
    void this.send('PRACTICE', { on });
  }

  /** Host, at a practice table: start the real game (after the hand in progress). Can't be undone. */
  startRealGame(): void {
    void this.send('PRACTICE', { on: false });
  }

  rebuy(): void {
    void this.send('REBUY', {});
  }

  /** Sit down. Returns why not, if the name is already someone else's at this table. */
  takeSeat(seat: number, name: string): string | null {
    if (this.mySeat() !== null) return null;
    const clean = name.trim().slice(0, 24);
    if (nameTaken(this.ps, clean, this.pub)) return `Someone here is already called ${clean}. If that's you on another device, tap "Already playing on another device?". Otherwise pick another name.`;
    void this.send('JOIN', { name: clean, seat, ...(this.computer ? { computer: true } : {}) });
    return null;
  }

  start(): void {
    void this.send('START', {});
  }

  /** Host: end the game. The hand in progress (if any) is played out; no more are dealt. */
  endGame(): void {
    void this.send('END', {});
  }

  leave(): void {
    if (this.mySeat() !== null) void this.send('LEAVE', {});
  }

  /** On a new device: this seat is mine. The host must allow it. */
  moveSeat(seat: number): void {
    if (this.mySeat() !== null) return;
    void this.send('MOVE_SEAT', { seat });
  }

  /** Host: allow or refuse a seat move. */
  answerMove(pub: string, allow: boolean): void {
    void this.send('ANSWER_MOVE', { pub, allow });
  }

  destroy(): void {
    this.destroyed = true;
    if (!this.computer) window.removeEventListener('beforeunload', this.onUnload);
    clearInterval(this.loop);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    if (this.offerTimer) clearTimeout(this.offerTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.queueTimer) clearTimeout(this.queueTimer);
    if (this.preTimer) clearTimeout(this.preTimer);
    this.ws?.close(1000, 'left');
    this.pendingGet?.resolve(null);
    this.listeners.clear();
  }

  /** Development only: a summary of the true state, for end-to-end tests to compare browsers. */
  debug() {
    const t = this.ps.table;
    return {
      seq: this.ps.lastSeq,
      hand: t.handNumber,
      phase: t.hand?.phase ?? null,
      stacks: t.seats.map((p) => (p ? p.stack : null)),
      chips: t.seats.reduce((sum, p) => sum + (p?.stack ?? 0), 0) + (t.hand && t.hand.phase !== 'COMPLETE' ? t.hand.players.reduce((s, p) => s + (p?.committed ?? 0), 0) : 0),
      seat: this.mySeat(),
      toAct: t.hand?.toAct ?? null,
      queue: this.queue.length,
      status: this.status,
      timeouts: this.timeouts.slice(),
    };
  }

  // ---- connection -----------------------------------------------------------

  private connect(): void {
    if (this.destroyed || this.halt) return;
    const ws = new WebSocket(`${relayUrl()}/tables/${this.tableId}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.helloAt = localClock();
      // Pages: a long backlog comes in parts (an older relay just sends it whole).
      ws.send(JSON.stringify({ t: 'hello', pub: this.pub, since: this.session.chain.length, pages: true }));
    };
    ws.onmessage = (e) => {
      const f = JSON.parse(String(e.data)) as { t: string; [k: string]: unknown };
      // When it arrived, before waiting its turn behind other frames (for the relay clock check).
      f.arrived = localClock();
      // The answer to a fork check can't wait behind the record that is waiting for it.
      if (f.t === 'got') {
        const pending = this.pendingGet;
        if (pending && pending.hash === f.hash) pending.resolve((f.rec as RelayRecord | null) ?? null);
        return;
      }
      this.inbox = this.inbox.then(() => this.onFrame(f)).catch((err) => console.error('[table]', err));
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.destroyed) return;
      this.ws = null;
      // What went out on this connection may never have reached the relay. After reconnecting, a wait
      // that still names this seat is owed again: its message is resent exactly as signed (SentLog,
      // stored hand keys), so a resend can never be a second, different answer.
      this.dutiesDone.clear();
      this.status = 'reconnecting';
      this.refresh();
      const ms = Math.min(5000, 500 * 2 ** this.retry++);
      this.reconnectTimer = setTimeout(() => this.connect(), ms);
    };
  }

  private async onFrame(f: { t: string; [k: string]: unknown }): Promise<void> {
    if (this.halt) return;
    switch (f.t) {
      case 'welcome':
        this.relayPub = f.relayPub as string;
        this.offset = (f.now as number) - Date.now();
        this.timeGuard.reset();
        this.timeGuard.relayTime(f.now as number, this.helloAt);
        return;
      case 'backlog': {
        const recs = f.recs as RelayRecord[];
        // Catching up: jump straight to the present, no animation.
        for (const r of recs) if (!(await this.ingest(r, false))) return;
        // More pages to come: not live yet (nothing is owed or shown until the present).
        if (f.more === true) return;
        this.flushQueue();
        this.maybeCheckpoint();
        this.status = 'live';
        if (this.ps.host === null && recs.length === 0 && this.ps.lastSeq < 0) {
          if (this.create && this.relayPub) {
            const { name, config, heroName, nextHandMs, resume, readyCheck, practice } = this.create;
            await this.send(
              'CREATE',
              {
                name,
                config,
                relayPub: this.relayPub,
                ...(nextHandMs ? { nextHandMs } : {}),
                ...(resume ? { resume } : {}),
                ...(readyCheck ? { readyCheck: true } : {}),
                ...(practice && !resume ? { practice: true } : {}),
                cards: 'mental',
                rules: RULES_VERSION,
              },
              '',
            );
            this.pendingJoin = heroName;
          } else {
            this.missing = true;
          }
        }
        this.create = undefined;
        this.refresh();
        return;
      }
      case 'rec':
        this.missing = false;
        await this.ingest(f.rec as RelayRecord, true, f.arrived as number);
        // The host takes the first seat once the table exists.
        if (this.pendingJoin && this.ps.host === this.pub && this.mySeat() === null) {
          const name = this.pendingJoin;
          this.pendingJoin = null;
          await this.send('JOIN', { name, seat: 0 });
        }
        return;
      case 'presence':
        this.online = new Set(f.online as string[]);
        this.refresh();
        return;
      case 'reject':
        console.warn('[relay] rejected:', f.reason);
        // Whatever it was won't come back as a record: don't wait for it.
        this.timeGuard.forgetSent();
        return;
    }
  }

  /** Sign and send. A decision answered before (e.g. before a reload) gets the same signed message again. */
  private async send<T extends MsgType>(type: T, body: Bodies[T], base?: string, hand?: number): Promise<boolean> {
    const signer = this.signer;
    if (!signer || !this.ws || this.ws.readyState !== WebSocket.OPEN || this.halt) return false;
    // Another version's rules: playing could leave this browser disagreeing with the others on the money.
    if (this.ps.host !== null && this.ps.rules !== RULES_VERSION) return false;
    const w = this.ps.wait;
    const b = base ?? this.session.chain.lastHash;
    const decision = decisionOf(type, b, body, hand ?? this.ps.table.handNumber);
    let env = decision ? this.sent.get(decision) : undefined;
    if (!env) {
      env = await signEnvelope(signer, {
        v: PROTOCOL_VERSION,
        table: this.tableId,
        hand: hand ?? this.ps.table.handNumber,
        base: b,
        type,
        body,
      });
      if (decision) this.sent.put(decision, env);
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ t: 'env', env }));
    // Its round trip bounds the relay's clock; an answer to a wait this seat owes must be stamped
    // before the relay closes the wait.
    const owed = w && DUTIES[type] === w.kind && owes(w, this.mySeat());
    this.timeGuard.sent(env.sig, localClock(), owed ? w.deadline : null);
    return true;
  }

  // ---- records --------------------------------------------------------------

  /** Check a record and apply it. False if processing should stop (gap or halt). */
  private async ingest(rec: RelayRecord, animate: boolean, arrived?: number): Promise<boolean> {
    const before = this.ps;
    let r = await this.session.ingest(rec);
    // Seen live: hold the relay's timestamp to this device's clock. A violation halts the table,
    // which voids the hand (and so whatever the early timeout did).
    if (r.kind === 'applied' && arrived !== undefined) {
      const mine = rec.env && rec.env.pub === this.pub ? rec.env.sig : undefined;
      const bad = this.timeGuard.record(rec.ts, arrived, mine);
      if (bad) r = this.session.haltOnTime(bad.reason, rec);
    }
    if (r.kind === 'dup') return true;
    if (r.kind === 'gap') {
      // Records went missing on the way: reconnect, asking for everything after what we have.
      this.ws?.close();
      return false;
    }
    if (r.kind === 'missingBase') {
      // Someone built on a record we never saw. Ask the relay for it; a conflicting record, or none, is a fork.
      r = await this.session.resolve(r.record, await this.fetch(r.base));
    }
    if (r.kind === 'halted' && this.restoreUnconfirmed) {
      this.abandonCheckpoint();
      return false;
    }
    if (r.kind === 'halted') {
      this.halt = r.halt;
      this.ws?.close(1000, 'halted');
      this.enqueue(r.result.steps);
      this.pump();
      this.refresh();
      return false;
    }
    if (r.kind !== 'applied') return false;
    this.restoreUnconfirmed = false;
    const lastHand = this.ps.handRecords.at(-1)?.record.hand;
    if (lastHand !== undefined) this.verdicts.finished(lastHand);
    // Records are lower bounds on relay time when they arrive: keep the best estimate.
    this.offset = Math.max(this.offset, rec.ts - Date.now());
    for (const st of r.steps) if (st.event.type === 'TIMEOUT') this.timeouts.push(st.event.seat);
    // Cards shown after a hand everyone folded to: into that hand's entry in the history too.
    if (rec.env?.type === 'SHOW_CARDS' && r.outcome === 'APPLY' && this.ps.table.hand) {
      const shown = this.ps.table;
      this.snapshot = { ...this.snapshot, history: this.snapshot.history.map((x) => (x.result.hand === shown.hand!.number ? { ...x, state: shown } : x)) };
    }
    // Catching up (a reload, a reconnect): hands that finished meanwhile go straight into the history.
    if (!animate) {
      for (const st of r.steps) {
        if (st.state.hand?.phase === 'COMPLETE' && st.state.hand.result) this.snapshot = { ...this.snapshot, history: withHand(this.snapshot.history, st.state) };
      }
    }
    if (r.outcome === 'IGNORE' && rec.env?.pub === this.pub) console.warn('[table] your message was ignored:', r.reason);
    // Our DEAL was stamped a moment before the start time: deal again (any other refusal means it's dealt).
    if (r.outcome === 'IGNORE' && rec.env?.pub === this.pub && rec.env.type === 'DEAL' && /too early/.test(r.reason ?? '')) this.dealRefused = true;
    if (animate) this.enqueue(r.steps);
    this.noteChanges(before, animate);
    if (animate) this.pump();
    if (animate) this.maybeCheckpoint();
    this.refresh();
    return true;
  }

  /**
   * Who joined, rebought, is leaving, left or moved in this record. Caught up (a reload): straight
   * into the history. Live: once the screen has shown everything before them, so a notice never
   * gives away a hand's result ("Ben left with $75") while its cards are still being dealt.
   */
  private noteChanges(before: ProtocolState, live: boolean): void {
    const found = tableNotices(before, this.ps);
    if (!found.length) return;
    const hand = this.ps.table.handNumber;
    if (!live) {
      this.keepNotices(hand, found);
      return;
    }
    this.pendingNotices.push({ hand, notices: found, after: this.queue.length });
    this.showDueNotices();
  }

  /** Notices waiting for the steps queued before them to be shown. */
  private pendingNotices: { hand: number; notices: TableNotice[]; after: number }[] = [];

  /** A step was shown (or the queue cleared): show the notices it was holding back. */
  private showDueNotices(): void {
    const due = this.pendingNotices.filter((p) => p.after <= 0);
    if (!due.length) return;
    this.pendingNotices = this.pendingNotices.filter((p) => p.after > 0);
    const found = due.flatMap((p) => p.notices);
    for (const p of due) this.keepNotices(p.hand, p.notices);
    // Ones still up (a moment ago) stay, with these after them.
    const shown = this.liveNotice ? this.liveNotice.notices : [];
    this.liveNotice = { id: this.notices.at(-1)!.id, notices: [...shown, ...found].slice(-3) };
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.liveNotice = null;
      this.refresh();
    }, NOTICE_MS);
    this.refresh();
  }

  private keepNotices(hand: number, found: TableNotice[]): void {
    const first = (this.notices.at(-1)?.id ?? 0) + 1;
    this.notices = [...this.notices, ...found.map((notice, i) => ({ id: first + i, hand, notice }))].slice(-200);
  }

  /** Ask the relay for a record by hash; null if it has none or doesn't answer in time. */
  private fetch(hash: string): Promise<RelayRecord | null> {
    return new Promise((resolve) => {
      const done = (rec: RelayRecord | null) => {
        clearTimeout(timer);
        if (this.pendingGet?.hash === hash) this.pendingGet = null;
        resolve(rec);
      };
      const timer = setTimeout(() => done(null), FORK_CHECK_MS);
      this.pendingGet = { hash, resolve: done };
      this.ws?.send(JSON.stringify({ t: 'get', hash }));
    });
  }

  private holdUntil = 0;

  /** Show queued steps one at a time, waiting before the ones that animate. */
  private pump(): void {
    if (this.queueTimer || !this.queue.length) return;
    const next = this.queue[0]!;
    // Far behind (e.g. a tab in the background): hurry.
    const behind = this.queue.length > 8;
    // The shuffle on the felt plays one full cycle before the deal; it has its own speed-scaled length.
    const type = next.event?.type;
    // The shuffle on the felt plays at least one full cycle (it has been playing while the keys and
    // passes went round).
    const shuffleLeft = Math.max(0, this.shuffleShownAt + shuffleMs() - Date.now());
    let ms = behind ? 0 : type === 'DECK_READY' ? shuffleLeft : type ? (DELAYS[type] ?? 0) * speedFactor() : 0;
    // The deal (or a burn and the street) shown last is still playing on the felt.
    if (!behind) ms = Math.max(ms, this.holdUntil - Date.now());
    // An all-in runout: a beat of suspense before each street.
    if (!behind && type === 'REVEAL' && next.state.hand?.runout) ms = Math.max(0, this.holdUntil - Date.now()) + runoutPauseMs();
    // Practice ends right after a hand: its result stays up a while before the table clears.
    const result = this.resultShown;
    if (!behind && type === 'RESET_STACKS' && result && result.hand === next.state.hand?.number)
      ms = Math.max(ms, result.at + RESULT_MIN_MS - Date.now());
    if (type === 'DECK_READY' && !behind) this.update({ shuffling: true });
    const show = () => {
      this.queueTimer = null;
      const step = this.queue.shift();
      for (const p of this.pendingNotices) p.after--;
      if (step) {
        this.display(step.state, step.event);
        this.showDueNotices();
        const players = step.state.hand?.players.filter(Boolean).length ?? 0;
        if (step.event?.type === 'DEAL_HOLE') this.holdUntil = Date.now() + holeDealMs(players);
        if (step.event?.type === 'REVEAL')
          this.holdUntil =
            Date.now() + (step.state.hand?.runout ? runoutStreetMs(step.event.cards.length) : streetMs(step.event.cards.length));
        // The last cards of a showdown are on the table: a beat before the winner is declared.
        const ev = step.event?.type;
        if ((ev === 'SHOW' || ev === 'MUCK' || ev === 'TIMEOUT') && this.queue[0] && !this.queue[0].event)
          this.holdUntil = Math.max(this.holdUntil, Date.now() + RESULT_BEAT_MS * speedFactor());
      }
      this.pump();
    };
    if (ms <= 0) show();
    else this.queueTimer = setTimeout(show, ms);
  }

  private flushQueue(): void {
    if (this.queueTimer) clearTimeout(this.queueTimer);
    this.queueTimer = null;
    this.queue = [];
    for (const p of this.pendingNotices) p.after = 0;
    this.display(this.ps.table, null);
    this.showDueNotices();
  }

  /** Put a state on screen. */
  private display(state: TableState, event: EngineEvent | null): void {
    const before = this.snapshot.state;
    const patch: Partial<TableSnapshot> = { state };
    if (event?.type === 'RESET_STACKS') this.startShown = true;
    // The shuffle shows from when the deck is due until it has been shuffled on screen.
    if (!event || event.type === 'DECK_READY') patch.shuffling = false;
    const finished = state.hand?.phase === 'COMPLETE' && before.hand?.phase !== 'COMPLETE';
    // Shown finishing (including a result held back a beat after the river, which comes without an
    // event, and the jump to the present after catching up): into the history, once.
    if (finished && state.hand?.result) {
      patch.history = withHand(this.snapshot.history, state);
      this.resultShown = { hand: state.hand.number, at: Date.now() };
      if (event) this.offerShow(state);
    }
    const hero = this.mySeat() ?? -1;
    const heroMoved = event && (event.type === 'ACT' || event.type === 'TIMEOUT') && event.seat === hero;
    if (heroMoved || state.hand?.street !== before.hand?.street || state.hand?.number !== before.hand?.number) {
      patch.preAction = null;
    }
    // Someone raised before your turn: a pre-selected "Call" was for the old bet. Decide again.
    if (this.snapshot.preAction === 'call' && state.hand?.currentBet !== this.preCallTo) patch.preAction = null;
    this.snapshot = { ...this.snapshot, ...patch };
    this.refresh();
  }

  // ---- derived snapshot -----------------------------------------------------

  private mySeat(): number | null {
    return this.pub ? seatOf(this.ps, this.pub) : null;
  }

  private relayNow(): number {
    return Date.now() + this.offset;
  }

  /** Practice has ended on screen and the first real hand hasn't been dealt yet. */
  private withStarting(info: OnlineInfo, shown: TableState, caughtUp: boolean): OnlineInfo {
    const from = this.ps.realFrom ?? 0;
    const starting = from > 0 && (shown.hand?.number ?? 0) < from && (caughtUp || this.startShown);
    return starting ? { ...info, gameStarting: true } : info;
  }

  private info(): OnlineInfo {
    const ps = this.ps;
    const seated = this.mySeat() !== null;
    const offline: number[] = [];
    ps.pubs.forEach((p, seat) => {
      if (p && !this.online.has(p)) offline.push(seat);
    });
    const freeSeats = ps.pubs.map((p, i) => (p === null && !ps.table.seats[i] ? i : -1)).filter((i) => i >= 0);
    // Results as if the game stopped now (a hand in progress counts as void), so they always add up.
    const now = ledgerNow(ps);
    return {
      tableId: this.tableId,
      link: tableLink(this.tableId),
      status: this.status,
      isHost: !!this.pub && ps.host === this.pub,
      started: ps.started,
      seated,
      offline,
      freeSeats,
      canStart: ps.pubs.filter(Boolean).length >= 2,
      readyCheck: ps.readyCheck,
      practice: !!ps.practice,
      goLive: !!ps.goLive,
      realFrom: ps.realFrom ?? 0,
      oneWayPractice: ps.rules >= 7,
      gameStarting: false,
      // Between hands at a ready check table: who the next deal is waiting for.
      waitingForReady:
        ps.readyCheck && ps.started && ps.table.hand !== null && !handInProgress(ps.table) && !ps.halted
          ? notReady(ps)
          : null,
      readyCount: ps.ready.filter((p) => seatOf(ps, p) !== null).length,
      missing: this.missing,
      halt: this.halt
        ? { reason: this.halt.reason, proof: JSON.stringify({ format: 'fairpoker-halt', table: this.tableId, ...this.halt }, null, 2) }
        : null,
      receipts: Object.fromEntries(
        ps.handRecords.map(({ record }) => [
          record.hand,
          { signed: new Set(ps.receipts[record.hand] ?? []).size, players: record.stacks.length },
        ]),
      ),
      ending: ps.ending,
      ended: ps.ending && !handInProgress(ps.table),
      ledger: Object.entries(now)
        .map(([pub, e]) => ({ pub, ...e, net: ledgerNet(e), me: pub === this.pub }))
        .sort((a, b) => b.net - a.net),
      settlement: settle(now).map((t) => ({
        from: now[t.from]!.name,
        to: now[t.to]!.name,
        amount: t.amount,
        fromMe: t.from === this.pub,
        toMe: t.to === this.pub,
      })),
      moves: ps.moves.map((m) => ({
        ...m,
        name: ps.table.seats[m.seat]?.name ?? `Seat ${m.seat + 1}`,
        mine: m.pub === this.pub,
        afterHand: handInProgress(ps.table) && !!ps.table.hand?.players[m.seat],
      })),
      movableSeats: ps.pubs.map((p, i) => (p && p !== ps.host ? i : -1)).filter((i) => i >= 0),
      outdated: ps.host === null || ps.rules === RULES_VERSION ? null : ps.rules > RULES_VERSION ? 'page' : 'table',
      autoReady: this.autoReady,
    };
  }

  /** Mental: put this seat's privately opened hole cards into its own view. */
  private withMine(state: TableState, hero: number): TableState {
    const hand = state.hand;
    const mine = this.myHole;
    const hs = hand?.players[hero];
    if (!hand || !mine || mine.hand !== hand.number || !hs || hs.hole) return state;
    return { ...state, hand: { ...hand, players: hand.players.map((p) => (p && p.seat === hero ? { ...p, hole: mine.cards } : p)) } };
  }

  /** When the seat now choosing to show or muck (as this screen shows it) started choosing. */
  private decidingSince: { hand: number; seat: number; at: number } | null = null;

  /**
   * The showdown choice in progress on this screen, for the ring around that player's name: their
   * own exact 3 s for this player, and for the others 3 s from when this screen showed it was their
   * turn to choose. None in an all-in runout (the hands are turned up anyway).
   */
  private decidingNow(hero: number, state: TableState): TableSnapshot['deciding'] {
    const h = state.hand;
    if (!h || h.phase !== 'SHOWDOWN' || h.runout || h.toAct === null) {
      this.decidingSince = null;
      return null;
    }
    const d = this.decidingSince;
    if (!d || d.hand !== h.number || d.seat !== h.toAct) this.decidingSince = { hand: h.number, seat: h.toAct, at: Date.now() };
    if (h.toAct === hero && this.pick && !this.pick.done) return { seat: hero, deadline: this.pick.endsAt };
    return { seat: h.toAct, deadline: this.decidingSince!.at + SHOWDOWN_CHOICE_MS };
  }

  /** Rebuild the parts of the snapshot that come from the live state. */
  private refresh(): void {
    const hero = this.mySeat() ?? -1;
    const shown = this.snapshot.state;
    const w = this.ps.wait;
    const caughtUp = this.queue.length === 0;
    const turn = caughtUp && w?.kind === 'turn' ? w : null;
    const state = this.withMine(redact(caughtUp ? this.ps.table : shown, hero), hero);
    this.snapshot = {
      ...this.snapshot,
      state,
      hero,
      deadline: turn ? turn.deadline - this.offset : null,
      turnMs: this.ps.table.config.turnTimerMs,
      history: this.snapshot.history.map((h) => ({ ...h, state: this.withMine(redact(h.state, hero), hero) })),
      tableName: this.ps.name,
      online: this.withStarting(this.info(), state, caughtUp),
      notices: this.notices,
      notice: this.liveNotice,
      deciding: this.decidingNow(hero, state),
      showdown:
        this.pick && !this.pick.done && this.ps.wait?.kind === 'show' && this.ps.wait.key === this.pick.key
          ? { suggest: this.pick.suggest, canWin: this.pick.canWin, endsAt: this.pick.endsAt }
          : null,
      showOffer: this.offer && Date.now() < this.offer.endsAt ? this.offer : null,
    };
    for (const l of this.listeners) l();
    this.maybePreAct();
  }

  private update(patch: Partial<TableSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const l of this.listeners) l();
  }

  // ---- clocks ---------------------------------------------------------------

  private housekeeping(): void {
    if (this.halt) return;
    this.signReceipts();
    this.maybeAutoReady();
    const w = this.ps.wait;
    // Waiting on the deck after the pause between hands: the dealer is shuffling.
    const waitingDeck =
      this.status === 'live' &&
      !this.queue.length &&
      ((w?.kind === 'start' && (this.ps.next ? this.resultSeen() : this.relayNow() >= w.readyAt)) || w?.kind === 'keys' || w?.kind === 'pass');
    const deckQueued = this.queue.some((s) => s.event?.type === 'DECK_READY');
    if (waitingDeck && !this.snapshot.shuffling) {
      this.shuffleShownAt = Date.now();
      this.update({ shuffling: true });
    }
    else if (!waitingDeck && !deckQueued && this.snapshot.shuffling) this.update({ shuffling: false });
    // Between hands the next deck may be built with nothing waited for (a ready check still open).
    if (!w && this.ps.next && this.status === 'live') void this.mentalDuties();
    if (!w || this.status !== 'live') return;
    const now = this.relayNow();
    void this.mentalDuties();
    void this.foldShares();
    // Someone's deadline passed: ask the relay for a tick so the timeout takes effect.
    if (now >= w.deadline + TICK_GRACE_MS && Date.now() - this.lastTickAsk >= TICK_RETRY_MS) {
      this.lastTickAsk = Date.now();
      this.ws?.send(JSON.stringify({ t: 'tick' }));
    }
  }

  /** Sign each finished hand's record we were part of (a receipt; it never changes the result). */
  private signReceipts(): void {
    if (this.status !== 'live' || !this.pub) return;
    for (const { hash, record } of this.ps.handRecords.slice(-3)) {
      if (this.receiptSent.has(record.hand) || (this.ps.receipts[record.hand] ?? []).includes(this.pub)) continue;
      if (!record.stacks.some((s) => s.pub === this.pub)) continue;
      this.receiptSent.add(record.hand);
      void this.send('SIGN_HAND', { hand: record.hand, hash });
    }
  }

  /**
   * Mental poker: once this seat has folded, send its tokens for the rest of the board at once, so it
   * owes nothing more this hand and the player can close the app. (While a street's shares are owed
   * right now, those go first, as usual; then the rest.)
   */
  private async foldShares(): Promise<void> {
    if (this.foldBusy || this.status !== 'live') return;
    const seat = this.mySeat();
    const mh = this.ps.mh;
    const t = this.ps.table;
    const w = this.ps.wait;
    if (seat === null || !mh || !handInProgress(t) || !t.hand?.players[seat]?.folded || !mh.order.includes(seat)) return;
    if (w?.kind === 'shares' && w.owed[seat]) return;
    const streets = streetsStillOwed(t, mh, seat);
    if (!streets.length) return;
    const positions = streets.flatMap((st) => streetPositions(mh.order, st)).sort((a, b) => a - b);
    const duty = `fold:${mh.hand}:${positions.join(',')}`;
    if (this.dutiesDone.has(duty)) return;
    this.foldBusy = true;
    try {
      const key = this.loadKey(mh.hand);
      const player = mh.keys.findIndex((k) => k.seat === seat);
      if (!key || player < 0) return;
      const cw = this.cw;
      const h = await this.session.crypto!.handle(mh.hand, mh.deckId);
      const tokens = [];
      for (const position of positions) {
        const tk = await cw.revealToken(h, position, key.secret, player);
        tokens.push({ position, token: b64url(tk.token), proof: b64url(tk.proof) });
      }
      if (await this.send('FOLD_SHARES', { tokens }, undefined, mh.hand)) this.dutiesDone.add(duty);
    } catch (e) {
      console.warn('[table] fold shares failed:', e);
    } finally {
      this.foldBusy = false;
    }
  }

  private loadKey(hand: number): StoredHandKey | null {
    return this.computer ? (this.memoryKeys.get(String(hand)) ?? null) : loadHandKey(this.tableId, hand);
  }

  private saveKey(hand: number, key: StoredHandKey): void {
    if (!this.computer) return saveHandKey(this.tableId, hand, key);
    this.memoryKeys.set(String(hand), key);
    for (const h of this.memoryKeys.keys()) if (Number(h) <= hand - 3) this.memoryKeys.delete(h);
  }

  /** Before connecting: take up this browser's checkpoint of the table, if it holds together. */
  private async restoreCheckpoint(): Promise<void> {
    const saved = await loadCheckpoint(this.tableId);
    if (!saved || this.destroyed) return;
    if (!this.session.restore(saved.cp, saved.records)) {
      void dropCheckpoint(this.tableId);
      return;
    }
    this.restoredFrom = this.savedSeq = saved.cp.seq;
    this.restoreUnconfirmed = true;
    this.savedHand = this.ps.handRecords.at(-1)?.record.hand ?? -1;
    this.notices = saved.notices;
    this.snapshot = { ...this.snapshot, state: this.ps.table, history: saved.history };
    this.refresh();
  }

  /**
   * The relay's records don't fit the checkpoint (the relay's history differs from this browser's
   * copy, or the copy is off): don't trust the copy. Forget it and replay from the start, which
   * checks everything; if the relay really is at fault, that replay halts on it.
   */
  private abandonCheckpoint(): void {
    console.warn('[table] the checkpoint does not fit the relay\'s records: replaying from the start');
    void dropCheckpoint(this.tableId);
    this.session = new TableSession(this.tableId, this.cw, this.verdicts);
    this.restoredFrom = null;
    this.restoreUnconfirmed = false;
    this.savedSeq = 0;
    this.savedHand = -1;
    this.notices = [];
    this.pendingNotices = [];
    this.queue = [];
    this.snapshot = { ...this.snapshot, state: this.ps.table, history: [] };
    this.ws?.close();
  }

  /** After a hand is over: save a checkpoint (in the background), once per hand. */
  private maybeCheckpoint(): void {
    if (this.computer) return;
    const hand = this.ps.handRecords.at(-1)?.record.hand;
    if (hand === undefined || hand === this.savedHand) return;
    const cp = this.session.checkpoint();
    if (!cp) return;
    this.savedHand = hand;
    // The history and notices as they will be once this screen has caught up with the hand.
    const t = this.ps.table;
    const history = t.hand?.phase === 'COMPLETE' && t.hand.result ? withHand(this.snapshot.history, t) : this.snapshot.history;
    let notices = this.notices;
    for (const p of this.pendingNotices) {
      const first = (notices.at(-1)?.id ?? 0) + 1;
      notices = [...notices, ...p.notices.map((notice, i) => ({ id: first + i, hand: p.hand, notice }))].slice(-200);
    }
    const records = this.session.chain.records;
    this.saving = this.saving.then(async () => {
      if (await saveCheckpoint(this.tableId, cp, records, this.savedSeq, history, notices)) this.savedSeq = Math.max(this.savedSeq, cp.seq);
    });
  }

  /**
   * Mental poker: what this browser owes the table right now, done once per decision. The hand
   * key at deal time; a shuffle pass on its turn; reveal tokens for the positions it owes (after
   * folding too); its own hole cards, opened privately; and at showdown, its shares or a muck.
   */
  private async mentalDuties(): Promise<void> {
    if (this.dutyBusy || this.status !== 'live') return;
    const seat = this.mySeat();
    const w = this.ps.wait;
    const mh = this.ps.mh;
    if (seat === null) return;
    this.dutyBusy = true;
    try {
      const cw = this.cw;
      const runner = this.session.crypto!;
      // Our own hole cards, once everyone else's shares for them are in.
      const hand = this.ps.table.hand;
      if (mh && hand && hand.number === mh.hand && hand.phase !== 'SHUFFLE' && hand.phase !== 'DEAL_HOLE' && hand.players[seat] && this.myHole?.hand !== mh.hand) {
        const key = this.loadKey(mh.hand);
        const player = mh.keys.findIndex((k) => k.seat === seat);
        if (key && player >= 0) {
          const h = await runner.handle(mh.hand, mh.deckId);
          const cards: Card[] = [];
          for (const position of holePositions(mh.order, seat)) {
            const t = await cw.revealToken(h, position, key.secret, player);
            cards.push((await cw.unmaskWith(h, position, player, t.token, t.proof)) as Card);
          }
          this.myHole = { hand: mh.hand, cards };
          this.refresh();
        }
      }
      // Between hands (rules 6): our part of the next hand's deck, built while the result is shown.
      const next = this.ps.next;
      if (next && next.mh.order.includes(seat)) {
        const nmh = next.mh;
        if (!nmh.keys.some((k) => k.seat === seat)) {
          const duty = `next-key|${next.anchorHash}`;
          if (!this.dutiesDone.has(duty)) {
            // The same key as for any earlier deck of this hand (one thrown away when the players changed).
            const key = await this.handKey(nmh.hand);
            if (await this.send('HAND_KEY', { publicKey: b64url(key.public), proof: b64url(key.proof) }, next.anchorHash, nmh.hand)) this.dutiesDone.add(duty);
          }
        } else if (nmh.keys.length === nmh.order.length && nmh.order[nmh.passes] === seat) {
          const duty = `next-pass|${next.passBase}`;
          if (!this.dutiesDone.has(duty)) {
            let sent: boolean;
            if (!this.sent.has(`SHUFFLE|${next.passBase}`)) {
              const pass = await cw.shuffle(await runner.sealed(nmh.hand, nmh.deckId));
              sent = await this.send('SHUFFLE', { deck: b64url(pass.deck), proof: b64url(pass.proof) }, next.passBase, nmh.hand);
            } else sent = await this.send('SHUFFLE', { deck: '', proof: '' }, next.passBase, nmh.hand);
            if (sent) this.dutiesDone.add(duty);
          }
        }
      }
      if (!w) return;
      const duty = `${w.key}|${w.anchorHash}`;
      if (this.dutiesDone.has(duty)) return;
      const now = this.relayNow();
      if (w.kind === 'start' && now >= w.readyAt && next?.mh.order.includes(seat)) {
        // The deck was built while the result was up: one player deals it, with a single DEAL. That's
        // the first in the next hand's order who is online (every browser works out the same one),
        // once its screen has played the shuffle. Should it not have dealt by DEAL_ANYWAY_MS after the
        // start time (gone, or its screen stuck), the next online player in order deals, and so on,
        // DEAL_BACKUP_MS apart. Never our hand key here: it is often the very message we sent for
        // the deck (same hand, same base), and would be ignored as a duplicate.
        const online = next.mh.order.filter((s) => {
          const pub = this.ps.pubs[s];
          return !!pub && (pub === this.pub || this.online.has(pub));
        });
        const rank = Math.max(0, online.indexOf(seat));
        const shuffled = this.snapshot.shuffling && !this.queue.length && Date.now() - this.shuffleShownAt >= shuffleMs();
        const due = rank === 0 ? shuffled || now >= w.readyAt + DEAL_ANYWAY_MS : now >= w.readyAt + DEAL_ANYWAY_MS + (rank - 1) * DEAL_BACKUP_MS;
        if (!due) return;
        // Once per start: sent again only if the table refused it (stamped a moment before the start
        // time, as the relay's clock can lag under load; see dealRefused).
        if (this.dealFor === w.anchorHash && !this.dealRefused) return;
        if (this.dealRefused && Date.now() - this.dealSentAt < DEAL_RETRY_MS) return;
        if (await this.send('DEAL', {}, w.anchorHash, w.hand)) {
          this.dealFor = w.anchorHash;
          this.dealRefused = false;
          this.dealSentAt = Date.now();
        }
      } else if ((w.kind === 'start' && now >= w.readyAt && eligibleSeats(this.ps.table).includes(seat)) || (w.kind === 'keys' && w.seats.includes(seat))) {
        const key = await this.handKey(w.hand);
        if (await this.send('HAND_KEY', { publicKey: b64url(key.public), proof: b64url(key.proof) }, w.anchorHash, w.hand)) this.dutiesDone.add(duty);
      } else if (w.kind === 'pass' && w.seat === seat && mh) {
        // The SentLog resends a pass made before (a reload, a lost connection); only make one if there is none.
        let sent: boolean;
        if (!this.sent.has(`SHUFFLE|${w.anchorHash}`)) {
          const h = await runner.sealed(mh.hand, mh.deckId);
          const pass = await cw.shuffle(h);
          sent = await this.send('SHUFFLE', { deck: b64url(pass.deck), proof: b64url(pass.proof) }, w.anchorHash, mh.hand);
        } else sent = await this.send('SHUFFLE', { deck: '', proof: '' }, w.anchorHash, mh.hand);
        if (sent) this.dutiesDone.add(duty);
      } else if ((w.kind === 'shares' && w.owed[seat]) || (w.kind === 'show' && w.seat === seat)) {
        if (!mh) return;
        const positions = w.kind === 'shares' ? w.owed[seat]! : w.positions;
        const resend = this.sent.has(`SHARE|${w.anchorHash}`);
        // At the showdown, the player shows or mucks: their tap, or after a moment the default.
        const choice = w.kind === 'show' && !resend ? this.showdownChoice(w.key, seat) : 'show';
        if (choice === null) return;
        if (resend) {
          // Resends what was signed (a share, or a muck).
          if (await this.send('SHARE', { tokens: [] }, w.anchorHash, mh.hand)) this.dutiesDone.add(duty);
          return;
        }
        if (w.kind === 'show' && choice === 'muck') {
          if (await this.send('MUCK', {}, w.anchorHash, mh.hand)) this.dutiesDone.add(duty);
          return;
        }
        const key = this.loadKey(mh.hand);
        const player = mh.keys.findIndex((k) => k.seat === seat);
        if (!key || player < 0) return; // our key is gone (storage cleared): the deadline will fault us
        const h = await runner.handle(mh.hand, mh.deckId);
        const tokens = [];
        for (const position of positions) {
          const t = await cw.revealToken(h, position, key.secret, player);
          tokens.push({ position, token: b64url(t.token), proof: b64url(t.proof) });
        }
        if (await this.send('SHARE', { tokens }, w.anchorHash, mh.hand)) this.dutiesDone.add(duty);
      }
    } catch (e) {
      console.warn('[table] crypto duty failed:', e);
    } finally {
      this.dutyBusy = false;
    }
  }

  /**
   * Between hands at a table that builds the next deck early: has this screen shown the last result
   * for RESULT_MIN_MS (then the shuffle plays)? Yes if it showed none (the first hand, or caught up
   * from elsewhere).
   */
  private resultSeen(): boolean {
    const hand = this.ps.table.hand;
    const shown = this.resultShown;
    if (!hand || !shown || shown.hand !== hand.number) return true;
    return Date.now() - shown.at >= RESULT_MIN_MS;
  }

  /** The start (its anchor) this browser sent DEAL for, when, and whether the table refused it. */
  private dealFor: string | null = null;
  private dealSentAt = 0;
  private dealRefused = false;

  /** This browser's hand key for `hand` (made once, and kept so a reload can carry on). */
  private async handKey(hand: number): Promise<{ secret: Uint8Array; public: Uint8Array; proof: Uint8Array }> {
    const saved = this.loadKey(hand);
    if (saved) return saved;
    const k = await this.cw.keygen(handContext(this.tableId, hand));
    const key = { secret: k.secret, public: k.public, proof: k.proof };
    this.saveKey(hand, key);
    return key;
  }

  /**
   * The showdown choice for the wait `key`: 'show' or 'muck' once decided (the player's tap, or the
   * default once SHOWDOWN_CHOICE_MS have passed), null while still deciding. The clock starts when
   * this screen has caught up (so the buttons have been up the whole time). In an all-in runout the
   * hands are turned up anyway: no choice.
   */
  private showdownChoice(key: string, seat: number): 'show' | 'muck' | null {
    if (this.ps.table.hand?.runout) return 'show';
    if (this.queue.length) return null;
    // Untouched, a hand is always shown: hiding it takes a tap on Muck (asked first if it could still win).
    if (this.pick?.key !== key) {
      this.pick = { key, choice: null, suggest: 'show', canWin: this.wouldShow(seat), endsAt: Date.now() + SHOWDOWN_CHOICE_MS };
      this.refresh();
      return null;
    }
    const decided = this.pick.choice ?? (Date.now() >= this.pick.endsAt ? this.pick.suggest : null);
    if (decided && !this.pick.done) {
      this.pick.done = true;
      this.refresh();
    }
    return decided;
  }

  /** The showdown choice in progress (if it's this player's turn to show or muck). */
  private pick: { key: string; choice: 'show' | 'muck' | null; suggest: 'show' | 'muck'; canWin: boolean; endsAt: number; done?: boolean } | null = null;

  /** Won without a showdown (everyone else folded): the winner may show, briefly; by default they don't. */
  private offer: { hand: number; endsAt: number } | null = null;
  private offerTimer: ReturnType<typeof setTimeout> | null = null;

  private offerShow(state: TableState): void {
    const seat = this.mySeat();
    const h = state.hand!;
    const hs = seat === null ? null : h.players[seat];
    if (!hs || hs.folded || hs.shown || h.result?.outcome !== 'NORMAL') return;
    if (h.players.some((p) => p && p.seat !== seat && !p.folded)) return;
    // The cards can be opened only until the next hand starts.
    if (this.ps.mh || this.ps.lastMh?.hand !== h.number) return;
    this.offer = { hand: h.number, endsAt: Date.now() + SHOWDOWN_CHOICE_MS };
    if (this.offerTimer) clearTimeout(this.offerTimer);
    this.offerTimer = setTimeout(() => this.keepCardsHidden(), SHOWDOWN_CHOICE_MS);
  }

  /** Show the cards of a hand everyone else folded to. */
  showCards(): void {
    const offer = this.offer;
    const seat = this.mySeat();
    const mh = this.ps.lastMh;
    this.keepCardsHidden();
    if (!offer || seat === null || this.ps.mh || mh?.hand !== offer.hand) return;
    void (async () => {
      try {
        const key = this.loadKey(offer.hand);
        const player = mh.keys.findIndex((k) => k.seat === seat);
        if (!key || player < 0) return;
        // Still the last hand's verified state (no new hand has started): its handle.
        const h = await this.session.crypto!.handle(offer.hand, mh.deckId);
        const cw = this.cw;
        const tokens = [];
        for (const position of holePositions(mh.order, seat)) {
          const t = await cw.revealToken(h, position, key.secret, player);
          tokens.push({ position, token: b64url(t.token), proof: b64url(t.proof) });
        }
        await this.send('SHOW_CARDS', { tokens }, undefined, offer.hand);
      } catch (e) {
        console.warn('[table] showing cards failed:', e);
      }
    })();
  }

  /** Don't show (or the moment passed). */
  keepCardsHidden(): void {
    if (this.offerTimer) clearTimeout(this.offerTimer);
    this.offerTimer = null;
    if (!this.offer) return;
    this.offer = null;
    this.refresh();
  }

  /** The player taps Show or Muck at their turn in a showdown. */
  chooseShowdown(choice: 'show' | 'muck'): void {
    if (!this.pick || this.pick.done) return;
    this.pick.choice = choice;
    void this.mentalDuties();
  }

  /**
   * At showdown: show unless, in every pot this seat is in, someone in that pot has already shown a
   * better hand (in an all-in runout, always show).
   */
  private wouldShow(seat: number): boolean {
    const hand = this.ps.table.hand!;
    const mine = this.myHole?.hand === hand.number ? this.myHole.cards : null;
    if (hand.runout || !mine) return true;
    return couldWinAPot(hand, seat, mine);
  }

  private maybePreAct(): void {
    const pre = this.snapshot.preAction;
    const seat = this.mySeat();
    const w = this.ps.wait;
    if (!pre || seat === null || w?.kind !== 'turn' || w.seat !== seat || this.queue.length || this.preTimer) return;
    const legal = legalActions(this.ps.table, seat);
    if (!legal) return;
    const action: Action | null =
      pre === 'check-fold'
        ? legal.canCheck
          ? { kind: 'check' }
          : { kind: 'fold' }
        : pre === 'check'
          ? legal.canCheck
            ? { kind: 'check' }
            : null
          : pre === 'call'
            ? legal.currentBet === this.preCallTo && !legal.canCheck
              ? { kind: 'call' }
              : null
            : legal.canCheck
              ? { kind: 'check' }
              : { kind: 'call' };
    if (!action) return;
    this.preTimer = setTimeout(() => {
      this.preTimer = null;
      this.act(action);
    }, 250);
  }
}
