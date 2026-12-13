#!/usr/bin/env node
/**
 * Build the release bundle and its manifest (spec "Reproducible build", "Release and deploy").
 *
 *   node scripts/release.mjs --relay wss://relay.example.workers.dev [--release-url URL] [--wasm] [--out DIR]
 *
 * - `--wasm` rebuilds the shuffle module from Rust first and fails if it differs from the committed
 *   `packages/shuffle-wasm/pkg` (the committed WebAssembly must be what the source builds).
 * - The client is built with Vite into packages/client/dist (or `--out`), with the commit, relay and
 *   release link baked in, and the strict Content Security Policy in index.html.
 * - `manifest.json` lists every file with its SHA-256; the release hash is the SHA-256 of that file.
 *   The same commit and options always give the same bytes, so anyone can rebuild and compare.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const relay = opt('relay');
if (!relay || !/^wss?:\/\/[^/]+/.test(relay)) {
  console.error('Usage: node scripts/release.mjs --relay wss://<relay host> [--release-url URL] [--wasm] [--out DIR]');
  process.exit(2);
}
const releaseUrl = opt('release-url', '');
const out = resolve(opt('out', join(root, 'packages/client/dist')));

const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
// Tracked files changed since the commit: the build isn't of that commit, so the badge says so.
const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
const commitTime = git('log', '-1', '--format=%ct');
const version = dirty ? `${commit}-dirty` : commit;
if (dirty) console.warn('! Uncommitted changes: this build is marked -dirty and is not a release.');

const run = (cmd, a, env = {}, cwd = root) =>
  execFileSync(cmd, a, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });

if (flag('wasm')) {
  console.log('Rebuilding the shuffle module from Rust…');
  run('npm', ['run', 'build', '-w', '@fairpoker/shuffle-wasm']);
  try {
    execFileSync('git', ['diff', '--quiet', '--', 'packages/shuffle-wasm/pkg'], { cwd: root });
  } catch {
    console.error('✗ The WebAssembly built from source differs from the committed packages/shuffle-wasm/pkg.');
    process.exit(1);
  }
  console.log('✓ The committed WebAssembly is what the source builds.');
}

rmSync(out, { recursive: true, force: true });
run('npx', ['vite', 'build', '--outDir', out, '--emptyOutDir'], {
  VITE_COMMIT: version,
  VITE_RELAY_URL: relay,
  VITE_RELEASE_URL: releaseUrl,
  // Nothing in the build should depend on the clock; if a tool reads it, it gets the commit time.
  SOURCE_DATE_EPOCH: commitTime,
  TZ: 'UTC',
}, join(root, 'packages/client'));

/** Every file under `dir`, as paths relative to it, in a fixed order. */
function files(dir) {
  const outList = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else outList.push(relative(dir, p).split('\\').join('/'));
    }
  };
  walk(dir);
  return outList.filter((f) => f !== 'manifest.json');
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const manifest = {
  format: 'fairpoker-release',
  v: 1,
  commit: version,
  relay,
  releaseUrl,
  files: files(out).map((path) => {
    const bytes = readFileSync(join(out, path));
    return { path, bytes: bytes.length, sha256: sha256(bytes) };
  }),
};
const text = `${JSON.stringify(manifest, null, 2)}\n`;
writeFileSync(join(out, 'manifest.json'), text);
const releaseHash = sha256(Buffer.from(text));
console.log(`\n✓ ${manifest.files.length} files in ${relative(root, out) || out}`);
console.log(`  commit  ${version}`);
console.log(`  relay   ${relay}`);
console.log(`  release ${releaseHash}  (SHA-256 of manifest.json)`);
