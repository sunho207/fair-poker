import { readFileSync } from 'node:fs';
import { type Halt, type SessionFile, checkHaltProof, handLabel, verifySession } from '@fairpoker/core';
import { type ShuffleVectors, checkVectors, readyNode, shuffleApi } from '@fairpoker/shuffle-wasm/node';
import { checkDeploy, loadManifest } from './deploy';

/**
 * verify-cli <file.json>
 *
 * - A session (exported from the table menu): re-checks every relay signature and chain link, every
 *   player signature, every hand key, shuffle and reveal-token proof (mental poker tables), replays
 *   every record through the game rules (so every card opened and every pot is recomputed), and
 *   counts each hand's receipts. Exit code 0 if it all holds.
 * - A halt proof (downloaded when a table stops): checks that the evidence is signed by the relay and
 *   shows the rule it broke.
 * - Shuffle test vectors (`verify-cli vectors`, default /test-vectors/shuffle-v1.json): this build of
 *   the shuffle module must reproduce every key, pass and token byte for byte and reject every bad case.
 * - A deployment (`verify-cli check-deploy <site> [--manifest <file or URL>]`): the site must serve
 *   exactly the files of the release manifest (the release's, or one from your own build), and its
 *   page may load nothing else.
 */

if (process.argv[2] === 'check-deploy') {
  const site = process.argv[3];
  const i = process.argv.indexOf('--manifest');
  const where = i > 0 ? process.argv[i + 1] : undefined;
  if (!site) {
    console.error('Usage: verify-cli check-deploy <site URL> [--manifest <manifest.json file or URL>]');
    process.exit(2);
  }
  const trusted = where ? await loadManifest(where, (p) => readFileSync(p)) : undefined;
  const r = await checkDeploy(site, trusted);
  if (r.ok) {
    console.log(`✓ ${site} serves release ${r.releaseHash} (commit ${r.commit}): ${r.checked} files match.`);
    if (!r.trusted) console.log("  Checked against the site's own manifest.json: compare that release hash with the release page's.");
  } else {
    console.log(`✗ ${site} does not serve ${r.releaseHash ? `release ${r.releaseHash}` : 'a release'}:`);
    for (const p of r.problems) console.log(`  - ${p}`);
  }
  process.exit(r.ok ? 0 : 1);
}

let path = process.argv[2];
if (path === 'vectors') path = process.argv[3] ?? new URL('../../../test-vectors/shuffle-v1.json', import.meta.url).pathname;
if (!path) {
  console.error('Usage: verify-cli <session.json | halt-proof.json> | verify-cli vectors [shuffle-v1.json] | verify-cli check-deploy <site> [--manifest <file or URL>]');
  process.exit(2);
}

let data: unknown;
try {
  data = JSON.parse(readFileSync(path, 'utf8'));
} catch (e) {
  console.error(`Can't read ${path}: ${(e as Error).message}`);
  process.exit(2);
}

const kind = (data as { format?: string })?.format;
if (kind === 'fairpoker-shuffle-vectors') {
  readyNode();
  const v = data as ShuffleVectors;
  const r = await checkVectors(shuffleApi, v);
  if (r.ok)
    console.log(`✓ Shuffle vectors reproduce and verify: ${v.keys.length} keys, ${v.passes.length} passes, ${v.tokens.length} tokens, ${v.rejects.length} bad cases rejected (${r.passed} checks).`);
  else for (const f of r.failures) console.log(`✗ ${f}`);
  process.exit(r.ok ? 0 : 1);
}
if (kind === 'fairpoker-halt') {
  const r = await checkHaltProof(data as Halt);
  console.log(`${r.proven ? '✓ Proven' : '✗ Not proven'}: ${(data as Halt).reason}`);
  console.log(`  ${r.why}`);
  process.exit(r.proven ? 0 : 1);
}

// Mental poker sessions: every ownership, shuffle and reveal-token proof is checked with ziffle here.
readyNode();
const report = await verifySession(data as SessionFile, shuffleApi);
// Amounts are whole cents, shown as dollars.
const usd = (c: number) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;
const signedUsd = (c: number) => (c > 0 ? `+${usd(c)}` : usd(c));
function printMoney(title: string) {
  console.log('');
  console.log(title);
  if (report.openHand !== null)
    console.log(`  (Hand ${handLabel(report.openHand, report.realFrom)} was still in progress: its bets are counted as returned, as if the hand were void.)`);
  const width = Math.max(6, ...report.results.map((r) => r.name.length));
  console.log(`  ${'Player'.padEnd(width)}  ${'Bought in'.padStart(10)}  ${'Ended with'.padStart(10)}  ${'Net'.padStart(10)}`);
  for (const r of report.results) {
    console.log(`  ${r.name.padEnd(width)}  ${usd(r.bought).padStart(10)}  ${usd(r.ended).padStart(10)}  ${signedUsd(r.net).padStart(10)}`);
  }
  console.log('');
  if (report.settlement.length === 0) console.log('To settle up: everyone is square.');
  else {
    console.log('To settle up:');
    for (const t of report.settlement) console.log(`  ${t.from} pays ${t.to} ${usd(t.amount)}`);
  }
}

if (!report.ok) {
  console.log(`✗ FAILED: ${report.error}`);
  if (report.halted && report.results.length) {
    console.log('  The relay broke the rules here, so the table stopped and the hand in progress is void.');
    printMoney('Results up to the halt (what was played before it stands):');
  }
  process.exit(1);
}
console.log(`✓ Session ${report.table} verifies: ${report.records} records, every signature and proof valid, every pot recomputed.`);
if (report.resume) console.log(`  Resumed from another session (its last hand signed by ${report.resume.valid} of ${report.resume.total}).`);
for (const h of report.hands) {
  const flag = h.outcome === 'NORMAL' ? '' : ` ${h.outcome}`;
  console.log(`  Hand ${handLabel(h.hand, report.realFrom)}${flag}: signed by ${h.signed} of ${h.players}`);
}
if (report.ignored) console.log(`  ${report.ignored} records ignored by the rules (stale or out of turn; kept in the log).`);
for (const f of report.faults) console.log(`  Fault: ${f}`);
printMoney('Results, recomputed from the records:');
