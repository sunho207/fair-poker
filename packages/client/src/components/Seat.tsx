import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Card, HandSeat, Player } from '@fairpoker/core';
import { initials, useFmt } from '../format';
import { useAnimatedNumber, useDelayed } from '../hooks';
import { ChipPile, playingMix, seedOf } from './Chips';
import { PlayingCard } from './PlayingCard';
import { TimerRing } from './TimerRing';
import { SHOWDOWN_CHOICE_MS } from '../game/runout';

export interface SeatProps {
  seat: number;
  player: Player;
  hs: HandSeat | null;
  isHero: boolean;
  isActing: boolean;
  deadline: number | null;
  turnMs: number;
  /** Cards to show face up (hero's own, or shown at showdown), else null. */
  visibleCards: Card[] | null;
  /** The winner's net for the hand (won less put in), shown in their badge. */
  net: number;
  /** Winning cards to highlight at showdown. */
  highlight: Set<Card>;
  /** Cards making the hero's current hand (subtle highlight). */
  mine: Set<Card>;
  /** Chips won this hand (when complete), for the "+1,240" badge. */
  won: number;
  isWinner: boolean;
  handLabel: string | null;
  handComplete: boolean;
  /** False until hole cards have been dealt this hand. */
  cardsDealt: boolean;
  x: number;
  y: number;
  /** Offset in px from this seat to the deck in the middle, for the deal animation. */
  dealFrom: { x: number; y: number };
  /** Offset in px from this seat to the discard pile, where folded cards go. */
  muckTo: { x: number; y: number };
  /** Delay before each of this seat's two cards arrive. */
  dealDelays: [number, number];
  side: 'top' | 'bottom' | 'left' | 'right';
  /** For choosing which chip values make up the stack. */
  smallBlind: number;
  /** Cramped layout (phones): shorter chip stacks. */
  compact: boolean;
  /** Where this player's chips sit relative to their name plate. */
  pileSide: 'left' | 'right' | 'below';
  /** In the top half of the table: chips hang down from the plate, toward the middle. */
  upper: boolean;
  /** Online: this player's browser isn't connected. */
  offline?: boolean;
  /** Identifies the latest action (hand, street, move), so its message pops up once per move. */
  actionKey?: string;
  /** Ready check tables, between hands: whether this player said they're ready (undefined: no check). */
  ready?: boolean;
  /** Choosing to show or muck at a showdown: when their time runs out (epoch ms). */
  decideDeadline?: number | null;
  /** This hand was turned up or mucked at the showdown (key: once per hand). */
  reveal?: { kind: 'show' | 'muck'; key: string };
}

/** What a player just did, in a few words, for the message that pops up at their seat. */
function actionWords(kind: string, amount: number, fmt: (n: number) => string): string | null {
  switch (kind) {
    case 'fold':
      return 'Folds';
    case 'check':
      return 'Checks';
    case 'call':
      return `Calls ${fmt(amount)}`;
    case 'bet':
      return `Bets ${fmt(amount)}`;
    case 'raise':
      return `Raises to ${fmt(amount)}`;
    case 'allin':
      return `All-in ${fmt(amount)}`;
    case 'timeout':
      return 'Timed out · folds';
    default:
      return null; // blinds and antes: the chips say it
  }
}

const ACTION_LABELS: Record<string, string> = {
  fold: 'Fold',
  check: 'Check',
  call: 'Call',
  bet: 'Bet',
  raise: 'Raise',
  allin: 'All-in',
  sb: 'Small blind',
  bb: 'Big blind',
  ante: 'Ante',
  timeout: 'Timed out',
};

export function Seat(props: SeatProps) {
  const { player, hs, isHero, isActing, deadline, turnMs, visibleCards, highlight, mine, won, isWinner, handLabel } =
    props;
  // "Shows" / "Mucks" on the name line for a moment, once per hand.
  const revealKey = props.reveal?.key;
  const [revealing, setRevealing] = useState(false);
  useEffect(() => {
    if (!revealKey) return;
    setRevealing(true);
    const t = setTimeout(() => setRevealing(false), 1800);
    return () => clearTimeout(t);
  }, [revealKey]);
  const fmt = useFmt();
  // A winner's stack counts up once the pot's chips have flown over.
  const stack = useAnimatedNumber(player.stack, 600, props.handComplete && props.won > 0 ? 700 : 0);
  // The chips in front of the player change at once when they bet, but a winner's
  // pile only grows when the pot's chips arrive.
  const pileAmount = useDelayed(player.stack, props.handComplete && props.won > 0 ? 760 : 0);
  const seed = useMemo(() => seedOf(player.name), [player.name]);
  const pile = useMemo(() => playingMix(pileAmount, props.smallBlind, seed), [pileAmount, props.smallBlind, seed]);
  const inHand = hs !== null;
  const folded = hs?.folded ?? false;
  const mucked = hs?.mucked ?? false;
  const status = props.offline
    ? 'Offline'
    : !inHand
    ? player.sittingOut
      ? 'Sitting out'
      : player.stack === 0
        ? 'Busted'
        : 'Waiting'
    : null;

  const action = hs?.lastAction;
  const showAction = action && !props.handComplete && action.kind !== 'sb' && action.kind !== 'bb';

  const classes = [
    'seat',
    `seat-${props.side}`,
    `seat-pile-${props.pileSide}`,
    props.upper ? 'seat-upper' : '',
    isHero ? 'seat-hero' : '',
    isActing ? 'seat-acting' : '',
    folded ? 'seat-folded' : '',
    !inHand ? 'seat-out' : '',
    isWinner ? 'seat-winner' : '',
    props.offline ? 'seat-offline' : '',
    props.ready === true ? 'seat-ready' : props.ready === false ? 'seat-not-ready' : '',
  ].join(' ');

  // An opponent's cards face up (shown at the showdown, or turned up for an all-in): larger, and
  // clear of the name plate, so they can be read at a glance.
  const open = !isHero && !!visibleCards?.some((c) => c !== null) && !folded;
  const cardSize = isHero ? 'lg' : open ? 'md' : 'sm';
  const dealStyle = {
    '--fx': `${props.dealFrom.x}px`,
    '--fy': `${props.dealFrom.y}px`,
    '--mx': `${props.muckTo.x}px`,
    '--my': `${props.muckTo.y}px`,
  } as CSSProperties;
  const showCards = props.cardsDealt && inHand;
  // Opponents' folded or mucked cards slide back to the middle and vanish.
  const toMuck = (folded && !isHero) || mucked;

  return (
    <div className={classes} style={{ left: `${props.x}%`, top: `${props.y}%` }} data-seat={props.seat}>
      <div className={`seat-cards ${open ? 'seat-cards-open' : ''}`} style={dealStyle}>
        {showCards &&
          (visibleCards ?? [null, null]).map((c, i) => (
            // Keyed by position, so a face-down card turns over in place at showdown.
            <PlayingCard
              key={i}
              card={c}
              size={cardSize}
              index={i}
              delay={props.dealDelays[i]}
              flipDelay={isHero ? (props.dealDelays[i] ?? 0) + 380 + i * 60 : undefined}
              turnDelay={i * 140}
              highlight={c !== null && highlight.has(c)}
              mine={c !== null && !props.handComplete && mine.has(c)}
              dim={folded || (props.handComplete && highlight.size > 0 && c !== null && !highlight.has(c))}
              className={`seat-card seat-card-${i} ${toMuck ? 'card-muck' : 'card-dealt'}`}
            />
          ))}
      </div>

      <div className="seat-plate">
        <div className="avatar">
          {props.decideDeadline != null ? (
            <TimerRing deadline={props.decideDeadline} totalMs={SHOWDOWN_CHOICE_MS} variant="decide" />
          ) : (
            isActing && deadline !== null && <TimerRing deadline={deadline} totalMs={turnMs} />
          )}
          <span className="avatar-initials">{initials(player.name)}</span>
          {props.ready !== undefined && (
            <span className={`ready-tag ${props.ready ? 'ready-yes' : 'ready-no'}`} title={props.ready ? 'Ready' : 'Not ready yet'} aria-label={props.ready ? 'Ready' : 'Not ready yet'}>
              {props.ready ? '✓' : '…'}
            </span>
          )}
        </div>
        <div className="seat-info">
          {/* All-in: the name stays; the stack line says it. */}
          {/* Their hand just came up or went into the muck: the name line says so for a moment (never over the cards). */}
          {revealing && props.reveal ? (
            <div className={`seat-name seat-action reveal-tag-${props.reveal.kind}`} role="status">
              {props.reveal.kind === 'show' ? 'Shows' : 'Mucks'}
            </div>
          ) : showAction && action.kind !== 'allin' ? (
            <div className={`seat-name seat-action action-${action.kind}`} key={`${action.kind}-${action.amount}`}>
              {ACTION_LABELS[action.kind]}
            </div>
          ) : mucked && !props.handComplete ? (
            <div className="seat-name seat-action action-fold">Muck</div>
          ) : (
            <div className="seat-name" title={player.computer ? `${player.name} (computer player)` : player.name}>
              {player.computer && (
                <span className="seat-cpu" aria-label="Computer player">
                  CPU
                </span>
              )}
              {player.name}
            </div>
          )}
          <div className="seat-stack">
            {hs?.allIn && !props.handComplete ? <span className="allin-tag">All-in</span> : fmt(stack)}
          </div>
        </div>
        {/* Only for a gain: a split pot can leave a winner down on the hand. */}
        {props.handComplete && won > 0 && props.net > 0 && (
          <div className="won-badge">
            Net: {props.net > 0 ? '+' : props.net < 0 ? '−' : ''}
            {fmt(Math.abs(props.net))}
          </div>
        )}
        {pileAmount > 0 && <ChipPile chips={pile} seed={seed} compact={props.compact} className="seat-chips" />}
        {/* Their hand just came up (or went into the muck): a glow on the plate, once. */}
        {props.reveal && <div key={props.reveal.key} className={`reveal-glow reveal-glow-${props.reveal.kind}`} aria-hidden />}
      </div>


      {/* What they just did, for everyone else to see: pops up, then fades. */}
      {!isHero && showAction && props.actionKey && actionWords(action.kind, action.amount, fmt) && (
        <div key={props.actionKey} className={`action-bubble action-bubble-${action.kind}`} role="status">
          {actionWords(action.kind, action.amount, fmt)}
        </div>
      )}
      {status && <div className="seat-status">{status}</div>}
      {handLabel && <div className={`hand-label ${isWinner ? 'hand-label-win' : ''}`}>{handLabel}</div>}
    </div>
  );
}
