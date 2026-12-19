import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * A short first-time tour, shown at practice tables only: how the table works, one card at a time.
 * Skip (or Done at the end) puts it away on this device; "Show tutorial" in the table menu brings it back.
 */

const KEY = 'fairpoker.tourDone';

const STEPS: { title: string; body: string }[] = [
  {
    title: 'A practice game',
    body: "Play as much as you like: practice games aren't saved to the archive. Everything else works exactly as in a real game.",
  },
  {
    title: 'Your cards',
    body: 'Your two cards are at the bottom of the table. Only you can see them: they open on your device alone.',
  },
  {
    title: 'Your turn',
    body: 'When it’s your turn, a ring runs around your name. Fold, check or call, or raise with the buttons, or F, C and R on a keyboard. Before your turn you can pre-select a move.',
  },
  {
    title: 'The showdown',
    body: 'At the end, each player has 3 seconds to show or muck. If you don’t tap, your hand is shown. A hand that isn’t shown can’t win.',
  },
  {
    title: 'Fair by design',
    body: 'Nobody, not even the server, can see or arrange the cards: every player helps shuffle, and every shuffle is proven. “Verify session” in the menu checks the whole game.',
  },
  {
    title: 'Between hands',
    body: 'Sitting out and the hand history are in the table menu (⚙). Rebuy appears when you’re short. Have fun!',
  },
];

export function tourDone(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function resetTour(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Storage unavailable: it shows anyway.
  }
}

export function PracticeTour({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState(0);
  const last = step === STEPS.length - 1;
  const done = () => {
    try {
      localStorage.setItem(KEY, '1');
    } catch {
      // Storage unavailable: it may show again next time.
    }
    onClose();
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        done();
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });
  const s = STEPS[step]!;
  return createPortal(
    <div className="tour" role="dialog" aria-modal="true" aria-labelledby="tour-title">
      <div className="tour-card">
        <div className="tour-head">
          <span className="tour-count">
            {step + 1} of {STEPS.length}
          </span>
          <button type="button" className="tour-skip" onClick={done}>
            Skip
          </button>
        </div>
        <h2 id="tour-title">{s.title}</h2>
        <p>{s.body}</p>
        <div className="tour-dots" aria-hidden>
          {STEPS.map((_, i) => (
            <span key={i} className={i === step ? 'on' : ''} />
          ))}
        </div>
        <div className="tour-actions">
          {step > 0 && (
            <button type="button" className="chip-btn" onClick={() => setStep(step - 1)}>
              Back
            </button>
          )}
          <button type="button" className="chip-btn chip-btn-primary" onClick={() => (last ? done() : setStep(step + 1))}>
            {last ? 'Done' : 'Next'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
