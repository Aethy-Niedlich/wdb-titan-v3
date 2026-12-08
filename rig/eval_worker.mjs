import fs from 'node:fs';
import { WdbEngine } from '../sim/wdb_engine.mjs';
import { WdbPolicy } from '../sim/policy.mjs';
import {
  OBS_V3_SIZE, ObsV3Tracker, buildObsForSize, mirrorBits, TEAM_RED, TEAM_BLUE,
} from '../sim/features.mjs';
import { REWARD_TERM_NAMES, emptyRewardBreakdown, stepReward } from '../sim/reward.mjs';
import { loadTapeBook, JsRuleBoss, JsTapeBoss, JsBaiterBoss, ADVERSARY_MODES } from '../sim/scripted_bots.mjs';

function makeBoss(spec, book) {
  if (spec.kind === 'policy') return null;
  if (ADVERSARY_MODES[spec.mode]) return ADVERSARY_MODES[spec.mode](book);
  if (spec.mode === 'tape_boss') return new JsTapeBoss(book);
  if (spec.mode === 'baiter_boss') return new JsBaiterBoss(book);
  return new JsRuleBoss(true, true, 1, false, false, book);
}

const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
const book = loadTapeBook(cfg.bookPath || 'data/kickoff_tapes.json');
const candPol = cfg.candidateSpec?.kind === 'scripted' ? null : WdbPolicy.fromFile(cfg.candidate);
const candBoss = cfg.candidateSpec?.kind === 'scripted' ? makeBoss(cfg.candidateSpec, book) : null;
const oppPol = cfg.opponent.kind === 'policy' ? WdbPolicy.fromFile(cfg.opponent.path) : null;
const oppBoss = makeBoss(cfg.opponent, book);

const eng = new WdbEngine();
const candTrk = new ObsV3Tracker({ includeRays: candPol ? candPol.obsSize === OBS_V3_SIZE : false });
const oppTrk = new ObsV3Tracker({ includeRays: oppPol ? oppPol.obsSize === OBS_V3_SIZE : false });
const rewSums = emptyRewardBreakdown();

const res = {
  n: 0, wins: 0, losses: 0, no_goal: 0,
  goals_scored: 0, opp_self_kills: 0, goals_conceded: 0, own_self_kills: 0,
  tt1g_sum: 0, tt1g_n: 0, rew_sums: rewSums,
  // Two-sided m-code & contact-speed decomposition
  self_m1: 0, self_m3: 0, self_m4: 0,
  self_m1_fast_ball: 0, self_m1_slow_ball: 0, self_m1_speeds: [],
  opp_m1: 0, opp_m3: 0, opp_m4: 0,
  opp_m1_shot: 0, opp_m1_blunder: 0, opp_m1_speeds: [],
  goal_speeds: [], goal_sources: {},
  self_survival_ticks: [], decision_ticks: [],
};

const lag = Number(cfg.lag || 0);
const temp = Number(cfg.temp || 0.0);
const maxSteps = 1200;
const FAST_THRESH_PX = 150.0; // 12.5 m/s incoming ball speed

for (let g = 0; g < cfg.games; g++) {
  const mirror = ((cfg.seedOffset + g) % 2) === 1;
  const selfTeam = mirror ? TEAM_RED : TEAM_BLUE;
  const oppTeam = mirror ? TEAM_BLUE : TEAM_RED;
  const selfId = selfTeam === TEAM_RED ? 0 : 1;
  const oppId = 1 - selfId;

  let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], cfg.seedBase + g, { skipCountdown: true });
  candTrk.reset(); oppTrk.reset();
  if (candBoss) candBoss.reset();
  if (oppBoss) oppBoss.reset();

  let prevCandRaw = 0, prevOppRaw = 0, centerIdle = 0, goalThreat = false, activeSteps = 0;
  const lagQ = new Array(lag).fill(0);
  let winner = null, winInfo = null;

  for (let t = 0; t < maxSteps; t++) {
    const prev = st;
    if (prev.ftu < 0) activeSteps++;
    let candRaw = 0, selfWorldBits = 0, execRaw = 0;
    if (candPol) {
      const candObs = buildObsForSize(candPol.obsSize, prev, (candPol.obsSize === OBS_V3_SIZE || candPol.obsSize === 316) ? candTrk : null, selfId, oppId, mirror, prevCandRaw);
      candRaw = candPol.actRawBits(candObs, temp);
      prevCandRaw = candRaw;
      execRaw = candRaw;
      if (lag > 0) { lagQ.push(candRaw); execRaw = lagQ.shift(); }
      selfWorldBits = mirror ? mirrorBits(execRaw) : execRaw;
    } else {
      const prevOppCanon = oppTeam === TEAM_RED ? mirrorBits(prevOppRaw) : prevOppRaw;
      selfWorldBits = candBoss.act(prev, selfId, oppId, t, prevOppCanon);
      execRaw = mirror ? mirrorBits(selfWorldBits) : selfWorldBits;
      prevCandRaw = selfWorldBits;
    }

    let oppWorldBits = 0;
    if (oppPol) {
      const oppObs = buildObsForSize(oppPol.obsSize, prev, (oppPol.obsSize === OBS_V3_SIZE || oppPol.obsSize === 316) ? oppTrk : null, oppId, selfId, !mirror, prevOppRaw);
      const oppRaw = oppPol.actRawBits(oppObs, temp);
      prevOppRaw = oppRaw;
      oppWorldBits = !mirror ? mirrorBits(oppRaw) : oppRaw;
    } else {
      oppWorldBits = oppBoss.act(prev, oppId, selfId, t, execRaw);
      prevOppRaw = oppWorldBits;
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
  res.self_survival_ticks.push(winner !== null ? activeSteps : maxSteps);

  if (winInfo?.deathDetails) {
    for (const dd of winInfo.deathDetails) {
      if (dd.team === selfTeam) {
        if (dd.m === 1) {
          res.self_m1++;
          res.self_m1_speeds.push(Number(dd.preBallSpeed.toFixed(1)));
          if (dd.ballMovingTowardDisc && dd.preBallSpeed >= FAST_THRESH_PX) res.self_m1_fast_ball++;
          else res.self_m1_slow_ball++;
        } else if (dd.m === 3) res.self_m3++;
        else if (dd.m === 4) res.self_m4++;
      } else if (dd.team === oppTeam) {
        if (dd.m === 1) {
          res.opp_m1++;
          res.opp_m1_speeds.push(Number(dd.preBallSpeed.toFixed(1)));
          if (dd.ballMovingTowardDisc && dd.preBallSpeed >= FAST_THRESH_PX) res.opp_m1_shot++;
          else res.opp_m1_blunder++;
        } else if (dd.m === 3) res.opp_m3++;
        else if (dd.m === 4) res.opp_m4++;
      }
    }
  }

  if (winner === selfTeam) {
    res.wins++;
    if (winInfo?.cause === 'goal') {
      res.goals_scored++;
      if (winInfo.goalEntrySpeed != null) res.goal_speeds.push(Number(winInfo.goalEntrySpeed.toFixed(1)));
      const gs = winInfo.goalSource || 'unattributed';
      res.goal_sources[gs] = (res.goal_sources[gs] || 0) + 1;
    } else res.opp_self_kills++;
    res.tt1g_sum += activeSteps; res.tt1g_n++;
    res.decision_ticks.push(activeSteps);
  } else if (winner === oppTeam) {
    res.losses++;
    if (winInfo?.cause === 'goal') res.goals_conceded++; else res.own_self_kills++;
    res.tt1g_sum += activeSteps; res.tt1g_n++;
    res.decision_ticks.push(activeSteps);
  } else {
    res.no_goal++;
  }
}

console.log(JSON.stringify(res));
