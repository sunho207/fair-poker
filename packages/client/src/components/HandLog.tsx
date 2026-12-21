import { type ReactNode, useState } from 'react';
import {
  type Card,
  type HandResult,
  type LogEntry,
  type TableNotice,
  type TableState,
  RANKS,
  describe,
  evaluate,
  handLabel,
  rankOf,
  suitOf,
} from '@fairpoker/core';
import { type Fmt, useFmt } from '../format';
import { noticeText } from '../game/noticeText';

const SUIT_GLYPHS = ['♣', '♦', '♥', '♠'];

function CardText({ cards }: { cards: Card[] }) {
  return (
    <span className="log-cards">
      {cards.map((c) => (
        <span key={c} className={`log-card ${suitOf(c) === 1 || suitOf(c) === 2 ? 'red' : ''}`}>
          {RANKS[rankOf(c)]}
          {SUIT_GLYPHS[suitOf(c)]}
        </span>
      ))}
    </span>
  );
}

const STREET_NAMES = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };

function line(state: TableState, entry: LogEntry, board: Card[], chips: Fmt, realFrom = 0): ReactNode {
  const name = (seat: number) => <b>{state.seats[seat]?.name ?? state.hand?.players[seat]?.name ?? `Seat ${seat + 1}`}</b>;
  switch (entry.t) {
    case 'start':
      return (
        <>
          Hand {handLabel(entry.hand, realFrom)} · {name(entry.button)} has the button
        </>
      );
    case 'post':
      return (
        <>
          {name(entry.seat)} posts {entry.kind === 'sb' ? 'small blind' : entry.kind === 'bb' ? 'big blind' : 'ante'}{' '}
          {chips(entry.amount)}
        </>
      );
    case 'act': {
      const suffix = entry.timeout ? ' (timed out)' : '';
      const verb =
        entry.kind === 'fold'
          ? 'folds'
          : entry.kind === 'check'
            ? 'checks'
            : entry.kind === 'call'
              ? `calls ${chips(entry.amount)}`
              : entry.kind === 'bet'
                ? `bets ${chips(entry.to)}`
                : entry.kind === 'raise'
                  ? `raises to ${chips(entry.to)}`
                  : `is all-in for ${chips(entry.to)}`;
      return (
        <>
          {name(entry.seat)} {verb}
          {suffix}
        </>
      );
    }
    case 'street':
      return (
        <span className="log-street">
          {STREET_NAMES[entry.street]} <CardText cards={entry.cards} />
        </span>
      );
    case 'show':
      return (
        <>
          {name(entry.seat)} shows <CardText cards={entry.cards} />
          {board.length === 5 && <span className="log-dim"> · {describe(evaluate([...entry.cards, ...board]))}</span>}
        </>
      );
    case 'muck':
      return <>{name(entry.seat)} mucks</>;
    case 'fault':
      return (
        <span className="log-fault">
          {entry.seats.map((s, i) => (
            <span key={s}>
              {i > 0 && ', '}
              {name(s)}
            </span>
          ))}{' '}
          failed to respond: {entry.reason}
        </span>
      );
  }
}

/** The hand's result in words. `withNet`: each winner's net for the hand on their last line (the
 * history; the table shows it in the winner's badge instead). */
export function resultLines(state: TableState, result: HandResult, chips: Fmt, withNet = true): string[] {
  const nm = (seat: number) => state.seats[seat]?.name ?? state.hand?.players[seat]?.name ?? `Seat ${seat + 1}`;
  if (result.outcome === 'VOID') return ['Hand void: stacks restored'];
  const lines: string[] = [];
  if (result.outcome === 'FORFEIT') {
    lines.push(`Forfeit: ${result.faultSeats.map(nm).join(', ')} pays the penalty`);
  }
  const multiple = result.pots.length > 1;
  // Each winner's net for the hand (what they won less what they put in) goes on their last line.
  const lastLine = new Map<number, number>();
  result.pots.forEach((pot, i) => {
    const potName = !multiple ? 'the pot' : i === 0 ? 'the main pot' : `side pot ${i}`;
    for (const w of pot.winners) {
      if (w.amount === 0) continue;
      const how = pot.score !== null ? ` with ${describe(pot.score)}` : '';
      lastLine.set(w.seat, lines.length);
      lines.push(`${nm(w.seat)} wins ${chips(w.amount)} from ${potName}${how}`);
    }
  });
  if (withNet) for (const [seat, i] of lastLine) {
    const net = result.net[seat] ?? 0;
    lines[i] += ` · Net: ${net > 0 ? '+' : net < 0 ? '−' : ''}${chips(Math.abs(net))}`;
  }
  return lines;
}

interface Props {
  current: TableState;
  history: { result: HandResult; state: TableState }[];
  onClose: () => void;
  /** Online: per hand, how many players signed its record (receipts). */
  receipts?: Record<number, { signed: number; players: number }>;
  /** Joins, rebuys, leaves and seat moves, with the hand they came during or after. */
  notices?: { id: number; hand: number; notice: TableNotice }[];
  /** A practice table that started the real game: its first real hand, shown as #1. */
  realFrom?: number;
}

export function HandLog({ current, history, onClose, receipts, notices = [], realFrom = 0 }: Props) {
  const [open, setOpen] = useState<number | null>(null);
  const fmt = useFmt();
  const live = current.hand && current.hand.phase !== 'COMPLETE' ? current.hand : null;
  // Newest first, like the hands: each hand's notices go above it (they came during or after it).
  const noticesFor = (hand: number) => {
    const list = notices.filter((n) => n.hand === hand).reverse();
    return list.length ? (
      <ul className="log-notices" key={`n${hand}`}>
        {list.map((n) => (
          <li key={n.id}>{noticeText(n.notice, fmt)}</li>
        ))}
      </ul>
    ) : null;
  };
  const shownHands = new Set([...(live ? [live.number] : []), ...history.map((h) => h.result.hand)]);

  return (
    <aside className="hand-log" aria-label="Hand history">
      <header className="hand-log-header">
        <h2>Hand history</h2>
        <button className="icon-btn" onClick={onClose} aria-label="Close history" type="button">
          ✕
        </button>
      </header>
      <div className="hand-log-body">
        {live && noticesFor(live.number)}
        {live && (
          <section className="log-hand log-hand-live">
            <h3>Hand {handLabel(live.number, realFrom)} · In progress</h3>
            <ol>
              {live.log.map((e, i) => (
                <li key={i}>{line(current, e, live.board, fmt, realFrom)}</li>
              ))}
            </ol>
          </section>
        )}
        {history.length === 0 && !live && notices.length === 0 && <p className="log-empty">No hands played yet.</p>}
        {history.map(({ result, state }) => {
          const hand = state.hand!;
          const expanded = open === result.hand;
          return [
            noticesFor(result.hand),
            <section className="log-hand" key={result.hand}>
              <button
                className="log-hand-summary"
                type="button"
                onClick={() => setOpen(expanded ? null : result.hand)}
                aria-expanded={expanded}
              >
                <span className="log-hand-num">{handLabel(result.hand, realFrom)}</span>
                <span className="log-hand-board">
                  {hand.board.length > 0 ? <CardText cards={hand.board} /> : <span className="log-dim">no flop</span>}
                </span>
                <span className="log-hand-result">{resultLines(state, result, fmt)[0]}</span>
                <span className={`log-hand-outcome outcome-${result.outcome.toLowerCase()}`}>
                  {result.outcome === 'NORMAL' ? '' : result.outcome === 'VOID' ? 'Void' : 'Forfeit'}
                </span>
                {receipts?.[result.hand] && (
                  <span
                    className={`log-receipt ${receipts[result.hand]!.signed === receipts[result.hand]!.players ? 'log-receipt-all' : ''}`}
                    title={`Signed by ${receipts[result.hand]!.signed} of ${receipts[result.hand]!.players} players`}
                  >
                    {receipts[result.hand]!.signed === receipts[result.hand]!.players ? '✓' : `${receipts[result.hand]!.signed}/${receipts[result.hand]!.players}`}
                  </span>
                )}
              </button>
              {expanded && (
                <ol>
                  {hand.log.map((e, i) => (
                    <li key={i}>{line(state, e, hand.board, fmt, realFrom)}</li>
                  ))}
                  {resultLines(state, result, fmt).map((l, i) => (
                    <li key={`r${i}`} className="log-result">
                      {l}
                    </li>
                  ))}
                  {receipts?.[result.hand] && (
                    <li className="log-dim">
                      Signed by {receipts[result.hand]!.signed} of {receipts[result.hand]!.players} players
                      {receipts[result.hand]!.signed === receipts[result.hand]!.players ? ': everyone agrees on this result' : ''}
                    </li>
                  )}
                </ol>
              )}
            </section>,
          ];
        })}
        {/* Before the first hand (joins), or hands older than the history keeps. */}
        {[...new Set(notices.map((n) => n.hand))]
          .filter((hand) => !shownHands.has(hand))
          .sort((a, b) => b - a)
          .map((hand) => noticesFor(hand))}
      </div>
    </aside>
  );
}
