const WIDTH = 730, HALF_W = 365, BALL_MAX_V = 600, MAX_STEPS = 1200;
const GRAPPLE = 32, HEAVY = 16;

export const REWARD_TERM_NAMES = [
  'death', 'win', 'win_speed', 'loss', 'stamina_cliff', 'grapple_whiff',
  'backwall_grapple', 'goal_save', 'heavy_waste', 'center_idle',
  'backwall_loiter', 'def_home', 'kickoff_rush', 'grab_hold',
  'throw_release', 'approach_ball', 'opp_half_push',
];

export function emptyRewardBreakdown() {
  const out = {};
  for (const k of REWARD_TERM_NAMES) out[k] = 0.0;
  out.total = 0.0;
  return out;
}

export function stepReward({
  prev, curr, winner, selfId, selfTeam, oppTeam, mirror, execRaw,
  activeSteps, centerIdleTicks, wasGoalThreat, sc,
}) {
  const terms = emptyRewardBreakdown();
  const mePrev = prev.discs[String(selfId)] || {};
  const meCurr = curr.discs[String(selfId)] || {};
  const bCurr = curr.ball;

  const canonVx = mirror ? -bCurr.xv : bCurr.xv;
  const canonBx = mirror ? (WIDTH - bCurr.x) : bCurr.x;
  const canonSx = mirror ? (WIDTH - (meCurr.x ?? 265)) : (meCurr.x ?? 265);
  const bspd = Math.hypot(bCurr.xv, bCurr.yv);

  let nextCenterIdle = centerIdleTicks;
  let nextGoalThreat = wasGoalThreat;

  if (!meCurr.alive && mePrev.alive) terms.death -= 3.0;
  if (winner === selfTeam) {
    terms.win += 6.0;
    terms.win_speed += 1.5 * Math.max(0, 1 - activeSteps / MAX_STEPS);
  } else if (winner === oppTeam && meCurr.alive) {
    terms.loss -= 3.2;
  }

  if (meCurr.alive && curr.ftu < 0) {
    const dist = Math.hypot(bCurr.x - meCurr.x, bCurr.y - meCurr.y);
    const dPrev = Math.hypot(prev.ball.x - (mePrev.x ?? meCurr.x), prev.ball.y - (mePrev.y ?? meCurr.y));

    if (bspd < 45 && Math.abs(canonBx - HALF_W) < 35) nextCenterIdle++;
    else nextCenterIdle = 0;

    if ((mePrev.stamina ?? 1000) >= 500 && (meCurr.stamina ?? 1000) === 0) terms.stamina_cliff -= 0.45;
    if (!meCurr.holdingBall && (execRaw & GRAPPLE) && dist > 125) terms.grapple_whiff -= 0.006;

    const sr = meCurr.rope;
    const wallX = Array.isArray(sr) ? (mirror ? WIDTH - sr[0] : sr[0]) : 999;
    if (canonSx < 55 && Array.isArray(sr) && wallX < 28 && !meCurr.holdingBall && canonBx > canonSx && canonBx < 180) {
      terms.backwall_grapple -= 0.015;
    }

    const inDangerNow = canonBx < 240 && (canonVx < -80 || (canonBx < 110 && bCurr.y > 310));
    if (inDangerNow) nextGoalThreat = true;
    if (nextGoalThreat && ((meCurr.holdingBall && !mePrev.holdingBall) || (canonBx < 220 && canonVx > 120))) {
      terms.goal_save += sc * 0.35;
      nextGoalThreat = false;
    } else if (canonBx > 310) {
      nextGoalThreat = false;
    }

    const wantsHeavy = (execRaw & HEAVY) !== 0;
    const heavyUseful = (execRaw & GRAPPLE) || meCurr.holdingBall || (canonBx < 270 && bspd > 150 && canonVx < -60) || (dist < 90 && bspd > 160);
    if (wantsHeavy && !heavyUseful) terms.heavy_waste -= 0.004;

    if (nextCenterIdle > 15 && !meCurr.holdingBall) terms.center_idle -= 0.006;
    if (canonSx < 140 && canonBx > 280 && bspd < 100) terms.backwall_loiter -= 0.006;

    if (canonBx > HALF_W + 20 && !meCurr.holdingBall) {
      if (canonSx >= 130 && canonSx <= 240) terms.def_home += sc * 0.002;
      else if (canonSx > 315) terms.def_home -= sc * 0.004;
    }

    if (activeSteps <= 60 && nextCenterIdle > 5 && dist > 65) {
      terms.kickoff_rush += sc * 0.010 * Math.max(-2, Math.min(3, dPrev - dist));
    }

    if (meCurr.holdingBall) {
      if (!mePrev.holdingBall) terms.grab_hold += sc * (canonVx >= -100 ? (nextCenterIdle > 10 ? 0.26 : 0.14) : 0.04);
      terms.grab_hold += sc * 0.03 * Math.max(0, canonVx / BALL_MAX_V);
    } else if (mePrev.holdingBall && canonVx > 190) {
      terms.throw_release += sc * 0.40 * Math.min(1.5, canonVx / BALL_MAX_V);
    } else if (canonBx <= HALF_W + 30) {
      if (dist > 65 && bspd < 480) terms.approach_ball += sc * 0.005 * Math.max(-3, Math.min(3, dPrev - dist));
    }
    if (canonBx > HALF_W) terms.opp_half_push += sc * 0.007 * Math.max(0, canonVx / BALL_MAX_V);
  }

  let total = 0;
  for (const k of REWARD_TERM_NAMES) total += terms[k];
  terms.total = total;
  return { total, terms, nextCenterIdle, nextGoalThreat };
}
