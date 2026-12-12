import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const tracked = new Set(execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean));
for (const req of ['train_pool/kickoff_tapes.json', 'train_pool/MANIFEST.json', 'eval_pool/MANIFEST.json', 'eval_pool/boss_v1.json', 'eval_pool/boss_v2_run4.json', 'eval_pool/boss_v3_run5.json']) {
  assert.ok(tracked.has(req), `${req} must be committed in git!`);
}
for (const src of ['sim/scripted_bots.mjs', 'rig/eval_worker.mjs', 'train/turbo_bridge.mjs']) {
  assert.ok(!fs.readFileSync(src, 'utf8').includes('data/kickoff_tapes.json'), `${src} must not reference gitignored data/kickoff_tapes.json`);
}
console.log('NO-GITIGNORED-ASSETS GATE OK! All opponent & eval artifacts are committed in git.');
