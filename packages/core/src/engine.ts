import { type Card, isCard } from './cards.js';
import { evaluate, type HandScore } from './evaluator.js';
import { computePots, splitChips } from './pots.js';
import type {
  Action,
  ActionKind,
  ApplyResult,
  EngineEvent,
  Hand,
  HandResult,
  HandSeat,
  Player,
  PotResult,
  Street,
  TableConfig,
  TableState,
} from './types.js';

/**
 * The game engine: a pure, deterministic reducer. `apply` never mutates its
 * input, never reads a clock and never draws randomness; cards and time arrive
 * as events.
 */

class EngineError extends Error {}

function fail(message: string): never {
  throw new EngineError(message);
}

export const DEFAULT_CONFIG: TableConfig = {
  smallBlind: 10,
  bigBlind: 20,
  ante: 0,
  startingStack: 2000,
  maxSeats: 9,
  turnTimerMs: 30_000,
  cryptoTimerMs: 30_000,
};

export function validateConfig(config: TableConfig): void {
  const ints = ['smallBlind', 'bigBlind', 'ante', 'startingStack', 'maxSeats', 'turnTimerMs', 'cryptoTimerMs'] as const;
  for (const k of ints) {
    if (!Number.isSafeInteger(config[k]) || config[k] < 0) fail(`config.${k} must be a non-negative integer`);
  }
  if (config.maxSeats < 2 || config.maxSeats > 9) fail('config.maxSeats must be 2–9');
  if (config.bigBlind < 1) fail('config.bigBlind must be at least 1');
  if (config.smallBlind > config.bigBlind) fail('small blind cannot exceed big blind');
  if (config.startingStack < 1) fail('config.startingStack must be at least 1');
}

export function createTable(config: TableConfig = DEFAULT_CONFIG): TableState {
  validateConfig(config);
  return {
    config: { ...config },
    seats: Array.from({ length: config.maxSeats }, () => null),
    button: null,
    handNumber: 0,
    hand: null,
  };
}

export function apply(state: TableState, event: EngineEvent): ApplyResult {
  try {
    const draft = structuredClone(state);
    reduce(draft, event);
    return { ok: true, state: draft };
  } catch (e) {
    if (e instanceof EngineError) return { ok: false, error: e.message };
    throw e;
  }
}

/** Like `apply`, but throws on an illegal event. */
export function applyOrThrow(state: TableState, event: EngineEvent): TableState {
  const r = apply(state, event);
  if (!r.ok) throw new Error(`${event.type}: ${r.error}`);
  return r.state;
}

// ---------------------------------------------------------------------------
// Queries

export function handInProgress(state: TableState): boolean {
  return state.hand !== null && state.hand.phase !== 'COMPLETE';
}

/** Seats that would be dealt into a hand started now. */
export function eligibleSeats(state: TableState): number[] {
  const out: number[] = [];
  state.seats.forEach((p, i) => {
    if (p && !p.sittingOut && !p.leaving && p.stack > 0) out.push(i);
  });
  return out;
}

/**
 * The seats the next hand would deal in, from left of its button: its shuffle and deal order, as
 * `START_HAND` would set them now. Empty if it couldn't start (fewer than two eligible).
 */
export function nextDealOrder(state: TableState): number[] {
  const eligible = eligibleSeats(state);
  if (eligible.length < 2) return [];
  const n = state.config.maxSeats;
  const button = nextSeat(state.button ?? n - 1, eligible, n);
  return Array.from({ length: n }, (_, i) => (button + 1 + i) % n).filter((s) => eligible.includes(s));
}

export function canStartHand(state: TableState): boolean {
  return !handInProgress(state) && eligibleSeats(state).length >= 2;
}

/** All chips committed this hand. */
export function potTotal(hand: Hand): number {
  let total = 0;
  for (const p of hand.players) if (p) total += p.committed;
  return total;
}

export interface LegalActions {
  seat: number;
  canCheck: boolean;
  /** Chips needed to call (capped at the stack), 0 when checking is possible. */
  callAmount: number;
  /** True when a call puts the player all-in. */
  callIsAllIn: boolean;
  /** Whether a bet (no bet yet) or raise is allowed. */
  canBetOrRaise: boolean;
  /** True when the aggressive option is a bet rather than a raise. */
  isBet: boolean;
  /** Smallest legal total for a bet or raise (may equal maxTo when short). */
  minTo: number;
  /** Largest legal total: all-in. */
  maxTo: number;
  currentBet: number;
  streetBet: number;
  stack: number;
}

export function legalActions(state: TableState, seat: number): LegalActions | null {
  const hand = state.hand;
  if (!hand || hand.phase !== 'BET' || hand.toAct !== seat) return null;
  const hs = hand.players[seat];
  const player = state.seats[seat];
  if (!hs || !player) return null;
  const maxTo = hs.streetBet + player.stack;
  const toCall = Math.max(0, hand.currentBet - hs.streetBet);
  const callAmount = Math.min(toCall, player.stack);
  const othersCanRespond = hand.players.some((p) => p && p.seat !== seat && !p.folded && !p.allIn);
  const canBetOrRaise =
    maxTo > hand.currentBet && !hand.actedSinceFullRaise.includes(seat) && othersCanRespond;
  return {
    seat,
    canCheck: toCall === 0,
    callAmount,
    callIsAllIn: toCall > 0 && callAmount === player.stack,
    canBetOrRaise,
    isBet: hand.currentBet === 0,
    minTo: Math.min(maxTo, hand.currentBet + hand.minRaise),
    maxTo,
    currentBet: hand.currentBet,
    streetBet: hs.streetBet,
    stack: player.stack,
  };
}

// ---------------------------------------------------------------------------
// Reducer

function reduce(s: TableState, e: EngineEvent): void {
  switch (e.type) {
    case 'SIT':
      return sit(s, e.seat, e.name, e.stack, e.computer);
    case 'LEAVE': {
      const p = playerAt(s, e.seat);
      if (handInProgress(s) && s.hand!.players[e.seat]) p.leaving = true;
      else s.seats[e.seat] = null;
      return;
    }
    case 'SIT_OUT':
      playerAt(s, e.seat).sittingOut = true;
      return;
    case 'SIT_IN': {
      const p = playerAt(s, e.seat);
      p.sittingOut = false;
      p.consecutiveTimeouts = 0;
      return;
    }
    case 'REBUY': {
      const p = playerAt(s, e.seat);
      if (handInProgress(s) && s.hand!.players[e.seat]) fail('cannot rebuy during a hand you are in');
      if (p.stack >= s.config.startingStack) fail('stack is already at or above the starting stack');
      p.stack = s.config.startingStack;
      return;
    }
    case 'RESET_STACKS':
      if (handInProgress(s)) fail('cannot reset stacks during a hand');
      for (const p of s.seats) if (p) p.stack = s.config.startingStack;
      return;
    case 'SET_BLINDS': {
      const next = { smallBlind: e.smallBlind, bigBlind: e.bigBlind };
      validateConfig({ ...s.config, ...next });
      const same = next.smallBlind === s.config.smallBlind && next.bigBlind === s.config.bigBlind;
      if (same && !s.nextBlinds) fail('those are the blinds already');
      s.nextBlinds = same ? null : next;
      return;
    }
    case 'START_HAND':
      return startHand(s);
    case 'DECK_READY':
      return deckReady(s);
    case 'DEAL_HOLE':
      return dealHole(s, e.holes);
    case 'ACT':
      return act(s, e.seat, e.action, false);
    case 'REVEAL':
      return reveal(s, e.cards);
    case 'SHOW':
      return show(s, e.seat, e.cards);
    case 'MUCK':
      return muck(s, e.seat);
    case 'TIMEOUT':
      return timeout(s, e.seat);
    case 'FAULT':
      return fault(s, e.seats, e.reason);
    case 'VOID': {
      const hand = activeHand(s);
      hand.log.push({ t: 'fault', seats: [], reason: e.reason });
      for (const p of handSeats(hand)) s.seats[p.seat]!.stack = p.startStack;
      complete(s, { outcome: 'VOID', faultSeats: [], reason: e.reason, pots: [] });
      return;
    }
    default: {
      const never: never = e;
      fail(`unknown event ${JSON.stringify(never)}`);
    }
  }
}

function checkSeatIndex(s: TableState, seat: number): void {
  if (!Number.isInteger(seat) || seat < 0 || seat >= s.config.maxSeats) fail(`bad seat ${seat}`);
}

function playerAt(s: TableState, seat: number): Player {
  checkSeatIndex(s, seat);
  const p = s.seats[seat];
  if (!p) fail(`seat ${seat} is empty`);
  return p;
}

function activeHand(s: TableState): Hand {
  if (!s.hand || s.hand.phase === 'COMPLETE') fail('no hand in progress');
  return s.hand;
}

function sit(s: TableState, seat: number, name: string, stack?: number, computer?: boolean): void {
  checkSeatIndex(s, seat);
  if (s.seats[seat]) fail(`seat ${seat} is taken`);
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 24) fail('name must be 1–24 characters');
  if (stack !== undefined && !(Number.isSafeInteger(stack) && stack >= 0)) fail('bad stack');
  s.seats[seat] = {
    name: trimmed,
    stack: stack ?? s.config.startingStack,
    sittingOut: false,
    consecutiveTimeouts: 0,
    leaving: false,
    // Only when set, so a table of people has exactly the state it always had.
    ...(computer === true ? { computer: true as const } : {}),
  };
}

/** Next seat clockwise after `from` that is in `candidates`. */
function nextSeat(from: number, candidates: readonly number[], n: number): number {
  for (let i = 1; i <= n; i++) {
    const seat = (from + i) % n;
    if (candidates.includes(seat)) return seat;
  }
  fail('no candidate seat');
}

/** Seats clockwise starting just after `from` (all seat indices). */
function clockwiseFrom(from: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => (from + 1 + i) % n);
}

function handSeats(hand: Hand): HandSeat[] {
  return hand.players.filter((p): p is HandSeat => p !== null);
}

function startHand(s: TableState): void {
  if (handInProgress(s)) fail('a hand is already in progress');
  const eligible = eligibleSeats(s);
  if (eligible.length < 2) fail('need at least two players ready');
  if (s.nextBlinds) {
    s.config = { ...s.config, ...s.nextBlinds };
    s.nextBlinds = null;
  }
  const n = s.config.maxSeats;
  const button = nextSeat(s.button ?? n - 1, eligible, n);
  let sb: number | null;
  let bb: number;
  if (eligible.length === 2) {
    sb = button;
    bb = nextSeat(button, eligible, n);
  } else {
    sb = nextSeat(button, eligible, n);
    bb = nextSeat(sb, eligible, n);
  }
  s.handNumber += 1;
  const players: (HandSeat | null)[] = Array.from({ length: n }, () => null);
  for (const seat of eligible) {
    players[seat] = {
      seat,
      name: s.seats[seat]!.name,
      startStack: s.seats[seat]!.stack,
      folded: false,
      allIn: false,
      streetBet: 0,
      committed: 0,
      hole: null,
      shown: null,
      mucked: false,
      lastAction: null,
    };
  }
  s.hand = {
    number: s.handNumber,
    button,
    sb,
    bb,
    phase: 'SHUFFLE',
    street: 'preflop',
    players,
    board: [],
    toAct: null,
    currentBet: 0,
    minRaise: s.config.bigBlind,
    needsToAct: [],
    actedSinceFullRaise: [],
    aggressor: null,
    showdownQueue: [],
    runout: false,
    log: [{ t: 'start', hand: s.handNumber, button }],
    result: null,
  };
  s.button = button;
}

/** Move chips from a player's stack into the pot. `toStreet` adds them to the street bet. */
function post(s: TableState, hs: HandSeat, amount: number, toStreet: boolean): number {
  const player = s.seats[hs.seat]!;
  const paid = Math.min(amount, player.stack);
  player.stack -= paid;
  hs.committed += paid;
  if (toStreet) hs.streetBet += paid;
  if (player.stack === 0) hs.allIn = true;
  return paid;
}

function deckReady(s: TableState): void {
  const hand = activeHand(s);
  if (hand.phase !== 'SHUFFLE') fail('not shuffling');
  const { ante, smallBlind, bigBlind } = s.config;
  if (ante > 0) {
    for (const hs of handSeats(hand)) {
      const paid = post(s, hs, ante, false);
      hand.log.push({ t: 'post', seat: hs.seat, kind: 'ante', amount: paid });
    }
  }
  if (hand.sb !== null) {
    const hs = hand.players[hand.sb]!;
    const paid = post(s, hs, smallBlind, true);
    hs.lastAction = { kind: 'sb', amount: paid };
    hand.log.push({ t: 'post', seat: hand.sb, kind: 'sb', amount: paid });
  }
  const bbSeat = hand.players[hand.bb]!;
  const paid = post(s, bbSeat, bigBlind, true);
  bbSeat.lastAction = { kind: 'bb', amount: paid };
  hand.log.push({ t: 'post', seat: hand.bb, kind: 'bb', amount: paid });
  hand.currentBet = Math.max(bigBlind, ...handSeats(hand).map((p) => p.streetBet));
  hand.minRaise = bigBlind;
  hand.phase = 'DEAL_HOLE';
}

/** Known cards in play (board plus known hole cards). */
function knownCards(hand: Hand): Card[] {
  const out = [...hand.board];
  for (const p of handSeats(hand)) if (p.hole) out.push(...p.hole);
  return out;
}

function checkNewCards(hand: Hand, cards: readonly Card[], count: number): void {
  if (cards.length !== count) fail(`expected ${count} cards, got ${cards.length}`);
  const seen = new Set(knownCards(hand));
  for (const c of cards) {
    if (!isCard(c)) fail(`not a card: ${String(c)}`);
    if (seen.has(c)) fail('duplicate card');
    seen.add(c);
  }
}

function dealHole(s: TableState, holes: readonly (Card[] | null)[]): void {
  const hand = activeHand(s);
  if (hand.phase !== 'DEAL_HOLE') fail('not dealing hole cards');
  if (holes.length !== s.config.maxSeats) fail('holes must have one entry per seat');
  holes.forEach((h, seat) => {
    const hs = hand.players[seat];
    if (!hs) {
      if (h !== null) fail(`seat ${seat} is not in the hand`);
      return;
    }
    if (h === null) return;
    checkNewCards(hand, h, 2);
    hs.hole = [...h];
  });
  startBetting(s, 'preflop');
}

function liveSeats(hand: Hand): HandSeat[] {
  return handSeats(hand).filter((p) => !p.folded);
}

function activeSeats(hand: Hand): HandSeat[] {
  return handSeats(hand).filter((p) => !p.folded && !p.allIn);
}

function startBetting(s: TableState, street: Street): void {
  const hand = s.hand!;
  const n = s.config.maxSeats;
  hand.street = street;
  hand.phase = 'BET';
  hand.actedSinceFullRaise = [];
  hand.aggressor = null;
  const active = activeSeats(hand);
  const needs = active.map((p) => p.seat);
  const someoneMustAct =
    active.length >= 2 || (active.length === 1 && active[0]!.streetBet < hand.currentBet);
  if (!someoneMustAct) {
    closeRound(s);
    return;
  }
  hand.needsToAct = needs;
  hand.toAct = nextSeat(street === 'preflop' ? hand.bb : hand.button, needs, n);
}

function act(s: TableState, seat: number, action: Action, isTimeout: boolean): void {
  const hand = activeHand(s);
  const legal = legalActions(s, seat);
  if (!legal) fail(hand.phase === 'BET' ? 'not your turn' : 'no betting now');
  const hs = hand.players[seat]!;
  const player = s.seats[seat]!;
  const before = hs.committed;
  let kind: ActionKind = action.kind;

  switch (action.kind) {
    case 'fold':
      hs.folded = true;
      break;
    case 'check':
      if (!legal.canCheck) fail('cannot check facing a bet');
      break;
    case 'call':
      if (legal.canCheck) fail('nothing to call');
      post(s, hs, legal.callAmount, true);
      break;
    case 'bet':
    case 'raise': {
      if (action.kind === 'bet' && !legal.isBet) fail('there is already a bet; raise instead');
      if (action.kind === 'raise' && legal.isBet) fail('there is no bet to raise; bet instead');
      if (!legal.canBetOrRaise) fail('cannot raise now');
      const to = action.to;
      if (!Number.isSafeInteger(to)) fail('amount must be an integer');
      if (to > legal.maxTo) fail('not enough chips');
      if (to < legal.minTo) fail(`minimum is ${legal.minTo}`);
      raiseTo(s, hs, to);
      if (player.stack === 0) kind = 'allin';
      break;
    }
    case 'allin': {
      const to = legal.maxTo;
      if (to <= hand.currentBet) {
        post(s, hs, player.stack, true);
      } else {
        if (!legal.canBetOrRaise) fail('cannot raise now; call instead');
        raiseTo(s, hs, to);
      }
      break;
    }
    default:
      fail('unknown action');
  }

  if (!isTimeout) player.consecutiveTimeouts = 0;
  const amount = hs.committed - before;
  hs.lastAction = { kind: isTimeout ? 'timeout' : kind, amount: hs.streetBet };
  if (isTimeout && kind !== 'fold') hs.lastAction = { kind: 'check', amount: 0 };
  hand.log.push({ t: 'act', seat, kind, amount, to: hs.streetBet, ...(isTimeout ? { timeout: true } : {}) });

  hand.needsToAct = hand.needsToAct.filter((x) => x !== seat);
  if (!hand.actedSinceFullRaise.includes(seat)) hand.actedSinceFullRaise.push(seat);
  afterAction(s, seat);
}

function raiseTo(s: TableState, hs: HandSeat, to: number): void {
  const hand = s.hand!;
  const previous = hand.currentBet;
  post(s, hs, to - hs.streetBet, true);
  const increment = to - previous;
  if (increment >= hand.minRaise) {
    hand.minRaise = increment;
    hand.actedSinceFullRaise = [hs.seat];
  }
  hand.currentBet = to;
  hand.aggressor = hs.seat;
  hand.needsToAct = activeSeats(hand)
    .map((p) => p.seat)
    .filter((x) => x !== hs.seat);
}

function afterAction(s: TableState, from: number): void {
  const hand = s.hand!;
  if (liveSeats(hand).length === 1) {
    hand.toAct = null;
    hand.needsToAct = [];
    settle(s);
    return;
  }
  hand.needsToAct = hand.needsToAct.filter((x) => {
    const p = hand.players[x]!;
    return !p.folded && !p.allIn;
  });
  if (hand.needsToAct.length === 0) {
    closeRound(s);
    return;
  }
  hand.toAct = nextSeat(from, hand.needsToAct, s.config.maxSeats);
}

const NEXT_STREET: Record<Exclude<Street, 'river'>, Street> = {
  preflop: 'flop',
  flop: 'turn',
  turn: 'river',
};

const STREET_CARDS: Record<Street, number> = { preflop: 0, flop: 3, turn: 1, river: 1 };

function closeRound(s: TableState): void {
  const hand = s.hand!;
  for (const p of handSeats(hand)) {
    p.streetBet = 0;
    if (!p.folded) p.lastAction = null;
  }
  hand.currentBet = 0;
  hand.minRaise = s.config.bigBlind;
  hand.needsToAct = [];
  hand.actedSinceFullRaise = [];
  hand.toAct = null;
  if (hand.street === 'river') {
    startShowdown(s);
    return;
  }
  hand.aggressor = null;
  hand.street = NEXT_STREET[hand.street];
  hand.phase = 'REVEAL';
  // Nobody can bet any more but cards are still to come: everyone still in shows now, and then the
  // board runs out.
  if (!hand.runout && liveSeats(hand).length >= 2 && activeSeats(hand).length <= 1) {
    hand.runout = true;
    hand.showdownQueue = showdownOrder(s);
    hand.phase = 'SHOWDOWN';
    advanceShowdown(s);
  }
}

/** Who shows first: the last aggressor if still in, else the first live seat left of the button, then clockwise. */
function showdownOrder(s: TableState): number[] {
  const hand = s.hand!;
  const n = s.config.maxSeats;
  const live = liveSeats(hand).map((p) => p.seat);
  const first =
    hand.aggressor !== null && live.includes(hand.aggressor) ? hand.aggressor : nextSeat(hand.button, live, n);
  return [first, ...clockwiseFrom(first, n).filter((x) => x !== first && live.includes(x))];
}

function reveal(s: TableState, cards: readonly Card[]): void {
  const hand = activeHand(s);
  if (hand.phase !== 'REVEAL') fail('not waiting for board cards');
  checkNewCards(hand, cards, STREET_CARDS[hand.street]);
  hand.board.push(...cards);
  hand.log.push({ t: 'street', street: hand.street, cards: [...cards] });
  startBetting(s, hand.street);
}

function startShowdown(s: TableState): void {
  const hand = s.hand!;
  hand.showdownQueue = showdownOrder(s);
  hand.phase = 'SHOWDOWN';
  advanceShowdown(s);
}

/**
 * At showdown: could `hole` still win (or split) any pot this seat is in? It can't only when, in
 * every one of its pots, someone in that same pot has already shown a better hand. A hand shown
 * by a player who isn't in a side pot says nothing about that side pot.
 */
export function couldWinAPot(hand: Hand, seat: number, hole: readonly Card[]): boolean {
  if (hand.board.length !== 5) return true;
  const mine = evaluate([...hole, ...hand.board]);
  return computePots(hand.players).some(
    (pot) =>
      pot.eligible.includes(seat) &&
      !pot.eligible.some((o) => {
        const p = hand.players[o];
        return o !== seat && p && !p.mucked && p.shown && evaluate([...p.shown, ...hand.board]) > mine;
      }),
  );
}

/** True when every other seat this seat could beat for a pot has mucked. */
function uncontested(hand: Hand, seat: number): boolean {
  for (const pot of computePots(hand.players)) {
    if (!pot.eligible.includes(seat)) continue;
    if (pot.eligible.some((o) => o !== seat && !hand.players[o]!.mucked)) return false;
  }
  return true;
}

function advanceShowdown(s: TableState): void {
  const hand = s.hand!;
  while (hand.showdownQueue.length > 0) {
    const seat = hand.showdownQueue[0]!;
    const hs = hand.players[seat]!;
    // Already shown (or mucked) when the hands were turned up for the runout.
    if (hs.shown || hs.mucked || uncontested(hand, seat)) {
      hand.showdownQueue.shift();
      continue;
    }
    hand.toAct = seat;
    return;
  }
  hand.toAct = null;
  // Hands turned up for an all-in: now the rest of the board.
  if (hand.runout && hand.board.length < 5) {
    hand.phase = 'REVEAL';
    return;
  }
  settle(s);
}

function show(s: TableState, seat: number, cards: readonly Card[]): void {
  const hand = activeHand(s);
  if (hand.phase !== 'SHOWDOWN' || hand.toAct !== seat) fail('not your turn to show');
  const hs = hand.players[seat]!;
  if (cards.length !== 2 || !cards.every(isCard) || cards[0] === cards[1]) fail('show exactly two cards');
  if (hs.hole) {
    if (!cards.every((c) => hs.hole!.includes(c))) fail('shown cards do not match the hole cards');
  } else {
    const others = knownCards(hand);
    if (cards.some((c) => others.includes(c))) fail('shown card is already in play');
    hs.hole = [...cards];
  }
  hs.shown = [...cards];
  hand.showdownQueue.shift();
  hand.log.push({ t: 'show', seat, cards: [...cards] });
  advanceShowdown(s);
}

function muck(s: TableState, seat: number): void {
  const hand = activeHand(s);
  if (hand.phase !== 'SHOWDOWN' || hand.toAct !== seat) fail('not your turn to show');
  hand.players[seat]!.mucked = true;
  hand.showdownQueue.shift();
  hand.log.push({ t: 'muck', seat });
  advanceShowdown(s);
}

function timeout(s: TableState, seat: number): void {
  const hand = activeHand(s);
  if (hand.toAct !== seat) fail('that seat is not being waited on');
  const player = s.seats[seat]!;
  player.consecutiveTimeouts += 1;
  if (player.consecutiveTimeouts >= 3) player.sittingOut = true;
  if (hand.phase === 'SHOWDOWN') {
    muck(s, seat);
    return;
  }
  const legal = legalActions(s, seat);
  if (!legal) fail('no action pending');
  act(s, seat, legal.canCheck ? { kind: 'check' } : { kind: 'fold' }, true);
}

/** Clockwise order starting left of the button, for odd chips. */
function oddChipOrder(s: TableState): number[] {
  return clockwiseFrom(s.hand!.button, s.config.maxSeats);
}

function settle(s: TableState): void {
  const hand = s.hand!;
  const order = oddChipOrder(s);
  const potResults: PotResult[] = [];
  for (const pot of computePots(hand.players)) {
    let claimants = pot.eligible.filter((x) => !hand.players[x]!.mucked);
    if (claimants.length === 0) {
      // Everyone in this (side) pot mucked, e.g. the last seat mucked to
      // concede a different pot. Nobody can concede to nobody: the pot goes to
      // the seat that held on longest (mucked last).
      const muckOrder = hand.log.flatMap((l) => (l.t === 'muck' ? [l.seat] : []));
      const last = Math.max(...pot.eligible.map((x) => muckOrder.lastIndexOf(x)));
      claimants = [muckOrder[last]!];
    }
    let winners: number[];
    let best: HandScore | null = null;
    if (claimants.length === 1) {
      winners = claimants;
    } else {
      if (hand.board.length !== 5) fail('showdown before the board is complete');
      const scored = claimants.map((seat) => {
        const shown = hand.players[seat]!.shown;
        if (!shown) fail(`seat ${seat} reached settlement without showing`);
        return { seat, score: evaluate([...shown, ...hand.board]) };
      });
      best = Math.max(...scored.map((x) => x.score));
      winners = scored.filter((x) => x.score === best).map((x) => x.seat);
    }
    const shares = splitChips(pot.amount, winners, order);
    for (const [seat, amount] of shares) s.seats[seat]!.stack += amount;
    potResults.push({
      amount: pot.amount,
      eligible: pot.eligible,
      winners: [...shares].map(([seat, amount]) => ({ seat, amount })),
      score: best,
    });
  }
  complete(s, { outcome: 'NORMAL', faultSeats: [], reason: null, pots: potResults });
}

function fault(s: TableState, seats: readonly number[], reason: string): void {
  const hand = activeHand(s);
  if (seats.length === 0) fail('fault needs at least one seat');
  const faulty = [...new Set(seats)].sort((a, b) => a - b);
  for (const seat of faulty) if (!hand.players[seat]) fail(`seat ${seat} is not in the hand`);
  hand.log.push({ t: 'fault', seats: faulty, reason });
  for (const seat of faulty) s.seats[seat]!.sittingOut = true;
  hand.toAct = null;
  hand.needsToAct = [];

  const restore = () => {
    for (const p of handSeats(hand)) s.seats[p.seat]!.stack = p.startStack;
  };

  if (hand.phase === 'SHUFFLE') {
    restore();
    complete(s, { outcome: 'VOID', faultSeats: faulty, reason, pots: [] });
    return;
  }

  const live = handSeats(hand).filter((p) => !p.folded && !faulty.includes(p.seat));
  if (live.length === 0) {
    restore();
    complete(s, { outcome: 'VOID', faultSeats: faulty, reason, pots: [] });
    return;
  }

  const maxLive = Math.max(...live.map((p) => p.committed));
  let pool = 0;
  for (const p of handSeats(hand)) {
    const player = s.seats[p.seat]!;
    if (faulty.includes(p.seat)) {
      // A seat still in the hand pays what it would have had to put in to see it through. A seat
      // that had already folded (e.g. timed out after dropping) had nothing more at stake: it loses
      // only what it put in, like any fold.
      const penalty = p.folded ? p.committed : Math.min(p.startStack, Math.max(p.committed, maxLive, s.config.bigBlind));
      player.stack -= penalty - p.committed; // committed chips are already off the stack
      pool += penalty;
    } else if (p.folded) {
      pool += p.committed;
    } else {
      player.stack += p.committed; // refund
    }
  }
  const shares = splitChips(
    pool,
    live.map((p) => p.seat),
    oddChipOrder(s),
  );
  for (const [seat, amount] of shares) s.seats[seat]!.stack += amount;
  complete(s, {
    outcome: 'FORFEIT',
    faultSeats: faulty,
    reason,
    pots: [
      {
        amount: pool,
        eligible: live.map((p) => p.seat),
        winners: [...shares].map(([seat, amount]) => ({ seat, amount })),
        score: null,
      },
    ],
  });
}

function complete(s: TableState, partial: Omit<HandResult, 'hand' | 'net'>): void {
  const hand = s.hand!;
  const net = Array.from({ length: s.config.maxSeats }, (_, seat) => {
    const p = hand.players[seat];
    return p ? s.seats[seat]!.stack - p.startStack : 0;
  });
  hand.result = { hand: hand.number, net, ...partial };
  hand.phase = 'COMPLETE';
  hand.toAct = null;
  hand.showdownQueue = [];
  s.seats.forEach((p, seat) => {
    if (p?.leaving) s.seats[seat] = null;
  });
}
