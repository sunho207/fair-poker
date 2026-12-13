/*
 * Live transcription through ElevenLabs (Scribe realtime) instead of the browser's own recogniser.
 * Its advantage for voice commands: it can be told which words to expect (keyterms), which
 * helps a lot with short words like "call" and with accents.
 *
 * The dev server swaps the API key for a single-use token (GET /api/stt-token, see
 * vite.config.ts); the browser connects with only that token. Microphone audio goes to
 * ElevenLabs as 16-bit PCM in ~100ms chunks while it's your turn.
 */

const WS_URL = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';

/** Words to listen for: commands, amounts and the confirmation words. */
const KEYTERMS = [
  'call', 'check', 'fold', 'raise', 'bet', 'all in', 'min raise', 'pot', 'half pot',
  'dollars', 'cents', 'big blinds', 'cancel', 'yes',
];

/** Sample rates ElevenLabs accepts as raw PCM. */
const RATES = [8000, 16000, 22050, 24000, 44100, 48000];

export interface ElevenLabsCallbacks {
  /** A phrase in progress (final=false) or finished (final=true); `utterance` ties them together. */
  onPhrase: (text: string, utterance: string, final: boolean) => void;
  onListening: () => void;
  onProblem: (message: string) => void;
  /** ElevenLabs can't be used here (no key on the server, no token endpoint, offline). */
  onUnavailable: (message: string) => void;
}

/** What a failed token request means, in plain language. */
function tokenProblem(error: string | undefined): string {
  if (error === 'no-key') return 'ElevenLabs: no API key. Add ELEVENLABS_API_KEY to packages/client/.env.local and restart the dev server (or set it as the relay\'s secret)';
  if (error === 'rate-limited') return 'ElevenLabs: too many requests for now, try again in a minute';
  if (error === 'unreachable') return 'ElevenLabs: could not be reached (needs internet)';
  if (error?.startsWith('elevenlabs-401')) return 'ElevenLabs: the API key was refused';
  return `ElevenLabs: could not start (${error ?? 'unknown error'})`;
}

/** Audio worklet that hands each block of microphone samples to the page. */
/** The microphone tap (an AudioWorklet), served as its own file from the site. */
const TAP_URL = new URL('./tap.worklet.js', import.meta.url).href;

/**
 * Where to get a single-use token: the dev server's endpoint, or in a release the relay's (the relay
 * keeps the API key as a secret and rate-limits tokens per visitor).
 */
function tokenUrl(): string {
  const relay = import.meta.env.VITE_RELAY_URL as string | undefined;
  return relay ? `${relay.replace(/^ws/, 'http').replace(/\/$/, '')}/stt-token` : '/api/stt-token';
}

function toBase64Pcm(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    pcm[i] = s < 0 ? s * 32768 : s * 32767;
  }
  const bytes = new Uint8Array(pcm.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Start listening; returns a function that stops everything. Reconnects (with a fresh token)
 * if the connection drops while still listening.
 */
export interface ElevenLabsSession {
  stop: () => void;
  /** Push-to-talk: audio is only sent while the gate is open; closing it finishes the phrase. */
  setGate: (open: boolean) => void;
}

export function listenWithElevenLabs(deviceId: string, cb: ElevenLabsCallbacks, gateOpen = true): ElevenLabsSession {
  let gate = gateOpen;
  /** Samples of audio sent since the last phrase was finished (by us, or by ElevenLabs on a pause). */
  let sinceCommit = 0;
  /** ElevenLabs refuses to finish a phrase with less than 0.3s of audio; we pad to a little more. */
  const MIN_COMMIT_S = 0.32;
  /** Audio said while the connection is still opening (a push-to-talk press), sent once it opens. */
  let early: string[] = [];
  /** Connecting now (so a second press doesn't open a second connection). */
  let connecting = false;
  /** A token fetched ahead of time, so the first press connects without waiting for one. */
  let spare: string | null = null;
  let sampleRate = 16000;
  let stopped = false;
  let ws: WebSocket | null = null;
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let segment = 0;
  let failures = 0;

  const openAudio = async () => {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId === 'default' ? {} : { deviceId: { exact: deviceId } }),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    ctx = new AudioContext();
    if (!RATES.includes(ctx.sampleRate)) {
      await ctx.close();
      ctx = new AudioContext({ sampleRate: 16000 });
    }
    await ctx.audioWorklet.addModule(TAP_URL);
    const tap = new AudioWorkletNode(ctx, 'tap');
    ctx.createMediaStreamSource(stream).connect(tap);
    // Gather ~100ms of audio per message.
    const per = Math.round(ctx.sampleRate / 10);
    let buf = new Float32Array(per);
    let n = 0;
    const rate = ctx.sampleRate;
    sampleRate = rate;
    tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
      const block = e.data;
      let i = 0;
      while (i < block.length) {
        const take = Math.min(per - n, block.length - i);
        buf.set(block.subarray(i, i + take), n);
        n += take;
        i += take;
        if (n === per) {
          if (gate) {
            const chunk = JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: toBase64Pcm(buf), commit: false, sample_rate: rate });
            if (ws?.readyState === WebSocket.OPEN) {
              sinceCommit += per;
              ws.send(chunk);
            } else if (early.length < 50) {
              early.push(chunk); // up to 5 seconds while connecting
            }
          }
          buf = new Float32Array(per);
          n = 0;
        }
      }
    };
  };

  /**
   * Finish the phrase now. Nothing to do if no audio was sent since the last one finished; a very
   * short one (a quick tap of Space) is topped up with silence to the minimum ElevenLabs accepts.
   */
  const finishPhrase = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN || sinceCommit === 0) return;
    const need = Math.ceil(MIN_COMMIT_S * sampleRate) - sinceCommit;
    if (need > 0) {
      ws.send(
        JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: toBase64Pcm(new Float32Array(need)), commit: false, sample_rate: sampleRate }),
      );
    }
    ws.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: '', commit: true, sample_rate: sampleRate }));
    sinceCommit = 0;
  };

  /** A single-use token from our server, or null (after reporting why ElevenLabs can't be used). */
  const getToken = async (): Promise<string | null> => {
    try {
      const r = await fetch(tokenUrl(), { cache: 'no-store' });
      const body = (await r.json().catch(() => ({}))) as { token?: string; error?: string };
      if (r.ok && body.token) return body.token;
      cb.onUnavailable(tokenProblem(body.error ?? `status ${r.status}`));
    } catch {
      cb.onUnavailable(tokenProblem('unreachable'));
    }
    return null; // a missing or refused key won't fix itself: don't hammer the endpoint
  };

  const connect = async (ready?: string | null) => {
    if (stopped || connecting || ws) return;
    connecting = true;
    const token = ready ?? (await getToken());
    if (!token || stopped || !ctx) {
      connecting = false;
      return;
    }
    const params = new URLSearchParams({
      model_id: 'scribe_v2_realtime',
      token,
      audio_format: `pcm_${ctx.sampleRate}`,
      language_code: 'en',
      commit_strategy: 'vad',
      vad_silence_threshold_secs: '0.3',
    });
    for (const k of KEYTERMS) params.append('keyterms', k);
    ws = new WebSocket(`${WS_URL}?${params}`);
    ws.onopen = () => {
      connecting = false;
      failures = 0;
      for (const chunk of early) ws?.send(chunk);
      sinceCommit += early.length * Math.round(sampleRate / 10);
      early = [];
      // Let go before it connected: finish that phrase now.
      if (!gate) finishPhrase();
      cb.onListening();
    };
    ws.onmessage = (e) => {
      let msg: { message_type?: string; text?: string; error?: string };
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      const id = `el:${segment}`;
      if (msg.message_type === 'committed_transcript') sinceCommit = 0;
      if (msg.message_type === 'partial_transcript') {
        if (msg.text?.trim()) cb.onPhrase(msg.text, id, false);
      } else if (msg.message_type === 'committed_transcript') {
        if (msg.text?.trim()) cb.onPhrase(msg.text, id, true);
        segment += 1;
      } else if (
        msg.error &&
        msg.message_type !== 'insufficient_audio_activity' &&
        !/uncommitted audio/i.test(msg.error) // a too-short phrase: harmless, it reconnects
      ) {
        cb.onProblem(`ElevenLabs: ${msg.error}`);
      }
    };
    ws.onclose = () => {
      ws = null;
      connecting = false;
      if (stopped) return;
      // Push-to-talk between presses: let it close; the next press connects again.
      if (!gate) return;
      failures += 1;
      // Reconnect with a fresh token (tokens are single-use); back off if it keeps failing.
      retry = setTimeout(() => void connect(), Math.min(5000, 300 * failures));
    };
  };

  void (async () => {
    // Token first: with no key (or no server) we fall back before touching the microphone.
    const token = await getToken();
    if (!token || stopped) return;
    try {
      await openAudio();
    } catch (err) {
      cb.onProblem(
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'Voice: microphone blocked; allow it in the address bar'
          : "Voice: couldn't open the microphone",
      );
      return;
    }
    // Listening now (mic switched on): connect straight away. Otherwise keep the token for the
    // first press; the microphone is already capturing, so that press is heard from its start.
    if (gate) await connect(token);
    else spare = token;
  })();

  return {
    stop: () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      ws?.close();
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close();
    },
    setGate: (open) => {
      // Released: finish the phrase now instead of waiting for a pause to be detected.
      if (gate && !open) finishPhrase();
      gate = open;
      // Pressed with no connection open: connect (audio is held until it opens).
      if (open && !ws && !connecting && ctx) {
        const token = spare;
        spare = null;
        void connect(token);
      }
    },
  };
}
