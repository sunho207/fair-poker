import { useEffect, useRef, useState } from 'react';
import type { Action, LegalActions } from '@fairpoker/core';
import { type ElevenLabsSession, listenWithElevenLabs } from './speechElevenLabs';

/*
 * Voice commands on your turn: "fold", "check", "call", "all in", "raise two dollars",
 * "bet 50 cents", "raise three big blinds", "raise pot" … Uses the browser's speech
 * recognition (Chrome sends the audio to Google to transcribe it). The microphone only works
 * on secure pages: https, or localhost.
 */

// ---- What was said → what to do ---------------------------------------------------------

export type VoiceCommand =
  | { ok: true; action: Action; label: string }
  | { ok: false; reason: string };

interface Context {
  legal: LegalActions;
  bigBlind: number;
  /** Everything in the middle plus every street bet. */
  pot: number;
  fmt: (cents: number) => string;
}

const UNITS: Record<string, number> = {
  zero: 0, oh: 0, one: 1, a: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

/**
 * Turn spoken number words into digits: "two dollars fifty" → "2 dollars 50",
 * "twenty five cents" → "25 cents", "a hundred" → "100". Digits pass through.
 */
function wordsToDigits(text: string): string {
  const out: string[] = [];
  let group: number | null = null;
  const flush = () => {
    if (group !== null) out.push(String(group));
    group = null;
  };
  for (const w of text.split(/\s+/)) {
    if (w in TENS) {
      if (group !== null && group % 100 !== 0) flush();
      group = (group ?? 0) + TENS[w]!;
    } else if (w in UNITS && w !== 'to' && w !== 'too' && w !== 'for' && w !== 'a' && w !== 'oh') {
      if (group !== null && group % 10 !== 0) flush();
      group = (group ?? 0) + UNITS[w]!;
    } else if ((w === 'a' || w === 'one') && group === null) {
      group = 1; // "a hundred", "a dollar"
    } else if (w === 'hundred' && group !== null) {
      group *= 100;
    } else if (w === 'hundred') {
      group = 100;
    } else if (w === 'thousand') {
      group = (group ?? 1) * 1000;
    } else {
      flush();
      out.push(w);
    }
  }
  flush();
  return out.join(' ');
}

/**
 * The amount in a phrase, in cents, or a sizing word. "2.50", "$2.50", "2:50", "2 dollars 50",
 * "2 50" → 250; "50 cents" → 50; "3 big blinds" → 3 BB; "pot", "half pot", "min".
 */
function spokenAmount(text: string, ctx: Context): number | null {
  const { legal, bigBlind, pot } = ctx;
  if (/\bhalf\s+(the\s+)?pot\b/.test(text)) return legal.currentBet + Math.round((pot + legal.callAmount) * 0.5);
  if (/\bpot\b/.test(text)) return legal.currentBet + pot + legal.callAmount;
  if (/\bmin(imum)?\b/.test(text)) return legal.minTo;

  let m = text.match(/(\d+(?:\.\d+)?)\s*(big blinds?|bbs?|blinds?)\b/);
  if (m) return Math.round(Number(m[1]) * bigBlind);
  m = text.match(/(\d+)\s*cents?\b/);
  if (m && !/dollars?|bucks?/.test(text)) return Number(m[1]);
  m = text.match(/\$?\s*(\d+)\s*(?:dollars?|bucks?)(?:\s*(?:and\s*)?(\d{1,2})\s*(?:cents?)?)?/);
  if (m) return Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, '0')) : 0);
  m = text.match(/\$\s*(\d+(?:\.\d{1,2})?)/);
  if (m) return Math.round(Number(m[1]) * 100);
  m = text.match(/\b(\d+)[:.](\d{1,2})\b/);
  if (m) return Number(m[1]) * 100 + Number(m[2]!.padEnd(2, '0'));
  m = text.match(/\b(\d+)\s+(\d{2})\b/); // "two fifty" → "2 50"
  if (m) return Number(m[1]) * 100 + Number(m[2]);
  m = text.match(/\b(\d+)\b/);
  if (m) {
    // A bare number: dollars if that's a sensible bet here, otherwise cents ("raise fifty" at
    // 10¢/25¢ blinds means 50¢; "raise 250" means $2.50).
    const n = Number(m[1]);
    if (n * 100 >= legal.minTo && n * 100 <= legal.maxTo) return n * 100;
    if (n >= legal.minTo && n <= legal.maxTo) return n;
    return n * 100;
  }
  return null;
}

/*
 * Short single words are the hardest thing for speech recognition: "call" often comes back as a
 * name or a sound-alike. These are the ones that turn up in practice; only the command words are
 * matched, so they can't be confused with each other.
 */
const CALL = /\b(call|calls|called|calling|cool|cal|col|cole|coal|kohl|kol|kall|caul|carl|cold|paul|pall|hall|tall|caller|colin)\b/;
const FOLD = /\b(fold|folds|folded|folding|fault|foald)\b/;
const RAISE_WORDS = 'raise|raises|raised|raising|reraise|re raise|race|rays|raze|bet|bets|betting|bat|bed|bett|beth|vet';
const RAISE = new RegExp(`\\b(${RAISE_WORDS})\\b`);
const RAISE_ALL = new RegExp(`\\b(${RAISE_WORDS}|to|by)\\b`, 'g');
const CHECK = /\b(check|checks|checked|checking|chuck|czech|chek|cheque|chick|chet|chalk|jack|tech)\b/;

/**
 * A word's sound, roughly: its consonants, with the ones accents commonly blur merged (l/r, b/p,
 * d/t, g/k, v/f, s/z) and vowels dropped. "call", "car", "core", "col", "kawl", "goal", "cuál"
 * all come out as KL; "check", "chek", "shake", "jack" as XK; "fold", "fault" as FLT.
 */
export function soundOf(word: string): string {
  let w = word
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (!w) return '';
  const vowelStart = /^[aeiou]/.test(w);
  w = w
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/sh|ch|j/g, 'X')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/[cgk]/g, 'K')
    .replace(/[bp]/g, 'P')
    .replace(/[dt]/g, 'T')
    .replace(/[vf]/g, 'F')
    .replace(/[rl]/g, 'L')
    .replace(/[sz]/g, 'S')
    .replace(/[aeiouhwy]/g, '');
  return ((vowelStart ? 'A' : '') + w.toUpperCase()).replace(/(.)\1+/g, '$1');
}

/** Does any word in the phrase sound like one of these? */
const soundsLike = (words: string[], ...sounds: string[]) => words.some((w) => sounds.includes(soundOf(w)));

export function parseVoice(raw: string, ctx: Context): VoiceCommand {
  const { legal, fmt } = ctx;
  const text = wordsToDigits(
    raw
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // "cuál" → "cual"
      .toLowerCase()
      .replace(/,/g, '')
      .replace(/[^a-z0-9$.:\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );

  if (/\b(all[\s-]?in|shove|jam)\b/.test(text)) {
    if (!legal.canBetOrRaise && !legal.callIsAllIn) return { ok: false, reason: "You can't go all-in here" };
    return legal.canBetOrRaise
      ? { ok: true, action: { kind: 'allin' }, label: `All-in ${fmt(legal.maxTo)}` }
      : { ok: true, action: { kind: 'call' }, label: `Call all-in ${fmt(legal.callAmount)}` };
  }
  if (RAISE.test(text)) {
    if (!legal.canBetOrRaise) return { ok: false, reason: "You can't raise here" };
    const verb = legal.isBet ? 'Bet' : 'Raise to';
    const amount = spokenAmount(text.replace(RAISE_ALL, ' '), ctx) ?? legal.minTo;
    if (amount >= legal.maxTo) return { ok: true, action: { kind: 'allin' }, label: `All-in ${fmt(legal.maxTo)}` };
    if (amount < legal.minTo) return { ok: false, reason: `The minimum is ${fmt(legal.minTo)}` };
    return {
      ok: true,
      action: legal.isBet ? { kind: 'bet', to: amount } : { kind: 'raise', to: amount },
      label: `${verb} ${fmt(amount)}`,
    };
  }
  // Call, check and fold also match by sound, for accents and sound-alikes the lists don't have.
  const words = text.split(' ');
  if (FOLD.test(text) || soundsLike(words, 'FLT')) {
    if (legal.canCheck) return { ok: false, reason: 'No need to fold: you can check' };
    return { ok: true, action: { kind: 'fold' }, label: 'Fold' };
  }
  // A lone "all" is usually "call" with its short "k" clipped off ("all in" was handled above).
  const clippedCall = /^(i\s+)?(all|awl|ol)$/.test(text);
  if (CALL.test(text) || soundsLike(words, 'KL') || clippedCall) {
    return legal.canCheck
      ? { ok: true, action: { kind: 'check' }, label: 'Check' }
      : { ok: true, action: { kind: 'call' }, label: `Call ${fmt(legal.callAmount)}` };
  }
  if (CHECK.test(text) || soundsLike(words, 'XK')) {
    if (!legal.canCheck) return { ok: false, reason: `You can't check: call ${fmt(legal.callAmount)} or fold` };
    return { ok: true, action: { kind: 'check' }, label: 'Check' };
  }
  return { ok: false, reason: 'Try "call", "fold" or "raise two dollars"' };
}

/** "yes" / "cancel" while a command is waiting to go through. */
export function confirmWord(raw: string): 'yes' | 'no' | null {
  const t = raw.toLowerCase();
  if (/\b(cancel|no|nope|stop|wait|undo|wrong)\b/.test(t)) return 'no';
  if (/\b(ok|okay|o k|okey|yes|yeah|yep|confirm|confirmed|do it)\b/.test(t)) return 'yes';
  return null;
}

// ---- Listening ---------------------------------------------------------------------------

/** The microphones on this device (names show once the page has been allowed the mic). */
export function useMicrophones(): MediaDeviceInfo[] {
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const md = navigator.mediaDevices;
    if (!md?.enumerateDevices) return;
    const load = () =>
      md
        .enumerateDevices()
        .then((all) => setMics(all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications')))
        .catch(() => setMics([]));
    load();
    md.addEventListener('devicechange', load);
    return () => md.removeEventListener('devicechange', load);
  }, []);
  return mics;
}

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  /** Chrome 135+ can listen to a given microphone track instead of picking its own. */
  start(track?: MediaStreamTrack): void;
  abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onaudiostart: (() => void) | null;
  onend: (() => void) | null;
}

function recognitionClass(): (new () => Recognition) | null {
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** Why voice can't work here, or null if it can. */
export function voiceUnavailable(): string | null {
  if (!recognitionClass()) return 'Voice commands need Chrome, Edge or Safari';
  if (!window.isSecureContext) return 'The microphone only works on https or localhost';
  return null;
}

export type ListenState = 'off' | 'listening' | 'denied' | 'unavailable';

/** Plain-language reasons the recogniser stopped, for the note above the controls. */
const PROBLEMS: Record<string, string> = {
  'audio-capture': "Voice: couldn't get sound from the microphone",
  network: 'Voice: the speech service could not be reached (needs internet)',
  'language-not-supported': "Voice: this browser can't transcribe English here",
  'service-not-allowed': 'Voice: speech recognition is turned off in this browser',
  'not-allowed': 'Voice: microphone blocked; allow it in the address bar',
};

export interface Listening {
  state: ListenState;
  /** Something the player should know (an error, a fallback), or null. */
  problem: string | null;
  /** Words heard so far in the phrase being spoken (live caption), or ''. */
  partial: string;
}

/**
 * Listen while `active`, calling `onPhrase` with each finished phrase (all of the recogniser's
 * guesses, best first). Restarts itself when the browser stops listening.
 *
 * With 'default' the browser listens on its own default microphone (the system default unless
 * changed in the browser's settings). With a specific microphone, the browser is handed that
 * mic; if no audio arrives within a few seconds (a browser that can't listen to a given mic),
 * it falls back to the browser's own microphone and says so.
 */
export function useSpeech(
  active: boolean,
  /**
   * Called with the recogniser's guesses for the phrase being spoken (best first), as the words
   * come in and again when it's finished. `utterance` identifies the phrase across those calls.
   */
  onPhrase: (alternatives: string[], utterance: string, final: boolean) => void,
  /** Microphone to use: 'default' leaves the choice to the browser. */
  deviceId = 'default',
  /**
   * Push-to-talk: only hear while this is true. ElevenLabs stays connected (so there's no delay
   * when you press) but gets audio only while it's open; the browser recogniser starts and stops.
   */
  gate = true,
): Listening {
  const [state, setState] = useState<ListenState>('off');
  const [problem, setProblem] = useState<string | null>(null);
  const [partial, setPartial] = useState('');
  // ElevenLabs transcribes (it's told to expect the poker words); the browser's own recogniser
  // is only used if ElevenLabs can't start here (no key on the server, offline, no token endpoint).
  const [fallback, setFallback] = useState(false);
  const engine = fallback ? 'browser' : 'elevenlabs';
  const handler = useRef(onPhrase);
  handler.current = onPhrase;
  const gateRef = useRef(gate);
  gateRef.current = gate;
  const elSession = useRef<ElevenLabsSession | null>(null);
  useEffect(() => {
    elSession.current?.setGate(gate);
  }, [gate]);
  // The browser recogniser can't be gated, so in push-to-talk it only runs while you hold.
  const running = engine === 'browser' ? active && gate : active;

  useEffect(() => {
    const Rec = recognitionClass();
    setProblem(null);
    if (!running) {
      setState('off');
      return;
    }
    if (engine === 'elevenlabs') {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setState('unavailable');
        return;
      }
      setState('off');
      const el = listenWithElevenLabs(deviceId, {
        onPhrase: (text, utterance, final) => {
          setPartial(final ? '' : text.trim());
          handler.current([text], utterance, final);
        },
        onListening: () => setState('listening'),
        onProblem: setProblem,
        onUnavailable: (why) => {
          setProblem(`${why}. Using the browser's recogniser instead`);
          setFallback(true);
        },
      }, gateRef.current);
      elSession.current = el;
      return () => {
        elSession.current = null;
        el.stop();
      };
    }
    if (!Rec || !window.isSecureContext) {
      setState('unavailable');
      return;
    }
    let stopped = false;
    let rec: Recognition | null = null;
    let restart: ReturnType<typeof setTimeout> | null = null;
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    let stream: MediaStream | null = null;
    let useTrack = deviceId !== 'default';
    let session = 0;

    const openMic = async (): Promise<MediaStreamTrack | null> => {
      const live = stream?.getAudioTracks().find((t) => t.readyState === 'live');
      if (live) return live;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } } });
        return stream.getAudioTracks()[0] ?? null;
      } catch {
        return null; // unplugged or refused: the browser's own microphone it is
      }
    };
    const fallBack = (why: string) => {
      useTrack = false;
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
      setProblem(why);
      rec?.abort(); // onend restarts it, now on the browser's own microphone
    };

    const begin = async () => {
      if (stopped) return;
      const track = useTrack ? await openMic() : null;
      if (stopped) return;
      if (useTrack && !track) {
        useTrack = false;
        setProblem("Voice: couldn't open that microphone; using the browser's default");
      }
      const r = new Rec();
      rec = r;
      session += 1;
      const thisSession = session;
      r.lang = 'en-US';
      r.continuous = true;
      r.interimResults = true; // for the live caption; commands act on finished phrases only
      r.maxAlternatives = 3;
      r.onaudiostart = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = null;
      };
      r.onresult = (e) => {
        let live = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i]!;
          const guesses = Array.from({ length: res.length }, (_, j) => res[j]!.transcript);
          if (!res.isFinal) live += res[0]!.transcript;
          // Act on live words too: Chrome can take a long time to call a short phrase finished.
          handler.current(guesses, `${thisSession}:${i}`, res.isFinal);
        }
        setPartial(live.trim());
      };
      r.onerror = (e) => {
        if (e.error === 'no-speech' || e.error === 'aborted') return; // silence, or our own restart
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
          stopped = true;
          setState('denied');
        }
        if (track && e.error !== 'not-allowed') {
          fallBack("Voice: this browser couldn't listen to that microphone; using its default");
          return;
        }
        setProblem(PROBLEMS[e.error] ?? `Voice: ${e.error}`);
      };
      r.onend = () => {
        if (watchdog) clearTimeout(watchdog);
        // Restart quickly: words said while it isn't listening are lost.
        if (!stopped) restart = setTimeout(() => void begin(), 60);
      };
      try {
        if (track) r.start(track);
        else r.start();
        setState('listening');
        if (track) {
          watchdog = setTimeout(
            () => fallBack("Voice: no sound from that microphone; using the browser's default"),
            4000,
          );
        }
      } catch {
        if (track) fallBack("Voice: this browser can't listen to a chosen microphone; using its default");
        else restart = setTimeout(() => void begin(), 250);
      }
    };
    void begin();
    return () => {
      stopped = true;
      if (restart) clearTimeout(restart);
      if (watchdog) clearTimeout(watchdog);
      rec?.abort();
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [running, deviceId, engine]);

  return { state, problem, partial };
}

/**
 * How loud the default microphone is right now (0–1), sampled while `active`. Shows whether any
 * sound reaches the page at all: if it stays at 0 while you talk, the browser isn't getting the
 * microphone (on a Mac: System Settings → Privacy & Security → Microphone).
 */
export function useMicLevel(active: boolean, deviceId = 'default'): number {
  const [level, setLevel] = useState(0);
  useEffect(() => {
    if (!active || !navigator.mediaDevices?.getUserMedia) {
      setLevel(0);
      return;
    }
    let stopped = false;
    let raf = 0;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    navigator.mediaDevices
      .getUserMedia({ audio: deviceId === 'default' ? true : { deviceId: { exact: deviceId } } })
      .then((s) => {
        if (stopped) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        ctx = new AudioContext();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        ctx.createMediaStreamSource(s).connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        let last = 0;
        const tick = (now: number) => {
          analyser.getByteTimeDomainData(data);
          let peak = 0;
          for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
          if (now - last > 80) {
            setLevel(Math.min(1, peak / 64));
            last = now;
          }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      })
      .catch(() => setLevel(0));
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close();
    };
  }, [active, deviceId]);
  return level;
}
