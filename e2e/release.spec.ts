import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { type Page, expect, test } from '@playwright/test';

/**
 * M6: the release bundle (scripts/release.mjs), served as a static site the way GitHub Pages would,
 * with its Content Security Policy. An online mental-poker game runs with no policy violations; the badge reports the build; and verify-cli check-deploy confirms the site
 * serves exactly the release.
 */

test.use({ channel: 'chrome' });

const root = new URL('..', import.meta.url).pathname;
let dir = '';
let site = '';
let server: Server;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

test.beforeAll(async () => {
  test.setTimeout(180_000);
  dir = mkdtempSync(join(tmpdir(), 'fairpoker-release-'));
  execFileSync('node', ['scripts/release.mjs', '--relay', 'ws://127.0.0.1:8787', '--out', dir], { cwd: root, stdio: 'pipe' });
  server = createServer((req, res) => {
    let path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = join(dir, path);
    try {
      if (!file.startsWith(dir) || !statSync(file).isFile()) throw new Error('missing');
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  // localhost: a secure context (Web Crypto, the crypto worker) over plain http, as for a self-hosted bundle.
  site = `http://localhost:${(server.address() as { port: number }).port}/`;
});

test.afterAll(() => server?.close());

/** A page that records every Content Security Policy violation. */
async function open(browser: import('@playwright/test').Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.addInitScript(() => {
    (window as unknown as { __csp: string[] }).__csp = [];
    document.addEventListener('securitypolicyviolation', (e) =>
      (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective} ${e.blockedURI}`),
    );
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(site);
  await page.evaluate(
    ({ name }) => {
      localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, seats: 6, blinds: 1, buyIn: 2500, timer: 15 }));
      localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    },
    { name },
  );
  await page.reload();
  return { context, page, errors };
}

const violations = (page: Page) => page.evaluate(() => (window as unknown as { __csp: string[] }).__csp);

/** Press call/check whenever it's our turn, for a while. */
async function play(page: Page, ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await page.keyboard.press('c').catch(() => {});
    await page.waitForTimeout(250);
  }
}

test('the release badge reports its commit and release hash', async ({ browser }) => {
  const { page, context } = await open(browser, 'Ava');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const manifest = readFileSync(join(dir, 'manifest.json'));
  const hash = createHash('sha256').update(manifest).digest('hex');
  const badge = page.locator('.build-badge').first();
  await expect(badge).toHaveAttribute('data-release', hash);
  expect((await badge.getAttribute('data-commit'))!.startsWith(commit)).toBe(true);
  await expect(badge).toContainText(commit.slice(0, 7));
  expect(await violations(page)).toEqual([]);
  await context.close();
});

test('an online mental-poker game runs under the policy with no violations', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  // Online: the relay, the crypto worker and the shuffle module all load under the policy.
  const host = await open(browser, 'Ava');
  const guest = await open(browser, 'Ben');
  await host.page.getByRole('button', { name: 'Create table' }).click();
  await expect(host.page.getByRole('button', { name: 'Start game' })).toBeVisible({ timeout: 20_000 });
  await guest.page.goto(host.page.url());
  await guest.page.locator('.seat-open').first().click();
  await expect(host.page.getByRole('button', { name: 'Start game' })).toBeEnabled({ timeout: 20_000 });
  await host.page.getByRole('button', { name: 'Start game' }).click();
  // Hole cards open only after the keys, every shuffle pass and the shares: mental poker ran.
  for (const p of [host.page, guest.page]) await expect(p.locator('.seat-hero .card-face').first()).toBeVisible({ timeout: 60_000 });
  await Promise.all([play(host.page, 15_000), play(guest.page, 15_000)]);
  for (const p of [host, guest]) {
    expect(await violations(p.page)).toEqual([]);
    expect(p.errors).toEqual([]);
  }
  await host.context.close();
  await guest.context.close();
});

// Not execFileSync: the site is served from this process, so blocking it would leave every request unanswered.
test('verify-cli check-deploy confirms the site serves exactly the release', async () => {
  const { stdout: out } = await promisify(execFile)('npm', ['run', '-s', '-w', '@fairpoker/verify-cli', 'verify', '--', 'check-deploy', site, '--manifest', join(dir, 'manifest.json')], {
    cwd: root,
    encoding: 'utf8',
  });
  expect(out).toMatch(/✓ .* serves release [0-9a-f]{64}/);
});
