/**
 * Writes /test-vectors/shuffle-v1.json from fixed seeds. Only rerun on purpose (a change to the
 * format or to ziffle): every build must keep reproducing the committed file exactly.
 */
import { writeFileSync } from 'node:fs';
import { buildVectors, checkVectors, readyNode, shuffleApi } from '../node.js';

readyNode();
const v = await buildVectors(shuffleApi);
const report = await checkVectors(shuffleApi, v);
if (!report.ok) {
  console.error('The new vectors do not check out:', report.failures);
  process.exit(1);
}
const out = new URL('../../../test-vectors/shuffle-v1.json', import.meta.url);
writeFileSync(out, JSON.stringify(v, null, 1) + '\n');
console.log(`Wrote ${out.pathname}: ${v.keys.length} keys, ${v.passes.length} passes, ${v.tokens.length} tokens, ${v.rejects.length} reject cases (${report.passed} checks).`);
