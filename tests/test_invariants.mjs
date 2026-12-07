import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WdbEngine, TEAM_RED, TEAM_BLUE, PPM } from '../sim/wdb_engine.mjs';

const simMap = JSON.parse(fs.readFileSync(new URL('../engine/vendor/weird_death_ball.json', import.meta.url), 'utf8'));
const eng = new WdbEngine();
const st0 = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 1, { skipCountdown: true });

// 1. +y is DOWN; world dimensions 730x500 px at 12 px/m; spawns y=462.5
assert.equal(simMap.physics.ppm, PPM);
assert.equal(simMap.discs[0].y * PPM, 462.5);
assert.deepEqual(simMap.discs.map((d) => +(d.x * PPM).toFixed(1)).sort((a, b) => a - b), [50, 265, 465, 680]);
assert.equal(st0.ftu, -1, 'ftu must be -1 after countdown');
assert.equal(Math.round(st0.ball.x), 365, 'ball horizontal center = 365 px');
assert.equal(Math.round(st0.ball.y), 445, 'ball starts near (365, 445) in WDB map');

// 2. Gravity +y DOWN (player jumping moves up = negative y)
const stJump = eng.step({ '0': 0, '1': 4 }, 1).state;
assert.ok(stJump.discs['1'].yv < 0, 'up input must produce negative vy (+y is down)');

// 3. DeathBall half-gravity check: 10 m/s^2 (120 px/s^2) when lifted into mid-air
eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 2, { skipCountdown: true });
const bi = eng.ballIdx;
eng.state.physics.bodies[bi].p = [30.4167, 10.0];
eng.state.physics.bodies[bi].lv = [0, 0];
const b1 = eng.step({}, 15).state.ball;
const expectedVyPx = 120.0 * (15 / 30);
assert.ok(Math.abs(b1.yv - expectedVyPx) < 15, `ball vy=${b1.yv} expected ~${expectedVyPx} (120 px/s^2)`);

// 4. Cause split verification: Goal scored vs Opponent self-kill on DeathBall
eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 3, { skipCountdown: true });
eng.state.physics.bodies[bi].p = [1.5, 400 / PPM];
eng.state.physics.bodies[bi].lv = [-45, 0];
let goalWin = null;
for (let t = 0; t < 60; t++) {
  const out = eng.step({}, 1);
  if (out.winner !== null) { goalWin = out.winInfo; break; }
}
console.log('Goal sample:', JSON.stringify(goalWin));
assert.ok(goalWin && goalWin.winner === TEAM_RED && goalWin.cause === 'goal', `Expected goal cause, got ${JSON.stringify(goalWin)}`);

eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 4, { skipCountdown: true });
eng.state.discs[1].x = (365 - 26) / PPM;
eng.state.discs[1].y = 445 / PPM;
let skWin = null;
for (let t = 0; t < 20; t++) {
  const out = eng.step({ '1': 2, '0': 0 }, 1);
  if (out.winner !== null) { skWin = out.winInfo; break; }
}
console.log('SelfKill sample:', JSON.stringify(skWin));
assert.ok(skWin && skWin.winner === TEAM_RED && skWin.cause === 'selfkill', `Expected selfkill cause, got ${JSON.stringify(skWin)}`);

console.log('INVARIANTS OK! Verified y-down, spawns y=462.5, 30Hz, 120px/s^2 ball grav, ftu=-1, goal vs selfkill cause split.');
