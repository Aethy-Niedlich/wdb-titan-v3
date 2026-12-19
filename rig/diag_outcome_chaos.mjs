import fs from 'node:fs';
import { WdbEngine, TEAM_RED, TEAM_BLUE, PPM } from '../sim/wdb_engine.mjs';
import { WdbPolicy } from '../sim/policy.mjs';
import { OBS_V3_SIZE, ObsV3Tracker, buildObsForSize, mirrorBits } from '../sim/features.mjs';
import { loadTapeBook, ShooterBot, KeeperBot, A1IdleGoalCamper } from '../sim/scripted_bots.mjs';

function getArg(flag, def = '') {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}
const pol444Path = getArg('--policy', '');
const pol44Path = getArg('--control', 'eval_pool/boss_v3_run5.json');
const book = loadTapeBook('train_pool/kickoff_tapes.json');

function withSeededRandom(seedInt, fn) {
  const orig = Math.random;
  let s = (seedInt >>> 0) || 1;
  Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  try { return fn(); } finally { Math.random = orig; }
}
function makeOpp(mode) {
  if (mode === 'DoNothing') return new A1IdleGoalCamper();
  if (mode === 'Keeper') return new KeeperBot(book);
  return new ShooterBot(book);
}
function outcomeKey(out, selfTeam, t) {
  if (!out || out.winner === null) return { res: 'NG', cause: 'ng', goal: 0, sk: 0, t: 1200 };
  const cause = out.winInfo?.cause || 'unk';
  if (out.winner === selfTeam) return { res: 'W', cause: cause === 'goal' ? 'goal_for' : 'opp_sk', goal: cause === 'goal' ? 1 : 0, sk: 0, t };
  return { res: 'L', cause: cause === 'goal' ? 'goal_ag' : 'own_sk', goal: 0, sk: cause === 'goal' ? 0 : 1, t };
}
function runEp(pol, oppMode, mirror, seed, eps, pMode, rnd) {
  return withSeededRandom(seed * 7919 + 17, () => {
    const eng = new WdbEngine();
    const isV3 = pol.obsSize === OBS_V3_SIZE || pol.obsSize === 316;
    const trk = isV3 ? new ObsV3Tracker({ includeRays: pol.obsSize === OBS_V3_SIZE }) : null;
    const opp = makeOpp(oppMode); opp.reset();
    const selfTeam = mirror ? TEAM_RED : TEAM_BLUE, selfId = selfTeam === TEAM_RED ? 0 : 1, oppId = 1 - selfId;
    eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seed, { skipCountdown: true });
    if (eps > 0) {
      const u = () => (rnd() * 2 - 1) * eps;
      if (eng.ballIdx >= 0 && eng.state.physics?.bodies?.[eng.ballIdx]) eng.state.physics.bodies[eng.ballIdx].p[0] += u() / PPM;
      if (pMode === 'All-X') for (const id of [0, 1]) if (eng.state.discs[id]?.ds === 0) eng.state.discs[id].x += u() / PPM;
    }
    let st = eng.getState();
    if (trk) trk.reset();
    let prevRaw = 0;
    for (let t = 0; t < 1200; t++) {
      const obs = buildObsForSize(pol.obsSize, st, trk, selfId, oppId, mirror, prevRaw);
      const raw = pol.actRawBits(obs, 0.0);
      prevRaw = raw;
      const out = eng.step({ [String(selfId)]: mirror ? mirrorBits(raw) : raw, [String(oppId)]: opp.act(st, oppId, selfId, t, raw) }, 1);
      st = out.state;
      if (out.winner !== null) return outcomeKey(out, selfTeam, t + 1);
    }
    return outcomeKey(null, selfTeam, 1200);
  });
}
export function runOutcomeClean(label, polPath) {
  const pol = WdbPolicy.fromFile(polPath);
  const epsList = [1e-4, 1e-3, 0.01, 0.1, 1.0];
  const oppModes = ['DoNothing', 'Keeper', 'Shooter'];
  console.log(`\n=== OUTCOME-CHAOS PROBE [${label}] (obs=${pol.obsSize}, act=${pol.actionTable.length}, temp=0.0, seeded opps) ===`);
  const cases = [];
  for (const mode of oppModes) for (let i = 0; i < 10; i++) for (const mirror of [false, true]) {
    const seed = 10000 + i * 2 + (mirror ? 1 : 0);
    cases.push({ mode, mirror, seed, base: runEp(pol, mode, mirror, seed, 0, 'All-X', () => 0.5) });
  }
  console.log(`Baseline (n=60): Blue W=${cases.filter((c) => !c.mirror && c.base.res === 'W').length}/30, Red W=${cases.filter((c) => c.mirror && c.base.res === 'W').length}/30`);
  let rng = 987654321;
  const nextRand = () => { rng = (rng * 1664525 + 1013904223) >>> 0; return rng / 4294967296; };
  for (const pMode of ['All-X', 'Ball-X']) {
    console.log(`[${pMode}] eps | Blue Any% | Red Any% | Total Any% | Win% | Cause% | Goal%`);
    for (const eps of epsList) {
      let bF = 0, rF = 0, wF = 0, cF = 0, gF = 0;
      for (const c of cases) {
        const res = runEp(pol, c.mode, c.mirror, c.seed, eps, pMode, nextRand);
        const w = res.res !== c.base.res, ca = res.cause !== c.base.cause, g = res.goal !== c.base.goal;
        if (w || ca || g) { if (!c.mirror) bF++; else rF++; }
        if (w) wF++; if (ca) cF++; if (g) gF++;
      }
      console.log(`  ${String(eps).padEnd(7)} | ${(100 * bF / 30).toFixed(1).padStart(5)}%    | ${(100 * rF / 30).toFixed(1).padStart(5)}%   | ${(100 * (bF + rF) / 60).toFixed(1).padStart(5)}%     | ${(100 * wF / 60).toFixed(1).padStart(4)}% | ${(100 * cF / 60).toFixed(1).padStart(5)}% | ${(100 * gF / 60).toFixed(1).padStart(4)}%`);
    }
  }
}
if (pol444Path && fs.existsSync(pol444Path)) runOutcomeClean('444d/42a', pol444Path);
if (pol44Path && fs.existsSync(pol44Path)) runOutcomeClean('44d/36a_control', pol44Path);
