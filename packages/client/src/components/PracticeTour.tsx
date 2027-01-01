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
    body: "Play as much as you like: practice hands aren't saved or counted. Everything else works exactly as in a real game. When everyone's ready, the host starts the real game, and everyone goes back to the buy-in.",
  },
  {
    title: 'Your cards',
    body: 'Only you can see your two cards: they open on your device alone. On a phone they start face down in the Cards view, and a tap shows them; Board shows the table as a list, for when the shared screen is out of sight.',
  },
  {
    title: 'Your turn',
    body: 'When it’s your turn, it says so and your timer runs (a ring round your name on the table). Fold, check or call, or raise with the buttons, or F, C and R on a keyboard. Before your turn you can pre-select a move.',
  },
  {
    title: 'Bet sizes',
    body: 'The shortcuts above the bet amount set your bet in one tap. The ▾ switch at the end changes them: Pot (½ pot, ¾ pot, pot), BB (in big blinds), Value (the same sizes, as amounts) or Chips (tap a chip to add it, tap its count to take them back). Your pick is remembered.',
  },
  {
    title: 'Play by voice',
    body: 'Tap the 🎤 beside the bet amount, or hold Space on your turn, and say “fold”, “check”, “call”, “all in” or “raise two dollars”. Your move waits a moment first: say “cancel” or press Esc if it heard you wrong. The wait is set under Voice commands in the ⚙ menu.',
  },
  {
    title: 'The showdown',
    body: 'At the end, each player has 3 seconds to show or muck. If you don’t tap, your hand is shown. A hand that isn’t shown can’t win.',
  },
  {
    title: 'Fair by design',
    body: 'Nobody, not even the server, can see or arrange the cards: every player helps shuffle, and every shuffle is proven. “How is this fair?” in the ⚙ menu shows how, and “Verify session” checks the whole game.',
  },
  {
    title: 'Settings',
    body: 'The ⚙ at the top right has your settings: amounts in chips or money, pot odds, sound, controls on the right, voice commands and animation speed. They’re saved on this device.',
  },
  {
    title: 'Between hands',
    body: 'Sitting out and the hand history (H) are in the same menu. Rebuy appears when you’re short. Have fun!',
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
