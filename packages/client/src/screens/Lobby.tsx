import { BuildBadge } from '../components/BuildBadge';
import { type FormEvent, useState } from 'react';
import { money, moneyInput, parseMoney } from '../format';
import { cryptoWorker } from '../crypto/shuffle';
import { DEFAULT_CONFIG, type Resume, type TableConfig, checkResume, resumeFrom } from '@fairpoker/core';

export interface LobbySettings {
  heroName: string;
  tableName: string;
  config: TableConfig;
  /** Online: continue from another session's last hand. */
  resume?: Resume;
  /** Online: after the first hand, deal only once everyone has pressed Ready. */
  readyCheck?: boolean;
  /** Online: a practice game until the host starts the real one. */
  practice?: boolean;
  /** Computer players to seat once the table is made (run in this browser). */
  computers?: number;
}

/** In cents: 5¢/10¢, 10¢/25¢, 25¢/50¢, 50¢/$1, $1/$2. */
const BLINDS = [
  { sb: 5, bb: 10 },
  { sb: 10, bb: 25 },
  { sb: 25, bb: 50 },
  { sb: 50, bb: 100 },
  { sb: 100, bb: 200 },
];
/** Buy-ins in cents: $10, $25, $50 (or a custom amount). */
const BUY_INS = [1000, 2500, 5000];
/** A buy-in must cover at least this many big blinds. */
const MIN_BUY_IN_BB = 10;
const MAX_BUY_IN = 1_000_000; // $10,000
const TIMERS = [15, 30, 45, 60];

const STORAGE_KEY = 'fairpoker.lobby';

function load(): Partial<{
  heroName: string;
  tableName: string;
  seats: number;
  blinds: number;
  buyIn: number;
  timer: number;
  readyCheck: boolean;
  practice: boolean;
  computers: number;
}> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
  } catch {
    return {};
  }
}

export function Lobby({ onStart }: { onStart: (s: LobbySettings) => void }) {
  const saved = load();
  const [seats, setSeats] = useState(saved.seats ?? 6);
  const [heroName, setHeroName] = useState(saved.heroName ?? '');
  const [tableName, setTableName] = useState(saved.tableName ?? 'Friday night');
  const [blinds, setBlinds] = useState(saved.blinds ?? 1);
  const [buyIn, setBuyIn] = useState(saved.buyIn ?? 2500);
  const [custom, setCustom] = useState(!BUY_INS.includes(saved.buyIn ?? 2500));
  const [customText, setCustomText] = useState(moneyInput(saved.buyIn ?? 2500));
  const [timer, setTimer] = useState(saved.timer ?? 30);
  const [readyCheck, setReadyCheck] = useState<boolean>(() => saved.readyCheck === true);
  const [practice, setPractice] = useState<boolean>(() => saved.practice === true);
  const [computers, setComputers] = useState(saved.computers ?? 0);
  // At least one seat stays free for you; at most five computers.
  const maxComputers = Math.min(5, seats - 1);
  const computerCount = Math.min(computers, maxComputers);
  const [resume, setResume] = useState<{ resume: Resume; signed: number; players: number } | null>(null);
  const [resumeError, setResumeError] = useState<string | null>(null);

  const pickResume = async (file: File | undefined) => {
    setResumeError(null);
    if (!file) return;
    try {
      // The whole session is verified first; then the new table starts from its last finished hand.
      const r = await resumeFrom(JSON.parse(await file.text()), cryptoWorker());
      const { valid, total } = await checkResume(r);
      setResume({ resume: r, signed: valid, players: total });
    } catch (e) {
      setResume(null);
      setResumeError(e instanceof SyntaxError ? 'That isn\'t a session file' : (e as Error).message);
    }
  };

  const name = heroName.trim();
  const b = BLINDS[blinds] ?? BLINDS[1]!;
  const minBuyIn = b.bb * MIN_BUY_IN_BB;
  const buyInError =
    buyIn < minBuyIn ? `At least ${money(minBuyIn)} at these blinds` : buyIn > MAX_BUY_IN ? `At most ${money(MAX_BUY_IN)}` : null;

  const start = (e: FormEvent) => {
    e.preventDefault();
    if (!name || buyInError) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ heroName: name, tableName, seats, blinds, buyIn, timer, readyCheck, practice, computers: computerCount }));
    } catch {
      // Storage unavailable: the lobby just won't remember these next time.
    }
    onStart({
      ...(resume ? { resume: resume.resume } : {}),
      ...(readyCheck ? { readyCheck: true } : {}),
      // A continued session goes on with its stacks: no practice first.
      ...(practice && !resume ? { practice: true } : {}),
      ...(computerCount > 0 ? { computers: computerCount } : {}),
      heroName: name,
      tableName: tableName.trim() || 'Poker night',
      config: {
        ...DEFAULT_CONFIG,
        smallBlind: b.sb,
        bigBlind: b.bb,
        startingStack: buyIn,
        maxSeats: seats,
        turnTimerMs: timer * 1000,
      },
    });
  };

  return (
    <div className="lobby">
      <div className="lobby-hero">
        <div className="lobby-mark" aria-hidden>
          <span>♠</span>
          <span className="red">♥</span>
        </div>
        <h1>Fair Poker</h1>
        <p className="lobby-tagline">No-limit hold'em with friends, where nobody, not even the host, can see your cards or stack the deck.</p>
      </div>

      <form className="lobby-card" onSubmit={start}>
        <p className="lobby-note">Create a table and share the link. Friends join from their own browser.</p>

        <label className="field">
          <span>Your name</span>
          <input
            value={heroName}
            onChange={(e) => setHeroName(e.target.value)}
            maxLength={24}
            placeholder="e.g. Sam"
            autoFocus
            required
          />
        </label>

        <label className="field">
          <span>Table name</span>
          <input value={tableName} onChange={(e) => setTableName(e.target.value)} maxLength={40} />
        </label>

        <div className="field">
          <span>
            Seats <b>{seats}</b>
          </span>
          <input
            type="range"
            min={2}
            max={9}
            value={seats}
            onChange={(e) => setSeats(Number(e.target.value))}
            aria-label="Number of seats"
          />
        </div>

        <div className="field">
          <span>Blinds</span>
          <div className="segmented">
            {BLINDS.map((x, i) => (
              <button key={i} type="button" className={i === blinds ? 'on' : ''} onClick={() => setBlinds(i)}>
                {money(x.sb)}/{money(x.bb)}
              </button>
            ))}
          </div>
        </div>

        <div className="field-row">
          <div className="field">
            <span>Buy-in</span>
            <div className="segmented">
              {BUY_INS.map((v) => (
                <button
                  key={v}
                  type="button"
                  className={!custom && v === buyIn ? 'on' : ''}
                  onClick={() => {
                    setCustom(false);
                    setBuyIn(v);
                    setCustomText(moneyInput(v));
                  }}
                >
                  {money(v)}
                </button>
              ))}
              <button type="button" className={custom ? 'on' : ''} onClick={() => setCustom(true)}>
                Custom
              </button>
            </div>
            {custom && (
              <label className="amount-wrap buyin-custom">
                <span aria-hidden>$</span>
                <input
                  className="amount-input"
                  inputMode="decimal"
                  value={customText}
                  autoFocus
                  onChange={(e) => {
                    const t = e.target.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1').replace(/(\.\d\d)\d+/, '$1');
                    setCustomText(t);
                    const c = parseMoney(t);
                    setBuyIn(Number.isNaN(c) ? 0 : c);
                  }}
                  aria-label="Custom buy-in in dollars"
                  aria-invalid={!!buyInError}
                />
              </label>
            )}
            {buyInError && <small className="field-error">{buyInError}</small>}
          </div>
          <div className="field">
            <span>Turn timer</span>
            <div className="segmented">
              {TIMERS.map((t) => (
                <button key={t} type="button" className={t === timer ? 'on' : ''} onClick={() => setTimer(t)}>
                  {t}s
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="field">
          <span>Computer players</span>
          <div className="segmented" role="radiogroup" aria-label="Computer players">
            {Array.from({ length: maxComputers + 1 }, (_, n) => (
              <button key={n} type="button" role="radio" aria-checked={n === computerCount} className={n === computerCount ? 'on' : ''} onClick={() => setComputers(n)}>
                {n === 0 ? 'None' : n}
              </button>
            ))}
          </div>
          {computerCount > 0 && (
            <small className="lobby-note-small">
              They sit down as soon as the table is made, and play by the same rules as everyone: their own keys, their own shuffle,
              only their own cards. They run in this browser, so keep this page open. Friends can still join; add or remove
              computers from the table menu.
            </small>
          )}
        </div>

        <div className="field">
          <span>Between hands</span>
          <div className="segmented">
            <button type="button" className={!readyCheck ? 'on' : ''} onClick={() => setReadyCheck(false)}>
              Deal automatically
            </button>
            <button type="button" className={readyCheck ? 'on' : ''} onClick={() => setReadyCheck(true)}>
              Wait for everyone ready
            </button>
          </div>
          {readyCheck && (
            <small className="lobby-note-small">After each hand, everyone presses Ready before the next deal: time to talk.</small>
          )}
        </div>

        {!resume && (
          <div className="field">
            <span>Practice first</span>
            <div className="segmented">
              <button type="button" className={!practice ? 'on' : ''} onClick={() => setPractice(false)}>
                No, play for real
              </button>
              <button type="button" className={practice ? 'on' : ''} onClick={() => setPractice(true)}>
                Yes, start with practice
              </button>
            </div>
            {practice && (
              <small className="lobby-note-small">
                Practice hands aren't saved or counted. When everyone's ready, start the real game from the table menu: the same
                players stay, everyone goes back to the buy-in, and results count from there.
              </small>
            )}
          </div>
        )}

        <div className="field">
          <span>Continue a session</span>
          {resume ? (
            <div className="resume-picked">
              <span>
                After hand #{resume.resume.record.hand} · {resume.resume.record.stacks.length} players · signed by {resume.signed} of{' '}
                {resume.players}
              </span>
              <button type="button" className="chip-btn" onClick={() => setResume(null)}>
                Clear
              </button>
            </div>
          ) : (
            <label className="chip-btn resume-pick">
              Resume from a session file…
              <input type="file" accept="application/json,.json" hidden onChange={(e) => void pickResume(e.target.files?.[0])} />
            </label>
          )}
          {resumeError && <small className="field-error">{resumeError}</small>}
          {resume && <small className="lobby-note-small">Players get their stacks back when they sit down with the same browser.</small>}
        </div>

        <button className="btn btn-raise btn-wide" type="submit" disabled={!name || !!buyInError}>
          Create table
        </button>
        <p className="lobby-foot">
          Starting stack {money(buyIn)} = {Math.floor(buyIn / b.bb)} big blinds ·{' '}
          Up to {seats} players
        </p>
      </form>
      <BuildBadge />

    </div>
  );
}
