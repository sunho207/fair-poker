import {
  type CSSProperties,
  type ReactNode,
  forwardRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type Action,
  type Card,
  type HandSeat,
  type TableState,
  bestFive,
  describe,
  eligibleSeats,
  evaluate,
  handInProgress,
  handLabel as handNumberLabel,
  legalActions,
  potTotal,
} from '@fairpoker/core';
import { ActionBar, Dock, DockStatus, PreActions } from '../components/ActionBar';
import { Chip, ChipPile, ChipStack, breakdown } from '../components/Chips';
import { ChipTip } from '../components/ChipTip';
import { HandLog, resultLines } from '../components/HandLog';
import { Invite, InviteSheet, TableQr } from '../components/Invite';
import { PhoneBoard, PhoneCards, lastMoveOf } from '../components/PhoneViews';
import { BuildBadge } from '../components/BuildBadge';
import { noticeText } from '../game/noticeText';
import { type Box, clearSpots } from '../game/betSpots';
import { potChips, sweptBets } from '../game/potChips';
import { Verification } from '../components/Verification';
import { FairExplainer } from '../components/FairExplainer';
import { type ComputerEntry, addComputer, computersAt, removeComputer, startComputers, stopComputers } from '../game/computers';
import { CardSlot, PlayingCard } from '../components/PlayingCard';
import { Seat } from '../components/Seat';
import { PracticeTour, resetTour, tourDone } from '../components/PracticeTour';
import { ShuffleShow } from '../components/Shuffle';
import { FmtContext, makeFmt, money, moneyInput, parseMoney, useFmt } from '../format';
import { RUNOUT, burnMs, dealCardMs, speedFactor } from '../game/pacing';
import type { TableController } from '../game/controller';
import type { OnlineInfo } from '../game/netTable';
import type { VerifyReport } from '@fairpoker/core';
import { bump, prefersReducedMotion, useElementSize, useMediaQuery } from '../hooks';
import { type Speed, updateSettings, useSettings, getSettings } from '../settings';
import { play, unlockAudio } from '../sound';
import { useMicrophones } from '../voice';
import { logSentence, madeCards } from '../text';

interface Props {
  controller: TableController;
  tableName: string;
  onLeave: () => void;
  /** This screen shows the table for everyone in the room (a laptop or a TV): no seat, no controls. */
  display?: boolean;
  /** Turn this screen into the shared display, or back to playing here. */
  onDisplay?: (on: boolean) => void;
  /** Computer players to seat once this browser has made the table and sat down (from the lobby). */
  addComputers?: number;
  onComputersAdded?: () => void;
}

type Side = 'top' | 'bottom' | 'left' | 'right';

/** Where the deck sits, in % of the felt, until it has been measured (it is drawn left of the board). */
const DECK_GUESS = { x: 38, y: 50 };

/** The table's shape: a stadium (racetrack), wide on a landscape screen, tall on a portrait one. */
const ASPECT = { landscape: 2.05, portrait: 0.72, short: 1.55 };
/** In a squarer window a wide table gets rounder, down to this, rather than small. */
const ROUNDEST = 1.4;

/** Rail and wood, as fractions of the table's height (landscape) or width (portrait). */
export const RAIL = { landscape: 0.09, portrait: 0.075 };
const WOOD = 0.022;
/** How far in from the felt's edge the betting line runs (fraction of the table's height). */
const BET_LINE = { landscape: 0.18, landscapeEnds: 0.27, portrait: 0.15 };

/**
 * A point on a stadium inset from the table's edge, `t` of the way round (0 = bottom centre,
 * going clockwise on screen: bottom, left, top, right), with the inward normal. Units: the
 * table's height is 1 and its width is `w`.
 */
function stadiumPoint(t: number, w: number, inset: number) {
  const h = 1;
  const R = Math.min(w, h) / 2;
  const r = R - inset;
  const half = (Math.max(w, h) - 2 * R) / 2; // half the length of each straight side
  const cx = w / 2;
  const cy = h / 2;
  const arc = (ox: number, oy: number, th: number) => ({
    x: ox + r * Math.cos(th),
    y: oy + r * Math.sin(th),
    nx: -Math.cos(th),
    ny: -Math.sin(th),
  });
  let s = (((t % 1) + 1) % 1) * (4 * half + 2 * Math.PI * r);
  if (w >= h) {
    if (s < half) return { x: cx - s, y: cy + r, nx: 0, ny: -1 };
    s -= half;
    if (s < Math.PI * r) return arc(cx - half, cy, Math.PI / 2 + s / r);
    s -= Math.PI * r;
    if (s < 2 * half) return { x: cx - half + s, y: cy - r, nx: 0, ny: 1 };
    s -= 2 * half;
    if (s < Math.PI * r) return arc(cx + half, cy, -Math.PI / 2 + s / r);
    s -= Math.PI * r;
    return { x: cx + half - s, y: cy + r, nx: 0, ny: -1 };
  }
  const quarter = (Math.PI * r) / 2;
  if (s < quarter) return arc(cx, cy + half, Math.PI / 2 + s / r);
  s -= quarter;
  if (s < 2 * half) return { x: cx - r, y: cy + half - s, nx: 1, ny: 0 };
  s -= 2 * half;
  if (s < Math.PI * r) return arc(cx, cy - half, Math.PI + s / r);
  s -= Math.PI * r;
  if (s < 2 * half) return { x: cx + r, y: cy - half + s, nx: -1, ny: 0 };
  s -= 2 * half;
  return arc(cx, cy + half, s / r);
}

/** How far above and below the middle no seat sits on a tall table, by number of seats (else 0.13): what leaves room for the side seats' cards and chips beside the board and the deck. */
const SKIP: Record<number, number> = { 4: 0.21, 6: 0.18, 8: 0.17 };

/**
 * How far round the rail seat k of n sits (0 = you, bottom centre). Evenly spaced, except that
 * in portrait the board spans almost the whole width, so the stretch of rail level with it is
 * skipped and the seats spread over the rest.
 */
function seatT(k: number, n: number, w: number, inset: number, portrait: boolean): number {
  if (!portrait || k === 0) return k / n;
  // Mirror the right half of the table from the left, so the layout is symmetric.
  if (k > n / 2) return 1 - seatT(n - k, n, w, inset, portrait);
  const steps = 720;
  const skip = SKIP[n] ?? 0.13;
  const open: number[] = [0];
  for (let i = 0; i < steps; i++) {
    const q = stadiumPoint((i + 0.5) / steps, w, inset);
    const levelWithBoard = Math.abs(q.y - 0.5) < skip && Math.abs(q.nx) > 0.9;
    open.push(open[i]! + (levelWithBoard ? 0 : 1));
  }
  // You get half a seat's extra room either side of you: your cards are bigger.
  const extra = n >= 7 ? 1 : 0.5;
  const target = ((k + extra / 2) / (n + extra)) * open[steps]!;
  let i = 0;
  while (i < steps && open[i + 1]! < target) i++;
  return (i + 0.5) / steps;
}

/**
 * The point where a line from the middle of a wide table toward (tx, ty) meets the racetrack
 * that bets sit on: a margin inside the betting line. Units: height 1, width w.
 */
function betRing(w: number, tx: number, ty: number) {
  const margin = 0.07;
  const top = RAIL.landscape + WOOD + BET_LINE.landscape + margin;
  const end = RAIL.landscape + WOOD + BET_LINE.landscapeEnds + margin;
  const r = (1 - 2 * top) / 2;
  const inside = (x: number, y: number) => {
    const cx = Math.min(Math.max(x, end + r), w - end - r);
    return Math.hypot(x - cx, y - 0.5) <= r;
  };
  const cx = w / 2;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (inside(cx + (tx - cx) * mid, 0.5 + (ty - 0.5) * mid)) lo = mid;
    else hi = mid;
  }
  return { x: cx + (tx - cx) * lo, y: 0.5 + (ty - 0.5) * lo };
}

/**
 * How the dealer's deck and your button share the rail between two seats, as fractions of the way to the
 * next seat: with everyone's chips drawn there's less room than without them.
 */
interface Share {
  deck: number;
  button: number;
}
/** The deck's size beside the dealer when it shares the room. */
const DECK_SCALE = 0.7;
const SHARE: { chips: Share; bare: Share } = { chips: { deck: 0.455, button: 0.32 }, bare: { deck: 0.56, button: 0.4 } };

/** The nearest point to (x, y) on that racetrack: straight out in front of a player's chips. */
function nearestOnBetRing(w: number, x: number, y: number) {
  const margin = 0.07;
  const top = RAIL.landscape + WOOD + BET_LINE.landscape + margin;
  const end = RAIL.landscape + WOOD + BET_LINE.landscapeEnds + margin;
  const r = (1 - 2 * top) / 2;
  const cx = Math.min(Math.max(x, end + r), Math.max(end + r, w - end - r));
  const d = Math.hypot(x - cx, y - 0.5) || 1;
  return { x: cx + ((x - cx) / d) * r, y: 0.5 + ((y - 0.5) / d) * r };
}

/**
 * Seat everyone on the rail, evenly spaced round the racetrack, with you at the bottom centre.
 * Returns the seat, its bet spot and the dealer button spot, in % of the table, and which side
 * of the table the seat is on.
 */
function layout(seat: number, hero: number, n: number, portrait: boolean, aspect: number, share: Share | null = null) {
  const k = (seat - hero + n) % n;
  const w = aspect;
  // Players sit on the felt just inside the rail, so their plates, chips and the button are all
  // on the table. (Units: the table's height is 1.)
  const inset = portrait ? 0.15 : RAIL.landscape + WOOD + 0.06;
  const q = stadiumPoint(seatT(k, n, w, inset, portrait), w, inset);
  // On a wide table, seats at the two ends sit a little further in: their plates are wider
  // than the rail is deep there.
  const endExtra = portrait ? 0 : 0.06 * q.nx * q.nx;
  const p = { ...q, x: q.x + q.nx * endExtra, y: q.y + q.ny * endExtra };
  const side: Side = p.ny < -0.6 ? 'bottom' : p.ny > 0.6 ? 'top' : p.nx > 0 ? 'left' : 'right';
  const toX = (u: number) => (u / w) * 100;
  const x = toX(p.x);
  const y = p.y * 100;

  // Bets sit on a racetrack a little inside the betting line, where the line from the middle of
  // the table to the player crosses it, so every bet lands inside the line. Seats level with the
  // board aim a little higher, clear of the deck and discards beside the board.
  const level = Math.abs(p.nx) > 0.8;
  const ring = betRing(w, p.x, level ? 0.5 - 0.15 : p.y);
  let betX = toX(ring.x);
  let betY = ring.y * 100;
  if (portrait && (side === 'left' || side === 'right')) {
    // Portrait side seats have their chips underneath, so their bets go inward, level with them
    // (lower ones a little above their plate, clear of your own bet).
    betX = x + (side === 'left' ? 20 : -20);
    betY = y + (y > 50 ? -4 : 2);
  } else if (portrait) {
    // Portrait top and bottom seats: straight in from the player.
    const dist = side === 'bottom' ? 0.2 : 0.17;
    betX = x + toX(p.nx * dist);
    betY = y + p.ny * dist * 100;
  }
  // The pot sits just above the board, right where a top-centre seat's bet would land:
  // that bet goes a little to the side instead.
  if (side === 'top' && Math.abs(x - 50) < 8) betX = x + (portrait ? 20 : 9);

  // The button sits on the felt a little in from the player, to the side away from their chips.
  const pile = pileSide(side, x, portrait, Math.abs(p.nx) > 0.8);
  const tx = -p.ny;
  const ty = p.nx; // along the rail
  let along = portrait ? 0.095 : 0.09;
  if (pile === 'right' && tx > 0) along = -along;
  if (pile === 'left' && tx < 0) along = -along;
  if (pile === 'below' && ty > 0) along = -along;
  const inward = portrait ? 0.1 : 0.11;
  let buttonX = x + toX(p.nx * inward + tx * along);
  let buttonY = y + (p.ny * inward + ty * along) * 100;

  // Wide tables: the dealer keeps the deck beside them, in the band between the betting line and
  // the rail (so it's never among the bets), on the side away from their chips. Your own button
  // goes there too, between your plate and the deck: in front of you it would be under your cards.
  let deckX = x;
  let deckY = y;
  if (!portrait) {
    const t = seatT(k, n, w, inset, portrait);
    const band = RAIL.landscape + WOOD + 0.09;
    const R = 0.5 - band;
    const perimeter = 2 * (w - 1) + 2 * Math.PI * R;
    // Both ways round the rail; take the one away from the chips (for chips below: the upper one).
    const at = (dist: number) => {
      const a = stadiumPoint(t + dist / perimeter, w, band);
      const b = stadiumPoint(t - dist / perimeter, w, band);
      const pick = pile === 'right' ? (a.x < b.x ? a : b) : pile === 'left' ? (a.x > b.x ? a : b) : a.y < b.y ? a : b;
      return { x: toX(pick.x), y: pick.y * 100 };
    };
    // (Seven or more: between you and your neighbour's chips there's only so much room, so it's shared out.)
    const apart = perimeter / n;
    const deck = at(share ? Math.min(0.25, apart * share.deck) : 0.25);
    deckX = deck.x;
    deckY = deck.y;
    if (k === 0) {
      const button = at(share ? Math.min(0.155, apart * share.button) : 0.155);
      buttonX = button.x;
      buttonY = button.y;
    }
  }
  return { x, y, betX, betY, buttonX, buttonY, deckX, deckY, side, level: Math.abs(p.nx) > 0.8 };
}

/**
 * Where a player's chips go: beside the plate, toward the middle of the table. On phones the
 * side seats and the lower seats either side of you are too tight for that, so underneath.
 */
function pileSide(side: Side, x: number, portrait: boolean, level = false): 'left' | 'right' | 'below' {
  if (portrait && (side === 'left' || side === 'right')) return 'below';
  // Wide screens: a seat level with the board has the betting line curving round right in
  // front of it, so its chips go under the plate rather than toward the line.
  if (!portrait && level) return 'below';
  if (portrait && side === 'bottom' && Math.abs(x - 50) > 8) return 'below';
  if (side === 'right') return 'left';
  // Top and bottom seats right of centre keep their chips on the side facing the middle.
  if ((side === 'top' || side === 'bottom') && x > 55) return 'left';
  return 'right';
}

/**
 * Where everyone's bets go, in % of the table: straight out in front of
 * the player's chips, moved only as far as it takes to be clear of the cards, plates, chips and board
 * (see clearSpots). `scale` and `heroScale` are the seats' scales; `chip` the size of players' chips.
 */
function betSpots(hero: number, n: number, portrait: boolean, aspect: number, felt: { w: number; h: number }, scale: number, heroScale: number, chip: number, piles: boolean, dealer: number, share: Share | null, wrapW: number) {
  const fixed: Box[] = [];
  const wanted: { x: number; y: number; within: Box }[] = [];
  const edge = (portrait ? RAIL.portrait * felt.w : RAIL.landscape * felt.h) + WOOD * felt.h;
  // Their own side of the board (seats level with it: either).
  const within = (y: number): Box => ({
    l: edge,
    r: felt.w - edge,
    t: y > 60 ? felt.h / 2 : edge,
    b: y < 40 ? felt.h / 2 : felt.h - edge,
  });
  const box = (x: number, y: number, l: number, t: number, r: number, b: number, s: number) =>
    fixed.push({ l: x + l * s, t: y + t * s, r: x + r * s, b: y + b * s });
  const pileW = chip * 4.7 + 6;
  const pileH = chip * 3.4;
  for (let seat = 0; seat < n; seat++) {
    const pos = layout(seat, hero, n, portrait, aspect);
    const x = (pos.x / 100) * felt.w;
    const y = (pos.y / 100) * felt.h;
    const me = seat === hero;
    const s = me ? heroScale : scale;
    // Behind the player is off limits: a bet goes toward the middle.
    if (pos.side === 'top') box(x, y, -200, -400, 200, 0, s);
    else if (pos.side === 'bottom') box(x, y, -200, 0, 200, 400, s);
    else if (pos.side === 'left') box(x, y, -400, -24, 0, 24, s);
    else box(x, y, 0, -24, 400, 24, s);
    // The plate, and the cards above it (below it along the top).
    box(x, y, -76, -24, 76, 24, s);
    if (me) box(x, y, -57, -100, 57, -20, s);
    else if (pos.side === 'top') box(x, y, -32, 20, 32, 58, s);
    else box(x, y, -32, -58, 32, -20, s);
    // Their chips.
    const pile = pileSide(pos.side, pos.x, portrait, pos.level);
    const gap = me && portrait ? 28 : 8;
    if (!piles && !me) {
      // Not drawn.
    } else if (pile === 'right') box(x, y, 64 + gap, -pileH / 2, 64 + gap + pileW, pileH / 2, s);
    else if (pile === 'left') box(x, y, -64 - gap - pileW, -pileH / 2, -64 - gap, pileH / 2, s);
    else if (pos.side === 'right') box(x, y, -pileW, 24, 4, 28 + pileH, s);
    else box(x, y, -4, 24, pileW, 28 + pileH, s);
    // Straight out in front of the chips.
    const shift = (pile === 'right' ? 1 : pile === 'left' ? -1 : 0) * (piles || me ? (64 + gap + pileW / 2) * s : 0);
    if (portrait) wanted.push({ x: (pos.betX / 100) * felt.w + (me ? shift : 0), y: (pos.betY / 100) * felt.h, within: within(pos.y) });
    else {
      const ring = nearestOnBetRing(aspect, (x + shift) / felt.h, y / felt.h);
      wanted.push({ x: ring.x * felt.h, y: ring.y * felt.h, within: within(pos.y) });
    }
  }
  // The board, with the discards on its left (above it when the table is tall) and the pot over it.
  const cx = felt.w / 2;
  const cy = felt.h / 2;
  if (portrait) {
    const em = clamp(wrapW * 0.044, 11, 18);
    fixed.push({ l: cx - em * 7.5, r: cx + em * 7.5, t: cy - em * 5, b: cy + em * 2 });
  }
  else {
    const em = clamp(felt.w * 0.0179, 12, 21);
    fixed.push({ l: cx - em * 11.8, r: cx + em * 8, t: cy - em * 2.1, b: cy + em * 2.1 });
    fixed.push({ l: cx - 50, r: cx + 50, t: cy - em * 2.1 - 62, b: cy });
  }
  // The deck and the button, by the dealer (they move only between hands).
  if (dealer >= 0) {
    const d = layout(dealer, hero, n, portrait, aspect, share);
    const at = (x: number, y: number, w: number, h: number) =>
      fixed.push({ l: (x / 100) * felt.w - w, r: (x / 100) * felt.w + w, t: (y / 100) * felt.h - h, b: (y / 100) * felt.h + h });
    at(d.buttonX, d.buttonY, 14 * scale, 14 * scale);
    const half = clamp(felt.w * 0.0179, 12, 21) * 1.4 * (share ? DECK_SCALE : 1);
    if (!portrait) at(d.deckX, d.deckY, half, half * 1.4);
  }
  // Half the width of a bet of six stacks.
  const chips = chip * 3 + 10;
  const reach = { l: chips * scale + 3, r: (chips + 66) * scale + 2, t: 17 * scale + 2, b: 13 * scale + 2 };
  return clearSpots(wanted, reach, fixed).map((p) => ({ x: (p.x / felt.w) * 100, y: (p.y / felt.h) * 100 }));
}

/** Chips in the air: a few discs that arc from one spot on the felt to another. */
interface Flight {
  id: number;
  /** Start, in % of the felt. */
  from: { x: number; y: number };
  /** Travel, in px. */
  dx: number;
  dy: number;
  /** The chip values in the air (the real chips of the bet, capped so it stays light). */
  chips: number[];
  delay: number;
  duration: number;
  /** All-in: the whole stack is pushed across the felt in columns rather than tossed. */
  push?: boolean;
  /** A bet swept into the middle: its pile, chip for chip, slides over as one. */
  pile?: boolean;
}

/** A spray of gold sparks, in % of the felt. */
interface Burst {
  id: number;
  x: number;
  y: number;
  delay: number;
}

let flightId = 0;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const SPARKS = 14;

export function TableScreen({ controller, tableName, onLeave: leaveTable, display = false, onDisplay, addComputers = 0, onComputersAdded }: Props) {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const { hero, deadline, turnMs, history, preAction, shuffling } = snap;
  const online = snap.online ?? null;

  // This browser's computer players at this table: started with the page (after a reload they take up
  // their seats again), stopped when it goes. Leaving the table takes them with you.
  const tableId = online?.tableId ?? null;
  const [, setComputerTick] = useState(0);
  useEffect(() => {
    if (!tableId) return;
    startComputers(tableId);
    return () => stopComputers(tableId);
  }, [tableId]);
  const myComputers = tableId ? computersAt(tableId) : [];
  const seatNames = snap.state.seats.flatMap((p) => (p ? [p.name] : []));
  const addOneComputer = () => {
    const free = online?.freeSeats ?? [];
    if (!tableId || !free.length) return;
    addComputer(tableId, free[0]!, seatNames);
    setComputerTick((n) => n + 1);
  };
  // From the lobby: once this browser has made the table and sat down, seat the computers asked for.
  const lobbyComputers = useRef(addComputers);
  useEffect(() => {
    if (!tableId || lobbyComputers.current <= 0 || !online?.isHost || !online.seated || online.status !== 'live') return;
    const free = [...online.freeSeats];
    const n = Math.min(lobbyComputers.current, free.length);
    lobbyComputers.current = 0;
    onComputersAdded?.();
    const names = [...seatNames];
    for (let i = 0; i < n; i++) names.push(addComputer(tableId, free[i]!, names).name);
    setComputerTick((x) => x + 1);
  });
  const onLeave = () => {
    if (tableId) for (const c of computersAt(tableId)) removeComputer(tableId, c.id);
    leaveTable();
  };
  // Practice just ended: the last practice hand is cleared off the table until the real game deals.
  const gameStarting = !!online?.gameStarting;
  // Once the next hand's shuffle starts, the finished hand comes off the table (its result has been
  // up a while by then, and it's in the history). It stays off until the next hand is dealt, even if
  // the shuffle pauses (e.g. catching up).
  const clearedHand = useRef(0);
  const last = snap.state.hand;
  if (shuffling && last?.phase === 'COMPLETE') clearedHand.current = last.number;
  const cleared = !!last && (gameStarting || (last.phase === 'COMPLETE' && clearedHand.current === last.number));
  const state = useMemo(() => (cleared ? { ...snap.state, hand: null } : snap.state), [cleared, snap.state]);
  const name = snap.tableName || tableName;
  const settings = useSettings();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<VerifyReport | 'running' | null>(null);
  const [flights, setFlights] = useState<Flight[]>([]);
  /** Where the pot's chips and each bet's chips were last drawn on the felt (for chip flights). */
  const chipSpots = useRef<{ pot: { x: number; y: number } | null; bets: Map<number, { x: number; y: number }> }>({ pot: null, bets: new Map() });
  const [bursts, setBursts] = useState<Burst[]>([]);
  const [announcement, setAnnouncement] = useState('');
  // Phones (either way up): no top bar, just a floating menu button, so the table gets the room.
  const compactUi = useMediaQuery('(max-width: 700px), (max-height: 520px)');
  // A tall table: on a phone upright, or in a window clearly taller than it's wide. (In a squarish one a
  // wide table, made rounder, has more room.)
  const upright = useMediaQuery('(max-aspect-ratio: 1/1)');
  const tall = useMediaQuery('(max-aspect-ratio: 4/5)');
  const portrait = compactUi ? upright : tall;
  // A phone is a controller (your cards and the controls, or the table as a list): the table itself
  // is on a shared screen. Touch screens whose short side is under 600px; tablets keep the table.
  // The shared display, only for a screen with no seat here (it would otherwise show its own cards).
  const showing = display && !online?.seated;
  const phone = useMediaQuery('(pointer: coarse) and (max-width: 599px), (pointer: coarse) and (max-height: 599px)') && !showing;
  const [phoneView, setPhoneView] = useState<'cards' | 'board' | null>(null);
  // Phones: the hand whose cards you've turned up (kept while you look at the Board).
  const [revealedHand, setRevealedHand] = useState<number | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  // Practice tables: a short tour, the first time (until skipped or done on this device), once
  // seated (so it doesn't cover the seats of someone just arriving).
  const [tourOpen, setTourOpen] = useState(false);
  const [fairOpen, setFairOpen] = useState(false);
  const practice = !!online?.practice;
  const seated = !!online?.seated;
  // Cards once you have a seat (the shared screen shows the table); the list until then, to sit down.
  const view = phoneView ?? (seated || !online ? 'cards' : 'board');
  useEffect(() => {
    if (practice && seated && online?.status === 'live' && !tourDone()) setTourOpen(true);
    if (!practice) setTourOpen(false);
  }, [practice, seated, online?.status]);
  /** Not seated: picking your own seat, to move it to this device. */
  const [claiming, setClaiming] = useState(false);
  /** The game-over results were closed to look at the table (reopened from the dock). */
  const [resultsClosed, setResultsClosed] = useState(false);
  /** The table halted: the results up to the halt are open. */
  const [haltResults, setHaltResults] = useState(false);
  /** At a showdown: Muck was tapped on a hand that can still win; asking first. */
  const [confirmMuck, setConfirmMuck] = useState(false);
  useEffect(() => {
    if (!snap.showdown) setConfirmMuck(false);
  }, [snap.showdown]);
  // A phone on its side: the controls are in a column beside the table, so the table is less wide.
  // A mouse or trackpad, not a touch screen.
  const desktop = useMediaQuery('(hover: hover) and (pointer: fine)');
  const short = useMediaQuery('(max-height: 520px) and (min-aspect-ratio: 1/1)');
  const wrapRef = useRef<HTMLDivElement>(null);
  const wrap = useElementSize(wrapRef);
  const aspect = portrait ? ASPECT.portrait : short ? ASPECT.short : compactUi || !wrap.h ? ASPECT.landscape : clamp(wrap.w / wrap.h, ROUNDEST, ASPECT.landscape);
  // Controls in a column on the right, by choice, on a wide screen (a phone on its side always has them there).
  const sideControls = settings.controlsSide === 'right' && !upright && !compactUi;
  const feltRef = useRef<HTMLDivElement>(null);
  const potRef = useRef<HTMLDivElement>(null);
  /**
   * Where each player's chip pile sits relative to their name plate (px): their bet is drawn that much
   * to the same side, straight out in front of the chips, so a toss from the pile goes straight to it.
   */
  const [pileOffsets, setPileOffsets] = useState<Record<number, { x: number; y: number }>>({});
  /**
   * How far a seat's bet is drawn to the side of its usual spot: in line with its chip pile (sideways
   * only). Always for you (so your chips go straight up); for others not on a phone, where the seats
   * along the sides keep their piles beside or below them and a shifted bet would land on yours.
   */
  const betShift = (seat: number) => (seat === hero || !portrait ? (pileOffsets[seat]?.x ?? 0) : 0);
  /** Where a seat's bet is drawn, in % of the felt. */
  const betAt = (seat: number) => {
    const spot = spots?.[seat];
    if (spot) return spot;
    const pos = layout(seat, hero, state.config.maxSeats, portrait, aspect);
    return { x: pos.betX + (felt.w ? (betShift(seat) / felt.w) * 100 : 0), y: pos.betY };
  };
  useLayoutEffect(() => {
    const felt = feltRef.current;
    if (!felt) return;
    const next: Record<number, { x: number; y: number }> = {};
    for (const el of felt.querySelectorAll<HTMLElement>('[data-seat]')) {
      const plate = el.querySelector('.seat-plate')?.getBoundingClientRect();
      const pile = el.querySelector('.seat-chips')?.getBoundingClientRect();
      if (!plate || !pile || !pile.width) continue;
      next[Number(el.dataset.seat)] = {
        x: Math.round(pile.left + pile.width / 2 - (plate.left + plate.width / 2)),
        y: Math.round(pile.top + pile.height / 2 - (plate.top + plate.height / 2)),
      };
    }
    // Only when something moved (a pile appeared or went, the layout changed): no render loop.
    const same =
      Object.keys(next).length === Object.keys(pileOffsets).length &&
      Object.entries(next).every(([k, v]) => pileOffsets[Number(k)] && Math.abs(pileOffsets[Number(k)]!.x - v.x) <= 2 && Math.abs(pileOffsets[Number(k)]!.y - v.y) <= 2);
    if (!same) setPileOffsets(next);
  });
  const deckRef = useRef<HTMLDivElement>(null);
  const pileRef = useRef<HTMLDivElement>(null);
  const [deckAt, setDeckAt] = useState(DECK_GUESS);
  const [pileAt, setPileAt] = useState(DECK_GUESS);
  const felt = useElementSize(feltRef);
  // Seats, bets and the button shrink with the table, so a small table isn't crowded with
  // full-size plates and chips. Your own seat shrinks less: your cards should stay easy to read.
  // On a big screen they're full size unless the seats would be too close together.
  const seats = state.config.maxSeats;
  const crowded = seats >= 7;
  const around = portrait ? felt.h * 2.2 : felt.h * (2 * (aspect - 1) + 2.06);
  const room = Math.min(around / seats / 310, felt.h / 560, portrait ? felt.w / (seats === 5 ? 640 : 560) : 1);
  // Many seats in a small window: no room for everyone's chips (the amount is on the plate), so the
  // plates can stay big enough to read.
  const piles = compactUi || !felt.w || !crowded || room >= 0.75;
  const seatScale = !felt.w
    ? 1
    : compactUi
      ? clamp((portrait ? felt.w / 500 : felt.h / 470) * (crowded ? 0.9 : 1), 0.5, 1)
      : piles
        ? clamp(room, 0.6, 1)
        : clamp(room * 1.3, 0.7, 0.9);
  const heroScale = Math.min(1, seatScale * (compactUi ? 1.18 : 1.1));
  // The size of every chip on the table (before the seats' scale).
  const seatChip = portrait ? (crowded && compactUi ? 10 : 12) : Math.max(12, Math.min(crowded && !compactUi ? 14 : 18, felt.h * 0.03));
  const share = !crowded || compactUi ? null : piles ? SHARE.chips : SHARE.bare;
  const dealerSeat = state.button ?? state.seats.findIndex(Boolean);
  const spots = useMemo(
    () => (short || !felt.w ? null : betSpots(hero, seats, portrait, aspect, felt, seatScale, heroScale, seatChip, piles && !(portrait && crowded), dealerSeat, share, wrap.w)),
    [short, hero, seats, portrait, crowded, aspect, felt, seatScale, heroScale, seatChip, piles, dealerSeat, share, wrap.w],
  );

  // On a wide table the deck sits in front of the dealer (the button; before the first hand, the
  // first player seated). On a phone it stays by the board.
  const dealerSpot = !portrait && dealerSeat >= 0 ? layout(dealerSeat, hero, seats, portrait, aspect, share) : null;
  const deckSpot = dealerSpot ? { x: dealerSpot.deckX, y: dealerSpot.deckY } : null;
  // Where board cards and burns travel from the deck, in px (set on the board and the deck).
  const [deckPaths, setDeckPaths] = useState<{ dx: number; dy: number; bx: number; by: number } | null>(null);

  // Hole cards are dealt from the deck: find where it is on the felt.
  useLayoutEffect(() => {
    const f = feltRef.current?.getBoundingClientRect();
    if (!f || f.width === 0) return;
    const centre = (el: HTMLElement | null) => {
      const r = el?.getBoundingClientRect();
      return r ? { x: ((r.left + r.width / 2 - f.left) / f.width) * 100, y: ((r.top + r.height / 2 - f.top) / f.height) * 100 } : null;
    };
    // The deck may be gliding to a new dealer: use where it's going, not where it is.
    const d = deckSpot ?? centre(deckRef.current);
    const p = centre(pileRef.current);
    if (d) setDeckAt((o) => (o.x === d.x && o.y === d.y ? o : d));
    if (p) setPileAt((o) => (o.x === p.x && o.y === p.y ? o : p));
    const slot = feltRef.current?.querySelector('.board-print')?.getBoundingClientRect();
    if (d && p && slot) {
      const deckX = f.left + (d.x / 100) * f.width;
      const deckY = f.top + (d.y / 100) * f.height;
      const next = {
        dx: Math.round(deckX - (slot.left + slot.width / 2)),
        dy: Math.round(deckY - (slot.top + slot.height / 2)),
        bx: Math.round(f.left + (p.x / 100) * f.width - deckX),
        by: Math.round(f.top + (p.y / 100) * f.height - deckY),
      };
      setDeckPaths((o) => (o && o.dx === next.dx && o.dy === next.dy && o.bx === next.bx && o.by === next.by ? o : next));
    }
  }, [felt.w, felt.h, portrait, deckSpot?.x, deckSpot?.y]);

  const fmt = useMemo(() => makeFmt(settings.amounts), [settings.amounts]);

  const hand = state.hand;
  const complete = hand?.phase === 'COMPLETE';
  const result = complete ? hand.result : null;
  const n = state.config.maxSeats;
  const heroPlayer = state.seats[hero];
  const heroHs = hand?.players[hero] ?? null;
  const legal = legalActions(state, hero);
  const cardsDealt = !!hand && hand.phase !== 'SHUFFLE' && hand.phase !== 'DEAL_HOLE';

  // ---- keyboard: H toggles history, S sits out / back in, M turns the mic on/off ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'h') setHistoryOpen((o) => !o);
      if (k === 's' && !e.repeat) {
        const me = controller.getSnapshot().state.seats[controller.getSnapshot().hero];
        if (me?.sittingOut) controller.sitIn();
        else controller.sitOut();
      }
      if (k === 'm' && !e.repeat) {
        unlockAudio();
        updateSettings({ voice: !getSettings().voice });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [controller]);

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 2500);
    return () => clearTimeout(t);
  }, [error]);

  // ---- your turn: chime, low-time ticks, tab title ------------------------------------
  const heroTurn = !!legal;
  useEffect(() => {
    document.title = heroTurn ? '● Your turn · Fair Poker' : 'Fair Poker';
    if (heroTurn) play('turn');
  }, [heroTurn]);
  // Past half your turn time, the controls pulse yellow.
  // In the last 5 seconds the pulse turns red.
  const [hurry, setHurry] = useState(false);
  const [urgent, setUrgent] = useState(false);
  useEffect(() => {
    setHurry(false);
    setUrgent(false);
    if (!heroTurn || deadline === null) return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const at = (ms: number, fn: () => void) => {
      const wait = deadline - ms - Date.now();
      if (wait <= 0) fn();
      else timers.push(setTimeout(fn, wait));
    };
    at(turnMs / 2, () => setHurry(true));
    at(5000, () => setUrgent(true));
    return () => timers.forEach(clearTimeout);
  }, [heroTurn, deadline, turnMs]);

  // Ticks in the last five seconds.
  useEffect(() => {
    if (!heroTurn || deadline === null) return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (let s = 5; s >= 1; s--) {
      const at = deadline - s * 1000 - Date.now();
      if (at > 0) timers.push(setTimeout(() => play('tick'), at));
    }
    return () => timers.forEach(clearTimeout);
  }, [heroTurn, deadline]);

  useEffect(
    () => () => {
      document.title = 'Fair Poker';
    },
    [],
  );

  // ---- react to state changes: chip flights, sounds, announcements --------------------
  const prevState = useRef<TableState>(state);
  useLayoutEffect(() => {
    const prev = prevState.current;
    prevState.current = state;
    const ph = prev.hand;
    const h = state.hand;
    if (!h || prev === state) return;

    const lines: string[] = [];
    const isNewHand = !ph || ph.number !== h.number;
    const newEntries = isNewHand ? h.log : h.log.slice(ph.log.length);

    // The shuffle on the felt makes its own sounds; without motion, a short riffle stands in.
    if (isNewHand && prefersReducedMotion()) play('shuffle');
    let dealCount = 0;
    for (const e of newEntries) {
      lines.push(logSentence(state, e, fmt, online?.realFrom ?? 0));
      if (e.t === 'act') play(e.kind === 'fold' ? 'fold' : e.kind === 'check' ? 'check' : 'chip');
      // The burn goes first, then the street's cards.
      if (e.t === 'street') {
        play('deal');
        e.cards.forEach(() => play('deal', burnMs() + 90 * dealCount++));
      }
    }
    if (ph && ph.number === h.number && ph.phase === 'DEAL_HOLE' && h.phase !== 'DEAL_HOLE') {
      const dealt = h.players.filter(Boolean).length * 2;
      for (let i = 0; i < dealt; i++) play('deal', i * dealCardMs());
    }

    // Chip flights: from where chips are drawn to where they'll be drawn.
    const feltEl = feltRef.current;
    if (feltEl && potRef.current && !prefersReducedMotion()) {
      const f = feltEl.getBoundingClientRect();
      /** The centre of an element on the felt, in %; null if it isn't drawn (hidden, or empty). */
      const centre = (el: Element | null | undefined) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { x: ((r.left + r.width / 2 - f.left) / f.width) * 100, y: ((r.top + r.height / 2 - f.top) / f.height) * 100 };
      };
      // Where chips are drawn now, kept for the moments they're gone: bets leave the felt as the
      // street closes, and the pot empties as it's paid out.
      const potNow = centre(potRef.current.querySelector('.chip-pile'));
      if (potNow) chipSpots.current.pot = potNow;
      for (const el of feltEl.querySelectorAll<HTMLElement>('[data-bet]')) {
        // The chips' centre within the bet (chips, then the amount): measured from the layout, so it
        // holds while the bet pops in (scaled from nothing about its own centre).
        const r = el.getBoundingClientRect();
        const pile = el.querySelector<HTMLElement>('.chip-pile');
        if (!pile || !el.offsetWidth) continue;
        const ox = pile.offsetLeft + pile.offsetWidth / 2 - el.offsetWidth / 2;
        const oy = pile.offsetTop + pile.offsetHeight / 2 - el.offsetHeight / 2;
        chipSpots.current.bets.set(Number(el.dataset.bet), {
          x: ((r.left + r.width / 2 + ox - f.left) / f.width) * 100,
          y: ((r.top + r.height / 2 + oy - f.top) / f.height) * 100,
        });
      }
      const pot = potNow ?? chipSpots.current.pot ?? centre(potRef.current) ?? { x: 50, y: 40 };
      /** The chips of a seat's bet (drawn now, or where they were last drawn). */
      const betSpot = (seat: number) => {
        return chipSpots.current.bets.get(seat) ?? betAt(seat);
      };
      const out: Flight[] = [];
      const fly = (
        from: { x: number; y: number },
        to: { x: number; y: number },
        amount: number,
        delay: number,
        duration: number,
        push = false,
        pile = false,
      ) =>
        out.push({
          id: flightId++,
          from,
          dx: ((to.x - from.x) / 100) * f.width,
          dy: ((to.y - from.y) / 100) * f.height,
          // A swept bet keeps every chip it was drawn with; a toss is a handful of them.
          chips: pile ? breakdown(amount) : breakdown(amount).slice(0, push ? 24 : 8),
          delay,
          duration,
          ...(push ? { push } : {}),
          ...(pile ? { pile } : {}),
        });
      const seatEl = (seat: number) => feltEl.querySelector(`[data-seat="${seat}"] .seat-plate`);
      // Where a player's own chips sit on the felt; their name plate if their pile isn't drawn
      // (none left, or hidden on a crowded phone table).
      const stackSpot = (seat: number) => {
        const pos = layout(seat, hero, n, portrait, aspect);
        return centre(feltEl.querySelector(`[data-seat="${seat}"] .seat-chips`)) ?? centre(seatEl(seat)) ?? { x: pos.x, y: pos.y };
      };

      // A bet or blind: chips are tossed from the player's chip pile, straight out onto their bet (drawn
      // in front of the pile: see pileOffsets). Yours go straight up.
      const tossFrom = (seat: number) => stackSpot(seat);
      for (const x of h.players) {
        if (!x) continue;
        const before = isNewHand ? 0 : (ph?.players[x.seat]?.streetBet ?? 0);
        if (x.streetBet > before && h.street === (isNewHand ? h.street : ph!.street)) {
          // All in: the whole stack is pushed forward, slowly, in columns.
          const allInNow = x.allIn && !ph?.players[x.seat]?.allIn && !isNewHand;
          if (allInNow) {
            fly(tossFrom(x.seat), betSpot(x.seat), x.streetBet - before, 0, 820, true);
            play('chip', 60);
            play('chip', 260);
            play('chip', 520);
          } else fly(tossFrom(x.seat), betSpot(x.seat), x.streetBet - before, 0, 340);
        }
      }

      if (ph && ph.number === h.number) {
        const justCompleted = ph.phase !== 'COMPLETE' && h.phase === 'COMPLETE';
        const betsOut = ph.players.filter((x): x is HandSeat => !!x && x.streetBet > 0);
        const streetClosed = betsOut.length > 0 && h.players.every((x) => !x || x.streetBet === 0);
        // The street is over: every bet slides into the middle.
        if (streetClosed || (justCompleted && betsOut.length > 0)) {
          // Each bet slides into the middle as the same pile of chips, not changed for others: as it
          // finally stood (the call that ends a round comes in the same step as the sweep).
          const swept = streetClosed ? sweptBets(h) : new Map<number, number>();
          // The call that ended the round came with the sweep: toss it onto its bet first, then sweep.
          let sweepAt = 0;
          for (const [seat, amount] of swept) {
            const shown = ph.players[seat]?.streetBet ?? 0;
            if (amount > shown) {
              fly(tossFrom(seat), betSpot(seat), amount - shown, 0, 340);
              sweepAt = 380;
            }
          }
          if (swept.size) for (const [seat, amount] of swept) fly(betSpot(seat), pot, amount, sweepAt, 420, false, true);
          else for (const b of betsOut) fly(betSpot(b.seat), pot, b.streetBet, 0, 420, false, true);
          chipSpots.current.bets.clear();
          play('chip', 120);
          bump(potRef.current, 470);
        }
        // The pot is pushed to the winner(s).
        if (justCompleted && h.result) {
          const won = new Map<number, number>();
          for (const pot of h.result.pots) for (const w of pot.winners) won.set(w.seat, (won.get(w.seat) ?? 0) + w.amount);
          const start = betsOut.length ? 520 : 120;
          const newBursts: Burst[] = [];
          for (const [seat, amount] of won) {
            if (amount <= 0) continue;
            const pos = layout(seat, hero, n, portrait, aspect);
            fly(pot, stackSpot(seat), amount, start, 620);
            bump(feltEl.querySelector(`[data-seat="${seat}"] .seat-chips`) ?? seatEl(seat), start + 640, 0.12);
            if (seat === hero && (h.result.net[hero] ?? 0) > 0)
              newBursts.push({ id: flightId++, x: pos.x, y: pos.y, delay: start + 620 });
          }
          if (newBursts.length) {
            setBursts((bs) => [...bs, ...newBursts]);
            const ids = new Set(newBursts.map((x) => x.id));
            setTimeout(() => setBursts((bs) => bs.filter((x) => !ids.has(x.id))), 2600);
          }
        }
      }
      if (out.length) {
        setFlights((fs) => [...fs, ...out]);
        const ids = new Set(out.map((x) => x.id));
        setTimeout(() => setFlights((fs) => fs.filter((x) => !ids.has(x.id))), 2000);
      }
    }

    if (ph && ph.number === h.number && ph.phase !== 'COMPLETE' && h.phase === 'COMPLETE' && h.result) {
      const heroNet = h.result.net[hero] ?? 0;
      if (heroNet > 0) play('win', 700);
      else play('chip', 650);
      lines.push(...resultLines(state, h.result, fmt));
    }

    if (h.toAct === hero && h.phase === 'BET' && prev.hand?.toAct !== hero) lines.push('Your turn.');
    if (lines.length) setAnnouncement(lines.join(' '));
  }, [state, fmt, hero, n, portrait, aspect]);

  // ---- derived view data -------------------------------------------------------------
  const middlePot = useMemo(() => {
    if (!hand || complete) return 0;
    let total = 0;
    for (const p of hand.players) if (p) total += p.committed - p.streetBet;
    return total;
  }, [hand, complete]);

  const wonBySeat = useMemo(() => {
    const won = new Map<number, number>();
    for (const pot of result?.pots ?? []) {
      for (const w of pot.winners) won.set(w.seat, (won.get(w.seat) ?? 0) + w.amount);
    }
    return won;
  }, [result]);

  // The winning five cards of the main pot's winner(s) at showdown.
  const highlight = useMemo(() => {
    const set = new Set<Card>();
    if (!hand || !result || hand.board.length < 5) return set;
    const main = result.pots[0];
    if (!main || main.score === null) return set;
    for (const w of main.winners) {
      const shown = hand.players[w.seat]?.shown;
      if (shown) for (const c of bestFive([...shown, ...hand.board])) set.add(c);
    }
    return set;
  }, [hand, result]);

  // The cards making the hero's current hand, while the hand is live.
  const mine = useMemo(() => {
    if (!hand || complete || !heroHs?.hole || heroHs.folded || hand.board.length < 3) return new Set<Card>();
    return new Set(madeCards([...heroHs.hole, ...hand.board]));
  }, [hand, complete, heroHs]);

  // Deal order: one card at a time clockwise from the left of the button.
  const dealOrder = useMemo(() => {
    if (!hand) return [];
    return Array.from({ length: n }, (_, i) => (hand.button + 1 + i) % n).filter((s) => hand.players[s]);
  }, [hand, n]);

  // Cards gone from the deck: two per player once dealt, the board, and a burn before each street.
  const board = hand?.board.length ?? 0;
  const burns = board >= 3 ? board - 2 : 0;
  const dealtCount = hand ? (cardsDealt ? hand.players.filter(Boolean).length * 2 : 0) + board + burns : 0;
  // The discard pile: burns, plus the cards of every opponent who folded or mucked.
  const thrownIn = cardsDealt
    ? (hand?.players.filter((p) => p && ((p.folded && p.seat !== hero) || p.mucked)).length ?? 0) * 2
    : 0;
  const discards = burns + thrownIn;

  const visibleCards = (hs: HandSeat | null, seat: number): Card[] | null => {
    if (!hs) return null;
    if (hs.shown) return hs.shown;
    if (seat === hero) return hs.hole;
    return null;
  };

  const handLabel = (hs: HandSeat | null, seat: number): string | null => {
    if (!hand || !hs || hs.folded || hs.mucked) return null;
    const cards = visibleCards(hs, seat);
    if (!cards || hand.board.length < 3) return null;
    if (seat !== hero && !hs.shown) return null;
    return describe(evaluate([...cards, ...hand.board]));
  };

  /** Take an open seat under the name typed in (on the felt, or in a phone's list). */
  const sitAt = (seat: number) => {
    const who = savedName();
    if (!who) {
      setError('Enter your name first');
      document.querySelector<HTMLInputElement>('.join-name')?.focus();
      return;
    }
    const err = controller.takeSeat?.(seat, who);
    if (err) {
      setError(err);
      document.querySelector<HTMLInputElement>('.join-name')?.focus();
    }
  };

  const onAct = (a: Action) => {
    const err = controller.act(a);
    if (err) setError(err);
  };

  // The table's message says who won what; each winner's net is in their badge.
  const headline = result ? resultLines(state, result, fmt, false) : [];

  // On a phone the result goes in the controls area: above whatever buttons are there between hands.
  const phoneResult =
    portrait && complete && headline.length > 0 ? (
      <div className={`result-banner result-in-dock ${(result?.net[hero] ?? 0) > 0 ? 'result-hero' : ''}`}>
        {headline.slice(0, 3).map((l, i) => (
          <div key={i} className={i === 0 ? 'result-main' : 'result-sub'}>
            {l}
          </div>
        ))}
      </div>
    ) : null;
  const withResult = (caption: ReactNode) =>
    phoneResult ? (
      <>
        {phoneResult}
        {caption && <div className="dock-caption-after">{caption}</div>}
      </>
    ) : (
      caption
    );

  /** Online states that replace the usual controls: connecting, picking a seat, waiting to start. */
  const onlineDock = (o: OnlineInfo): ReactNode => {
    if (o.ended)
      return (
        <Dock caption="The host ended the game">
          <button className="btn btn-call" type="button" onClick={() => setResultsClosed(false)}>
            Results and who owes what
          </button>
        </Dock>
      );
    if (o.missing)
      return (
        <Dock caption="This table doesn't exist. Check the link, or create a new table.">
          <button className="btn btn-call" type="button" onClick={onLeave}>
            Back to lobby
          </button>
        </Dock>
      );
    if (o.status === 'connecting')
      return (
        <Dock tone="quiet">
          <DockStatus>Connecting…</DockStatus>
        </Dock>
      );
    if (!o.seated) {
      const asked = o.moves.find((m) => m.mine);
      if (asked)
        return (
          <Dock tone="quiet">
            <DockStatus>
              Asked the host to move {asked.name}'s seat to this device ·{' '}
              {asked.afterHand ? 'It can move once this hand ends' : 'Waiting for the host'}
            </DockStatus>
          </Dock>
        );
      if (claiming)
        return (
          <Dock caption={`Tap your name ${phone ? 'below' : 'at the table'}. The host will be asked to move your seat and chips to this device.`}>
            <button className="btn btn-call" type="button" onClick={() => setClaiming(false)}>
              Cancel
            </button>
          </Dock>
        );
      const elsewhere = o.movableSeats.length > 0 && controller.moveSeat && (
        <button className="chip-btn" type="button" onClick={() => setClaiming(true)}>
          Already playing on another device?
        </button>
      );
      // A laptop or a TV can be the table everyone looks at, while they play on their phones.
      const showTable = onDisplay && !phone && (
        <button className="chip-btn" type="button" onClick={() => onDisplay(true)}>
          Show the table for phones
        </button>
      );
      // A phone takes the name and the seat in its Board view; the controls only say where the table is.
      if (phone && o.freeSeats.length)
        return (
          <Dock tone="quiet">
            <DockStatus>The table is on the shared screen · your phone holds your cards</DockStatus>
            {elsewhere}
          </Dock>
        );
      return o.freeSeats.length ? (
        <Dock caption="Enter your name, then pick an open seat · or show the table here for everyone on phones">
          <JoinName />
          {showTable}
          {elsewhere}
        </Dock>
      ) : (
        <Dock tone="quiet">
          <DockStatus>The table is full · Watching</DockStatus>
          {showTable}
          {elsewhere}
        </Dock>
      );
    }
    if (!o.started)
      return o.isHost ? (
        <Dock
          caption={
            o.canStart
              ? o.practice
                ? 'Everyone in? Start dealing practice hands.'
                : 'Everyone in? Start dealing.'
              : 'Only one player is ready, so waiting for other players · Share the invite link'
          }
        >
          <Invite link={o.link} big />
          <button className="btn btn-raise" type="button" disabled={!o.canStart} onClick={() => controller.start?.()}>
            {o.practice ? 'Start practice' : 'Start game'}
          </button>
        </Dock>
      ) : (
        <Dock tone="quiet">
          <DockStatus>Waiting for the host to start</DockStatus>
        </Dock>
      );
    // Ready check between hands (for players who'd be dealt in).
    const waiting = o.waitingForReady;
    const heroDealtIn = eligibleSeats(state).includes(hero);
    if (waiting && waiting.length > 0 && heroDealtIn && eligibleSeats(state).length >= 2) {
      const others = waiting.filter((s) => s !== hero).map((s) => state.seats[s]?.name ?? `Seat ${s + 1}`);
      // Say ready by itself after every hand; on or off from here (and the table menu).
      const auto = controller.setAutoReady && (
        <button
          className={`btn btn-call auto-ready ${o.autoReady ? 'auto-ready-on' : ''}`}
          type="button"
          aria-pressed={o.autoReady}
          onClick={() => controller.setAutoReady!(!o.autoReady)}
          title={o.autoReady ? 'On: you say ready by yourself after every hand. Tap to turn off.' : 'Say ready by yourself after every hand'}
        >
          Auto ready
        </button>
      );
      if (waiting.includes(hero))
        return (
          <Dock caption={withResult(others.length ? `Ready for the next hand? · Also waiting for ${listNames(others)}` : 'Ready for the next hand?')}>
            <button className="btn btn-raise" type="button" onClick={() => controller.ready?.()}>
              I'm ready
            </button>
            {auto}
          </Dock>
        );
      // Ready: the button stays, pressed. Tapping it again takes it back (before the deal).
      const readied = (
        <button
          className="btn btn-call ready-on"
          type="button"
          aria-pressed
          onClick={() => controller.unready?.()}
          title="You're ready. Tap to take it back."
        >
          Ready ✓
        </button>
      );
      return (
        <Dock caption={withResult(others.length ? `You're ready · Waiting for ${listNames(others)}` : "Everyone's ready · Dealing…")}>
          {readied}
          {o.isHost && o.readyCount >= 2 && others.length > 0 && (
            <button className="btn btn-call" type="button" onClick={() => controller.dealNow?.()} title="They're sat out and can sit back in">
              Deal without {others.length === 1 ? 'them' : 'them all'}
            </button>
          )}
          {auto}
        </Dock>
      );
    }
    return null;
  };
  // Ready check tables, between hands: who has said they're ready, for everyone to see.
  const readyFor = (seat: number): boolean | undefined => {
    const waiting = online?.waitingForReady;
    if (!waiting || !eligibleSeats(state).includes(seat)) return undefined;
    return !waiting.includes(seat);
  };
  const facingBet = !!hand && !!heroHs && hand.currentBet > heroHs.streetBet;
  const heroInHand = !!heroHs && !heroHs.folded && !complete;
  // Between hands with fewer than two players able to play (others sat out, left or busted): no
  // hand can start until someone comes back.
  const onlyOneReady = (!online || online.started) && !handInProgress(state) && eligibleSeats(state).length < 2;
  const waitingTurn = heroInHand && hand?.phase === 'BET' && hand.toAct !== hero && !heroHs.allIn;
  // Facing a bet on your turn: the price of calling, and how often you must win. Next to the
  // buttons you decide with (just above the controls), never over the cards.
  const oddsBanner = settings.showOdds && legal && legal.callAmount > 0 && hand && (
    <div className="odds-banner" key={`${hand.number}-${legal.currentBet}`} role="status">
      Call {fmt(legal.callAmount)} to win {fmt(potTotal(hand))} ·{' '}
      <b>{Math.round((legal.callAmount / (potTotal(hand) + legal.callAmount)) * 100)}%</b> equity
    </div>
  );
  const blindsLine =
    `Blinds ${fmt(state.config.smallBlind)}/${fmt(state.config.bigBlind)}` +
    (state.config.ante > 0 ? ` · Ante ${fmt(state.config.ante)}` : '') +
    (state.nextBlinds ? ` → ${fmt(state.nextBlinds.smallBlind)}/${fmt(state.nextBlinds.bigBlind)} next hand` : '') +
    (hand ? ` · Hand ${handNumberLabel(hand.number, online?.realFrom ?? 0)}` : '');

  // Phones: notices and errors show in the phone view, not over the controls.
  const phoneMessage = error
    ? { text: error, error: true, id: `e-${error}` }
    : online?.ending && !online.ended
      ? { text: 'The host ended the game · this is the last hand', id: 'ending' }
      : snap.notice
        ? { text: snap.notice.notices.map((n) => noticeText(n, fmt)).join(' · '), id: snap.notice.id }
        : null;

  const deck = (
    <Deck
      ref={deckRef}
      handNumber={hand?.number ?? 0}
      remaining={52 - dealtCount}
      shuffling={shuffling}
      burnKey={burns > 0 ? `${hand!.number}-${board}` : null}
      burnMs={burnMs()}
    />
  );

  return (
    <FmtContext.Provider value={fmt}>
      <div
        className={`table-screen ${showing ? 'table-display' : ''} ${phone ? 'table-phone' : ''} ${compactUi && !phone ? 'table-compact' : ''} ${sideControls ? 'controls-side' : ''} ${heroTurn ? 'hero-turn' : ''} ${hand?.runout && !complete ? 'table-runout' : ''}`}
        onPointerDown={unlockAudio}
      >
        {!phone && <ChipTip />}
        {/* No top bar: the table menu floats over the table's top-right corner. */}
        <div className="table-fab">
          {online && online.status === 'reconnecting' && (
            <span className="net-status">Reconnecting…</span>
          )}
          {practice && (
            <span className="practice-tag" title="A practice game: it isn't saved to the archive">
              Practice
            </span>
          )}
          {phone && seated && (
            <div className="phone-toggle" role="tablist" aria-label="Show">
              <button type="button" role="tab" aria-selected={view === 'cards'} className={view === 'cards' ? 'on' : ''} onClick={() => setPhoneView('cards')}>
                Cards
              </button>
              <button type="button" role="tab" aria-selected={view === 'board'} className={view === 'board' ? 'on' : ''} onClick={() => setPhoneView('board')}>
                Board
              </button>
            </div>
          )}
          <SettingsMenu
            floating
            phone={phone}
            info={{ name, sub: practice ? `${blindsLine} · Practice` : blindsLine }}
            onFair={() => setFairOpen(true)}
            computers={
              online?.isHost && tableId && !online.ending && !online.ended
                ? {
                    list: myComputers,
                    add: online.freeSeats.length ? addOneComputer : undefined,
                    remove: (id) => {
                      removeComputer(tableId, id);
                      setComputerTick((n) => n + 1);
                    },
                  }
                : undefined
            }
            onInvite={online ? () => setInviteOpen(true) : undefined}
            onPlayHere={showing && onDisplay ? () => onDisplay(false) : undefined}
            sitOut={
              heroPlayer
                ? { out: heroPlayer.sittingOut, toggle: () => (heroPlayer.sittingOut ? controller.sitIn() : controller.sitOut()) }
                : undefined
            }
            autoReady={
              online?.readyCheck && heroPlayer && controller.setAutoReady
                ? { on: online.autoReady, toggle: () => controller.setAutoReady!(!online.autoReady) }
                : undefined
            }
            onHistory={() => setHistoryOpen((o) => !o)}
            onEndGame={online?.isHost && online.started && !online.ending && controller.endGame ? () => controller.endGame!() : undefined}
            dealNow={
              // Host, ready check, between hands, someone not ready: deal anyway; they're sat out until they're back.
              online?.isHost && online.readyCheck && online.waitingForReady && online.waitingForReady.length > 0 && controller.dealNow
                ? {
                    sitsOut: online.waitingForReady.map((s) => state.seats[s]?.name ?? `Seat ${s + 1}`),
                    possible: online.readyCount >= 2,
                    deal: () => controller.dealNow!(),
                  }
                : undefined
            }
            blinds={
              online?.isHost && !online.ending && controller.setBlinds
                ? {
                    sb: state.config.smallBlind,
                    bb: state.config.bigBlind,
                    next: state.nextBlinds ? { sb: state.nextBlinds.smallBlind, bb: state.nextBlinds.bigBlind } : null,
                    set: (sb, bb) => controller.setBlinds!(sb, bb),
                  }
                : undefined
            }
            practice={
              !online || !(online.isHost || practice)
                ? undefined
                : online.oneWayPractice
                  ? practice
                    ? {
                        on: true,
                        pending: online.goLive,
                        startReal: online.isHost && controller.startRealGame ? () => controller.startRealGame!() : undefined,
                        buyIn: fmt(state.config.startingStack),
                      }
                    : undefined
                  : { on: practice, toggle: online.isHost && controller.setPractice ? () => controller.setPractice!(!practice) : undefined }
            }
            onTour={
              practice
                ? () => {
                    resetTour();
                    setTourOpen(true);
                  }
                : undefined
            }
            onExport={controller.exportSession ? () => downloadJson(`fair-poker-${online?.tableId ?? 'session'}.json`, controller.exportSession!()) : undefined}
            onVerify={
              controller.verify
                ? () => {
                    setReport('running');
                    void controller.verify!().then(setReport);
                  }
                : undefined
            }
            online={!!online}
            heroInHand={heroInHand}
            onLeave={onLeave}
          />
        </div>
        {inviteOpen && online && <InviteSheet link={online.link} onClose={() => setInviteOpen(false)} />}
        {tourOpen && <PracticeTour onClose={() => setTourOpen(false)} />}
        {fairOpen && <FairExplainer onClose={() => setFairOpen(false)} />}

        {online?.outdated && (
          <div className="halt-banner" role="alert">
            <div>
              {online.outdated === 'page' ? (
                <>
                  <b>This table runs a newer version of Fair Poker.</b> Reload the page to play.
                </>
              ) : (
                <>
                  <b>This table was made with an older version of Fair Poker.</b> Its rules differ from this page's, so
                  you can watch but not play. Start a new table, or resume from this table's session file.
                </>
              )}
            </div>
            {online.outdated === 'page' && (
              <div className="halt-actions">
                <button className="chip-btn chip-btn-go" type="button" onClick={() => window.location.reload()}>
                  Reload
                </button>
              </div>
            )}
          </div>
        )}

        {online?.isHost && controller.answerMove && online.moves.length > 0 && (
          <div className="move-banner" role="alert">
            {online.moves.map((m) => (
              <div key={m.pub} className="move-request">
                <div>
                  <b>Someone on a new device says they're {m.name}.</b> Allow it only if it really is them: their seat and
                  chips move to that device{m.afterHand ? ', once this hand ends' : ''}.
                </div>
                <div className="halt-actions">
                  <button className="chip-btn" type="button" onClick={() => controller.answerMove!(m.pub, false)}>
                    Refuse
                  </button>
                  <button
                    className="chip-btn chip-btn-go"
                    type="button"
                    disabled={m.afterHand}
                    title={m.afterHand ? 'After this hand' : undefined}
                    onClick={() => controller.answerMove!(m.pub, true)}
                  >
                    Allow
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {online?.halt && (
          <div className="halt-banner" role="alert">
            <div>
              <b>This table has stopped: the relay broke the rules.</b> {online.halt.reason}. The hand in progress was void
              and stacks restored. Export the session to keep playing on a new table from the last finished hand.
            </div>
            <div className="halt-actions">
              <button className="chip-btn chip-btn-go" type="button" onClick={() => setHaltResults(true)}>
                Results so far
              </button>
              <button className="chip-btn" type="button" onClick={() => downloadText(`fair-poker-halt-${online.tableId}.json`, online.halt!.proof)}>
                Download proof
              </button>
              <button className="chip-btn" type="button" onClick={() => downloadJson(`fair-poker-${online.tableId}.json`, controller.exportSession!())}>
                Export session
              </button>
            </div>
          </div>
        )}

        {showing && online && online.status === 'live' && online.freeSeats.length > 0 && <TableQr link={online.link} />}
        {phone ? (
          <main className="phone-area">
            {/* Room for the switch and the menu. The table's name and blinds are in the menu. */}
            {seated && <div className="phone-head" aria-hidden />}
            {view === 'cards' && seated ? (
              <PhoneCards
                message={phoneMessage}
                state={state}
                hero={hero}
                deadline={deadline}
                turnMs={turnMs}
                headline={headline}
                handName={handLabel(heroHs, hero)}
                lastSentence={lastMoveOf(hand, (e) => logSentence(state, e, fmt, online?.realFrom ?? 0))}
                nightNet={online?.ledger.find((e) => e.me)?.net ?? null}
                revealed={!!hand && revealedHand === hand.number}
                onReveal={(up) => setRevealedHand(up && hand ? hand.number : null)}
              />
            ) : (
              <PhoneBoard
                message={phoneMessage}
                state={state}
                hero={hero}
                deadline={deadline}
                turnMs={turnMs}
                headline={headline}
                openSeats={online && !online.seated && online.status === 'live' && !claiming ? online.freeSeats : []}
                onSit={sitAt}
                claimSeats={online && claiming && !online.seated ? online.movableSeats : []}
                onClaim={(seat) => {
                  controller.moveSeat?.(seat);
                  setClaiming(false);
                }}
                join={
                  online && !online.seated && online.status === 'live' && online.freeSeats.length > 0 && !claiming
                    ? {
                        title: `Join ${name || 'the table'}`,
                        sub: `Blinds ${fmt(state.config.smallBlind)}/${fmt(state.config.bigBlind)} · Buy-in ${fmt(state.config.startingStack)}`,
                        field: (
                          <>
                            <div className="phone-section-label">Your name</div>
                            <JoinName />
                          </>
                        ),
                      }
                    : null
                }
              />
            )}
          </main>
        ) : (
        <main className="table-area">
          <div ref={wrapRef} className={`felt-wrap ${compactUi ? '' : 'roomy'} ${piles ? '' : 'no-piles'} ${portrait ? 'portrait' : 'landscape'} ${short ? 'short' : ''} ${(portrait || short) && n >= 7 ? 'crowded' : ''}`}>
            <div
              className="felt"
              ref={feltRef}
              style={
                {
                  // Rail and wood thickness in px, the same all the way round the racetrack.
                  '--rail': `${(portrait ? RAIL.portrait * felt.w : RAIL.landscape * felt.h).toFixed(1)}px`,
                  '--wood': `${(WOOD * Math.min(felt.w, felt.h)).toFixed(1)}px`,
                  '--logo': `${(Math.min(felt.w, felt.h * 2) * 0.034).toFixed(1)}px`,
                  // The betting line runs between the players' stacks (outside it) and their
                  // bets (inside), measured in from the felt's edge.
                  // (On a wide table the line has more room at its two ends than along its sides.)
                  '--line-y': `${((portrait ? BET_LINE.portrait : BET_LINE.landscape) * felt.h).toFixed(1)}px`,
                  '--line-x': `${((portrait ? BET_LINE.portrait : BET_LINE.landscapeEnds) * felt.h).toFixed(1)}px`,
                  // Players' chips scale with the table, so stacks stay clear of the line on small screens.
                  '--seat-chip': `${seatChip.toFixed(1)}px`,
                  // (Phones keep the shapes in the styles.)
                  ...(compactUi || portrait ? {} : { aspectRatio: `${aspect} / 1`, width: `min(100cqw, ${(aspect * 100).toFixed(2)}cqh)` }),
                  // Seven or more: a smaller deck beside the dealer.
                  '--deck-s': share ? DECK_SCALE : 1,
                  '--s': seatScale.toFixed(3),
                  '--s-hero': heroScale.toFixed(3),
                } as CSSProperties
              }
            >
              {/* The table itself: padded rail, wooden racetrack, felt with its betting line and logo. */}
              <div className="table-rail" aria-hidden />
              <div className="table-wood" aria-hidden />
              <div className="table-felt" aria-hidden>
                <div className="table-line" />
                <div className="table-logo">
                  {/* Drawn, not the ♠ character: its size differs from font to font. */}
                  <svg className="table-logo-spade" viewBox="0 0 100 120">
                    <path d="M50 0C50 0 0 38 0 70c0 17 13 28 28 28 9 0 16-4 20-10-1 12-6 23-15 32h34c-9-9-14-20-15-32 4 6 11 10 20 10 15 0 28-11 28-28C100 38 50 0 50 0Z" />
                  </svg>
                  Fair Poker
                </div>
              </div>

              <div className="table-center">
                <div className="pot-row" ref={potRef}>
                  {middlePot > 0 && (
                    <div className="pot" key={hand?.number}>
                      <ChipStack amount={middlePot} chips={potChips(hand!, middlePot)} variant="pot" />
                    </div>
                  )}
                </div>
                <div
                  className="board"
                  style={
                    deckSpot && deckPaths
                      ? ({ '--deck-dx': `${deckPaths.dx}px`, '--deck-dy': `${deckPaths.dy}px` } as CSSProperties)
                      : undefined
                  }
                >
                  {!deckSpot && deck}
                  <DiscardPile ref={pileRef} handNumber={hand?.number ?? 0} count={discards} />
                  <ShuffleShow active={shuffling} deckRef={deckRef} pileRef={pileRef} />
                  {Array.from({ length: 5 }, (_, i) => {
                    const c = hand?.board[i];
                    // The flop slides off the deck as a pile to the first slot, fans out, then
                    // turns over; the turn and river slide off the deck and turn over.
                    const flop = i < 3;
                    // The newest street comes off the deck once its burn card is on the pile.
                    // (Only ever shortened afterwards, so a finished card never replays.)
                    const newest = flop ? board === 3 : board === i + 1;
                    // In an all-in runout the new cards wait a moment longer, then turn over slowly.
                    const slow = newest && !!hand?.runout;
                    const wait = newest ? burnMs() + (slow ? RUNOUT.flipWaitMs * speedFactor() : 0) : 0;
                    return c !== undefined ? (
                      <PlayingCard
                        key={`${hand!.number}-${i}`}
                        card={c}
                        size="md"
                        index={i}
                        delay={wait}
                        flipDelay={wait + (flop ? 760 + i * 110 : 520)}
                        highlight={highlight.has(c)}
                        mine={mine.has(c)}
                        dim={highlight.size > 0 && !highlight.has(c)}
                        className={`board-card ${flop ? 'board-flop' : 'board-drop'} ${slow ? 'board-slow' : ''}`}
                      />
                    ) : (
                      <CardSlot key={i} size="md" />
                    );
                  })}
                  {/* The five card outlines are printed on the felt, under the cards: they stay
                      while cards are dealt onto them, like a casino table's markings. (Last, so the
                      cards' order among the board's children is unchanged.) */}
                  <div className="board-prints" aria-hidden>
                    {Array.from({ length: 5 }, (_, i) => (
                      <span key={i} className="board-print" />
                    ))}
                  </div>
                </div>
                <div className={`center-message ${complete && headline.length > 0 && !portrait ? 'center-message-result' : ''}`}>
                  {shuffling && !gameStarting && (
                    <span className="shuffling">
                      Shuffling…
                    </span>
                  )}
                  {gameStarting && (
                    <div className="game-starting" role="status">
                      <div className="game-starting-main">The game is starting</div>
                      <div className="game-starting-sub">Everyone is back to {fmt(state.config.startingStack)}. Results count from here.</div>
                    </div>
                  )}
                  {/* On a phone the felt has no room for it: the result goes where the controls are. */}
                  {complete && headline.length > 0 && !portrait && (
                    <div className={`result-banner ${(result?.net[hero] ?? 0) > 0 ? 'result-hero' : ''}`}>
                      {headline.slice(0, 3).map((l, i) => (
                        <div key={i} className={i === 0 ? 'result-main' : 'result-sub'}>
                          {l}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {online &&
                !online.seated &&
                !showing &&
                online.status === 'live' &&
                online.freeSeats.map((seat) => {
                  const pos = layout(seat, hero, n, portrait, aspect);
                  return (
                    <button
                      key={`open-${seat}`}
                      type="button"
                      className="seat-open"
                      style={{ left: `${pos.x}%`, top: `${pos.y}%` }}
                      onClick={() => sitAt(seat)}
                    >
                      Sit here
                    </button>
                  );
                })}

              {online &&
                claiming &&
                !online.seated &&
                online.status === 'live' &&
                online.movableSeats.map((seat) => {
                  const pos = layout(seat, hero, n, portrait, aspect);
                  return (
                    <button
                      key={`claim-${seat}`}
                      type="button"
                      className="seat-open seat-claim"
                      style={{ left: `${pos.x}%`, top: `${pos.y}%` }}
                      onClick={() => {
                        controller.moveSeat?.(seat);
                        setClaiming(false);
                      }}
                    >
                      I'm {state.seats[seat]?.name ?? `Seat ${seat + 1}`}
                    </button>
                  );
                })}

              {state.seats.map((player, seat) => {
                if (!player) return null;
                const hs = hand?.players[seat] ?? null;
                const pos = layout(seat, hero, n, portrait, aspect);
                const isWinner = complete && (result?.net[seat] ?? 0) > 0;
                const won = isWinner ? (wonBySeat.get(seat) ?? 0) : 0;
                const k = Math.max(0, dealOrder.indexOf(seat));
                return (
                  <Seat
                    key={seat}
                    seat={seat}
                    player={player}
                    hs={hs}
                    isHero={seat === hero}
                    isActing={!!hand && !complete && hand.toAct === seat}
                    deadline={deadline}
                    turnMs={turnMs}
                    visibleCards={visibleCards(hs, seat)}
                    highlight={highlight}
                    mine={mine}
                    won={won}
                    net={complete ? (result?.net[seat] ?? 0) : 0}
                    isWinner={isWinner}
                    handLabel={handLabel(hs, seat)}
                    handComplete={complete}
                    cardsDealt={cardsDealt}
                    x={pos.x}
                    y={pos.y}
                    // In the seat's own (scaled) units, so the cards still fly from the deck.
                    dealFrom={{
                      x: ((deckAt.x - pos.x) / 100) * felt.w / (seat === hero ? heroScale : seatScale),
                      y: ((deckAt.y - pos.y) / 100) * felt.h / (seat === hero ? heroScale : seatScale),
                    }}
                    muckTo={{
                      x: ((pileAt.x - pos.x) / 100) * felt.w / (seat === hero ? heroScale : seatScale),
                      y: ((pileAt.y - pos.y) / 100) * felt.h / (seat === hero ? heroScale : seatScale),
                    }}
                    dealDelays={[k * dealCardMs(), (k + dealOrder.length) * dealCardMs()]}
                    side={pos.side}
                    smallBlind={state.config.smallBlind}
                    compact={portrait || short}
                    pileSide={pileSide(pos.side, pos.x, portrait, pos.level)}
                    upper={pos.y < 50}
                    offline={online?.offline.includes(seat)}
                    ready={readyFor(seat)}
                    actionKey={hs?.lastAction && hand ? `${hand.number}-${hand.street}-${hs.lastAction.kind}-${hs.lastAction.amount}` : undefined}
                    decideDeadline={snap.deciding?.seat === seat ? snap.deciding.deadline : null}
                    reveal={
                      hand && hs && (hand.phase === 'SHOWDOWN' || complete)
                        ? hs.shown
                          ? { kind: 'show', key: `${hand.number}-show` }
                          : hs.mucked
                            ? { kind: 'muck', key: `${hand.number}-muck` }
                            : undefined
                        : undefined
                    }
                  />
                );
              })}

              {hand &&
                !complete &&
                hand.players.map((hs) => {
                  if (!hs || hs.streetBet <= 0) return null;
                  const pos = betAt(hs.seat);
                  return (
                    <div
                      className="bet"
                      key={`bet-${hs.seat}`}
                      data-bet={hs.seat}
                      style={{
                        left: `${pos.x}%`,
                        top: `${pos.y}%`,
                      }}
                    >
                      <ChipStack amount={hs.streetBet} />
                    </div>
                  );
                })}

              {flights.map((f) => (
                <div
                  key={f.id}
                  className={`flight ${f.push ? 'flight-push' : ''} ${f.pile ? 'flight-sweep' : ''}`}
                  style={
                    {
                      left: `${f.from.x}%`,
                      top: `${f.from.y}%`,
                      '--dx': `${f.dx}px`,
                      '--dy': `${f.dy}px`,
                      '--dur': `${f.duration}ms`,
                      '--lift': `${Math.min(60, 14 + Math.hypot(f.dx, f.dy) * 0.12)}px`,
                    } as CSSProperties
                  }
                  aria-hidden
                >
                  {f.pile ? (
                    <span className="flight-chip flight-pile" style={{ animationDelay: `${f.delay}ms` }}>
                      <ChipPile chips={f.chips} />
                    </span>
                  ) : f.chips.map((v, j) =>
                    f.push ? (
                      // Pushed as one: chips stacked in three columns, all moving together.
                      <span
                        key={j}
                        className="flight-chip"
                        style={{ animationDelay: `${f.delay}ms`, marginLeft: `calc(var(--chip) * ${((j % 3) - 1) * 1.15})`, marginTop: `calc(var(--thick) * ${-Math.floor(j / 3)})` }}
                      >
                        <Chip value={v} />
                      </span>
                    ) : (
                      <span key={j} className="flight-chip" style={{ animationDelay: `${f.delay + j * 55}ms` }}>
                        <Chip value={v} style={{ animationDelay: `${f.delay + j * 55}ms` }} />
                      </span>
                    ),
                  )}
                </div>
              ))}

              {bursts.map((b) => (
                <div key={b.id} className="burst" style={{ left: `${b.x}%`, top: `${b.y}%` }} aria-hidden>
                  {Array.from({ length: SPARKS }, (_, j) => (
                    <span
                      key={j}
                      className="spark"
                      style={
                        {
                          '--a': `${(360 / SPARKS) * j + (j % 2) * 9}deg`,
                          '--r': `${j % 2 ? 46 : 70}px`,
                          animationDelay: `${b.delay + (j % 3) * 40}ms`,
                        } as CSSProperties
                      }
                    />
                  ))}
                  <span className="burst-ring" style={{ animationDelay: `${b.delay}ms` }} />
                </div>
              ))}

              {/* Wide tables: the deck in front of the dealer, gliding on when the button moves. */}
              {deckSpot && (
                <div
                  className="deck-spot"
                  style={
                    {
                      left: `${deckSpot.x}%`,
                      top: `${deckSpot.y}%`,
                      ...(deckPaths ? { '--burn-x': `${deckPaths.bx}px`, '--burn-y': `${deckPaths.by}px` } : {}),
                    } as CSSProperties
                  }
                >
                  {deck}
                </div>
              )}
              {hand && (
                <div
                  className="dealer-button"
                  style={{
                    left: `${layout(hand.button, hero, n, portrait, aspect, share).buttonX}%`,
                    top: `${layout(hand.button, hero, n, portrait, aspect, share).buttonY}%`,
                  }}
                  title="Dealer button"
                >
                  D
                </div>
              )}
            </div>
          </div>
          {/* In the corner outside the table, so it covers nothing on the felt. Once opened it's gone:
              the explainer stays in the menu. */}
          {desktop && !settings.fairSeen && (
            <button
              className="fair-link"
              type="button"
              // Enter and Space press this button, not your hand.
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && e.stopPropagation()}
              onKeyUp={(e) => e.key === ' ' && e.stopPropagation()}
              onClick={() => {
                updateSettings({ fairSeen: true });
                setFairOpen(true);
              }}
            >
              <svg viewBox="0 0 16 16" aria-hidden>
                <circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="8" cy="4.9" r="0.95" fill="currentColor" />
                <path d="M8 7.4v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              How is this fair?
            </button>
          )}
        </main>
        )}

        {/* Your turn fills the controls; every other state sits in the middle of them. */}
        <footer className={`controls ${legal ? '' : 'controls-centred'} ${hurry && legal ? 'controls-hurry' : ''} ${urgent && legal ? 'controls-urgent' : ''}`}>
          {snap.notice && (
            // Someone joined, rebought, is leaving, left or moved device: everyone is told. Its own
            // place, above any other message, so a passing error never hides it.
            <div
              className={`toast toast-info toast-notice ${error || (online?.ending && !online.ended) || (heroInHand && heroPlayer?.sittingOut) ? 'toast-stacked' : ''}`}
              role="status"
              key={snap.notice.id}
            >
              {snap.notice.notices.map((n) => noticeText(n, fmt)).join(' · ')}
            </div>
          )}
          {error ? (
            <div className="toast">{error}</div>
          ) : online?.ending && !online.ended ? (
            <div className="toast toast-info" role="status">
              The host ended the game · this is the last hand
            </div>
          ) : (
            heroInHand &&
            heroPlayer?.sittingOut && (
              // Sitting out takes effect between hands: this one is played out first.
              <div className="toast toast-info" role="status">
                You'll sit out after this hand · <b>S</b> to stay in
              </div>
            )
          )}
          {/* Phones: the Call button says the price, and there's no room for a line over the cards. */}
          {!phone && !(online && onlineDock(online)) && oddsBanner}
          {snap.showdown && controller.chooseShowdown && confirmMuck ? (
            // Mucking a hand that can still win gives up the pot: asked once. If time runs out, it's shown.
            <Dock
              caption={
                <>
                  Your hand can still win. Muck anyway? · Showing in <Countdown endsAt={snap.showdown.endsAt} />
                </>
              }
            >
              <button className="btn btn-fold" type="button" onClick={() => controller.chooseShowdown!('muck')}>
                Muck anyway
              </button>
              <button className="btn btn-raise" type="button" onClick={() => controller.chooseShowdown!('show')}>
                Show
              </button>
            </Dock>
          ) : snap.showdown && controller.chooseShowdown ? (
            // Your turn at the showdown: show or muck. The highlighted choice happens if you don't tap.
            <Dock
              caption={
                <>
                  Your turn to show · {snap.showdown.suggest === 'show' ? 'Showing' : 'Mucking'} in <Countdown endsAt={snap.showdown.endsAt} />
                </>
              }
            >
              <button
                className={`btn ${snap.showdown.suggest === 'muck' ? 'btn-raise' : 'btn-call'}`}
                type="button"
                onClick={() => (snap.showdown!.canWin ? setConfirmMuck(true) : controller.chooseShowdown!('muck'))}
              >
                Muck
              </button>
              <button
                className={`btn ${snap.showdown.suggest === 'show' ? 'btn-raise' : 'btn-call'}`}
                type="button"
                onClick={() => controller.chooseShowdown!('show')}
              >
                Show
              </button>
            </Dock>
          ) : snap.showOffer && controller.showCards ? (
            // Won with everyone else folded: show your cards if you like (hidden unless you tap).
            <Dock
              caption={
                <>
                  Everyone folded · Show your cards? Hidden in <Countdown endsAt={snap.showOffer.endsAt} />
                </>
              }
            >
              <button className="btn btn-raise" type="button" onClick={() => controller.keepCardsHidden!()}>
                Keep hidden
              </button>
              <button className="btn btn-call" type="button" onClick={() => controller.showCards!()}>
                Show cards
              </button>
            </Dock>
          ) : online && onlineDock(online) ? (
            onlineDock(online)
          ) : legal ? (
            <ActionBar
              phone={phone}
              legal={legal}
              pot={hand ? potTotal(hand) : 0}
              bigBlind={state.config.bigBlind}
              onAct={onAct}
            />
          ) : waitingTurn ? (
            <PreActions
              value={preAction}
              facingBet={facingBet}
              callAmount={hand && heroHs ? hand.currentBet - heroHs.streetBet : 0}
              waitingFor={hand && hand.toAct !== null ? (state.seats[hand.toAct]?.name ?? null) : null}
              onChange={(p) => controller.setPreAction(p)}
            />
          ) : heroPlayer && heroPlayer.stack === 0 && !heroInHand ? (
            <Dock caption={withResult("You're out of chips")}>
              <button className="btn btn-raise" type="button" onClick={() => controller.rebuy()}>
                Rebuy <span className="btn-amount">{fmt(state.config.startingStack)}</span>
              </button>
            </Dock>
          ) : heroPlayer?.sittingOut && !heroInHand ? (
            <Dock caption={withResult("You're sitting out · The game carries on without you")}>
              <button className="btn btn-call" type="button" onClick={() => controller.sitIn()}>
                Sit back in
              </button>
            </Dock>
          ) : portrait && complete && headline.length > 0 && !onlyOneReady ? (
            <Dock tone="quiet">
              <div className={`result-banner result-in-dock ${(result?.net[hero] ?? 0) > 0 ? 'result-hero' : ''}`}>
                {headline.slice(0, 3).map((l, i) => (
                  <div key={i} className={i === 0 ? 'result-main' : 'result-sub'}>
                    {l}
                  </div>
                ))}
              </div>
            </Dock>
          ) : (
            <Dock tone="quiet">
              <DockStatus>
                {onlyOneReady
                  ? 'Only one player is ready, so waiting for other players'
                  : heroHs?.allIn && !complete
                  ? 'You are all-in'
                  : heroHs?.folded && !complete
                    ? 'Folded · Waiting for the next hand'
                    : complete
                      ? 'Next hand shortly…'
                      : shuffling
                        ? 'Shuffling…'
                        : 'Waiting for the next hand'}
              </DockStatus>
            </Dock>
          )}
        </footer>

        {historyOpen && (
          <HandLog current={state} history={online?.realFrom ? history.filter((h) => h.result.hand >= online.realFrom) : history} receipts={online?.receipts} notices={snap.notices} realFrom={online?.realFrom ?? 0} onClose={() => setHistoryOpen(false)} />
        )}

        {report && !(online?.ended && !resultsClosed) && !(online?.halt && haltResults) && (
          <VerifyPanel report={report} onClose={() => setReport(null)} />
        )}

        {online && ((online.ended && !resultsClosed) || (online.halt && haltResults)) && (
          <GameOver
            online={online}
            halted={!!online.halt && !(online.ended && !resultsClosed)}
            report={report}
            onVerify={() => {
              if (!controller.verify) return;
              setReport('running');
              void controller.verify().then(setReport);
            }}
            onExport={controller.exportSession ? () => downloadJson(`fair-poker-${online.tableId}.json`, controller.exportSession!()) : undefined}
            onClose={() => {
              setResultsClosed(true);
              setHaltResults(false);
            }}
            onLeave={onLeave}
          />
        )}

        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {announcement}
        </div>
      </div>
    </FmtContext.Provider>
  );
}

// ---------------------------------------------------------------------------------------

interface DeckProps {
  handNumber: number;
  /** Cards left in the deck; it gets thinner as they go. */
  remaining: number;
  shuffling: boolean;
  /** Changes for each burn: the top card flies to the discard pile before a street is dealt. */
  burnKey: string | null;
  burnMs: number;
}

/** The face-down deck beside the board. */
const Deck = forwardRef<HTMLDivElement, DeckProps>(function Deck({ remaining, shuffling, burnKey, burnMs }, ref) {
  const layers = Math.max(1, Math.min(7, Math.ceil(remaining / 8)));
  return (
    <div className={`deck ${shuffling ? 'deck-shuffling' : ''}`} ref={ref} aria-hidden>
      {Array.from({ length: layers }, (_, k) => (
        <span key={k} className="deck-card deck-layer" style={{ '--k': k } as CSSProperties} />
      ))}
      {burnKey && (
        <span key={burnKey} className="deck-card burn-card" style={{ '--burn-ms': `${burnMs}ms` } as CSSProperties} />
      )}
    </div>
  );
});

/**
 * The discard pile next to the deck, as in a home game: burn cards and folded hands,
 * thrown in loosely. Each card's angle and offset come from its position in the pile,
 * so the pile doesn't reshuffle itself as it grows. It is gathered up for the next hand.
 */
const DiscardPile = forwardRef<HTMLDivElement, { handNumber: number; count: number }>(function DiscardPile(
  { handNumber, count },
  ref,
) {
  const shown = Math.min(count, 14);
  return (
    <div className="discards" ref={ref} aria-hidden>
      {Array.from({ length: shown }, (_, i) => {
        const turn = ((i * 47 + 11) % 44) - 22;
        const dx = (((i * 29 + 5) % 13) - 6) * 0.05;
        const dy = (((i * 17 + 3) % 11) - 5) * 0.05;
        return (
          <span
            key={`${handNumber}-${i}`}
            className="deck-card discard-card"
            style={{ rotate: `${turn}deg`, translate: `${dx}em ${dy}em` } as CSSProperties}
          />
        );
      })}
    </div>
  );
});

interface SettingsProps {
  /** The shared display: become a playing screen again. */
  onPlayHere?: () => void;
  /** Phones: a round button floating over the table, and the top bar's items in the menu. */
  floating?: boolean;
  /** A phone: how your cards are shown is a choice. */
  phone?: boolean;
  info?: { name: string; sub: string };
  onInvite?: () => void;
  sitOut?: { out: boolean; toggle: () => void };
  /** Ready check tables: say ready by itself after every hand. */
  autoReady?: { on: boolean; toggle: () => void };
  onHistory?: () => void;
  /** Host: end the game for everyone. */
  onEndGame?: () => void;
  /** Host, ready check, between hands: deal without those not ready (they're sat out). */
  dealNow?: { sitsOut: string[]; possible: boolean; deal: () => void };
  /** Host: the blinds now, any change waiting for the next hand, and setting them. */
  blinds?: { sb: number; bb: number; next: { sb: number; bb: number } | null; set: (sb: number, bb: number) => void };
  /**
   * Practice mode: whether it's on, and for the host either the switch (older tables) or, from
   * practice, starting the real game (once; `pending` while the hand in progress finishes).
   */
  practice?: { on: boolean; toggle?: () => void; startReal?: () => void; pending?: boolean; buyIn?: string };
  /** Practice tables: show the tour again. */
  onTour?: () => void;
  online: boolean;
  onExport?: () => void;
  onVerify?: () => void;
  /** Opens "How is this fair?". */
  onFair: () => void;
  /** Host: the computer players this browser runs here; add one (when a seat is free) or take one off. */
  computers?: { list: (ComputerEntry & { leaving: boolean })[]; add?: () => void; remove: (id: string) => void };
  heroInHand: boolean;
  onLeave: () => void;
}

const SPEEDS: { id: Speed; label: string }[] = [
  { id: 'relaxed', label: 'Relaxed' },
  { id: 'normal', label: 'Normal' },
  { id: 'fast', label: 'Fast' },
];

/** Host: new blinds, from the next hand on (a hand in progress keeps its own). */
function BlindsEditor({ blinds, onDone }: { blinds: NonNullable<SettingsProps['blinds']>; onDone: () => void }) {
  const start = blinds.next ?? { sb: blinds.sb, bb: blinds.bb };
  const [sb, setSb] = useState(moneyInput(start.sb));
  const [bb, setBb] = useState(moneyInput(start.bb));
  const [small, big] = [parseMoney(sb), parseMoney(bb)];
  // It opens at the foot of a long menu: bring it into view (phones).
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest' }); // braces: an effect may return only a clean-up
  }, []);
  const problem = !(big >= 1)
    ? 'Enter a big blind'
    : !(small >= 0)
      ? 'Enter a small blind'
      : small > big
        ? "The small blind can't be more than the big blind"
        : small === blinds.sb && big === blinds.bb && !blinds.next
          ? 'Those are the blinds now'
          : null;
  const double = () => {
    setSb(moneyInput(Math.max(0, small) * 2 || blinds.sb * 2));
    setBb(moneyInput(Math.max(0, big) * 2 || blinds.bb * 2));
  };
  return (
    <form
      ref={ref}
      className="settings-confirm blinds-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem) return;
        blinds.set(small, big);
        onDone();
      }}
    >
      <span>New blinds, from the next hand on. Everyone at the table is told.</span>
      <div className="blinds-fields">
        <label>
          Small
          <input inputMode="decimal" value={sb} onChange={(e) => setSb(e.target.value)} aria-label="Small blind in dollars" />
        </label>
        <label>
          Big
          <input inputMode="decimal" value={bb} onChange={(e) => setBb(e.target.value)} aria-label="Big blind in dollars" />
        </label>
        <button className="chip-btn" type="button" onClick={double}>
          ×2
        </button>
      </div>
      {problem && <small className="blinds-problem">{problem}</small>}
      <div>
        {blinds.next && (
          <button
            className="chip-btn"
            type="button"
            onClick={() => {
              blinds.set(blinds.sb, blinds.bb);
              onDone();
            }}
          >
            Keep {money(blinds.sb)}/{money(blinds.bb)}
          </button>
        )}
        <button className="chip-btn" type="button" onClick={onDone}>
          Cancel
        </button>
        <button className="chip-btn chip-btn-primary" type="submit" disabled={!!problem}>
          Set
        </button>
      </div>
    </form>
  );
}

function SettingsMenu({ floating, phone, info, onFair, computers, onInvite, onPlayHere, sitOut, autoReady, onHistory, onEndGame, dealNow, blinds, practice, onTour, online, onExport, onVerify, heroInHand, onLeave }: SettingsProps) {
  const settings = useSettings();
  // The controls can move to the right only on a wide screen (a phone on its side already has them there).
  const wide = !useMediaQuery('(max-aspect-ratio: 1/1), (max-width: 700px), (max-height: 520px)');
  const [editBlinds, setEditBlinds] = useState(false);
  const mics = useMicrophones();
  const [open, setOpen] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [confirmReal, setConfirmReal] = useState(false);

  useEffect(() => {
    if (!open) {
      setConfirmLeave(false);
      setConfirmEnd(false);
      setConfirmReal(false);
      setEditBlinds(false);
      return;
    }
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (e instanceof MouseEvent && (e.target as Element).closest('.settings')) return;
      setOpen(false);
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', close);
    };
  }, [open]);

  const toggle = (label: string, checked: boolean, onClick: () => void) => (
    <button className="settings-item" role="menuitemcheckbox" aria-checked={checked} onClick={onClick} type="button">
      <span>{label}</span>
      <span className="switch" aria-hidden />
    </button>
  );

  return (
    <div className="settings">
      <button
        className={floating ? 'fab-btn' : 'chip-btn'}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Table menu"
        onClick={() => setOpen((o) => !o)}
      >
        {floating ? <GearIcon /> : '⋯'}
      </button>
      {open && (
        <div className="settings-menu" role="menu">
          {info && (
            <div className="settings-info">
              <div className="settings-info-name">{info.name}</div>
              <div className="settings-info-sub">{info.sub}</div>
            </div>
          )}
          {(onInvite || sitOut || onHistory) && (
            <>
              {onPlayHere && (
                <button className="settings-item settings-item-stack" role="menuitem" type="button" onClick={() => { setOpen(false); onPlayHere(); }}>
                  <span>Play here instead</span>
                  <small>Stop showing the table for phones</small>
                </button>
              )}
              {onInvite && (
                <button className="settings-item" role="menuitem" type="button" onClick={() => { setOpen(false); onInvite(); }}>
                  <span>Invite friends</span>
                </button>
              )}
              {autoReady && toggle('Auto ready', autoReady.on, autoReady.toggle)}
              {sitOut && (
                <button className="settings-item" role="menuitem" type="button" onClick={() => { setOpen(false); sitOut.toggle(); }}>
                  <span>{sitOut.out ? 'Sit back in' : 'Sit out'}</span>
                  <kbd>S</kbd>
                </button>
              )}
              {onHistory && (
                <button className="settings-item" role="menuitem" type="button" onClick={() => { setOpen(false); onHistory(); }}>
                  <span>Hand history</span>
                  <kbd>H</kbd>
                </button>
              )}
              <div className="settings-divider" />
            </>
          )}
          <div className="settings-group">Display</div>
          {toggle('Amounts in chips', settings.amounts === 'chips', () =>
            updateSettings({ amounts: settings.amounts === 'chips' ? 'money' : 'chips' }),
          )}
          {toggle('Pot odds', settings.showOdds, () => updateSettings({ showOdds: !settings.showOdds }))}
          {wide &&
            toggle('Controls on the right', settings.controlsSide === 'right', () =>
              updateSettings({ controlsSide: settings.controlsSide === 'right' ? 'bottom' : 'right' }),
            )}
          {phone &&
            toggle('Tap to show cards', settings.showCards === 'tap', () =>
              updateSettings({ showCards: settings.showCards === 'tap' ? 'hold' : 'tap' }),
            )}
          {toggle('Sound', settings.sound, () => {
            unlockAudio();
            updateSettings({ sound: !settings.sound });
          })}

          <div className="settings-group">Voice commands</div>
          {toggle('Voice commands', settings.voice, () => updateSettings({ voice: !settings.voice }))}
          <div className="settings-mic">
            <span>Confirm delay</span>
            {/* "Confirm": wait for you to say "OK" or "Confirm" instead of a countdown. */}
            <div className="segmented" role="radiogroup" aria-label="Seconds before a spoken command goes through">
              {([0, 1, 2, 3, 'confirm'] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  role="radio"
                  aria-checked={settings.voiceDelay === d}
                  className={settings.voiceDelay === d ? 'on' : ''}
                  onClick={() => updateSettings({ voiceDelay: d })}
                >
                  {d === 'confirm' ? 'Confirm' : `${d}s`}
                </button>
              ))}
            </div>
          </div>
          <label className="settings-mic">
            <span>Microphone</span>
            <select value={settings.micId} onChange={(e) => updateSettings({ micId: e.target.value })}>
              <option value="default">System default</option>
              {mics.map((m, i) => (
                <option key={m.deviceId} value={m.deviceId}>
                  {m.label || `Microphone ${i + 1}`}
                </option>
              ))}
            </select>
          </label>

          <div className="settings-group">Animation speed</div>
          <div className="settings-speed segmented" role="radiogroup" aria-label="Game speed">
            {SPEEDS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="radio"
                aria-checked={settings.speed === s.id}
                className={settings.speed === s.id ? 'on' : ''}
                onClick={() => updateSettings({ speed: s.id })}
              >
                {s.label}
              </button>
            ))}
          </div>

          {computers && (
            <>
              <div className="settings-group">Computer players</div>
              <button className="settings-item settings-item-stack" role="menuitem" type="button" disabled={!computers.add} onClick={() => computers.add?.()}>
                <span>Add a computer player</span>
                <small>{computers.add ? 'Plays from this browser, with its own keys' : 'No free seat'}</small>
              </button>
              {computers.list.map((c) => (
                <button key={c.id} className="settings-item settings-item-stack" role="menuitem" type="button" disabled={c.leaving} onClick={() => computers.remove(c.id)}>
                  <span>Remove {c.name}</span>
                  {c.leaving && <small>Leaving after this hand</small>}
                </button>
              ))}
            </>
          )}
          <div className="settings-group">Fair play</div>
          <button className="settings-item" role="menuitem" type="button" onClick={() => { setOpen(false); onFair(); }}>
            <span>How is this fair?</span>
          </button>
          {(onExport || onVerify) && (
            <>
              {onVerify && (
                <button className="settings-item" role="menuitem" type="button" onClick={() => { setOpen(false); onVerify(); }}>
                  <span>Verify session</span>
                </button>
              )}
              {onExport && (
                <button className="settings-item" role="menuitem" type="button" onClick={() => { setOpen(false); onExport(); }}>
                  <span>Export session</span>
                </button>
              )}
            </>
          )}

          <div className="settings-divider" />
          {blinds &&
            (editBlinds ? (
              <BlindsEditor blinds={blinds} onDone={() => setEditBlinds(false)} />
            ) : (
              <button className="settings-item settings-item-stack" role="menuitem" type="button" onClick={() => setEditBlinds(true)}>
                <span>Change blinds</span>
                <small>
                  {blinds.next
                    ? `${money(blinds.sb)}/${money(blinds.bb)} now · ${money(blinds.next.sb)}/${money(blinds.next.bb)} from the next hand`
                    : `${money(blinds.sb)}/${money(blinds.bb)} now`}
                </small>
              </button>
            ))}
          {practice?.startReal &&
            (practice.pending ? (
              <button className="settings-item settings-item-stack" role="menuitem" type="button" disabled>
                <span>Start game</span>
                <small>The real game starts after this hand</small>
              </button>
            ) : confirmReal ? (
              <div className="settings-confirm">
                <span>
                  Start the real game? Everyone stays seated and goes back to the buy-in ({practice.buyIn}). Results and the hand history count
                  from the next hand, and the game is saved. You can't go back to practice.
                </span>
                <div>
                  <button className="chip-btn" type="button" onClick={() => setConfirmReal(false)}>
                    Not yet
                  </button>
                  <button
                    className="chip-btn"
                    type="button"
                    onClick={() => {
                      setConfirmReal(false);
                      setOpen(false);
                      practice.startReal!();
                    }}
                  >
                    Start game
                  </button>
                </div>
              </div>
            ) : (
              <button className="settings-item settings-item-stack" role="menuitem" type="button" onClick={() => setConfirmReal(true)}>
                <span>Start game</span>
                <small>End practice: results start counting</small>
              </button>
            ))}
          {practice?.toggle && (
            <button className="settings-item settings-item-stack" role="menuitemcheckbox" aria-checked={practice.on} type="button" onClick={practice.toggle}>
              <span className="settings-item-row">
                Practice mode <span className="switch" aria-hidden />
              </span>
              <small>{practice.on ? "This game isn't saved to the archive" : 'Turn on for a game that isn’t saved'}</small>
            </button>
          )}
          {onTour && (
            <button className="settings-item" role="menuitem" type="button" onClick={() => { setOpen(false); onTour(); }}>
              <span>Show tutorial</span>
            </button>
          )}
          {dealNow && (
            <button
              className="settings-item settings-item-stack"
              role="menuitem"
              type="button"
              disabled={!dealNow.possible}
              onClick={() => {
                setOpen(false);
                dealNow.deal();
              }}
            >
              <span>Deal now</span>
              <small>
                {dealNow.possible
                  ? `Sits out ${listNames(dealNow.sitsOut)} until they're back`
                  : 'Needs at least two players ready'}
              </small>
            </button>
          )}
          {onEndGame &&
            (confirmEnd ? (
              <div className="settings-confirm">
                <span>End the game for everyone? A hand in progress is played out first, then everyone sees the results.</span>
                <div>
                  <button className="chip-btn" type="button" onClick={() => setConfirmEnd(false)}>
                    Keep playing
                  </button>
                  <button
                    className="chip-btn chip-btn-danger"
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onEndGame();
                    }}
                  >
                    End game
                  </button>
                </div>
              </div>
            ) : (
              <button className="settings-item" role="menuitem" type="button" onClick={() => setConfirmEnd(true)}>
                <span>End game</span>
              </button>
            ))}
          {confirmLeave ? (
            <div className="settings-confirm">
              <span>Leave mid-hand? You'll fold.</span>
              <div>
                <button className="chip-btn" type="button" onClick={() => setConfirmLeave(false)}>
                  Stay
                </button>
                <button className="chip-btn chip-btn-danger" type="button" onClick={onLeave}>
                  Leave
                </button>
              </div>
            </div>
          ) : (
            <button
              className="settings-item"
              role="menuitem"
              type="button"
              onClick={() => (heroInHand ? setConfirmLeave(true) : onLeave())}
            >
              <span>Leave table</span>
            </button>
          )}
          <div className="settings-divider" />
          <BuildBadge />
        </div>
      )}
    </div>
  );
}

/** The name you play under, remembered from the lobby. */
function savedName(): string {
  try {
    return String(JSON.parse(localStorage.getItem('fairpoker.lobby') ?? '{}').heroName ?? '').trim();
  } catch {
    return '';
  }
}

function saveName(heroName: string): void {
  try {
    const saved = JSON.parse(localStorage.getItem('fairpoker.lobby') ?? '{}');
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ ...saved, heroName }));
  } catch {
    // Storage unavailable: you'll be asked again next time.
  }
}

/** Your name, before taking a seat at an online table. */
function JoinName() {
  const [value, setValue] = useState(savedName);
  return (
    <label className="join-field">
      <span className="visually-hidden">Your name</span>
      <input
        className="join-name amount-input"
        value={value}
        maxLength={24}
        placeholder="Your name"
        autoFocus={!value}
        onChange={(e) => {
          setValue(e.target.value);
          saveName(e.target.value.trim());
        }}
      />
    </label>
  );
}

/** Whole seconds left until `endsAt`, counting down. */
function Countdown({ endsAt }: { endsAt: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, []);
  return <b>{Math.max(0, Math.ceil((endsAt - now) / 1000))}</b>;
}

/** "Ben", "Ben and Chloe", "Ben, Chloe and Dev". */
function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadJson(name: string, value: unknown): void {
  downloadText(name, JSON.stringify(value));
}

/** The result of re-checking the whole session: signatures, chain, every pot, every receipt. */
function VerifyPanel({ report, onClose }: { report: VerifyReport | 'running'; onClose: () => void }) {
  return (
    <div className="verify-panel" role="dialog" aria-label="Session verification">
      <header>
        <h2>Verify session</h2>
        <button className="icon-btn" type="button" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </header>
      <Verification report={report} />
    </div>
  );
}

/**
 * The end of a game: everyone's result, who pays whom to settle up, and this device's check of the
 * whole game (run as soon as it opens).
 */
function GameOver({
  online,
  halted,
  report,
  onVerify,
  onExport,
  onClose,
  onLeave,
}: {
  online: OnlineInfo;
  /** Results up to a halt, not the end of the game. */
  halted?: boolean;
  report: VerifyReport | 'running' | null;
  onVerify: () => void;
  onExport?: () => void;
  onClose: () => void;
  onLeave: () => void;
}) {
  const fmt = useFmt();
  // Check when the results open, and again as players' signatures on the last hand come in (they
  // follow the hand by a moment), so the count of hands signed by everyone settles.
  const last = Math.max(0, ...Object.keys(online.receipts).map(Number));
  const lastSigned = online.receipts[last]?.signed ?? 0;
  useEffect(() => {
    if (report === 'running') return;
    const t = setTimeout(onVerify, report ? 600 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastSigned]);
  const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : n < 0 ? `−${fmt(-n)}` : fmt(0));
  return (
    <div className="game-over-wrap" role="dialog" aria-modal="true" aria-label={halted ? 'Results up to the halt' : 'Game over'}>
      <div className="game-over">
        <header>
          <h2>{halted ? 'Results up to the halt' : 'Game over'}</h2>
          <button className="icon-btn" type="button" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        {halted && (
          <p className="go-note">
            The table stopped, and the hand in progress was void. Settle these results now. A table resumed from this
            session starts everyone with the stacks below as their buy-in, so it only counts what happens after.
          </p>
        )}

        <section>
          <h3>Results</h3>
          <table className="go-results">
            <thead>
              <tr>
                <th>Player</th>
                <th>Bought in</th>
                <th>Ended with</th>
                <th>Net</th>
              </tr>
            </thead>
            <tbody>
              {online.ledger.map((p) => (
                <tr key={p.pub} className={p.me ? 'go-me' : ''}>
                  <td>
                    {p.name}
                    {p.me && <span className="you-tag">You</span>}
                  </td>
                  <td>{fmt(p.bought)}</td>
                  <td>{fmt(p.cashed + p.stack)}</td>
                  <td className={p.net > 0 ? 'go-up' : p.net < 0 ? 'go-down' : ''}>{signed(p.net)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section>
          <h3>To settle up</h3>
          {online.settlement.length === 0 ? (
            <p className="go-square">Everyone is square: nobody owes anything.</p>
          ) : (
            <ul className="go-pay">
              {online.settlement.map((t, i) => (
                <li key={i} className={t.fromMe || t.toMe ? 'go-me' : ''}>
                  <b>{t.fromMe ? 'You' : t.from}</b> {t.fromMe ? 'pay' : 'pays'} <b>{t.toMe ? 'you' : t.to}</b>{' '}
                  <span className="go-amount">{fmt(t.amount)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h3>Was it fair?</h3>
          <Verification report={report ?? 'running'} />
        </section>

        <footer>
          {onExport && (
            <button className="btn" type="button" onClick={onExport}>
              Export session
            </button>
          )}
          <button className="btn btn-call" type="button" onClick={onLeave}>
            Leave
          </button>
        </footer>
      </div>
    </div>
  );
}

/** A gear: the table menu's button on phones. */
function GearIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1.1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z" />
    </svg>
  );
}
