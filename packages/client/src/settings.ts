import { useSyncExternalStore } from 'react';

/** How amounts are shown: dollars and cents, or chips (1 cent = 1 chip). */
export type Amounts = 'money' | 'chips';
export type Speed = 'relaxed' | 'normal' | 'fast';
/** How the bet-size shortcuts above the slider work. */
export type Sizing = 'pot' | 'bb' | 'value' | 'chips';

export interface Settings {
  sound: boolean;
  amounts: Amounts;
  /** Show "Call 50 to win 135 · 27% equity" on the table when you face a bet. */
  showOdds: boolean;
  speed: Speed;
  sizing: Sizing;
  /** You picked the sizing yourself (older versions saved the old default, Pot, with any change). */
  sizingPicked?: boolean;
  /** Listen for spoken commands on your turn. */
  voice: boolean;
  /** Which microphone to listen on: 'default' is the system default. */
  micId: string;
  /** Seconds a spoken command waits before it goes through (0–3), so a mis-hearing can be cancelled. */
  voiceDelay: 0 | 1 | 2 | 3 | 'confirm';
  /** Where your controls go on a wide screen: under the table, or in a column on its right. */
  controlsSide: 'bottom' | 'right';
  /** On a phone: your cards show only while you hold them, or a tap turns them over. */
  showCards: 'hold' | 'tap';
  /** You've opened "How is this fair?" from the table's corner, so it's only in the menu now. */
  fairSeen: boolean;
}

const KEY = 'fairpoker.settings';
const DEFAULTS: Settings = { sound: true, amounts: 'money', showOdds: true, speed: 'normal', sizing: 'value', voice: false, micId: 'default', voiceDelay: 1, controlsSide: 'bottom', showCards: 'hold', fairSeen: false };

function load(): Settings {
  try {
    // Only known settings are kept (older versions also saved a four-colour deck choice).
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    return {
      sound: saved.sound ?? DEFAULTS.sound,
      amounts: saved.amounts ?? DEFAULTS.amounts,
      showOdds: saved.showOdds ?? DEFAULTS.showOdds,
      speed: saved.speed ?? DEFAULTS.speed,
      sizing: (saved.sizingPicked && saved.sizing) || DEFAULTS.sizing,
      sizingPicked: saved.sizingPicked,
      voice: saved.voice ?? DEFAULTS.voice,
      micId: saved.micId ?? DEFAULTS.micId,
      voiceDelay: saved.voiceDelay ?? DEFAULTS.voiceDelay,
      controlsSide: saved.controlsSide === 'right' ? 'right' : DEFAULTS.controlsSide,
      showCards: saved.showCards === 'tap' ? 'tap' : DEFAULTS.showCards,
      fairSeen: saved.fairSeen ?? DEFAULTS.fairSeen,
    };
  } catch {
    return DEFAULTS;
  }
}

let current = load();
const listeners = new Set<() => void>();

export function getSettings(): Settings {
  return current;
}

export function updateSettings(patch: Partial<Settings>): void {
  current = { ...current, ...patch, ...(patch.sizing ? { sizingPicked: true } : {}) };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Storage can be unavailable (private mode, sandboxed frames): settings then last this visit only.
  }
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useSettings(): Settings {
  return useSyncExternalStore(subscribe, getSettings);
}
