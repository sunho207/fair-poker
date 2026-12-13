import { getSettings } from './settings';

/**
 * Table sounds, synthesised with Web Audio so there are no asset files to
 * load (and nothing for the CSP to allow). Every sound is short and quiet.
 */

export type SoundName = 'deal' | 'chip' | 'check' | 'fold' | 'turn' | 'win' | 'tick' | 'shuffle' | 'riffle' | 'tap';

let ctx: AudioContext | null = null;
let noise: AudioBuffer | null = null;

function audio(): AudioContext | null {
  if (typeof AudioContext === 'undefined') return null;
  ctx ??= new AudioContext();
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

/** Call from a user gesture so later sounds are allowed to play. */
export function unlockAudio(): void {
  audio();
}

function noiseBuffer(ac: AudioContext): AudioBuffer {
  if (noise) return noise;
  const len = ac.sampleRate * 0.5;
  noise = ac.createBuffer(1, len, ac.sampleRate);
  const data = noise.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  return noise;
}

function burst(ac: AudioContext, at: number, opts: { dur: number; freq: number; q: number; gain: number; type?: BiquadFilterType }) {
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac);
  const filter = ac.createBiquadFilter();
  filter.type = opts.type ?? 'bandpass';
  filter.frequency.value = opts.freq;
  filter.Q.value = opts.q;
  const g = ac.createGain();
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(opts.gain, at + 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, at + opts.dur);
  src.connect(filter).connect(g).connect(ac.destination);
  src.start(at, Math.random() * 0.3);
  src.stop(at + opts.dur + 0.02);
}

function tone(ac: AudioContext, at: number, opts: { freq: number; dur: number; gain: number; type?: OscillatorType }) {
  const osc = ac.createOscillator();
  osc.type = opts.type ?? 'sine';
  osc.frequency.value = opts.freq;
  const g = ac.createGain();
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(opts.gain, at + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, at + opts.dur);
  osc.connect(g).connect(ac.destination);
  osc.start(at);
  osc.stop(at + opts.dur + 0.02);
}

export function play(name: SoundName, delayMs = 0): void {
  if (!getSettings().sound) return;
  const ac = audio();
  if (!ac || ac.state !== 'running') return;
  const t = ac.currentTime + delayMs / 1000;
  switch (name) {
    case 'deal':
      burst(ac, t, { dur: 0.09, freq: 3200, q: 0.8, gain: 0.18, type: 'highpass' });
      break;
    case 'shuffle':
      for (let i = 0; i < 7; i++) burst(ac, t + i * 0.035, { dur: 0.05, freq: 2600, q: 1, gain: 0.08 });
      break;
    case 'riffle':
      // Two cards flicking off a thumb, a little different each time.
      burst(ac, t, { dur: 0.028, freq: 2400 + Math.random() * 1400, q: 1.4, gain: 0.07 });
      burst(ac, t + 0.012, { dur: 0.024, freq: 3000 + Math.random() * 1400, q: 1.4, gain: 0.05 });
      break;
    case 'tap':
      // The deck squared up on the felt.
      burst(ac, t, { dur: 0.07, freq: 420, q: 0.9, gain: 0.22, type: 'lowpass' });
      burst(ac, t + 0.004, { dur: 0.03, freq: 2200, q: 1, gain: 0.04 });
      break;
    case 'chip':
      // Two clay chips clicking together.
      burst(ac, t, { dur: 0.05, freq: 5200, q: 6, gain: 0.32 });
      burst(ac, t + 0.045, { dur: 0.06, freq: 4300, q: 6, gain: 0.22 });
      break;
    case 'check':
      // Two knocks on the table.
      for (const d of [0, 0.11]) {
        tone(ac, t + d, { freq: 150, dur: 0.09, gain: 0.35 });
        burst(ac, t + d, { dur: 0.04, freq: 900, q: 2, gain: 0.15 });
      }
      break;
    case 'fold':
      burst(ac, t, { dur: 0.16, freq: 1400, q: 0.7, gain: 0.12, type: 'lowpass' });
      break;
    case 'turn':
      tone(ac, t, { freq: 784, dur: 0.22, gain: 0.12, type: 'triangle' });
      tone(ac, t + 0.12, { freq: 1047, dur: 0.3, gain: 0.1, type: 'triangle' });
      break;
    case 'tick':
      tone(ac, t, { freq: 1300, dur: 0.05, gain: 0.08, type: 'square' });
      break;
    case 'win':
      [523, 659, 784, 1047].forEach((f, i) => tone(ac, t + i * 0.08, { freq: f, dur: 0.35, gain: 0.09, type: 'triangle' }));
      for (let i = 0; i < 5; i++) burst(ac, t + 0.1 + i * 0.05, { dur: 0.05, freq: 4800, q: 6, gain: 0.12 });
      break;
  }
}
