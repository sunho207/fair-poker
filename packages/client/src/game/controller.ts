import type { Action, HandResult, SessionFile, TableNotice, TableState, VerifyReport } from '@fairpoker/core';
import type { OnlineInfo } from './netTable';

/** What the table screen talks to: an online mental poker table (`NetTable`). */

/**
 * A move chosen before your turn. 'call' calls the bet as it stood when it was chosen and is
 * dropped if the bet changes (a raise comes first); 'call-any' calls whatever it has become.
 */
export type PreAction = 'check-fold' | 'check' | 'call' | 'call-any' | null;

export interface TableSnapshot {
  state: TableState;
  /** The local player's seat. */
  hero: number;
  /** Epoch ms when the seat to act times out, or null. */
  deadline: number | null;
  /** Total turn time for the current deadline (for the ring). */
  turnMs: number;
  /** Completed hands, newest first. */
  history: { result: HandResult; state: TableState }[];
  preAction: PreAction;
  /** Shown while the deck is being shuffled. */
  shuffling: boolean;
  /** Connection, seating and host details. */
  online?: OnlineInfo | null;
  /** The table's own name. */
  tableName?: string;
  /** Joins, rebuys, leaves and seat moves so far, oldest first, with the hand number they came during or after. */
  notices?: { id: number; hand: number; notice: TableNotice }[];
  /** Ones that just happened, shown to everyone for a few seconds. */
  notice?: { id: number; notices: TableNotice[] } | null;
  /** This player's turn to show or muck at a showdown: what happens at `endsAt` (epoch ms) unless they choose. */
  showdown?: { suggest: 'show' | 'muck'; canWin: boolean; endsAt: number } | null;
  /** Whoever is choosing to show or muck right now (on this screen), and when their 3 s run out (epoch ms). */
  deciding?: { seat: number; deadline: number } | null;
  /** This player won a hand everyone else folded to: they may show their cards until `endsAt`. */
  showOffer?: { hand: number; endsAt: number } | null;
}

export interface TableController {
  subscribe(listener: () => void): () => void;
  getSnapshot(): TableSnapshot;
  act(action: Action): string | null;
  setPreAction(p: PreAction): void;
  sitOut(): void;
  sitIn(): void;
  rebuy(): void;
  destroy(): void;
  /** Sit down; returns an error to show (e.g. the name is taken), or null. */
  takeSeat?(seat: number, name: string): string | null;
  exportSession?(): SessionFile;
  verify?(): Promise<VerifyReport>;
  start?(): void;
  leave?(): void;
  /** Ready check tables: ready for the next hand; the host can deal without those who aren't. */
  ready?(): void;
  dealNow?(): void;
  /** Ready check tables: take back "ready" before the next hand is dealt. */
  unready?(): void;
  /** Ready check tables: say ready by itself after every hand (or stop). */
  setAutoReady?(on: boolean): void;
  /** Host: the blinds from the next hand on (the current ones call a change off). */
  setBlinds?(smallBlind: number, bigBlind: number): void;
  /** Host: a practice game (not archived) or not. */
  setPractice?(on: boolean): void;
  /** Host, at a practice table: start the real game. */
  startRealGame?(): void;
  /** Host: end the game (a hand in progress is played out first). */
  endGame?(): void;
  /** On a new device: ask the host to move this seat here. */
  moveSeat?(seat: number): void;
  /** Host: allow or refuse a seat move. */
  answerMove?(pub: string, allow: boolean): void;
  /** At a showdown: show or muck now. */
  chooseShowdown?(choice: 'show' | 'muck'): void;
  /** After winning a hand everyone else folded to: show the cards. */
  showCards?(): void;
  /** After winning a hand everyone else folded to: don't show (the default). */
  keepCardsHidden?(): void;
}
