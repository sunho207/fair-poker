import { createHash } from 'node:crypto';
import { type Server, createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDeploy } from '../src/deploy';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** A release: its files and manifest. */
function release(files: Record<string, string>) {
  const manifest = {
    format: 'fairpoker-release',
    v: 1,
    commit: 'abc123',
    relay: 'wss://relay.example',
    files: Object.keys(files)
      .sort()
      .map((path) => ({ path, bytes: Buffer.byteLength(files[path]!), sha256: sha(files[path]!) })),
  };
  return { files, manifest: `${JSON.stringify(manifest, null, 2)}\n` };
}

const RELEASE = release({
  'index.html': '<html><head><script type="module" src="./assets/app.js"></script><link rel="stylesheet" href="./assets/app.css"><link rel="icon" href="data:image/svg+xml,x"></head></html>',
  'assets/app.js': 'console.log("fair")',
  'assets/app.css': 'body{}',
});

let server: Server | null = null;
afterEach(() => server?.close());

/** Serve these files under /fair-poker/ (like GitHub Pages), with the page at the folder itself. */
async function serve(files: Record<string, string>): Promise<string> {
  server = createServer((req, res) => {
    let path = decodeURIComponent((req.url ?? '/').replace(/^\/fair-poker\//, ''));
    if (path === '') path = 'index.html';
    if (!(path in files)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200).end(files[path]);
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const port = (server!.address() as { port: number }).port;
  return `http://127.0.0.1:${port}/fair-poker/`;
}

const trusted = Buffer.from(RELEASE.manifest);

describe('check-deploy', () => {
  it('passes a site serving exactly the release', async () => {
    const site = await serve({ ...RELEASE.files, 'manifest.json': RELEASE.manifest });
    const r = await checkDeploy(site, trusted);
    expect(r).toMatchObject({ ok: true, trusted: true, checked: 3, commit: 'abc123', releaseHash: sha(RELEASE.manifest) });
  });

  it('catches a changed file', async () => {
    const site = await serve({ ...RELEASE.files, 'assets/app.js': 'steal(cards)', 'manifest.json': RELEASE.manifest });
    const r = await checkDeploy(site, trusted);
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/assets\/app\.js: different content/);
  });

  it('catches an injected script, and a page loading from another site', async () => {
    const page = RELEASE.files['index.html']!.replace('</head>', '<script>steal()</script><script src="https://evil.example/x.js"></script></head>');
    const site = await serve({ ...RELEASE.files, 'index.html': page, 'manifest.json': RELEASE.manifest });
    const r = await checkDeploy(site, trusted);
    expect(r.ok).toBe(false);
    const all = r.problems.join('\n');
    expect(all).toMatch(/not the release's index\.html/);
    expect(all).toMatch(/inline script/);
    expect(all).toMatch(/another site: https:\/\/evil\.example/);
  });

  it("catches a site whose own manifest matches its altered files (only a trusted manifest can)", async () => {
    const altered = release({ ...RELEASE.files, 'assets/app.js': 'steal(cards)' });
    const site = await serve({ ...altered.files, 'manifest.json': altered.manifest });
    // Against its own manifest the site is consistent…
    const own = await checkDeploy(site);
    expect(own).toMatchObject({ ok: true, trusted: false });
    expect(own.releaseHash).not.toBe(sha(RELEASE.manifest));
    // …but not against the release.
    const r = await checkDeploy(site, trusted);
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/manifest\.json is not the release's/);
  });
});
