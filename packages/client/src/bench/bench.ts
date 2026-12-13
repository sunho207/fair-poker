import type { BenchResult } from './benchRun';

/**
 * bench.html: runs the M0 shuffle spike in a Web Worker and shows the timings, so it can be
 * opened on any device (e.g. a phone on the same network). Results are also left on
 * `window.__bench` for automated runs.
 */

const root = document.getElementById('bench')!;
root.innerHTML = `
  <style>
    body { font: 15px/1.5 system-ui, sans-serif; margin: 0; background: #0c1a14; color: #e9efe9; }
    main { max-width: 640px; margin: 0 auto; padding: 24px 18px 48px; }
    h1 { font-size: 1.3rem; margin: 0 0 4px; }
    p { color: #a8b8ad; margin: 0 0 16px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
    button { font: inherit; padding: 8px 14px; border-radius: 10px; border: 1px solid #2c4a3a; background: #173326; color: #fff; }
    button.on { border-color: #d8b25a; }
    table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; }
    td, th { text-align: left; padding: 6px 4px; border-bottom: 1px solid #1f3a2c; font-variant-numeric: tabular-nums; }
    td.n { text-align: right; }
    .ok { color: #7fd69a; } .bad { color: #ff8a7a; } .big { font-size: 1.6rem; font-weight: 700; }
    #status { min-height: 1.5em; color: #d8b25a; }
    small { color: #7f9286; }
  </style>
  <main>
    <h1>Shuffle benchmark</h1>
    <p>The full mental poker flow (keys, one proven shuffle per player, every card opened with proven reveal tokens) in a Web Worker on this device.</p>
    <div class="row" id="sizes"></div>
    <div id="status"></div>
    <div id="out"></div>
  </main>`;

const status = root.querySelector<HTMLDivElement>('#status')!;
const out = root.querySelector<HTMLDivElement>('#out')!;
const sizes = root.querySelector<HTMLDivElement>('#sizes')!;
const BUDGET_MS = 3000;

const LABELS: Record<keyof BenchResult['ms'], string> = {
  keygen: 'Hand key',
  verifyKey: 'Verify a key',
  prove: 'Shuffle + prove (one pass)',
  verifyShuffle: 'Verify a pass',
  revealToken: 'Reveal token + proof',
  verifyToken: 'Verify a reveal token',
  open: 'Open a card',
};

function run(players: number): Promise<BenchResult> {
  [...sizes.children].forEach((b) => b.classList.toggle('on', (b as HTMLButtonElement).dataset.n === String(players)));
  out.innerHTML = '';
  status.textContent = 'Loading…';
  // ?thread=main runs on the page's own thread instead (only so DevTools CPU throttling applies).
  if (new URLSearchParams(location.search).get('thread') === 'main') {
    return import('./benchRun').then(({ run }) =>
      run(players, (m) => {
        const msg = m as { type: string; text?: string };
        if (msg.type === 'progress') status.textContent = msg.text ?? '';
      }).then((r) => {
        show(r);
        return r;
      }),
    );
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./shuffleWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') status.textContent = m.text;
      if (m.type === 'error') {
        status.innerHTML = `<span class="bad">Failed: ${m.text}</span>`;
        worker.terminate();
        reject(new Error(m.text));
      }
      if (m.type === 'done') {
        worker.terminate();
        show(m.result);
        resolve(m.result);
      }
    };
    worker.onerror = (e) => {
      status.innerHTML = `<span class="bad">Worker error: ${e.message}</span>`;
      reject(new Error(e.message));
    };
    worker.postMessage({ players });
  });
}

function show(r: BenchResult) {
  status.textContent = '';
  const within = r.setupMs <= BUDGET_MS;
  out.innerHTML = `
    <div>Hand setup at ${r.players} players <small>(keys, ${r.players} passes in turn, hole cards; network not included)</small></div>
    <div class="big ${within ? 'ok' : 'bad'}">${(r.setupMs / 1000).toFixed(2)} s ${within ? '✓' : '✗'} <small>budget 3 s</small></div>
    <table>
      <tr><th>Operation</th><th class="n">Median</th></tr>
      ${Object.entries(r.ms)
        .map(([k, v]) => `<tr><td>${LABELS[k as keyof BenchResult['ms']]}</td><td class="n">${v.toFixed(1)} ms</td></tr>`)
        .join('')}
    </table>
    <div>All 52 cards opened, each exactly once: <b class="${r.permutation ? 'ok' : 'bad'}">${r.permutation ? 'yes' : 'NO'}</b></div>
    <div><small>Module load ${r.loadMs.toFixed(0)} ms · whole run ${(r.totalMs / 1000).toFixed(1)} s (every player simulated here)</small></div>
    <div><small>${r.userAgent}</small></div>`;
  (window as unknown as { __bench?: BenchResult }).__bench = r;
}

for (const n of [2, 6, 9]) {
  const b = document.createElement('button');
  b.textContent = `${n} players`;
  b.dataset.n = String(n);
  b.onclick = () => void run(n).catch(() => {});
  sizes.append(b);
}

const players = Number(new URLSearchParams(location.search).get('players')) || 6;
void run(players).catch(() => {});
