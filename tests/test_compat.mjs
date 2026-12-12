import assert from 'node:assert/strict';
import { WdbEngine, sanitizeMask, TEAM_RED, TEAM_BLUE } from '../sim/wdb_engine.mjs';
import { WdbPolicy } from '../sim/policy.mjs';
import {
  OBS_V3_SIZE, ACTION_TABLE_V2, ObsV3Tracker, buildObsForSize, bitsToActionIndexV2, mirrorBits,
} from '../sim/features.mjs';
import { ADVERSARY_MODES } from '../sim/scripted_bots.mjs';

const colliding = [3, 7, 11, 23, 27, 35, 39, 43, 51, 55, 59];
const ids = new Set(colliding.map((m) => bitsToActionIndexV2(m)));
assert.equal(ids.size, 11, 'All 11 colliding masks must have distinct action IDs');
assert.ok(!ids.has(-1), 'All 11 colliding masks must exist in action_table_v2');
for (const m of colliding) assert.notEqual(sanitizeMask(m), m, 'Sanitizer must rewrite colliding mask at execution');

const legacy44 = WdbPolicy.fromFile('eval_pool/boss_v3_run5.json');
const legacy36 = WdbPolicy.fromFile('eval_pool/boss_v2_run4.json');
const legacy30 = WdbPolicy.fromFile('eval_pool/boss_v1.json');
assert.equal(legacy44.obsSize, 44); assert.equal(legacy44.actionTable.length, 36);
assert.equal(legacy36.obsSize, 36); assert.equal(legacy30.obsSize, 30);
assert.throws(() => legacy44.actRawBits(new Float32Array(444)), /Expected obs length 44/);

const v3Pol = { obsSize: OBS_V3_SIZE, actionTable: ACTION_TABLE_V2, actRawBits(obs) { assert.equal(obs.length, 444); return this.actionTable[22]; } };
const noRayPol = { obsSize: 316, actionTable: ACTION_TABLE_V2, actRawBits(obs) { assert.equal(obs.length, 316); return this.actionTable[0]; } };

const eng = new WdbEngine();
const trk444 = new ObsV3Tracker({ includeRays: true });
const trk316 = new ObsV3Tracker({ includeRays: false });
let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 77, { skipCountdown: true });
for (let t = 0; t < 20; t++) {
  const obs444 = buildObsForSize(v3Pol.obsSize, st, trk444, 1, 0, false, 35);
  const obs316 = buildObsForSize(noRayPol.obsSize, st, trk316, 1, 0, false, 0);
  const obsOld = buildObsForSize(legacy44.obsSize, st, null, 0, 1, true, 0);
  noRayPol.actRawBits(obs316);
  st = eng.step({ '1': v3Pol.actRawBits(obs444), '0': mirrorBits(legacy44.actRawBits(obsOld)) }, 1).state;
}
assert.equal(buildObsForSize(legacy36.obsSize, st, null, 0, 1, true, 0).length, 36);
assert.equal(buildObsForSize(legacy30.obsSize, st, null, 0, 1, true, 0).length, 30);

// Smoke test all 10 scripted adversary probes A1..A10
const names = Object.keys(ADVERSARY_MODES);
assert.equal(names.filter((n) => /^A\d+_/.test(n)).length, 10, 'Expected 10 adversary probes A1..A10');
assert.ok(names.includes('Keeper') && names.includes('Shooter'), 'Expected Keeper & Shooter');
assert.ok(names.includes('DoNothing'), 'Expected DoNothing passive probe');
for (const name of names) {
  const bot = ADVERSARY_MODES[name](null);
  let s = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 42, { skipCountdown: true });
  bot.reset();
  for (let t = 0; t < 40; t++) {
    const oppBits = bot.act(s, 0, 1, t, 2);
    if (name === 'A1_IdleGoalCamper') assert.equal(oppBits, 0);
    if (name === 'A4_HeavyMode') assert.ok((oppBits & 16) === 16, 'A4 must hold HEAVY');
    if (name === 'A2_BallCuller') assert.equal(oppBits & 32, 0, 'A2 never grapples');
    s = eng.step({ '0': oppBits, '1': 0 }, 1).state;
    if (eng.winner !== null) break;
  }
}

console.log('COMPAT & ADVERSARY OK! sim/policy.mjs + 30d/36d/44d/316d/444d + 42-label + A1..A10 verified.');
