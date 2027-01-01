import { COMPUTER_NAMES, type ComputerStyle } from './computerBrain';
import type { FromComputer, ToComputer } from './computer.worker';

/**
 * The computer players this browser runs at a table: one Web Worker each (computer.worker.ts). The
 * list is kept per table, so after a reload they start again and take up their seats (their seat keys
 * are in IndexedDB). They live as long as this page: close it and they time out like anyone whose
 * device went away.
 */
export interface ComputerEntry {
  id: string;
  name: string;
  style: ComputerStyle;
}

const key = (tableId: string) => `fairpoker.computers.${tableId}`;

function load(tableId: string): ComputerEntry[] {
  try {
    return JSON.parse(localStorage.getItem(key(tableId)) ?? '[]') as ComputerEntry[];
  } catch {
    return [];
  }
}

function save(tableId: string, list: ComputerEntry[]): void {
  try {
    if (list.length) localStorage.setItem(key(tableId), JSON.stringify(list));
    else localStorage.removeItem(key(tableId));
  } catch {
    // Storage unavailable: they last this page only.
  }
}

const running = new Map<string, Worker>();
/** Ones told to leave: they keep running (even after this page leaves the table) until they have. */
const leaving = new Set<string>();

function spawn(tableId: string, c: ComputerEntry, seat: number): void {
  const id = `${tableId}/${c.id}`;
  if (running.has(id)) return;
  const w = new Worker(new URL('./computer.worker.ts', import.meta.url), { type: 'module', name: `computer ${c.name}` });
  running.set(id, w);
  w.onmessage = (e: MessageEvent<FromComputer>) => {
    if (e.data.type === 'left') {
      running.delete(id);
      leaving.delete(id);
      w.terminate();
      save(tableId, load(tableId).filter((x) => x.id !== c.id));
    } else if (e.data.type === 'error') console.warn(`[computer ${c.name}]`, e.data.message);
  };
  w.postMessage({ type: 'start', tableId, id: c.id, name: c.name, seat, style: c.style } satisfies ToComputer);
}

/** This browser's computer players at a table (`leaving`: told to go, not gone yet). */
export function computersAt(tableId: string): (ComputerEntry & { leaving: boolean })[] {
  return load(tableId).map((c) => ({ ...c, leaving: leaving.has(`${tableId}/${c.id}`) }));
}

/** Start this browser's computer players at a table (after a reload: they take up their seats again). */
export function startComputers(tableId: string): void {
  for (const c of load(tableId)) spawn(tableId, c, 0);
}

/** Stop them (the page is leaving the table); they stay on the list. */
export function stopComputers(tableId: string): void {
  for (const [id, w] of running) {
    if (!id.startsWith(`${tableId}/`) || leaving.has(id)) continue;
    w.terminate();
    running.delete(id);
  }
}

/** A new computer player at `seat`, named after a computing pioneer nobody at the table is called. */
export function addComputer(tableId: string, seat: number, takenNames: string[], style?: ComputerStyle): ComputerEntry {
  const list = load(tableId);
  const taken = new Set([...takenNames, ...list.map((c) => c.name)].map((n) => n.toLowerCase()));
  const name = COMPUTER_NAMES.find((n) => !taken.has(n.toLowerCase())) ?? `Computer ${list.length + 1}`;
  const styles: ComputerStyle[] = ['balanced', 'tight', 'loose'];
  const c: ComputerEntry = { id: crypto.randomUUID(), name, style: style ?? styles[list.length % styles.length]! };
  save(tableId, [...list, c]);
  spawn(tableId, c, seat);
  return c;
}

/** The computer player leaves (after the hand, if it's in one); it's off the list once it has. */
export function removeComputer(tableId: string, id: string): void {
  const w = running.get(`${tableId}/${id}`);
  if (w) {
    leaving.add(`${tableId}/${id}`);
    w.postMessage({ type: 'leave' } satisfies ToComputer);
  }
  else save(tableId, load(tableId).filter((x) => x.id !== id));
}
