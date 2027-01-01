import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from 'react';
import { type HandSeat, type LogEntry, type TableState, potTotal } from '@fairpoker/core';
import { type Fmt, useFmt } from '../format';
import { useSettings } from '../settings';
import { CardSlot, PlayingCard } from './PlayingCard';

/**
 * A phone is a controller: the table itself is on a shared screen (a laptop or a TV showing the
 * table) in front of everyone. It shows either your cards with what you need to act (Cards), or the
 * table as a list (Board), for a look at the board or to take a seat.
 */

const STREETS: Record<string, string> = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };

/** What's happening in the hand, in words: the street, or between hands. */
function stage(state: TableState): string {
  const hand = state.hand;
  if (!hand) return 'Between hands';
  if (hand.phase === 'COMPLETE') return 'Hand over';
  if (hand.phase === 'SHUFFLE' || hand.phase === 'DEAL_HOLE') return 'Dealing';
  if (hand.phase === 'SHOWDOWN') return 'Showdown';
  return STREETS[hand.street] ?? 'Playing';
}

/** A bar that drains from the time left to nothing (restarts with each deadline). */
function TimeBar({ deadline, totalMs }: { deadline: number; totalMs: number }) {
  const style = useMemo(() => {
    const left = Math.max(0, deadline - Date.now());
    return { '--from': `${Math.min(1, left / Math.max(1, totalMs)) * 100}%`, animationDuration: `${left}ms` } as CSSProperties;
  }, [deadline, totalMs]);
  return (
    <div className="phone-timebar" aria-hidden>
      <div key={deadline} style={style} />
    </div>
  );
}

/** Seconds left, counting down. */
function Seconds({ deadline }: { deadline: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [deadline]);
  return <span className="phone-seconds">{Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s</span>;
}

/** A player's last move in this hand, in a few words ("Raised to $2", "Folded"). */
function lastMove(hand: TableState['hand'], seat: number, fmt: Fmt): string | null {
  if (!hand) return null;
  for (let i = hand.log.length - 1; i >= 0; i--) {
    const e = hand.log[i]!;
    if (e.t === 'street') return null;
    if (e.t === 'post' && e.seat === seat) return `Posted ${fmt(e.amount)}`;
    if (e.t !== 'act' || e.seat !== seat) continue;
    const timedOut = e.timeout ? ' (time)' : '';
    switch (e.kind) {
      case 'fold':
        return `Folded${timedOut}`;
      case 'check':
        return `Checked${timedOut}`;
      case 'call':
        return `Called ${fmt(e.amount)}`;
      case 'bet':
        return `Bet ${fmt(e.to)}`;
      case 'raise':
        return `Raised to ${fmt(e.to)}`;
      case 'allin':
        return `All in ${fmt(e.to)}`;
    }
  }
  return null;
}

/** Who posted the blinds this hand: seat → 'SB' | 'BB'. */
function blindSeats(hand: TableState['hand']): Map<number, string> {
  const m = new Map<number, string>();
  for (const e of hand?.log ?? []) if (e.t === 'post' && e.kind !== 'ante') m.set(e.seat, e.kind === 'sb' ? 'SB' : 'BB');
  return m;
}

interface CommonProps {
  state: TableState;
  hero: number;
  /** When whoever is to act runs out of time (epoch ms), or null. */
  deadline: number | null;
  turnMs: number;
  /** The finished hand's result, in lines ("Ben wins $5 with…"). */
  headline: string[];
  /** A notice for everyone (someone joined…) or an error, for a few seconds. */
  message?: { text: string; error?: boolean; id: string | number } | null;
}

interface CardsProps extends CommonProps {
  /** Your hand's name ("Pair of Kings"), once there's a board to make it with. */
  handName: string | null;
  /** The latest move, as a sentence ("Ben raises to $2."). */
  lastSentence: string | null;
  /** Your net for the night so far (online tables), or null. */
  nightNet: number | null;
  /** You've tapped this hand's cards up (the "Tap to show cards" setting). Every hand starts face down. */
  revealed: boolean;
  onReveal: (up: boolean) => void;
}

/** Your cards and everything you need to decide, without the board itself. */
export function PhoneCards({ state, hero, deadline, turnMs, headline, handName, lastSentence, nightNet, message, revealed, onReveal }: CardsProps) {
  const fmt = useFmt();
  const hand = state.hand;
  const me = state.seats[hero];
  const hs: HandSeat | null = hand?.players[hero] ?? null;
  const live = !!hand && hand.phase !== 'COMPLETE';
  const over = hand?.phase === 'COMPLETE';
  const toAct = live && hand.phase === 'BET' && hand.toAct !== null ? hand.toAct : null;
  const yourTurn = toAct === hero;
  const cards = hs?.shown ?? hs?.hole ?? null;
  // Cards shown to the whole table are face up here too.
  const open = !!hs?.shown;
  const hold = useSettings().showCards === 'hold';
  // The hand whose cards you're holding up: a new hand needs a new press.
  const [held, setHeld] = useState<number | null>(null);
  const hidden = !open && !(hold ? !!hand && held === hand.number : revealed);
  const press = () => setHeld(hand?.number ?? null);
  const release = () => setHeld(null);
  // Leaving the page with a finger down: the release may never arrive.
  useEffect(() => {
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', release);
    return () => {
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', release);
    };
  }, []);
  const net = over && hand.result ? (hand.result.net[hero] ?? null) : null;
  const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${fmt(Math.abs(n))}`;

  let band: ReactNode;
  if (over && headline.length) {
    band = (
      <section className="phone-band" role="status">
        <div className="phone-band-small">{stage(state)}</div>
        <div className="phone-band-title">{headline[0]}</div>
        {headline[1] && <div className="phone-band-sub">{headline[1]}</div>}
      </section>
    );
  } else {
    const who = yourTurn ? 'Your turn' : toAct !== null ? `${state.seats[toAct]?.name ?? `Seat ${toAct + 1}`} to act` : stage(state);
    band = (
      <section className={`phone-band ${yourTurn ? 'phone-band-turn' : ''}`} role="status">
        <div className="phone-band-row">
          <div className="phone-band-title">{who}</div>
          {toAct !== null && deadline !== null && <Seconds deadline={deadline} />}
        </div>
        {toAct !== null && deadline !== null && <TimeBar deadline={deadline} totalMs={turnMs} />}
        {live && lastSentence && <div className="phone-band-sub">{lastSentence}</div>}
      </section>
    );
  }

  return (
    <section className={`phone-cards ${yourTurn ? 'phone-your-turn' : ''}`} aria-label="Your cards">
      {band}
      <div className={`phone-hand ${net !== null && hs ? 'phone-hand-over' : ''}`}>
        <button
          type="button"
          className={`phone-hole ${hs?.folded ? 'phone-hole-folded' : ''}`}
          {...(hold
            ? {
                onPointerDown: (e) => {
                  // Keep the press while the finger wanders off the cards.
                  e.currentTarget.setPointerCapture(e.pointerId);
                  press();
                },
                onPointerUp: release,
                onPointerCancel: release,
                onLostPointerCapture: release,
                onKeyDown: (e) => (e.key === ' ' || e.key === 'Enter') && press(),
                onKeyUp: release,
                onBlur: release,
                'aria-label': 'Hold to show your cards',
              }
            : { onClick: () => onReveal(hidden), 'aria-label': hidden ? 'Show your cards' : 'Hide your cards' })}
          // No menu or callout on a long press.
          onContextMenu={(e) => e.preventDefault()}
          disabled={!cards || open}
        >
          {cards && cards.length === 2 ? (
            cards.map((c, i) => <PlayingCard key={`${hand?.number}-${i}`} card={hidden ? null : c} size="lg" index={i} className={`phone-card phone-card-${i}`} />)
          ) : (
            <>
              <CardSlot size="lg" />
              <CardSlot size="lg" />
            </>
          )}
        </button>
        {/* One line: how to see your cards, then what you have. */}
        <div className="phone-hand-name">
          {hs?.folded ? (
            'Folded'
          ) : !cards ? (
            me?.sittingOut && 'Sitting out'
          ) : hidden ? (
            <span className="phone-hint">{hold ? 'Hold to show' : 'Tap to show'}</span>
          ) : (
            (live || over) && handName
          )}
        </div>
        {net !== null && hs ? (
          <div className={`phone-net ${net > 0 ? 'phone-net-up' : net < 0 ? 'phone-net-down' : ''}`}>
            {signed(net)} <span>this hand</span>
          </div>
        ) : (
          message && (
            // A notice for everyone (or an error) takes that line's place for a few seconds.
            <div key={message.id} className={`phone-notice ${message.error ? 'phone-notice-error' : ''}`} role="status">
              {message.text}
            </div>
          )
        )}
      </div>
      <div className="phone-figures">
        {!over && (
          <span>
            Pot <b>{fmt(hand ? potTotal(hand) : 0)}</b>
          </span>
        )}
        <span>
          Your stack <b>{me ? fmt(me.stack) : '—'}</b>
        </span>
        {over && nightNet !== null && (
          <span>
            Tonight <b className={nightNet > 0 ? 'phone-up' : nightNet < 0 ? 'phone-down' : ''}>{signed(nightNet)}</b>
          </span>
        )}
      </div>
    </section>
  );
}

interface BoardProps extends CommonProps {
  /** Open seats you can take (not seated yet, table live), else empty. */
  openSeats: number[];
  onSit: (seat: number) => void;
  /** Moving your seat to this device: the seats you can say are yours. */
  claimSeats?: number[];
  onClaim?: (seat: number) => void;
  /** Not seated yet: the table's name, blinds and buy-in, and the name field, above the seats. */
  join?: { title: string; sub: string; field: ReactNode; extra?: ReactNode } | null;
}

/** The table as a list: the board, the pot, and every seat in order round the table. */
export function PhoneBoard({ state, hero, deadline, turnMs, headline, openSeats, onSit, claimSeats = [], onClaim, join, message }: BoardProps) {
  const fmt = useFmt();
  const hand = state.hand;
  const live = !!hand && hand.phase !== 'COMPLETE';
  const toAct = live && hand.phase === 'BET' ? hand.toAct : null;
  const open = new Set(openSeats);
  const blinds = blindSeats(hand);
  const initials = (name: string) => name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';

  return (
    <section className="phone-board" aria-label="The table">
      {message && (
        <div key={message.id} className={`phone-notice ${message.error ? 'phone-notice-error' : ''}`} role="status">
          {message.text}
        </div>
      )}
      {join ? (
        <div className="phone-join">
          <h1>{join.title}</h1>
          <div className="phone-join-sub">{join.sub}</div>
          {join.field}
        </div>
      ) : (
        <>
          <div className="phone-board-head">
            <span>{stage(state)}</span>
            <span>
              Pot <b>{fmt(hand ? potTotal(hand) : 0)}</b>
            </span>
          </div>
          <div className="phone-board-cards">
            {Array.from({ length: 5 }, (_, i) => {
              const c = hand?.board[i];
              return c !== undefined ? <PlayingCard key={`${hand!.number}-${i}`} card={c} size="md" index={i} /> : <CardSlot key={i} size="md" />;
            })}
          </div>
          {hand?.phase === 'COMPLETE' && headline.length > 0 && (
            <div className="phone-board-result">
              {headline.slice(0, 2).map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </div>
          )}
        </>
      )}
      {join && <div className="phone-section-label">Pick a seat</div>}
      <ol className="phone-seats">
        {state.seats.map((p, seat) => {
          if (!p)
            return open.has(seat) ? (
              <li key={seat} className="phone-seat phone-seat-open">
                <span className="phone-seat-open-name">Seat {seat + 1} · Open</span>
                <button className="phone-sit" type="button" onClick={() => onSit(seat)}>
                  Sit here
                </button>
              </li>
            ) : null;
          if (onClaim && claimSeats.includes(seat))
            return (
              <li key={seat} className="phone-seat">
                <span className="phone-avatar">{initials(p.name)}</span>
                <span className="phone-seat-main">
                  <span className="phone-seat-name">{p.name}</span>
                </span>
                <button className="phone-sit" type="button" onClick={() => onClaim(seat)}>
                  I'm {p.name}
                </button>
              </li>
            );
          const hs = hand?.players[seat] ?? null;
          const acting = toAct === seat;
          const bet = live && hs ? hs.streetBet : 0;
          const position = state.button === seat ? 'D' : live ? blinds.get(seat) : undefined;
          let line = live ? lastMove(hand, seat, fmt) : null;
          if (acting) line = 'Thinking';
          else if (hs?.allIn && !line) line = 'All in';
          else if (!hs && p.sittingOut) line = 'Sitting out';
          else if (!hs && hand) line = 'Waiting for the next hand';
          return (
            <li
              key={seat}
              className={`phone-seat ${acting ? 'phone-seat-acting' : ''} ${seat === hero ? 'phone-seat-you' : ''} ${hs?.folded ? 'phone-seat-folded' : ''}`}
            >
              <span className="phone-avatar">{initials(p.name)}</span>
              <span className="phone-seat-main">
                <span className="phone-seat-name">
                  {p.computer && <span className="seat-cpu" aria-label="Computer player">CPU</span>}
                  {p.name}
                  {seat === hero && <span className="phone-you"> (you)</span>}
                  {position && <span className={`phone-pos ${position === 'D' ? 'phone-pos-d' : ''}`}>{position}</span>}
                </span>
                {line && (
                  <span className="phone-seat-line">
                    {line}
                    {acting && deadline !== null && (
                      <>
                        {' · '}
                        <Seconds deadline={deadline} />
                      </>
                    )}
                  </span>
                )}
                {acting && deadline !== null && <TimeBar deadline={deadline} totalMs={turnMs} />}
              </span>
              {hs?.shown && hs.shown.length > 0 && (
                <span className="phone-shown">
                  {hs.shown.map((c, i) => (
                    <PlayingCard key={i} card={c} size="sm" index={i} />
                  ))}
                </span>
              )}
              {bet > 0 && <span className="phone-bet">{fmt(bet)}</span>}
              <span className="phone-stack">{fmt(p.stack)}</span>
            </li>
          );
        })}
      </ol>
      {join?.extra}
    </section>
  );
}

/** The latest move in the hand, for the Cards view: a bet, a fold, a blind. */
export function lastMoveOf(hand: TableState['hand'], sentence: (e: LogEntry) => string): string | null {
  if (!hand) return null;
  for (let i = hand.log.length - 1; i >= 0; i--) {
    const e = hand.log[i]!;
    if (e.t === 'act' || e.t === 'post') return sentence(e).replace(/\.$/, '');
  }
  return null;
}
