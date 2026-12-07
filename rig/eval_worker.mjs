import fs from 'node:fs';
import { WdbEngine } from '../sim/wdb_engine.mjs';
import { WdbPolicy } from '../sim/policy.mjs';
import {
  OBS_V3_SIZE, ObsV3Tracker, buildObsForSize, mirrorBits, TEAM_RED, TEAM_BLUE,
} from '../sim/features.mjs';
import { REWARD_TERM_NAMES, emptyRewardBreakdown, stepReward } from '../sim/reward.mjs';
import { loadTapeBook, JsRuleBoss, JsTapeBoss, JsBaiterBoss, ADVERSARY_MODES } from '../sim/scripted_bots.mjs';

const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
const cand = WdbPolicy.fromFile(cfg.candidate);
const book = loadTapeBook(cfg.bookPath || 'data/kickoff_tapes.json');
let oppPol = null, oppBoss = null;
if (cfg.opponent.kind === 'policy') oppPol = WdbPolicy.fromFile(cfg.opponent.path);
else if (ADVERSARY_MODES[cfg.opponent.mode]) oppBoss = ADVERSARY_MODES[cfg.opponent.mode](book);
else if (cfg.opponent.mode === 'tape_boss') oppBoss = new JsTapeBoss(book);
else if (cfg.opponent.mode === 'baiter_boss') oppBoss = new JsBaiterBoss(book);
else oppBoss = new JsRuleBoss(true, true, 1, false, false, book);

const eng = new WdbEngine();
const candTrk = new ObsV3Tracker({ includeRays: cand.obsSize === OBS_V3_SIZE });
const oppTrk = new ObsV3Tracker({ includeRays: oppPol ? oppPol.obsSize === OBS_V3_SIZE : false });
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
    const candObs = buildObsForSize(cand.obsSize, prev, (cand.obsSize === OBS_V3_SIZE || cand.obsSize === 316) ? candTrk : null, selfId, oppId, mirror, prevCandRaw);
    const candRaw = cand.actRawBits(candObs, temp);
    prevCandRaw = candRaw;
    let execRaw = candRaw;
    if (lag > 0) { lagQ.push(candRaw); execRaw = lagQ.shift(); }
    const selfWorldBits = mirror ? mirrorBits(execRaw) : execRaw;

    let oppWorldBits = 0;
    if (oppPol) {
      const oppObs = buildObsForSize(oppPol.obsSize, prev, (oppPol.obsSize === OBS_V3_SIZE || oppPol.obsSize === 316) ? oppTrk : null, oppId, selfId, !mirror, prevOppRaw);
      const oppRaw = oppPol.actRawBits(oppObs, temp);
      prevOppRaw = oppRaw;
      oppWorldBits = !mirror ? mirrorBits(oppRaw) : oppRaw;
    } else {
      oppWorldBits = oppBoss.act(prev, oppId, selfId, t, execRaw);
    }

    const stepOut = eng.step({ [String(selfId)]: selfWorldBits, [String(oppId)]: oppWorldBits }, 1);
    st = stepOut.state; winner = stepOut.winner; winInfo = stepOut.winInfo;

    const rw = stepReward({
      prev, curr: st, winner, selfId, selfTeam, mirror, execRaw,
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
