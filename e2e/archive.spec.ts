import { type Browser, type Page, expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The relay archives each table (local R2 under wrangler dev): part files while it plays, then the
 * whole session as one file once it's quiet (ARCHIVE_QUIET_MS, short for tests), which verify-cli
 * accepts. Needs the relay started with --var ARCHIVE_QUIET_MS:20000.
 */

test.use({ channel: 'chrome' });
const R2 = 'http://127.0.0.1:8787/cdn-cgi/local/explorer/api/r2/buckets/fairpoker-archive/objects';

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, tableName: 'Archive test', seats: 6, blinds: 1, buyIn: 2500, timer: 15 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '1500');
  }, name);
  return { context, page };
}
const handNo = (p: Page) => p.evaluate(() => (window as unknown as { __fairpoker: { ps: { table: { handNumber: number } } } }).__fairpoker.ps.table.handNumber);
const keys = async (): Promise<{ key: string; size: number }[]> => ((await (await fetch(R2)).json()) as { result: { key: string; size: number }[] }).result;

test('a table is archived in parts while it plays, then as one file that verifies', async ({ browser }) => {
  test.setTimeout(300_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  // Names earlier runs already took, as one file or still in parts.
  const done = new Set((await keys()).map((k) => /^(.*\/archive-test(?:-\d+)?)(?:\.json|\/\d{9}\.json)$/.exec(k.key)?.[1]).filter(Boolean));
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const table = a.page.url().split('/t/')[1]!;
  await b.page.goto(a.page.url());
  await b.page.locator('.seat-open').first().click();
  await a.page.waitForTimeout(1000);
  await a.page.getByRole('button', { name: 'Start game' }).click();
  const t0 = Date.now();
  // Play past the first minute so part files are written while the table plays.
  while (Date.now() - t0 < 75_000 || (await handNo(a.page)) < 3) {
    for (const p of [a.page, b.page]) await p.keyboard.press('c').catch(() => {});
    await a.page.waitForTimeout(300);
  }
  // This table's archive name: "archive-test", or "archive-test-2" and so on if earlier runs today took it.
  let base = '';
  await expect
    .poll(
      async () => {
        base = (await keys()).map((k) => /^(.*\/archive-test(?:-\d+)?)\/\d{9}\.json$/.exec(k.key)?.[1]).find((b) => b && !done.has(b)) ?? '';
        return base;
      },
      { timeout: 30_000 },
    )
    .not.toBe('');
  // Stop playing: once quiet, the whole file appears and the parts go.
  await a.context.close();
  await b.context.close();
  let whole = '';
  await expect
    .poll(
      async () => {
        const ks = await keys();
        whole = ks.some((k) => k.key === `${base}.json`) ? `${base}.json` : '';
        return !!whole && !ks.some((k) => k.key.startsWith(`${base}/`));
      },
      { timeout: 150_000, intervals: [5000] },
    )
    .toBe(true);
  const file = await (await fetch(`${R2}/${encodeURIComponent(whole)}`)).text();
  const session = JSON.parse(file) as { table: string; records: { seq: number }[] };
  expect(session.table).toBe(table);
  expect(session.records.map((r) => r.seq)).toEqual(session.records.map((_, i) => i));
  const dir = mkdtempSync(join(tmpdir(), 'archive-'));
  writeFileSync(join(dir, 'session.json'), file);
  const out = execFileSync('npm', ['run', '-s', 'verify', '-w', '@fairpoker/verify-cli', '--', join(dir, 'session.json')], { encoding: 'utf8' });
  expect(out).toContain('verifies');
});
