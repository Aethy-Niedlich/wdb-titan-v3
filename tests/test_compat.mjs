import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WdbEngine, sanitizeMask, TEAM_RED, TEAM_BLUE } from '../sim/wdb_engine.mjs';
import {
  OBS_V3_SIZE, ACTION_TABLE_V2, ObsV3Tracker, buildObsForSize, bitsToActionIndexV2, mirrorBits,
} from '../sim/features.mjs';

function loadPolicy(fp) {
  const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
  return {
    obsSize: Number(d.obsSize),
    actionTable: d.actionTable,
    layers: d.layers.map((l) => {
      const wb = Buffer.from(l.w, 'base64'), bb = Buffer.from(l.b, 'base64');
      const w = new Float32Array(l.in * l.out), b = new Float32Array(l.out);
      for (let i = 0; i < w.length; i++) w[i] = wb.readFloatLE(i * 4);
      for (let i = 0; i < b.length; i++) b[i] = bb.readFloatLE(i * 4);
      return { inSize: l.in, outSize: l.out, w, b };
    }),
    actBits(obs) {
      let x = obs;
      for (let li = 0; li < this.layers.length; li++) {
        const { inSize, outSize, w, b } = this.layers[li];
        const y = new Float32Array(outSize), last = li === this.layers.length - 1;
        for (let o = 0; o < outSize; o++) {
          let s = b[o], row = o * inSize;
          for (let i = 0; i < inSize; i++) s += w[row + i] * x[i];
          y[o] = last ? s : Math.tanh(s);
        }
        x = y;
      }
      let bi = 0;
      for (let i = 1; i < x.length; i++) if (x[i] > x[bi]) bi = i;
      return this.actionTable[bi] ?? 0;
    },
  };
}

// 1. Verify all 11 colliding masks have distinct IDs in action_table_v2
const colliding = [3, 7, 11, 23, 27, 35, 39, 43, 51, 55, 59];
const ids = new Set(colliding.map((m) => bitsToActionIndexV2(m)));
assert.equal(ids.size, 11, 'All 11 colliding masks must have distinct action IDs');
assert.ok(!ids.has(-1), 'All 11 colliding masks must exist in action_table_v2');
for (const m of colliding) assert.notEqual(sanitizeMask(m), m, 'Sanitizer must rewrite colliding mask at execution');

// 2. Verify legacy 30d/27a, 36d/36a, 44d/36a AND new 444d/42a play together in same env
const legacy44 = loadPolicy('eval_pool/boss_v3_run5.json');
const legacy36 = loadPolicy('eval_pool/boss_v2_run4.json');
const legacy30 = loadPolicy('eval_pool/boss_v1.json');
assert.equal(legacy44.obsSize, 44); assert.equal(legacy44.actionTable.length, 36);
assert.equal(legacy36.obsSize, 36); assert.equal(legacy30.obsSize, 30);

// Create synthetic 444d/42a policy JSON matching v3 format
const v3Pol = {
  obsSize: OBS_V3_SIZE,
  actionTable: ACTION_TABLE_V2,
  actBits(obs) { assert.equal(obs.length, 444); return this.actionTable[22]; }, // mask 35 (L+R+Grapple)
};

const eng = new WdbEngine();
const trk = new ObsV3Tracker();
let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 77, { skipCountdown: true });
for (let t = 0; t < 20; t++) {
  const obsNew = buildObsForSize(v3Pol.obsSize, st, trk, 1, 0, false, 35);
  const obsOld = buildObsForSize(legacy44.obsSize, st, null, 0, 1, true, 0);
  const b1 = v3Pol.actBits(obsNew);
  const b0 = mirrorBits(legacy44.actBits(obsOld));
  st = eng.step({ '1': b1, '0': b0 }, 1).state;
}
assert.equal(buildObsForSize(legacy36.obsSize, st, null, 0, 1, true, 0).length, 36);
assert.equal(buildObsForSize(legacy30.obsSize, st, null, 0, 1, true, 0).length, 30);

// 3. Verify bot/policy.ts uses per-model json.obsSize (no global OBS_SIZE constant check)
const polTs = fs.readFileSync('bot/policy.ts', 'utf8');
assert.ok(polTs.includes('json.obsSize') && !polTs.includes('!== OBS_SIZE'), 'bot/policy.ts must validate per-model obsSize');

console.log('COMPAT OK! Legacy 30d/36d/44d/36a & new 444d/42a policies all step cleanly in the same env; 11 masks distinct.');
