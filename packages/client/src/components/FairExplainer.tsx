import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type Card, parseCard } from '@fairpoker/core';
import { prefersReducedMotion } from '../hooks';
import { PlayingCard } from './PlayingCard';

/**
 * "How is this fair?": how the players deal to each other with no dealer, one animated chapter at a
 * time. Locks, keys and tokens stand for the real cryptography; each chapter has the maths behind it
 * under "For the curious".
 *
 * A chapter's scene is drawn from its phase alone; the phases advance on a timer (or jump to the last
 * one with reduced motion), and the scene is remounted on replay so nothing animates backwards.
 */

type Who = 'ana' | 'ben' | 'you';

/** Positions on the stage, in % of its width and height. */
const PEOPLE: Record<Who, { name: string; x: number; y: number }> = {
  ana: { name: 'Ana', x: 11, y: 17 },
  ben: { name: 'Ben', x: 89, y: 17 },
  you: { name: 'You', x: 50, y: 86 },
};
const ALL: Who[] = ['ana', 'ben', 'you'];

const c = (s: string): Card => parseCard(s);

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function LockIcon() {
  return (
    <svg viewBox="0 0 12 14" aria-hidden>
      <path d="M3.2 6V4.2a2.8 2.8 0 0 1 5.6 0V6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <rect x="1" y="6" width="10" height="7.4" rx="1.6" fill="currentColor" />
      <circle cx="6" cy="9.4" r="1.1" fill="rgba(0,0,0,0.45)" />
    </svg>
  );
}

function KeyIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden>
      <circle cx="5" cy="8" r="3.4" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8.2 8h6.6M12.6 8v2.6M14.6 8v2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function Person({ who, active, children }: { who: Who; active?: boolean; children?: ReactNode }) {
  const p = PEOPLE[who];
  return (
    <div className={`fx-person fx-${who}${active ? ' fx-active' : ''}`} style={{ left: `${p.x}%`, top: `${p.y}%` }}>
      <div className="fx-avatar">{p.name[0]}</div>
      <div className="fx-name">{p.name}</div>
      {children}
    </div>
  );
}

/** A card in a box: face down until `open`, with a lock for each player in `locks`. */
function Box({
  x,
  y,
  card,
  open = false,
  locks = [],
  hue = 0,
  turnDelay = 0,
  className = '',
  children,
}: {
  x: number;
  y: number;
  card: Card;
  open?: boolean;
  locks?: Who[];
  hue?: number;
  turnDelay?: number;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={`fx-box ${className}`} style={{ left: `${x}%`, top: `${y}%`, '--hue': `${hue}deg` } as CSSProperties}>
      <PlayingCard card={open ? card : null} turnDelay={turnDelay} />
      <div className="fx-locks">
        {ALL.map((w) => (
          <span key={w} className={`fx-lock fx-${w}${locks.includes(w) ? '' : ' off'}`}>
            <LockIcon />
          </span>
        ))}
      </div>
      {children}
    </div>
  );
}

/** A token flying from a player to a box; it fades as it arrives. */
function Token({ who, to, delay = 0, from }: { who: Who; to: { x: number; y: number }; delay?: number; from?: { x: number; y: number } }) {
  const f = from ?? PEOPLE[who];
  return (
    <span
      className={`fx-token fx-${who}`}
      style={
        {
          '--fx': `${f.x}%`,
          '--fy': `${f.y}%`,
          '--tx': `${to.x}%`,
          '--ty': `${to.y}%`,
          animationDelay: `${delay}ms`,
        } as CSSProperties
      }
      aria-hidden
    >
      <KeyIcon />
    </span>
  );
}

function Stage({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="fx-stage" role="img" aria-label={label}>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chapters
// ---------------------------------------------------------------------------

interface Phase {
  /** How long this phase lasts before the next one (the last one stays). */
  ms: number;
  caption: string;
}

interface Chapter {
  title: string;
  phases: Phase[];
  Scene: (props: { phase: number }) => ReactNode;
  body: ReactNode;
  deeper?: ReactNode;
}

function DealerScene({ phase }: { phase: number }) {
  const site = phase < 2;
  const wires = ALL.map((w) => PEOPLE[w]);
  return (
    <Stage label="Three players around a table, with a poker site, then a relay, in the middle">
      <svg className="fx-wires" viewBox="0 0 160 100" aria-hidden>
        {wires.map((p, i) => (
          <line key={i} x1={80} y1={50} x2={p.x * 1.6} y2={p.y} className={site ? 'fx-wire-site' : ''} />
        ))}
        {!site &&
          wires.map((p, i) =>
            [0, 1].map((back) => (
              <circle key={`${i}-${back}`} r="1.6" className="fx-msg">
                <animateMotion
                  dur="1.8s"
                  begin={`${i * 0.4 + back * 0.9}s`}
                  repeatCount="indefinite"
                  path={back ? `M80 50 L${p.x * 1.6} ${p.y}` : `M${p.x * 1.6} ${p.y} L80 50`}
                />
              </circle>
            )),
          )}
      </svg>
      {ALL.map((w) => (
        <Person key={w} who={w} />
      ))}
      {site ? (
        <div className="fx-site fx-center">
          {phase >= 1 && (
            <div className="fx-site-cards">
              {['As', 'Kd', '7h', '7c', 'Qs', '2d'].map((s, i) => (
                <PlayingCard key={s} card={c(s)} size="sm" delay={i * 60} />
              ))}
            </div>
          )}
          <div className="fx-site-box">{phase >= 1 ? '👁 Poker site' : 'Poker site'}</div>
        </div>
      ) : (
        <div className="fx-relay fx-center">
          <div className="fx-site-box">Relay</div>
          {phase >= 3 && <div className="fx-relay-note">Sees no cards</div>}
        </div>
      )}
    </Stage>
  );
}

const SLOTS6 = [0, 1, 2, 3, 4, 5].map((i) => 50 + (i - 2.5) * 13);

function KeysScene({ phase }: { phase: number }) {
  const deck = [0, 1, 2, 3, 4, 5]; // 2♣ 2♦ 2♥ 2♠ 3♣ 3♦: a new deck, in order
  return (
    <Stage label="Each player makes a secret key; the deck is locked with all three players' locks">
      {ALL.map((w) => (
        <Person key={w} who={w}>
          {phase >= 1 && (
            <span className={`fx-key fx-${w}`} aria-hidden>
              <KeyIcon />
            </span>
          )}
        </Person>
      ))}
      {phase >= 2 &&
        deck.map((card, i) => (
          <Box key={card} x={SLOTS6[i]!} y={50} card={card} open={phase < 3} locks={phase >= 3 ? ALL : []} turnDelay={i * 70} />
        ))}
    </Stage>
  );
}

/** Where each box sits after each shuffle, and the colour of its new paint. */
const SHUFFLES = [
  [0, 1, 2, 3, 4, 5],
  [3, 0, 5, 1, 4, 2],
  [1, 4, 2, 5, 0, 3],
  [5, 2, 0, 3, 1, 4],
];
const paint = (box: number, pass: number) => (pass === 0 ? 0 : (box * 67 + pass * 113) % 360);

function ShuffleScene({ phase }: { phase: number }) {
  // Phases: 0 locked deck; then for You, Ana and Ben: gather (shuffling), spread (new order, new paint).
  const pass = Math.floor(phase / 2); // completed passes
  const gathering = phase % 2 === 1;
  const shuffler: Who | null = phase === 0 ? null : (['you', 'ana', 'ben'] as Who[])[Math.floor((phase - 1) / 2)]!;
  const done = (w: Who) => pass >= ['you', 'ana', 'ben'].indexOf(w) + 1;
  return (
    <Stage label="Each player in turn shuffles the locked boxes and repaints them">
      {ALL.map((w) => (
        <Person key={w} who={w} active={gathering && shuffler === w}>
          {done(w) && <span className="fx-proof">✓ proof</span>}
        </Person>
      ))}
      {[0, 1, 2, 3, 4, 5].map((box) => {
        const slot = SHUFFLES[pass]!.indexOf(box);
        return (
          <Box
            key={box}
            x={gathering ? 50 + (box - 2.5) * 0.8 : SLOTS6[slot]!}
            y={gathering ? 50 - box * 0.6 : 50}
            card={box}
            locks={ALL}
            hue={paint(box, pass)}
            className={gathering ? 'fx-gathered' : ''}
          >
            {phase === 0 && box === 2 && <span className="fx-watch fx-ana">Ana's eye</span>}
            {phase >= 2 && !gathering && <span className="fx-what">?</span>}
          </Box>
        );
      })}
    </Stage>
  );
}

function TokenScene({ phase }: { phase: number }) {
  const at = { x: 50, y: 50 };
  const locks = ALL.filter((w) => (w === 'ana' ? phase < 1 : w === 'ben' ? phase < 2 : phase < 3));
  return (
    <Stage label="Tokens from Ana, Ben and you open the three locks on one card">
      {ALL.map((w) => (
        <Person key={w} who={w} />
      ))}
      <div className="fx-big">
        <Box x={at.x} y={at.y} card={c('Kh')} open={phase >= 3} locks={locks} turnDelay={900} />
      </div>
      {phase === 1 && <Token who="ana" to={at} />}
      {phase === 2 && <Token who="ben" to={at} />}
      {phase === 3 && <Token who="you" to={at} />}
    </Stage>
  );
}

function HoleScene({ phase }: { phase: number }) {
  const boxes = [
    { x: 43, y: 58, card: c('Ah') },
    { x: 57, y: 58, card: c('Jh') },
  ];
  const locks = ALL.filter((w) => (w === 'ana' ? phase < 1 : w === 'ben' ? phase < 2 : phase < 3));
  return (
    <Stage label="Ana and Ben send you their tokens for your two cards; you open them with your own, privately">
      {ALL.map((w) => (
        <Person key={w} who={w} active={w === 'you' && phase === 3}>
          {w !== 'you' && phase >= 4 && (
            <div className="fx-view">
              <span>{PEOPLE[w].name} sees</span>
              <div className="fx-view-cards">
                <PlayingCard card={null} size="sm" />
                <PlayingCard card={null} size="sm" />
              </div>
            </div>
          )}
        </Person>
      ))}
      {boxes.map((b, i) => (
        <Box key={i} x={b.x} y={b.y} card={b.card} open={phase >= 3} locks={locks} turnDelay={850 + i * 120} />
      ))}
      {phase === 1 && boxes.map((b, i) => <Token key={i} who="ana" to={b} delay={i * 150} />)}
      {phase === 2 && boxes.map((b, i) => <Token key={i} who="ben" to={b} delay={i * 150} />)}
      {phase === 3 && boxes.map((b, i) => <Token key={i} who="you" to={b} delay={i * 150} />)}
    </Stage>
  );
}

function BoardScene({ phase }: { phase: number }) {
  const cards = ['Qh', '9h', '4c', 'Th', '2s'].map(c);
  const xs = [26, 38, 50, 62, 74];
  // Phase 1 opens the flop (boxes 0–2), 2 the turn, 3 the river.
  const openedBy = (i: number) => (i < 3 ? 1 : i === 3 ? 2 : 3);
  return (
    <Stage label="Every player sends tokens for the board cards to everyone, and the flop, turn and river open">
      {ALL.map((w) => (
        <Person key={w} who={w} />
      ))}
      {cards.map((card, i) => (
        <Box
          key={i}
          x={xs[i]!}
          y={50}
          card={card}
          open={phase >= openedBy(i)}
          locks={phase >= openedBy(i) ? [] : ALL}
          turnDelay={950 + (i < 3 ? i * 110 : 0)}
        />
      ))}
      {cards.map((_, i) =>
        phase === openedBy(i) ? ALL.map((w, k) => <Token key={`${i}-${w}`} who={w} to={{ x: xs[i]!, y: 50 }} delay={k * 90} />) : null,
      )}
    </Stage>
  );
}

function LockedScene({ phase }: { phase: number }) {
  const folded = phase >= 1;
  return (
    <Stage label="Ben's folded cards and the rest of the deck stay locked">
      {ALL.map((w) => (
        <Person key={w} who={w} />
      ))}
      {[0, 1].map((i) => (
        <Box
          key={i}
          x={folded ? 30 + i * 2 : 80 + i * 9}
          y={folded ? 52 - i * 2 : 45}
          card={i}
          locks={['ben']}
          className={folded ? 'fx-mucked' : ''}
        />
      ))}
      {folded && <span className="fx-tag" style={{ left: '31%', top: '72%' }}>Muck</span>}
      {[0, 1, 2, 3, 4].map((i) => (
        <Box key={`d${i}`} x={64 + i * 0.7} y={54 - i * 1.3} card={i + 10} locks={ALL} className={phase >= 2 ? 'fx-sealed' : ''} />
      ))}
      <span className={`fx-tag${phase >= 2 ? ' fx-tag-on' : ''}`} style={{ left: '66%', top: '72%' }}>
        {phase >= 2 ? 'Never opened' : 'The rest of the deck'}
      </span>
    </Stage>
  );
}

function ShowdownScene({ phase }: { phase: number }) {
  const boxes = [
    { x: 44, y: 50, card: c('Ah') },
    { x: 56, y: 50, card: c('Jh') },
  ];
  return (
    <Stage label="At the showdown you send your own tokens to everyone, and your cards open for the whole table">
      {ALL.map((w) => (
        <Person key={w} who={w} />
      ))}
      {boxes.map((b, i) => (
        <Box key={i} x={b.x} y={b.y} card={b.card} open={phase >= 1} locks={phase >= 1 ? [] : ['you']} turnDelay={900 + i * 120} />
      ))}
      {phase === 1 && boxes.map((b, i) => <Token key={i} who="you" to={b} delay={i * 150} />)}
      {phase >= 2 &&
        (['ana', 'ben'] as Who[]).map((w) => (
          <span key={w} className="fx-check" style={{ left: `${PEOPLE[w].x}%`, top: `${PEOPLE[w].y + 19}%` }}>
            ✓ checked
          </span>
        ))}
    </Stage>
  );
}

const CHECKS = [
  'Every message signed by its sender, in one chain',
  'Hand keys: Ana ✓ Ben ✓ You ✓',
  'Shuffles: You ✓ Ana ✓ Ben ✓',
  'Tokens: every proof ✓',
  'Every bet, pot and winner replayed ✓',
];

function VerifyScene({ phase }: { phase: number }) {
  return (
    <Stage label="A checklist: signatures, keys, shuffles, tokens and results, all checked">
      <ul className="fx-checks">
        {CHECKS.map((line, i) => (
          <li key={line} className={phase > i ? 'on' : ''}>
            {line}
          </li>
        ))}
      </ul>
    </Stage>
  );
}

const CHAPTERS: Chapter[] = [
  {
    title: 'No dealer to trust',
    phases: [
      { ms: 1600, caption: 'An ordinary poker site deals the cards itself.' },
      { ms: 2600, caption: 'So it sees every card, and could choose who gets what. You have to trust it.' },
      { ms: 2600, caption: 'Fair Poker has no dealer. The players deal to each other; the relay only passes their messages on.' },
      { ms: 0, caption: 'The relay never sees a card, so it has nothing to leak and nothing to arrange.' },
    ],
    Scene: DealerScene,
    body: (
      <>
        <p>
          Dealing fairly needs two things: nobody may know the order of the deck, and each card may be seen only by the people
          meant to see it. A dealer gives you both only if you trust the dealer.
        </p>
        <p>
          Fair Poker does it without one, with <em>mental poker</em>: the deck is locked, every player helps shuffle it, and a
          card opens only when the right players hand over their part of the key. Here's how, using three players: Ana, Ben
          and you.
        </p>
      </>
    ),
  },
  {
    title: 'Everyone has a key',
    phases: [
      { ms: 1400, caption: 'Three players: Ana, Ben and you.' },
      { ms: 1900, caption: 'For each hand, each device makes its own secret key. It never leaves that device.' },
      { ms: 1700, caption: 'The deck starts face up, in order, for everyone to see.' },
      { ms: 2400, caption: 'Then every card goes in a box with three locks: one for each player’s key.' },
      { ms: 0, caption: 'A box opens only with all three keys. Two out of three isn’t enough.' },
    ],
    Scene: KeysScene,
    body: (
      <p>
        Nobody has a key that opens everything, not even the host. To see a card, a player needs help from everyone else at
        the table, and everyone decides for themselves which cards they help open.
      </p>
    ),
    deeper: (
      <>
        <p>
          The locks are elliptic-curve ElGamal encryption on secp256k1, the curve Bitcoin uses. Each hand, your device picks a
          secret number <i>x</i> (77 digits long) and publishes the point <i>X</i> = <i>x</i>·<i>G</i>, with a proof that it
          knows <i>x</i>. Working out <i>x</i> from <i>X</i> would take longer than the age of the universe.
        </p>
        <p>
          The table's lock is the sum of everyone's: <i>X</i> = <i>X</i>
          <sub>Ana</sub> + <i>X</i>
          <sub>Ben</sub> + <i>X</i>
          <sub>you</sub>. A locked card is a pair (<i>C1</i>, <i>C2</i>) = (<i>r</i>·<i>G</i>, <i>M</i> + <i>r</i>·<i>X</i>):{' '}
          <i>M</i> is the card, written as a point, and <i>r</i> is a random number. The deck really starts with <i>r</i> = 0,
          face up; the first shuffle is what locks it.
        </p>
      </>
    ),
  },
  {
    title: 'Everyone shuffles',
    phases: [
      { ms: 1800, caption: 'The locked deck. Ana keeps an eye on one box.' },
      { ms: 1200, caption: 'You shuffle it on your own device: nobody sees the order you pick…' },
      { ms: 1900, caption: '…and you repaint every box, so none of them looks like it did before. Ana has lost track.' },
      { ms: 1200, caption: 'Then Ana shuffles…' },
      { ms: 1600, caption: '…and repaints, with a proof of her own.' },
      { ms: 1200, caption: '…then Ben.' },
      { ms: 0, caption: 'Each shuffle comes with a proof that the deck still holds the same cards. Now nobody knows the order.' },
    ],
    Scene: ShuffleScene,
    body: (
      <>
        <p>
          Every player shuffles the whole deck in turn, every hand. You can't follow a box through someone else's shuffle,
          because the repaint changes how every box looks.
        </p>
        <p>
          So the order is secret as long as <strong>one</strong> player shuffled honestly, and one of them is you. Even if
          everyone else worked together, your shuffle alone puts the cards somewhere they can't know.
        </p>
        <p>
          A shuffle can't cheat either: each one comes with a proof that it holds exactly the cards it was given, no more,
          none missing and none swapped, without giving away the order.
        </p>
      </>
    ),
    deeper: (
      <>
        <p>
          Your device draws 32 random bytes from the browser's <code>crypto.getRandomValues</code>, seeds a ChaCha12 generator
          with them, and runs a Fisher–Yates shuffle: from the last position down, each card swaps with a random one at or
          before it. Each of the 52! orders (an 80-digit number) is equally likely.
        </p>
        <p>
          The repaint adds a fresh random <i>s</i> to every box: (<i>C1</i> + <i>s</i>·<i>G</i>, <i>C2</i> +{' '}
          <i>s</i>·<i>X</i>). It's the same card under the same lock, but both numbers are new, and nobody can tell which old
          box it was without your <i>s</i>. The proof is a Bayer–Groth shuffle argument, checked by every other player.
        </p>
      </>
    ),
  },
  {
    title: 'Tokens open the locks',
    phases: [
      { ms: 1600, caption: 'A locked card. Each lock is one player’s.' },
      { ms: 1900, caption: 'Ana sends her token for this card. It opens her lock, on this box only.' },
      { ms: 1900, caption: 'Ben sends his.' },
      { ms: 2200, caption: 'With your token as well, the card opens.' },
      { ms: 0, caption: 'Each token comes with a proof that it was made with the player’s real key, so a fake one is caught.' },
    ],
    Scene: TokenScene,
    body: (
      <>
        <p>
          Players never hand over their keys. Instead, a player makes a <em>token</em>: their key applied to one box. A
          token opens that player's lock on that box and nothing else, so it's safe to send.
        </p>
        <p>Who sends a token for which card is the whole game: the next three chapters show it.</p>
      </>
    ),
    deeper: (
      <p>
        Your token for a box is <i>x</i>·<i>C1</i>. <i>C1</i> differs for every box (and changes with every repaint), so the
        token is useless for any other card. It comes with a Chaum–Pedersen proof that the same <i>x</i> made your public{' '}
        <i>X</i>. With every player's token, the card is <i>M</i> = <i>C2</i> − (token<sub>Ana</sub> + token<sub>Ben</sub> +
        token<sub>you</sub>), since together they make <i>r</i>·<i>X</i>.
      </p>
    ),
  },
  {
    title: 'Your hole cards',
    phases: [
      { ms: 1500, caption: 'Your two cards are dealt to you, still locked.' },
      { ms: 1900, caption: 'Ana sends you her tokens for them…' },
      { ms: 1900, caption: '…and so does Ben.' },
      { ms: 2400, caption: 'Your device adds your own tokens, privately: only your screen opens them.' },
      { ms: 0, caption: 'You never send your tokens for your own cards, so for Ana and Ben they stay locked.' },
    ],
    Scene: HoleScene,
    body: (
      <>
        <p>
          Which boxes are yours is fixed by the rules, by seat, before anyone shuffles, so nobody gets to choose them.
        </p>
        <p>
          Everyone else sends you their tokens for your two boxes. That leaves only your own lock, and your token never
          leaves your device. Nobody else, the relay included, ever has all three.
        </p>
      </>
    ),
  },
  {
    title: 'The board',
    phases: [
      { ms: 1400, caption: 'The board: five locked boxes in the middle.' },
      { ms: 2300, caption: 'For the flop, every player sends their tokens for three boxes, to everyone.' },
      { ms: 2000, caption: 'The turn: one more round of tokens.' },
      { ms: 2000, caption: 'And the river.' },
      { ms: 0, caption: 'Everyone has every token, so everyone opens the same five cards.' },
    ],
    Scene: BoardScene,
    body: (
      <p>
        The board cards wait, locked, until their street. Nobody can peek early: a box opens only when every player has
        sent their token for it, and they send them only when the betting round is over.
      </p>
    ),
  },
  {
    title: 'What stays locked',
    phases: [
      { ms: 1500, caption: 'Ben’s cards: Ana and you sent your tokens, so only his own lock is left.' },
      { ms: 2200, caption: 'Ben folds. His cards go to the muck still locked: nobody ever learns what he folded.' },
      { ms: 0, caption: 'The rest of the deck gets no tokens at all. Those cards are never seen, by anyone.' },
    ],
    Scene: LockedScene,
    body: (
      <p>
        A card is seen only by the people who were meant to see it. Nobody can open the rest later, either: that would take
        a token from every player, and nobody sends tokens for those cards. Each hand has new keys, too, so nothing from one
        hand opens anything in another.
      </p>
    ),
  },
  {
    title: 'The showdown',
    phases: [
      { ms: 1500, caption: 'At the showdown, your cards still have your lock on them.' },
      { ms: 2300, caption: 'To show them, you send your tokens to everyone.' },
      { ms: 0, caption: 'Everyone opens them, and checks that they’re the very boxes you were dealt.' },
    ],
    Scene: ShowdownScene,
    body: (
      <p>
        You can't show a card you weren't dealt: your boxes were fixed by the shuffle, and a token only opens its own box. If
        you muck instead, you simply don't send your tokens, and your cards stay locked.
      </p>
    ),
  },
  {
    title: 'Checking the whole game',
    phases: [
      { ms: 700, caption: 'Every step leaves a record.' },
      { ms: 700, caption: 'Every step leaves a record.' },
      { ms: 700, caption: 'Every step leaves a record.' },
      { ms: 700, caption: 'Every step leaves a record.' },
      { ms: 700, caption: 'Every step leaves a record.' },
      { ms: 0, caption: '“Verify session” in the menu checks all of it again, from the start.' },
    ],
    Scene: VerifyScene,
    body: (
      <>
        <p>
          Your device checks every proof the moment it arrives. A player whose shuffle or token doesn't check out, or who
          doesn't send a token in time, loses the hand and is sat out. Every message is signed by the device that sent it and
          chained to the one before, so the relay can't change, drop or reorder anything: if it tries, the table stops.
        </p>
        <p>
          “Verify session” replays the whole game and checks it all again. “Export session” saves the record, so anyone can
          check it themselves with the open-source verify tool.
        </p>
      </>
    ),
  },
];

// ---------------------------------------------------------------------------
// The sheet
// ---------------------------------------------------------------------------

function usePhase(chapter: Chapter, run: string): number {
  const last = chapter.phases.length - 1;
  // The phase belongs to one run of one chapter: a new chapter or a replay starts from its own first phase
  // on the very first render (a stale phase could be past the end of a shorter chapter).
  const [state, setState] = useState({ run, phase: 0 });
  useEffect(() => {
    if (prefersReducedMotion()) {
      setState({ run, phase: last });
      return;
    }
    setState({ run, phase: 0 });
    let i = 0;
    let t = 0;
    const next = () => {
      if (i >= last) return;
      t = window.setTimeout(() => {
        i++;
        setState({ run, phase: i });
        next();
      }, chapter.phases[i]!.ms);
    };
    next();
    return () => clearTimeout(t);
  }, [chapter, run, last]);
  if (state.run !== run) return prefersReducedMotion() ? last : 0;
  return Math.min(state.phase, last);
}

export function FairExplainer({ onClose }: { onClose: () => void }) {
  const [index, setIndex] = useState(0);
  const [run, setRun] = useState(0);
  const chapter = CHAPTERS[index]!;
  const key = `${index}-${run}`;
  const phase = usePhase(chapter, key);
  const ended = phase === chapter.phases.length - 1;
  const last = index === CHAPTERS.length - 1;
  const Scene = chapter.Scene;

  // The table behind can't be reached while this is open (no focus, no clicks), and gets its focus back after.
  const sheet = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = document.getElementById('root');
    const before = document.activeElement;
    if (root) root.inert = true;
    sheet.current?.focus();
    return () => {
      if (root) root.inert = false;
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);
  // Every key stays here, so none of them plays the hand behind: F would fold, Enter would raise. Only the
  // table's listeners miss out: Enter and Space still press the button in focus.
  useEffect(() => {
    const held = new Set<string>();
    const onKeyDown = (e: KeyboardEvent) => {
      e.stopPropagation();
      held.add(e.code);
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight' && !last) setIndex((i) => i + 1);
      else if (e.key === 'ArrowLeft' && index > 0) setIndex((i) => i - 1);
    };
    // A key pressed before this opened is let go at the table too (Space held to talk).
    const onKeyUp = (e: KeyboardEvent) => {
      if (held.delete(e.code)) e.stopPropagation();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [index, last, onClose]);

  return createPortal(
    <div className="fx" role="dialog" aria-modal="true" aria-labelledby="fx-title" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="fx-sheet" ref={sheet} tabIndex={-1}>
        <div className="fx-head">
          <span className="fx-kicker">How is this fair?</span>
          <span className="fx-count">
            {index + 1} of {CHAPTERS.length}
          </span>
          <button type="button" className="fx-close" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="fx-scroll">
          <h2 id="fx-title">{chapter.title}</h2>
          <div className="fx-scene" key={key}>
            <Scene phase={phase} />
            <button type="button" className={`fx-replay${ended ? ' on' : ''}`} onClick={() => setRun((r) => r + 1)} aria-label="Play again">
              ↺
            </button>
          </div>
          <p className="fx-caption" aria-live="polite">
            {chapter.phases[phase]!.caption}
          </p>
          <div className="fx-body">{chapter.body}</div>
          {chapter.deeper && (
            <details className="fx-deeper">
              <summary>For the curious: the maths</summary>
              {chapter.deeper}
            </details>
          )}
        </div>
        <div className="fx-foot">
          <div className="fx-dots" aria-hidden>
            {CHAPTERS.map((_, i) => (
              <span key={i} className={i === index ? 'on' : ''} />
            ))}
          </div>
          <div className="fx-actions">
            {index > 0 && (
              <button type="button" className="chip-btn" onClick={() => setIndex(index - 1)}>
                Back
              </button>
            )}
            <button type="button" className="chip-btn chip-btn-primary" onClick={() => (last ? onClose() : setIndex(index + 1))}>
              {last ? 'Done' : 'Next'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
