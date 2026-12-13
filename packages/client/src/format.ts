import { createContext, useContext } from 'react';
import type { Amounts } from './settings';

/*
 * Every amount in the game is a whole number of cents (the engine only ever sees
 * integers); it is shown as dollars here.
 */
const whole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const cents = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });

/** 2500 → "$25", 1250 → "$12.50", 25 → "25¢". */
export function money(c: number): string {
  if (c > 0 && c < 100) return `${c}¢`;
  return c % 100 === 0 ? whole.format(c / 100) : cents.format(c / 100);
}

/** For a text box: 2500 → "25", 1250 → "12.50". */
export function moneyInput(c: number): string {
  return c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2);
}

/** "12.5", "$12.50", "12" → cents (1250, 1250, 1200); NaN if it isn't a number. */
export function parseMoney(text: string): number {
  const v = Number.parseFloat(text.replace(/[^\d.]/g, ''));
  return Number.isFinite(v) ? Math.round(v * 100) : Number.NaN;
}

/** Kept for older call sites: amounts are money now. */
export const chips = money;

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  const first = parts[0]?.[0] ?? '?';
  const second = parts.length > 1 ? parts[parts.length - 1]![0]! : (parts[0]?.[1] ?? '');
  return (first + second).toUpperCase();
}

export type Fmt = (amount: number) => string;

const count = new Intl.NumberFormat('en-US');

/** Chips: one per cent, so $2.50 is 250. */
export function chipCount(c: number): string {
  return count.format(c);
}

export function makeFmt(amounts: Amounts): Fmt {
  return amounts === 'chips' ? chipCount : money;
}

/** Formats amounts the way the player chose (dollars and cents, or chips). */
export const FmtContext = createContext<Fmt>(money);

export function useFmt(): Fmt {
  return useContext(FmtContext);
}
