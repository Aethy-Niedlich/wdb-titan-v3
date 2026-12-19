import fs from 'node:fs';
import { WdbEngine } from '../sim/wdb_engine.mjs';
import { WdbPolicy } from '../sim/policy.mjs';
import { WIDTH, HALF_W, UP, OBS_V3_SIZE, ObsV3Tracker, buildObsForSize, mirrorBits, TEAM_RED, TEAM_BLUE } from '../sim/features.mjs';
import { REWARD_TERM_NAMES, emptyRewardBreakdown, stepReward } from '../sim/reward.mjs';
import { loadTapeBook, JsRuleBoss, JsTapeBoss, JsBaiterBoss, ADVERSARY_MODES } from '../sim/scripted_bots.mjs';

function makeBoss(spec, book) {
  if (spec.kind === 'policy') return null;
  if (ADVERSARY_MODES[spec.mode]) return ADVERSARY_MODES[spec.mode](book);
  if (spec.mode === 'tape_boss') return new JsTapeBoss(book);
  if (spec.mode === 'baiter_boss') return new JsBaiterBoss(book);
  return new JsRuleBoss(true, true, 1, false, false, book);
}

function emptyBucket() {
  return {
    n: 0, wins: 0, losses: 0, no_goal: 0, goals_scored: 0, opp_self_kills: 0, goals_conceded: 0, own_self_kills: 0,
    tt1g_sum: 0, tt1g_n: 0, self_m1: 0, self_m3: 0, self_m4: 0, self_m1_fast_ball: 0, self_m1_slow_ball: 0, self_m1_speeds: [],
    opp_m1: 0, opp_m3: 0, opp_m4: 0, opp_m1_shot: 0, opp_m1_blunder: 0, opp_m1_speeds: [],
    goal_speeds: [], goal_sources: {}, self_survival_ticks: [], decision_ticks: [],
    max_bx: [], launch_bins: new Array(36).fill(0), n_launches: 0,
    jumps: 0, jumps_far_side: 0, jumps_opp_half: 0, releases: 0, releases_attack: 0,
  };
}

const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
const book = loadTapeBook(cfg.bookPath || 'train_pool/kickoff_tapes.json');
const candPol = cfg.candidateSpec?.kind === 'scripted' ? null : WdbPolicy.fromFile(cfg.candidate);
const candBoss = cfg.candidateSpec?.kind === 'scripted' ? makeBoss(cfg.candidateSpec, book) : null;
const oppPol = cfg.opponent.kind === 'policy' ? WdbPolicy.fromFile(cfg.opponent.path) : null;
const oppBoss = makeBoss(cfg.opponent, book);
const eng = new WdbEngine();
const candTrk = new ObsV3Tracker({ includeRays: candPol ? candPol.obsSize === OBS_V3_SIZE : false });
const oppTrk = new ObsV3Tracker({ includeRays: oppPol ? oppPol.obsSize === OBS_V3_SIZE : false });
const rewSums = emptyRewardBreakdown();
const res = { ...emptyBucket(), rew_sums: rewSums, by_side: { blue: emptyBucket(), red: emptyBucket() } };
const lag = Number(cfg.lag || 0), temp = Number(cfg.temp || 0.0), maxSteps = 1200, FAST_THRESH_PX = 150.0;

function recordSide(bkt, winner, selfTeam, oppTeam, winInfo, activeSteps, epH) {
  bkt.n++; bkt.self_survival_ticks.push(winner !== null ? activeSteps : maxSteps);
  bkt.max_bx.push(Number(epH.maxBx.toFixed(1)));
  bkt.jumps += epH.jumps; bkt.jumps_far_side += epH.jumpsFar; bkt.jumps_opp_half += epH.jumpsOppHalf;
  bkt.releases += epH.releases; bkt.releases_attack += epH.releasesAtk;
  bkt.n_launches += epH.nLaunches;
  for (let i = 0; i < 36; i++) bkt.launch_bins[i] += epH.launchBins[i];
  if (winInfo?.deathDetails) {
    for (const dd of winInfo.deathDetails) {
      if (dd.team === selfTeam) {
        if (dd.m === 1) { bkt.self_m1++; bkt.self_m1_speeds.push(Number(dd.preBallSpeed.toFixed(1))); if (dd.ballMovingTowardDisc && dd.preBallSpeed >= FAST_THRESH_PX) bkt.self_m1_fast_ball++; else bkt.self_m1_slow_ball++; }
        else if (dd.m === 3) bkt.self_m3++; else if (dd.m === 4) bkt.self_m4++;
      } else if (dd.team === oppTeam) {
        if (dd.m === 1) { bkt.opp_m1++; bkt.opp_m1_speeds.push(Number(dd.preBallSpeed.toFixed(1))); if (dd.ballMovingTowardDisc && dd.preBallSpeed >= FAST_THRESH_PX) bkt.opp_m1_shot++; else bkt.opp_m1_blunder++; }
        else if (dd.m === 3) bkt.opp_m3++; else if (dd.m === 4) bkt.opp_m4++;
      }
    }
  }
  if (winner === selfTeam) {
    bkt.wins++;
    if (winInfo?.cause === 'goal') { bkt.goals_scored++; if (winInfo.goalEntrySpeed != null) bkt.goal_speeds.push(Number(winInfo.goalEntrySpeed.toFixed(1))); bkt.goal_sources[winInfo.goalSource || 'unattributed'] = (bkt.goal_sources[winInfo.goalSource || 'unattributed'] || 0) + 1; }
    else bkt.opp_self_kills++;
    bkt.tt1g_sum += activeSteps; bkt.tt1g_n++; bkt.decision_ticks.push(activeSteps);
  } else if (winner === oppTeam) {
    bkt.losses++; if (winInfo?.cause === 'goal') bkt.goals_conceded++; else bkt.own_self_kills++;
    bkt.tt1g_sum += activeSteps; bkt.tt1g_n++; bkt.decision_ticks.push(activeSteps);
  } else bkt.no_goal++;
}

for (let g = 0; g < cfg.games; g++) {
  const mirror = ((cfg.seedOffset + g) % 2) === 1;
  const selfTeam = mirror ? TEAM_RED : TEAM_BLUE, oppTeam = mirror ? TEAM_BLUE : TEAM_RED;
  const selfId = selfTeam === TEAM_RED ? 0 : 1, oppId = 1 - selfId;
  let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], cfg.seedBase + g, { skipCountdown: true });
  candTrk.reset(); oppTrk.reset(); if (candBoss) candBoss.reset(); if (oppBoss) oppBoss.reset();
  let prevCandRaw = 0, prevOppRaw = 0, centerIdle = 0, goalThreat = false, activeSteps = 0;
  const lagQ = new Array(lag).fill(0);
  let winner = null, winInfo = null;
  const epH = { maxBx: 365.0, jumps: 0, jumpsFar: 0, jumpsOppHalf: 0, releases: 0, releasesAtk: 0, nLaunches: 0, launchBins: new Array(36).fill(0) };

  for (let t = 0; t < maxSteps; t++) {
    const prev = st; if (prev.ftu < 0) activeSteps++;
    let candRaw = 0, selfWorldBits = 0, execRaw = 0;
    if (candPol) {
      const candObs = buildObsForSize(candPol.obsSize, prev, (candPol.obsSize === OBS_V3_SIZE || candPol.obsSize === 316) ? candTrk : null, selfId, oppId, mirror, prevCandRaw);
      candRaw = candPol.actRawBits(candObs, temp); prevCandRaw = candRaw; execRaw = candRaw;
      if (lag > 0) { lagQ.push(candRaw); execRaw = lagQ.shift(); }
      selfWorldBits = mirror ? mirrorBits(execRaw) : execRaw;
    } else {
      selfWorldBits = candBoss.act(prev, selfId, oppId, t, oppTeam === TEAM_RED ? mirrorBits(prevOppRaw) : prevOppRaw);
      execRaw = mirror ? mirrorBits(selfWorldBits) : selfWorldBits; prevCandRaw = selfWorldBits;
    }
    let oppWorldBits = 0;
    if (oppPol) {
      const oppObs = buildObsForSize(oppPol.obsSize, prev, (oppPol.obsSize === OBS_V3_SIZE || oppPol.obsSize === 316) ? oppTrk : null, oppId, selfId, !mirror, prevOppRaw);
      const oppRaw = oppPol.actRawBits(oppObs, temp); prevOppRaw = oppRaw; oppWorldBits = !mirror ? mirrorBits(oppRaw) : oppRaw;
    } else {
      oppWorldBits = oppBoss.act(prev, oppId, selfId, t, execRaw); prevOppRaw = oppWorldBits;
    }
    const stepOut = eng.step({ [String(selfId)]: selfWorldBits, [String(oppId)]: oppWorldBits }, 1);
    st = stepOut.state; winner = stepOut.winner; winInfo = stepOut.winInfo;

    if (prev.ftu < 0) {
      const canonBx = mirror ? (WIDTH - st.ball.x) : st.ball.x;
      if (canonBx > epH.maxBx) epH.maxBx = canonBx;
      const mePrev = prev.discs[String(selfId)], meCurr = st.discs[String(selfId)];
      if (mePrev?.alive && meCurr?.alive) {
        if ((execRaw & UP) && mePrev.onFloor && meCurr.yv <= mePrev.yv - 60) {
          epH.jumps++;
          const canonSx = mirror ? (WIDTH - mePrev.x) : mePrev.x;
          const canonPrevBx = mirror ? (WIDTH - prev.ball.x) : prev.ball.x;
          if (canonSx > canonPrevBx) epH.jumpsFar++;
          if (canonSx > HALF_W) epH.jumpsOppHalf++;
        }
        if (mePrev.holdingBall && !meCurr.holdingBall) {
          epH.releases++;
          const canonBvx = mirror ? -st.ball.xv : st.ball.xv, canonBvy = st.ball.yv;
          const bspd = Math.hypot(canonBvx, canonBvy);
          if (canonBvx > 150 && canonBx > 300) epH.releasesAtk++;
          if (bspd > 30) {
            const deg = Math.atan2(canonBvy, canonBvx) * (180 / Math.PI);
            const bin = Math.max(0, Math.min(35, Math.floor((deg + 180) / 10)));
            epH.launchBins[bin]++; epH.nLaunches++;
          }
        }
      }
    }

    const rw = stepReward({ prev, curr: st, winner, selfId, selfTeam, mirror, execRaw, activeSteps, centerIdleTicks: centerIdle, wasGoalThreat: goalThreat, sc: 0.25 });
    centerIdle = rw.nextCenterIdle; goalThreat = rw.nextGoalThreat;
    for (const k of REWARD_TERM_NAMES) rewSums[k] += rw.terms[k]; rewSums.total += rw.total;
    if (winner !== null) break;
  }
  recordSide(res, winner, selfTeam, oppTeam, winInfo, activeSteps, epH);
  recordSide(mirror ? res.by_side.red : res.by_side.blue, winner, selfTeam, oppTeam, winInfo, activeSteps, epH);
}
console.log(JSON.stringify(res));
