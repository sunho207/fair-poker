import type { Card } from './cards.js';
import type { HandScore } from './evaluator.js';

export interface TableConfig {
  smallBlind: number;
  bigBlind: number;
  /** 0 for no ante. */
  ante: number;
  startingStack: number;
  /** 2–9. */
  maxSeats: number;
  turnTimerMs: number;
  cryptoTimerMs: number;
}

export interface Player {
  name: string;
  stack: number;
  /** Not dealt in until they sit back in. */
  sittingOut: boolean;
  consecutiveTimeouts: number;
  /** Leaves the table when the current hand ends. */
  leaving: boolean;
  /** A computer player (run by someone's browser). Absent for people. */
  computer?: true;
}

export type Phase =
  /** Waiting for the deck (the shuffle protocol). No chips committed yet. */
  | 'SHUFFLE'
  /** Blinds posted, waiting for hole cards. */
  | 'DEAL_HOLE'
  | 'BET'
  /** Waiting for the next street's board cards. */
  | 'REVEAL'
  | 'SHOWDOWN'
  | 'COMPLETE';

export type Street = 'preflop' | 'flop' | 'turn' | 'river';

export type ActionKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

export type Action =
  | { kind: 'fold' }
  | { kind: 'check' }
  | { kind: 'call' }
  /** `to` is the player's total bet on this street after the action. */
  | { kind: 'bet'; to: number }
  | { kind: 'raise'; to: number }
  | { kind: 'allin' };

export interface HandSeat {
  seat: number;
  /** The player's name when the hand began (their seat may be gone by the time it's shown). */
  name: string;
  startStack: number;
  folded: boolean;
  allIn: boolean;
  /** Chips put in on the current street. */
  streetBet: number;
  /** Chips put in this hand, all streets including antes and blinds. */
  committed: number;
  /** Hole cards, or null where this client doesn't know them. */
  hole: Card[] | null;
  /** Cards opened at showdown. */
  shown: Card[] | null;
  mucked: boolean;
  /** Last action on the current street, for display. */
  lastAction: { kind: ActionKind | 'sb' | 'bb' | 'ante' | 'timeout'; amount: number } | null;
}

export type LogEntry =
  | { t: 'start'; hand: number; button: number }
  | { t: 'post'; seat: number; kind: 'sb' | 'bb' | 'ante'; amount: number }
  | { t: 'act'; seat: number; kind: ActionKind; amount: number; to: number; timeout?: boolean }
  | { t: 'street'; street: Street; cards: Card[] }
  | { t: 'show'; seat: number; cards: Card[] }
  | { t: 'muck'; seat: number }
  | { t: 'fault'; seats: number[]; reason: string };

export interface Hand {
  number: number;
  button: number;
  sb: number | null;
  bb: number;
  phase: Phase;
  street: Street;
  /** Indexed by seat; null for seats not dealt in. */
  players: (HandSeat | null)[];
  board: Card[];
  /** Seat whose move it is (betting or showdown), or null. */
  toAct: number | null;
  /** Highest street bet the others must match. */
  currentBet: number;
  /** Size of the last full raise on this street (the minimum raise increment). */
  minRaise: number;
  /** Seats that still owe an action before the street closes. */
  needsToAct: number[];
  /** Seats that acted since the last full raise; they may not re-raise an incomplete raise. */
  actedSinceFullRaise: number[];
  /** Last seat to bet or raise on the current street. */
  aggressor: number | null;
  /** Remaining seats to show or muck, in order. */
  showdownQueue: number[];
  /**
   * All-in runout: betting closed with at least one player all-in and at most one who could still
   * bet. Every remaining hand is turned face up first (the tournament rule), then the board is run out.
   */
  runout: boolean;
  log: LogEntry[];
  result: HandResult | null;
}

export interface PotResult {
  amount: number;
  /** Seats that could win this pot (not folded, contributed to it). */
  eligible: number[];
  winners: { seat: number; amount: number }[];
  /** Score of the winning hand, or null if won uncontested. */
  score: HandScore | null;
}

export interface HandResult {
  hand: number;
  outcome: 'NORMAL' | 'VOID' | 'FORFEIT';
  faultSeats: number[];
  reason: string | null;
  pots: PotResult[];
  /** Indexed by seat: chips won (+) or lost (−) this hand. */
  net: number[];
}

export interface TableState {
  config: TableConfig;
  /** Blinds the host set for the next hand: they replace config's when it's dealt. */
  nextBlinds?: { smallBlind: number; bigBlind: number } | null;
  /** Indexed by seat. */
  seats: (Player | null)[];
  /** Button of the last hand, or null before the first. */
  button: number | null;
  handNumber: number;
  /** The current or most recently completed hand. */
  hand: Hand | null;
}

export type EngineEvent =
  /** `stack` restores a stack (resuming a session); default the starting stack. */
  | { type: 'SIT'; seat: number; name: string; stack?: number; computer?: boolean }
  | { type: 'LEAVE'; seat: number }
  | { type: 'SIT_OUT'; seat: number }
  | { type: 'SIT_IN'; seat: number }
  /** Top a busted player back up to the starting stack (between hands). */
  | { type: 'REBUY'; seat: number }
  /** Everyone seated back to the starting stack (between hands): practice is over, the real game starts. */
  | { type: 'RESET_STACKS' }
  /** Blinds from the next hand on (the one in progress keeps its own); the current ones cancel a change. */
  | { type: 'SET_BLINDS'; smallBlind: number; bigBlind: number }
  | { type: 'START_HAND' }
  /** The shuffle finished: post blinds and move to dealing. */
  | { type: 'DECK_READY' }
  /** Hole cards by seat; null where this client doesn't know them. */
  | { type: 'DEAL_HOLE'; holes: (Card[] | null)[] }
  | { type: 'ACT'; seat: number; action: Action }
  | { type: 'REVEAL'; cards: Card[] }
  | { type: 'SHOW'; seat: number; cards: Card[] }
  | { type: 'MUCK'; seat: number }
  /** The seat to act ran out of time (relay time has passed its deadline). */
  | { type: 'TIMEOUT'; seat: number }
  /** Seats that failed a protocol obligation. */
  | { type: 'FAULT'; seats: number[]; reason: string }
  /** End the hand with no result, nobody at fault (e.g. the relay misbehaved): stacks restored. */
  | { type: 'VOID'; reason: string };

export type ApplyResult = { ok: true; state: TableState } | { ok: false; error: string };
