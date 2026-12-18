import { type CSSProperties, useMemo } from 'react';

interface Props {
  /** Epoch ms when time runs out. */
  deadline: number;
  /** Total time for this turn in ms. */
  totalMs: number;
  /** 'decide': choosing to show or muck at a showdown (another colour, no warning). */
  variant?: 'turn' | 'decide';
}

/**
 * A ring that drains as the turn timer runs down. Pure CSS animation; it
 * restarts whenever the deadline changes (via the key on the element).
 *
 * The duration and starting point are worked out once per deadline. A running CSS animation
 * keeps its start time, so recomputing "time left" on every redraw would shorten the duration
 * under it and make the ring run ahead of the real clock.
 */
export function TimerRing({ deadline, totalMs, variant }: Props) {
  const style = useMemo(() => {
    const remaining = Math.max(0, deadline - Date.now());
    const elapsedFraction = 1 - remaining / Math.max(1, totalMs);
    return { animationDuration: `${remaining}ms`, '--start': elapsedFraction } as CSSProperties;
  }, [deadline, totalMs]);
  return (
    <svg className={`timer-ring ${variant === 'decide' ? 'timer-ring-decide' : ''}`} viewBox="0 0 100 100" aria-hidden key={deadline}>
      <circle className="timer-track" cx="50" cy="50" r="47" pathLength={1} />
      <circle className="timer-progress" cx="50" cy="50" r="47" pathLength={1} style={style} />
    </svg>
  );
}
