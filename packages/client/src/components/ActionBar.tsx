import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Action, LegalActions } from '@fairpoker/core';
import { moneyInput, parseMoney, useFmt } from '../format';
import { type Sizing, updateSettings, useSettings } from '../settings';
import { Chip, DENOMINATIONS } from './Chips';
import type { PreAction } from '../game/controller';
import { type VoiceCommand, confirmWord, parseVoice, useMicLevel, useSpeech } from '../voice';


interface Props {
  legal: LegalActions;
  /** All chips in the middle plus every street bet, for pot-sized presets. */
  pot: number;
  bigBlind: number;
  onAct: (action: Action) => void;
  /** A phone: Call across the width, Fold and Raise under it; Raise opens a sheet with the sizes. */
  phone?: boolean;
}

/** Voice has been asked for this visit (mic switched on, or Space held): keep the mic ready. */
let micWanted = false;

/**
 * The hero's decision controls: fold, check/call, and bet/raise with a slider,
 * presets and a typed amount. Keyboard: F fold, C check/call, R or Enter
 * bet/raise, arrow keys nudge the size.
 */
export function ActionBar({ legal, pot, bigBlind, onAct, phone = false }: Props) {
  /** Phones: the bet-size sheet is open. */
  const [sheet, setSheet] = useState(false);
  const { minTo, maxTo } = legal;
  const fmt = useFmt();
  // The amount box speaks the same units as the table: dollars ("2.50") or chips ("250").
  const inChips = useSettings().amounts === 'chips';
  const toInput = (c: number) => (inChips ? String(c) : moneyInput(c));
  const fromInput = (t: string) => (inChips ? (t ? Number.parseInt(t, 10) : Number.NaN) : parseMoney(t));
  const [to, setTo] = useState(minTo);
  const [text, setText] = useState(inChips ? String(minTo) : moneyInput(minTo));
  // Switching between dollars and chips mid-turn: show the same amount in the new units.
  const unitsShown = useRef(inChips);
  useEffect(() => {
    if (unitsShown.current === inChips) return;
    unitsShown.current = inChips;
    setText((t) => (t === '' ? t : inChips ? String(to) : moneyInput(to)));
  }, [inChips, to]);
  const inputRef = useRef<HTMLInputElement>(null);

  // Reset the size whenever a new decision starts.
  useEffect(() => {
    setTo(minTo);
    setText(toInput(minTo));
    setSheet(false);
  }, [minTo, maxTo, legal.currentBet]);

  const presets = useMemo(() => {
    const toCall = legal.callAmount;
    const potAfterCall = pot + toCall;
    const sized = (f: number) => clamp(legal.currentBet + Math.round(potAfterCall * f), minTo, maxTo);
    const list: { label: string; to: number }[] = [
      { label: 'Min', to: minTo },
      { label: '½ pot', to: sized(0.5) },
      { label: '¾ pot', to: sized(0.75) },
      { label: 'Pot', to: sized(1) },
      { label: 'All-in', to: maxTo },
    ];
    // Drop duplicates (short stacks collapse several presets into all-in).
    return list.filter((p, i) => list.findIndex((q) => q.to === p.to) === i || p.label === 'All-in');
  }, [legal, pot, minTo, maxTo]);

  // Big-blind multiples: the next few that are legal right now (2, 3, 4, 5, 10 BB preflop;
  // larger ones once the betting has grown).
  const bbPresets = useMemo(() => {
    const ladder = [2, 3, 4, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200, 300, 500];
    return ladder
      .map((k) => ({ k, to: Math.round(k * bigBlind) }))
      .filter((p) => p.to >= minTo && p.to < maxTo)
      .slice(0, 5);
  }, [bigBlind, minTo, maxTo]);


  // Chips to add one at a time: the values that matter at these stakes, smallest first.
  const chipValues = useMemo(
    () => [...DENOMINATIONS].reverse().filter((d) => d >= bigBlind / 5 && d <= maxTo).slice(0, 6),
    [bigBlind, maxTo],
  );

  const { sizing, voice, micId, voiceDelay } = useSettings();
  // Push-to-talk: hold Space to talk, whether or not the mic is switched on. With the mic off,
  // listening starts when you press and stays a moment after you let go, for the transcript.
  const [talking, setTalking] = useState(false);
  const [tail, setTail] = useState(false);
  useEffect(() => {
    if (talking) {
      setTail(true);
      return;
    }
    const t = setTimeout(() => setTail(false), 2000);
    return () => clearTimeout(t);
  }, [talking]);
  useEffect(() => {
    const typing = (e: KeyboardEvent) => e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    const down = (e: KeyboardEvent) => {
      if (e.key !== ' ' || typing(e)) return;
      e.preventDefault(); // Space would otherwise press whichever button has focus
      if (!e.repeat) setTalking(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key !== ' ') return;
      e.preventDefault();
      setTalking(false);
    };
    const stop = () => setTalking(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', stop);
    };
  }, []);
  // The microphone is opened (and the browser asks for it) only once you ask for voice: the mic
  // switched on, or Space held. From then on it's kept ready all through your turns (nothing sent)
  // so holding Space is heard instantly; what's actually heard is decided by the gate.
  if (voice || talking) micWanted = true;
  const ready = micWanted || voice || talking || tail;
  const hearing = voice || talking || tail;
  // How long a spoken command waits before it goes through, so a mis-hearing can be cancelled.
  // 'confirm': no countdown; the command waits until you say "OK" or "Confirm" (or press Enter).
  const confirmMs = voiceDelay === 'confirm' ? null : voiceDelay * 1000;

  // ---- Voice: listen on your turn; a recognised command waits 3s so you can cancel it ----
  const [pending, setPending] = useState<{
    cmd: Extract<VoiceCommand, { ok: true }>;
    heard: string;
    /** The spoken phrase it came from: later words of the same phrase update it. */
    utterance: string;
  } | null>(null);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const level = useMicLevel(hearing, micId);
  const { state: listen, problem: voiceProblem, partial } = useSpeech(
    ready,
    (alternatives, utterance, final) => {
      const heard = alternatives[0] ?? '';
      // A command from an earlier phrase is waiting: this phrase can only confirm or cancel it.
      if (pending && pending.utterance !== utterance) {
        const w = alternatives.map(confirmWord).find(Boolean);
        if (w === 'no') setPending(null);
        if (w === 'yes') {
          onAct(pending.cmd.action);
          setPending(null);
        }
        return;
      }
      const ctx = { legal, bigBlind, pot, fmt };
      // Take the first of the recogniser's guesses that makes sense as a command.
      const parsed = alternatives.map((a) => ({ a, c: parseVoice(a, ctx) }));
      const hit = parsed.find((x) => x.c.ok);
      if (hit && hit.c.ok) {
        setVoiceNote(null);
        // "call… okay" in one breath: the command and its confirmation in the same phrase.
        if (alternatives.some((x) => confirmWord(x) === 'yes')) {
          onAct(hit.c.action);
          setPending(null);
          return;
        }
        if (confirmMs === 0) {
          // No confirmation: act at once. A bet or raise waits for the end of the phrase, so it
          // gets the whole amount ("raise two" … "dollars fifty").
          const sizing = hit.c.action.kind === 'bet' || hit.c.action.kind === 'raise';
          if (!sizing || final) onAct(hit.c.action);
          return;
        }
        // Start the countdown as soon as the words make a command; if the phrase keeps going
        // ("raise two…" → "raise two dollars fifty"), the command updates and the countdown restarts.
        if (!pending || pending.cmd.label !== hit.c.label) setPending({ cmd: hit.c, heard: hit.a, utterance });
      } else if (final && !pending) {
        const why = parsed[0]?.c;
        setVoiceNote(`Heard “${heard.trim()}”. ${why && !why.ok ? why.reason : ''}`);
      }
    },
    micId,
    voice || talking,
  );
  useEffect(() => {
    if (!pending || confirmMs === null) return;
    const t = setTimeout(() => {
      onAct(pending.cmd.action);
      setPending(null);
    }, confirmMs);
    return () => clearTimeout(t);
  }, [pending, onAct, confirmMs]);
  // Tell the player when listening goes wrong (mic, network, permission, fallback).
  useEffect(() => {
    if (voiceProblem) setVoiceNote(voiceProblem);
  }, [voiceProblem]);
  useEffect(() => {
    if (!voiceNote) return;
    const t = setTimeout(() => setVoiceNote(null), 3500);
    return () => clearTimeout(t);
  }, [voiceNote]);
  // While a spoken command is waiting: Esc cancels, Enter confirms now; nothing else acts.
  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === ' ') return; // push-to-talk: hold Space to say "OK"
      e.stopImmediatePropagation();
      if (e.key === 'Escape') setPending(null);
      if (e.key === 'Enter') {
        e.preventDefault();
        onAct(pending.cmd.action);
        setPending(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [pending, onAct]);
  // Voice needs the microphone, which browsers only allow on https or localhost.
  const unavailable = window.isSecureContext ? null : 'The microphone only works on https or localhost';

  // Chips mode: which chips make up the bet. Clicks add (or right-click removes) one chip; when
  // the amount changes any other way, the chips are counted out again, largest first.
  const [picked, setPicked] = useState<Map<number, number> | null>(null);
  const chipCounts = useMemo(() => {
    const sum = picked ? [...picked].reduce((t, [d, n]) => t + d * n, 0) : -1;
    if (picked && sum === to) return picked;
    const counts = new Map<number, number>();
    let left = to;
    for (const d of [...chipValues].reverse()) {
      const n = Math.floor(left / d);
      if (n > 0) counts.set(d, n);
      left -= n * d;
    }
    return counts;
  }, [picked, to, chipValues]);
  const changeChip = (d: number, by: number) => {
    const next = new Map(chipCounts);
    const n = Math.max(0, (next.get(d) ?? 0) + by);
    if (n === 0) next.delete(d);
    else next.set(d, n);
    const total = [...next].reduce((t, [v, k]) => t + v * k, 0);
    if (by > 0 && total > maxTo) return;
    setPicked(next);
    setTo(total);
    setText(toInput(total));
  };

  const setSize = (value: number) => {
    const v = clamp(Math.round(value), minTo, maxTo);
    setTo(v);
    setText(toInput(v));
  };

  const aggressive = (): Action => {
    if (to >= maxTo) return { kind: 'allin' };
    return legal.isBet ? { kind: 'bet', to } : { kind: 'raise', to };
  };

  const callOrCheck = (): Action => (legal.canCheck ? { kind: 'check' } : { kind: 'call' });

  // A typed amount may be below the minimum while you're typing; the bet button waits for it.
  const sizeOk = to >= minTo && to <= maxTo;

  /** Take a typed amount (dollars): over your stack means all-in; under the minimum blocks the bet. */
  const typeAmount = (raw: string) => {
    const t = inChips
      ? raw.replace(/\D/g, '')
      : raw.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1').replace(/(\.\d\d)\d+/, '$1');
    setText(t);
    const c = fromInput(t);
    setTo(Number.isNaN(c) ? 0 : Math.min(c, maxTo));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const typing = document.activeElement === inputRef.current;
      if (e.key === 'Enter' && legal.canBetOrRaise) {
        e.preventDefault();
        if (sizeOk) onAct(aggressive());
        return;
      }
      const k = e.key.toLowerCase();
      // Letters never go into the bet box, so the action keys work while you're typing an amount.
      if (k === 'f' && !legal.canCheck) {
        e.preventDefault();
        onAct({ kind: 'fold' });
        return;
      }
      if (k === 'c' || k === 'k') {
        e.preventDefault();
        onAct(callOrCheck());
        return;
      }
      if (k === 'r' || k === 'b') {
        e.preventDefault();
        if (legal.canBetOrRaise && sizeOk) onAct(aggressive());
        return;
      }
      if (typing) return;
      // Typing a number anywhere starts a fresh amount in the bet box.
      if (legal.canBetOrRaise && (inChips ? /^[0-9]$/ : /^[0-9.]$/).test(e.key) && inputRef.current) {
        e.preventDefault();
        inputRef.current.focus();
        typeAmount(e.key);
        return;
      }
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
        e.preventDefault();
        setSize(to + bigBlind);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
        e.preventDefault();
        setSize(to - bigBlind);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // The mic sits beside the amount box; when there's no amount box (no bet or raise possible),
  // it sits beside the action buttons instead.
  const micButton = (
    <button
      type="button"
      className={`btn mic-btn ${voice ? 'mic-on' : ''} ${listen === 'listening' && voice ? 'mic-listening' : ''} ${talking ? 'mic-talking' : ''}`}
      onClick={() => updateSettings({ voice: !voice })}
      disabled={!!unavailable}
      aria-pressed={voice}
      aria-label={voice ? 'Voice commands on' : 'Voice commands off'}
      title={
        unavailable ??
        (listen === 'denied'
          ? 'Microphone blocked: allow it in the browser to use voice'
          : voice
            ? 'Listening on your turn: say “call”, “fold”, “raise two dollars”… (click to turn off)'
            : 'Turn on voice commands (or hold Space to talk)') + ' · M'
      }
    >
      {voice && <span className="mic-level" style={{ scale: `1 ${level.toFixed(2)}` }} aria-hidden />}
      <svg viewBox="0 0 24 24" aria-hidden>
        <rect x="9" y="3" width="6" height="11" rx="3" />
        <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" fill="none" strokeWidth="1.8" strokeLinecap="round" />
        {/* Voice off (and not holding Space to talk): a slash through the mic. */}
        {!voice && !talking && <path className="mic-slash" d="M4 3.5l16 17" fill="none" strokeWidth="2.2" strokeLinecap="round" />}
      </svg>
      <kbd className="mic-key">M</kbd>
    </button>
  );

  const allInLabel = to >= maxTo;
  const verb = legal.isBet ? 'Bet' : 'Raise to';

  const presetRow = (
          <div className="presets" role="group" aria-label="Bet size shortcuts">
            {sizing === 'pot' &&
              presets.map((p) => (
                <button
                  key={p.label}
                  className={`preset ${p.to === to ? 'preset-active' : ''}`}
                  onClick={() => setSize(p.to)}
                  type="button"
                >
                  {p.label}
                </button>
              ))}
            {sizing === 'bb' &&
              bbPresets.map((p) => (
                <button
                  key={p.k}
                  className={`preset ${p.to === to ? 'preset-active' : ''}`}
                  onClick={() => setSize(p.to)}
                  type="button"
                  title={fmt(p.to)}
                >
                  {p.k} BB
                </button>
              ))}
            {/* Value: the same sizes as BB, shown as amounts. */}
            {sizing === 'value' &&
              bbPresets.map((p) => (
                <button
                  key={p.k}
                  className={`preset ${p.to === to ? 'preset-active' : ''}`}
                  onClick={() => setSize(p.to)}
                  type="button"
                  title={`${p.k} big blinds`}
                >
                  {fmt(p.to)}
                </button>
              ))}
            {sizing === 'chips' && (
              <>
                {chipValues.map((d) => {
                  const n = chipCounts.get(d) ?? 0;
                  return (
                    <div key={d} className="preset-chip-wrap">
                    <button
                      className={`preset preset-chip ${n > 0 ? 'preset-chip-on' : ''}`}
                      onClick={() => changeChip(d, 1)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        changeChip(d, -1);
                      }}
                      type="button"
                      title={`Add a ${fmt(d)} chip (right-click to take one back)`}
                      aria-label={`${fmt(d)} chips: ${n}. Add one`}
                      disabled={to + d > maxTo && n === 0}
                    >
                      <span className="preset-chip-disc">
                        <Chip value={d} flat />
                      </span>
                      {fmt(d)}
                    </button>
                    {/* How many of this chip; hover shows a cross to take them all out. */}
                    {n > 0 && (
                      <button
                        type="button"
                        className="chip-count"
                        key={n}
                        onClick={() => changeChip(d, -n)}
                        title={`Take out all ${fmt(d)} chips`}
                        aria-label={`Take out all ${n} ${fmt(d)} chips`}
                      >
                        <span className="chip-count-n">{n}×</span>
                        <span className="chip-count-x" aria-hidden>
                          ✕
                        </span>
                      </button>
                    )}
                    </div>
                  );
                })}
              </>
            )}
            {(sizing === 'bb' || sizing === 'value') && bbPresets.length === 0 && (
              <button className="preset preset-active" type="button" onClick={() => setSize(maxTo)}>
                All-in
              </button>
            )}
            {/* On a phone the switch is at the top right of the sheet. */}
            {!phone && <SizingSwitch value={sizing} />}
          </div>
  );

  if (phone) {
    const callLabel = legal.canCheck ? 'Check' : legal.callIsAllIn ? `Call all-in ${fmt(legal.callAmount)}` : `Call ${fmt(legal.callAmount)}`;
    return (
      <div className="action-bar phone-actions" role="group" aria-label="Your action">
        {pending && (
          <div className="voice-confirm phone-voice-confirm" role="alertdialog" aria-label={pending.cmd.label}>
            <span className="voice-confirm-label">{pending.cmd.label}</span>
            <button type="button" className="btn btn-pre voice-cancel" onClick={() => setPending(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-raise voice-go"
              onClick={() => {
                onAct(pending.cmd.action);
                setPending(null);
              }}
            >
              {confirmMs === null ? 'Confirm' : 'Now'}
            </button>
          </div>
        )}
        {voiceNote && !pending && <div className="voice-note">{voiceNote}</div>}
        <button className="btn btn-call phone-act-main" type="button" onClick={() => onAct(callOrCheck())}>
          {callLabel}
        </button>
        {(!legal.canCheck || legal.canBetOrRaise) && (
          <div className="phone-act-row">
            {!legal.canCheck && (
              <button className="btn btn-fold" type="button" onClick={() => onAct({ kind: 'fold' })}>
                Fold
              </button>
            )}
            {legal.canBetOrRaise && (
              <button className="btn btn-raise" type="button" onClick={() => setSheet(true)}>
                {legal.isBet ? 'Bet' : 'Raise'}
              </button>
            )}
          </div>
        )}
        {sheet &&
          createPortal(
            <div className="raise-sheet-wrap" onPointerDown={(e) => e.target === e.currentTarget && setSheet(false)}>
              <section className="raise-sheet" role="dialog" aria-label={legal.isBet ? 'Bet' : 'Raise'}>
                <div className="raise-sheet-grip" aria-hidden />
                <div className="raise-sheet-head">
                  {legal.isBet ? 'Bet' : 'Raise to'}
                  <SizingSwitch value={sizing} />
                </div>
                <div className="raise-sheet-amount">{fmt(to)}</div>
                {presetRow}
                <div className="slider-row">
                  <button className="nudge" type="button" onClick={() => setSize(to - bigBlind)} aria-label="Smaller">
                    −
                  </button>
                  <input
                    className="slider"
                    type="range"
                    min={minTo}
                    max={maxTo}
                    step={1}
                    value={to}
                    onChange={(e) => {
                      const raw = Number(e.target.value);
                      const snapped = raw >= maxTo ? maxTo : raw <= minTo ? minTo : Math.round(raw / bigBlind) * bigBlind;
                      setSize(snapped);
                    }}
                    aria-label="Bet size"
                  />
                  <button className="nudge" type="button" onClick={() => setSize(to + bigBlind)} aria-label="Bigger">
                    +
                  </button>
                </div>
                <button
                  className="btn btn-raise raise-sheet-go"
                  type="button"
                  disabled={!sizeOk}
                  onClick={() => {
                    setSheet(false);
                    onAct(aggressive());
                  }}
                >
                  {allInLabel ? `All in ${fmt(to)}` : `${verb} ${fmt(to)}`}
                </button>
                <button className="raise-sheet-cancel" type="button" onClick={() => setSheet(false)}>
                  Cancel
                </button>
              </section>
            </div>,
            document.body,
          )}
      </div>
    );
  }

  return (
    <div className="action-bar" role="group" aria-label="Your action">
      {pending && (
        <div className="voice-confirm" role="alertdialog" aria-live="assertive" aria-label={
            confirmMs === null
              ? `${pending.cmd.label}: say OK or Confirm`
              : `${pending.cmd.label} in ${voiceDelay} second${voiceDelay === 1 ? '' : 's'}`
          }>
          <div className="voice-confirm-main">
            <span className="voice-confirm-label">{pending.cmd.label}</span>
            <span className="voice-confirm-heard">
              {confirmMs === null ? (
                <>
                  Say <b>“OK”</b> or <b>“Confirm”</b> · heard “{pending.heard.trim()}”
                </>
              ) : (
                <>Heard “{pending.heard.trim()}”</>
              )}
            </span>
          </div>
          <button type="button" className="btn btn-pre voice-cancel" onClick={() => setPending(null)} autoFocus>
            Cancel <kbd>Esc</kbd>
          </button>
          <button
            type="button"
            className="btn btn-raise voice-go"
            onClick={() => {
              onAct(pending.cmd.action);
              setPending(null);
            }}
          >
            {confirmMs === null ? 'Confirm' : 'Do it now'} <kbd>↵</kbd>
          </button>
          {confirmMs !== null && (
            <div className="voice-countdown" style={{ animationDuration: `${confirmMs}ms` }} aria-hidden />
          )}
        </div>
      )}
      {voiceNote && !pending && <div className="voice-note">{voiceNote}</div>}
      {/* Live caption: what the recogniser is hearing right now. */}
      {voice && partial && !pending && !voiceNote && <div className="voice-caption">“{partial}”</div>}
      {legal.canBetOrRaise && (
        <div className="sizing">
          {/* One row of shortcuts, in the style you pick with the switch at its end. */}
          {presetRow}
          <div className="slider-row">
            <button className="nudge" type="button" onClick={() => setSize(to - bigBlind)} aria-label="Smaller">
              −
            </button>
            <input
              className="slider"
              type="range"
              min={minTo}
              max={maxTo}
              step={1}
              value={to}
              onChange={(e) => {
                const raw = Number(e.target.value);
                // Snap to big blinds except at the ends.
                const snapped = raw >= maxTo ? maxTo : raw <= minTo ? minTo : Math.round(raw / bigBlind) * bigBlind;
                setSize(snapped);
              }}
              aria-label="Bet size"
            />
            <button className="nudge" type="button" onClick={() => setSize(to + bigBlind)} aria-label="Bigger">
              +
            </button>
            <label className="amount-wrap">
              {!inChips && <span aria-hidden>$</span>}
              <input
                ref={inputRef}
                className="amount-input"
                inputMode="decimal"
                value={text}
                onChange={(e) => typeAmount(e.target.value)}
                onBlur={() => {
                  // Tidy the amount; one under the minimum stays as typed (the bet waits for it).
                  if (to >= minTo) setText(toInput(to));
                }}
                aria-invalid={!sizeOk}
                aria-label="Bet amount in dollars"
              />
            </label>
            {micButton}
          </div>
        </div>
      )}
      <div className="action-buttons">
        {!legal.canBetOrRaise && micButton}
        {!legal.canCheck && (
          <button className="btn btn-fold" type="button" onClick={() => onAct({ kind: 'fold' })}>
            Fold <kbd>F</kbd>
          </button>
        )}
        <button className="btn btn-call" type="button" onClick={() => onAct(callOrCheck())}>
          {legal.canCheck ? (
            'Check'
          ) : (
            <>
              {legal.callIsAllIn ? 'Call all-in' : 'Call'} <span className="btn-amount">{fmt(legal.callAmount)}</span>
            </>
          )}{' '}
          <kbd>C</kbd>
        </button>
        {legal.canBetOrRaise && (
          <button className="btn btn-raise" type="button" onClick={() => onAct(aggressive())} disabled={!sizeOk}>
            {sizeOk ? (
              <>
                {allInLabel ? 'All-in' : verb} <span className="btn-amount">{fmt(to)}</span> <kbd>R</kbd>
              </>
            ) : (
              <>
                Min <span className="btn-amount">{fmt(minTo)}</span>
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The frame every state of the controls shares: an optional caption line, then a row the
 * height of the action buttons. These states sit centred in the fixed-height controls.
 */
export function Dock({ caption, children, tone }: { caption?: ReactNode; children: ReactNode; tone?: 'quiet' }) {
  return (
    <div className={`dock ${tone === 'quiet' ? 'dock-quiet' : ''}`}>
      {caption && (
        <div className="dock-caption" aria-live="polite">
          {caption}
        </div>
      )}
      <div className="dock-row">{children}</div>
    </div>
  );
}

/** A full-height status panel in place of buttons, e.g. "Folded · Waiting for the next hand". */
export function DockStatus({ children }: { children: ReactNode }) {
  return <div className="dock-status">{children}</div>;
}

interface PreProps {
  value: PreAction;
  facingBet: boolean;
  callAmount: number;
  /** Whose turn it is, for the caption. */
  waitingFor: string | null;
  onChange: (p: PreAction) => void;
}

/** Pre-select an action while waiting for your turn: toggles styled like the action buttons. */
export function PreActions({ value, facingBet, callAmount, waitingFor, onChange }: PreProps) {
  const fmt = useFmt();
  // Keys match the action buttons: F folds, C checks or calls; A is "call any".
  const options: { id: Exclude<PreAction, null>; label: ReactNode; tone: 'fold' | 'call'; key: string }[] = facingBet
    ? [
        { id: 'check-fold', label: 'Fold', tone: 'fold', key: 'F' },
        {
          id: 'call',
          label: (
            <>
              Call <span className="btn-amount">{fmt(callAmount)}</span>
            </>
          ),
          tone: 'call',
          key: 'C',
        },
        { id: 'call-any', label: 'Call any', tone: 'call', key: 'A' },
      ]
    : [
        { id: 'check-fold', label: 'Check / Fold', tone: 'fold', key: 'F' },
        { id: 'check', label: 'Check', tone: 'call', key: 'C' },
        { id: 'call-any', label: 'Call any', tone: 'call', key: 'A' },
      ];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const o = options.find((x) => x.key === e.key.toUpperCase());
      if (!o) return;
      e.preventDefault();
      onChange(value === o.id ? null : o.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <Dock
      caption={
        <>
          <div className="dock-actor">{waitingFor ? `${waitingFor} to act` : 'Waiting'}</div>
          <div className="dock-hint">Pre-select your move</div>
        </>
      }
    >
      {options.map((o) => {
        const on = value === o.id;
        return (
          <button
            key={o.id}
            type="button"
            role="checkbox"
            aria-checked={on}
            className={`btn btn-pre btn-pre-${o.tone} ${on ? 'btn-pre-on' : ''}`}
            onClick={() => onChange(on ? null : o.id)}
          >
            <span className="pre-tick" aria-hidden />
            {o.label} <kbd>{o.key}</kbd>
          </button>
        );
      })}
    </Dock>
  );
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

const SIZINGS: { id: Sizing; label: string; hint: string }[] = [
  { id: 'pot', label: 'Pot', hint: 'Min, ½ pot, ¾ pot, pot, all-in' },
  { id: 'bb', label: 'BB', hint: 'Multiples of the big blind' },
  { id: 'value', label: 'Value', hint: 'The BB sizes, as amounts' },
  { id: 'chips', label: 'Chips', hint: 'Add chips one at a time' },
];

/** The switch at the end of the shortcut row: pick how the shortcuts work (remembered). */
function SizingSwitch({ value }: { value: Sizing }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (e instanceof MouseEvent && (e.target as Element).closest('.sizing-switch, .sizing-menu')) return;
      setOpen(false);
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', close);
    };
  }, [open]);
  const current = SIZINGS.find((x) => x.id === value)!;
  return (
    <div className="sizing-switch">
      <button
        ref={button}
        type="button"
        className="preset preset-switch"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Shortcut style: ${current.label}`}
        onClick={() => setOpen((o) => !o)}
      >
        {current.label} <span aria-hidden>▾</span>
      </button>
      {/* On the page itself, above everything (the table, the pot odds, notes), placed by the button:
          upward if there's room, otherwise downward. */}
      {open &&
        createPortal(
        <div className="sizing-menu" role="menu" style={menuPlace(button.current)}>
          {SIZINGS.map((x) => (
            <button
              key={x.id}
              type="button"
              role="menuitemradio"
              aria-checked={x.id === value}
              className={x.id === value ? 'on' : ''}
              onClick={() => {
                updateSettings({ sizing: x.id });
                setOpen(false);
              }}
            >
              <b>{x.label}</b>
              <span>{x.hint}</span>
            </button>
          ))}
        </div>,
          document.body,
        )}
    </div>
  );
}

/** Height of the open menu, near enough to decide whether it fits above its button. */
const MENU_HEIGHT = 250;

/** Fixed position for the menu: right-aligned to its button, above it, or below if there's no room. */
function menuPlace(el: HTMLElement | null): CSSProperties {
  if (!el) return {};
  const r = el.getBoundingClientRect();
  const right = Math.max(8, window.innerWidth - r.right);
  return r.top >= MENU_HEIGHT + 12
    ? { right, bottom: window.innerHeight - r.top + 6 }
    : { right, top: Math.min(r.bottom + 6, window.innerHeight - MENU_HEIGHT - 8) };
}
