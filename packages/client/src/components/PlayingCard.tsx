import type { CSSProperties } from 'react';
import { type Card, RANKS, rankOf, suitOf } from '@fairpoker/core';
import { cardWords } from '../text';

const SUIT_GLYPHS = ['♣', '♦', '♥', '♠'] as const;
const SUIT_NAMES = ['clubs', 'diamonds', 'hearts', 'spades'] as const;
const RANK_LABELS: Record<string, string> = { T: '10' };

export type CardSize = 'sm' | 'md' | 'lg';

interface Props {
  /** The card, or null for a face-down card. */
  card: Card | null;
  size?: CardSize;
  highlight?: boolean;
  /** Part of the hero's current made hand (subtle). */
  mine?: boolean;
  dim?: boolean;
  /** Delay in ms before the card's entrance motion starts. */
  delay?: number;
  /**
   * When set, the card arrives face down and turns face up after this many ms.
   * A card that is already mounted face down turns over by itself when `card`
   * goes from null to a value; this is only for cards that are known on arrival.
   */
  flipDelay?: number;
  /** Delay in ms before a mounted face-down card turns over (showdown). */
  turnDelay?: number;
  /** Position in a row, for staggering. */
  index?: number;
  className?: string;
}

/**
 * A two-sided card: the face and the back are separate layers on a 3D inner
 * element, so turning a card over is a real rotation rather than a swap.
 */
export function PlayingCard({
  card,
  size = 'md',
  highlight,
  mine,
  dim,
  delay = 0,
  flipDelay,
  turnDelay = 0,
  index = 0,
  className = '',
}: Props) {
  const style = {
    '--delay': `${delay}ms`,
    '--flip-delay': `${flipDelay ?? 0}ms`,
    '--turn-delay': `${turnDelay}ms`,
    '--i': index,
  } as CSSProperties;
  const classes = [
    'card',
    `card-${size}`,
    card === null ? 'card-down' : '',
    flipDelay !== undefined ? 'card-flip-in' : '',
    highlight ? 'card-highlight' : '',
    mine && !highlight ? 'card-mine' : '',
    dim ? 'card-dim' : '',
    className,
  ].join(' ');

  if (card === null) {
    return (
      <div className={classes} style={style} role="img" aria-label="face-down card">
        <div className="card-inner">
          <div className="card-face" />
          <div className="card-backface" />
        </div>
      </div>
    );
  }
  const rank = RANKS[rankOf(card)]!;
  const suit = suitOf(card);
  const label = RANK_LABELS[rank] ?? rank;
  const name = cardWords(card);
  return (
    <div className={classes} style={style} role="img" aria-label={name}>
      <div className="card-inner">
        <div className={`card-face suit-${SUIT_NAMES[suit]}`}>
          {/* The same index in two opposite corners; the second is turned upside down. */}
          {(['tl', 'br'] as const).map((corner) => (
            <span key={corner} className={`card-index card-index-${corner}`} aria-hidden>
              <span className="card-rank">{label}</span>
              <span className="card-pip">{SUIT_GLYPHS[suit]}</span>
            </span>
          ))}
        </div>
        <div className="card-backface" />
      </div>
    </div>
  );
}

export function CardSlot({ size = 'md' }: { size?: CardSize }) {
  return <div className={`card card-${size} card-slot`} aria-hidden />;
}
