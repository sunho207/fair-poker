import { createHash } from 'node:crypto';

/**
 * `verify-cli check-deploy` (spec "How a player verifies"): does a site serve exactly a release's
 * files? Every file the release manifest lists is downloaded from the site and hashed, and the page
 * itself may load nothing the manifest doesn't list (an injected script would show up here).
 *
 * The manifest to trust is the release's (from GitHub) or one from your own build. Without one, the
 * site's own manifest.json is used, which only shows that the site is consistent with itself: compare
 * its release hash with the one on the release page.
 */

export interface ReleaseManifest {
  format: 'fairpoker-release';
  v: 1;
  commit: string;
  relay: string;
  releaseUrl?: string;
  files: { path: string; bytes: number; sha256: string }[];
}

export interface DeployReport {
  ok: boolean;
  /** SHA-256 of the manifest checked against (the release hash). */
  releaseHash: string;
  /** Whether that manifest came from outside the site (a release, or your own build). */
  trusted: boolean;
  commit: string;
  checked: number;
  problems: string[];
}

const sha256 = (buf: Uint8Array) => createHash('sha256').update(buf).digest('hex');

async function get(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { cache: 'no-store', redirect: 'follow' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/** Load a manifest from a file path or a URL. */
export async function loadManifest(where: string, read: (path: string) => Uint8Array): Promise<Uint8Array> {
  return /^https?:\/\//.test(where) ? get(where) : read(where);
}

export async function checkDeploy(site: string, trustedBytes?: Uint8Array): Promise<DeployReport> {
  const base = site.endsWith('/') ? site : `${site}/`;
  const problems: string[] = [];
  let siteManifest: Uint8Array | null = null;
  try {
    siteManifest = await get(new URL('manifest.json', base).href);
  } catch (e) {
    problems.push(`the site serves no manifest.json (${(e as Error).message})`);
  }
  const bytes = trustedBytes ?? siteManifest;
  const report: DeployReport = { ok: false, releaseHash: '', trusted: !!trustedBytes, commit: '', checked: 0, problems };
  if (!bytes) return report;
  let m: ReleaseManifest;
  try {
    m = JSON.parse(new TextDecoder().decode(bytes)) as ReleaseManifest;
    if (m.format !== 'fairpoker-release' || !Array.isArray(m.files)) throw new Error('not a release manifest');
  } catch (e) {
    problems.push(`bad manifest: ${(e as Error).message}`);
    return report;
  }
  report.releaseHash = sha256(bytes);
  report.commit = m.commit;
  if (trustedBytes && siteManifest && sha256(siteManifest) !== report.releaseHash) {
    problems.push(`the site's manifest.json is not the release's (${sha256(siteManifest).slice(0, 12)} ≠ ${report.releaseHash.slice(0, 12)})`);
  }

  // Every listed file, byte for byte.
  for (const f of m.files) {
    try {
      const got = await get(new URL(f.path, base).href);
      if (sha256(got) !== f.sha256) problems.push(`${f.path}: different content (${got.length} bytes, expected ${f.bytes})`);
      report.checked++;
    } catch (e) {
      problems.push((e as Error).message);
    }
  }

  // The page as served at the site's address (not just /index.html), and what it loads.
  try {
    const page = await get(base);
    const index = m.files.find((f) => f.path === 'index.html');
    if (!index || sha256(page) !== index.sha256) problems.push(`the page at ${base} is not the release's index.html`);
    const listed = new Set(m.files.map((f) => f.path));
    const html = new TextDecoder().decode(page);
    for (const [, ref] of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/g)) {
      if (/^(data:|#)/.test(ref!)) continue;
      const u = new URL(ref!, base);
      if (u.origin !== new URL(base).origin) {
        problems.push(`the page loads something from another site: ${ref}`);
        continue;
      }
      const path = decodeURIComponent(u.pathname.slice(new URL(base).pathname.length));
      if (!listed.has(path)) problems.push(`the page loads a file the release doesn't list: ${ref}`);
    }
    if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) problems.push('the page has an inline script');
  } catch (e) {
    problems.push((e as Error).message);
  }
  report.ok = problems.length === 0;
  return report;
}
