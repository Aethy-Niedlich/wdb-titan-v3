import fs from 'node:fs';
import { WdbEngine } from '../sim/wdb_engine.mjs';
import {
  ACTION_TABLE_V1, OBS_V3_SIZE, ObsV3Tracker, buildObsForSize,
  mirrorBits, TEAM_RED, TEAM_BLUE,
} from '../sim/features.mjs';
import { REWARD_TERM_NAMES, emptyRewardBreakdown, stepReward } from '../sim/reward.mjs';
import { loadTapeBook, JsRuleBoss, JsTapeBoss, JsBaiterBoss } from '../sim/scripted_bots.mjs';

class EvalPolicy {
  constructor(jsonPath) {
    const d = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    this.obsSize = Number(d.obsSize ?? d.layers[0].in);
    this.actionTable = Array.isArray(d.actionTable) ? d.actionTable.slice() : ACTION_TABLE_V1;
    this.layers = d.layers.map((l) => {
      const wb = Buffer.from(l.w, 'base64'), bb = Buffer.from(l.b, 'base64');
      const w = new Float32Array(l.in * l.out), b = new Float32Array(l.out);
      for (let i = 0; i < w.length; i++) w[i] = wb.readFloatLE(i * 4);
      for (let i = 0; i < b.length; i++) b[i] = bb.readFloatLE(i * 4);
      return { inSize: l.in, outSize: l.out, w, b };
    });
  }
  actRawBits(obs, temp = 0.0) {
    let x = obs;
    for (let li = 0; li < this.layers.length; li++) {
      const { inSize, outSize, w, b } = this.layers[li];
      const y = new Float32Array(outSize), isLast = li === this.layers.length - 1;
      for (let o = 0; o < outSize; o++) {
        let sum = b[o]; const row = o * inSize;
        for (let i = 0; i < inSize; i++) sum += w[row + i] * x[i];
        y[o] = isLast ? sum : Math.tanh(sum);
      }
      x = y;
    }
    if (temp <= 0) {
      let bi = 0, bv = -1e9;
      for (let i = 0; i < x.length; i++) if (x[i] > bv) { bv = x[i]; bi = i; }
      return this.actionTable[bi] ?? 0;
    }
    let mv = -1e9; for (let i = 0; i < x.length; i++) if (x[i] > mv) mv = x[i];
    let se = 0; const pr = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) { pr[i] = Math.exp((x[i] - mv) / temp); se += pr[i]; }
    let r = Math.random() * se;
    for (let i = 0; i < pr.length; i++) { r -= pr[i]; if (r <= 0) return this.actionTable[i] ?? 0; }
    return this.actionTable[0] ?? 0;
  }
}

const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
const cand = new EvalPolicy(cfg.candidate);
const book = loadTapeBook(cfg.bookPath || 'data/kickoff_tapes.json');
let oppPol = null, oppBoss = null;
if (cfg.opponent.kind === 'policy') oppPol = new EvalPolicy(cfg.opponent.path);
else if (cfg.opponent.mode === 'tape_boss') oppBoss = new JsTapeBoss(book);
else if (cfg.opponent.mode === 'baiter_boss') oppBoss = new JsBaiterBoss(book);
else oppBoss = new JsRuleBoss(true, true, 1, false, false, book);

const eng = new WdbEngine();
const candTrk = new ObsV3Tracker();
const oppTrk = new ObsV3Tracker();
const rewSums = emptyRewardBreakdown();
const res = {
  n: 0, wins: 0, losses: 0, no_goal: 0,
  goals_scored: 0, opp_self_kills: 0, goals_conceded: 0, own_self_kills: 0,
  tt1g_sum: 0, tt1g_n: 0, rew_sums: rewSums,
};

const lag = Number(cfg.lag || 0);
const temp = Number(cfg.temp || 0.0);
const maxSteps = 1200;

for (let g = 0; g < cfg.games; g++) {
  const mirror = ((cfg.seedOffset + g) % 2) === 1;
  const selfTeam = mirror ? TEAM_RED : TEAM_BLUE;
  const oppTeam = mirror ? TEAM_BLUE : TEAM_RED;
  const selfId = selfTeam === TEAM_RED ? 0 : 1;
  const oppId = 1 - selfId;

  let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], cfg.seedBase + g, { skipCountdown: true });
  candTrk.reset(); oppTrk.reset();
  if (oppBoss) oppBoss.reset();

  let prevCandRaw = 0, prevOppRaw = 0, centerIdle = 0, goalThreat = false, activeSteps = 0;
  const lagQ = new Array(lag).fill(0);
  let winner = null, winInfo = null;

  for (let t = 0; t < maxSteps; t++) {
    const prev = st;
    if (prev.ftu < 0) activeSteps++;
    const candObs = buildObsForSize(cand.obsSize, prev, cand.obsSize === OBS_V3_SIZE ? candTrk : null, selfId, oppId, mirror, prevCandRaw);
    const candRaw = cand.actRawBits(candObs, temp);
    prevCandRaw = candRaw;
    let execRaw = candRaw;
    if (lag > 0) { lagQ.push(candRaw); execRaw = lagQ.shift(); }
    const selfWorldBits = mirror ? mirrorBits(execRaw) : execRaw;

    let oppWorldBits = 0;
    if (oppPol) {
      const oppObs = buildObsForSize(oppPol.obsSize, prev, oppPol.obsSize === OBS_V3_SIZE ? oppTrk : null, oppId, selfId, !mirror, prevOppRaw);
      const oppRaw = oppPol.actRawBits(oppObs, temp);
      prevOppRaw = oppRaw;
      oppWorldBits = !mirror ? mirrorBits(oppRaw) : oppRaw;
    } else {
      oppWorldBits = oppBoss.act(prev, oppId, selfId, t);
    }

    const stepOut = eng.step({ [String(selfId)]: selfWorldBits, [String(oppId)]: oppWorldBits }, 1);
    st = stepOut.state; winner = stepOut.winner; winInfo = stepOut.winInfo;

    const rw = stepReward({
      prev, curr: st, winner, selfId, selfTeam, oppTeam, mirror, execRaw,
      activeSteps, centerIdleTicks: centerIdle, wasGoalThreat: goalThreat, sc: 0.25,
    });
    centerIdle = rw.nextCenterIdle; goalThreat = rw.nextGoalThreat;
    for (const k of REWARD_TERM_NAMES) rewSums[k] += rw.terms[k];
    rewSums.total += rw.total;
    if (winner !== null) break;
  }

  res.n++;
  if (winner === selfTeam) {
    res.wins++;
    if (winInfo?.cause === 'goal') res.goals_scored++; else res.opp_self_kills++;
    res.tt1g_sum += activeSteps; res.tt1g_n++;
  } else if (winner === oppTeam) {
    res.losses++;
    if (winInfo?.cause === 'goal') res.goals_conceded++; else res.own_self_kills++;
    res.tt1g_sum += activeSteps; res.tt1g_n++;
  } else {
    res.no_goal++;
  }
}

console.log(JSON.stringify(res));
