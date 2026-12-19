import fs from 'node:fs';
import path from 'node:path';
import { WdbEngine, PPM, findBallIdx } from '../sim/wdb_engine.mjs';
import { WdbPolicy } from '../sim/policy.mjs';
import {
  WIDTH, ACTION_TABLE_V1, ACTION_TABLE_V2, OBS_SIZE, ObsV3Tracker, buildObsForSize,
  mirrorBits, TEAM_RED, TEAM_BLUE, LEFT, RIGHT, UP, DOWN, HEAVY, GRAPPLE,
} from '../sim/features.mjs';
import { REWARD_TERM_NAMES, emptyRewardBreakdown, stepReward } from '../sim/reward.mjs';
import { loadTapeBook, expectedBallAt, JsRuleBoss, JsTapeBoss, JsBaiterBoss } from '../sim/scripted_bots.mjs';

const K = Number(process.argv[2] || 16);
const NO_RAYS = process.argv.includes('--no-rays');
const ACTIVE_OBS_SIZE = NO_RAYS ? 316 : OBS_SIZE;
const REC_BYTES = ACTIVE_OBS_SIZE * 4 + 4 + 1 + 1 + 1 + 2 + 2 + 1;
const MAX_STEPS = 1200;

const JITTER_DOC = JSON.parse(fs.readFileSync(new URL('../contracts/jitter_v1.json', import.meta.url), 'utf8'));
const jsArgIdx = process.argv.indexOf('--jitter-stage');
const JITTER_STAGE = jsArgIdx >= 0 ? Number(process.argv[jsArgIdx + 1]) : Number(JITTER_DOC.defaultTrainStage ?? 0);
const JITTER_CFG = JITTER_DOC.stages[String(JITTER_STAGE)] || JITTER_DOC.stages['0'];
function jitterStateForObs(st, ballIdx, rng) {
  const bp = JITTER_CFG.pre_extract_ball_pos_px, dp = JITTER_CFG.pre_extract_disc_pos_px;
  const bv = JITTER_CFG.pre_extract_ball_vel_px_s, dv = JITTER_CFG.pre_extract_disc_vel_px_s, rp = JITTER_CFG.pre_extract_rope_px;
  if (!(bp || dp || bv || dv || rp)) return st;
  const u = (amp) => (rng() * 2 - 1) * amp;
  const bx = st.ball.x + u(bp), by = st.ball.y + u(bp);
  const discs = {};
  for (const k of Object.keys(st.discs)) {
    const d = st.discs[k];
    if (!d) { discs[k] = null; continue; }
    if (!d.alive) { discs[k] = { ...d }; continue; }
    discs[k] = { ...d, x: d.x + u(dp), y: d.y + u(dp), xv: d.xv + u(dv), yv: d.yv + u(dv), rope: Array.isArray(d.rope) ? [d.rope[0] + u(rp), d.rope[1] + u(rp)] : null };
  }
  const phys = st.physics ? { ...st.physics, bodies: st.physics.bodies.map((b, idx) => (idx === ballIdx && b ? { ...b, p: [bx / PPM, by / PPM] } : b)) } : null;
  return { ...st, ball: { x: bx, y: by, xv: st.ball.xv + u(bv), yv: st.ball.yv + u(bv) }, discs, physics: phys };
}


const tapeFile = path.resolve('train_pool/kickoff_tapes.json');
const BOOK = loadTapeBook(tapeFile);
const { ALL_TAPES, SIM_TAPES } = BOOK;


function mirrorRawState(snap, ballIdx) {
  const m = structuredClone(snap);
  const bb = ballIdx >= 0 ? m.physics?.bodies?.[ballIdx] : null;
  const W_M = WIDTH / PPM;
  if (bb) { bb.p[0] = W_M - bb.p[0]; bb.lv[0] = -bb.lv[0]; bb.av = -(bb.av || 0); }
  const d0 = m.discs?.[0], d1 = m.discs?.[1];
  const flipD = (d, tm) => d ? ({ ...d, x: W_M - d.x, xv: -d.xv, sx: W_M - (d.sx ?? d.x), sxv: -(d.sxv ?? d.xv), team: tm, swing: null }) : d;
  if (m.discs) { m.discs[0] = flipD(d1, TEAM_RED); m.discs[1] = flipD(d0, TEAM_BLUE); }
  return m;
}


function makeRng(seed) {
  let s = (seed >>> 0) || 1;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
function withRng(rng, fn) {
  const orig = Math.random;
  Math.random = rng;
  try { return fn(); } finally { Math.random = orig; }
}
const STARTUP_RNG = makeRng(42069);

const BACKPLAY_STATES = [];
const DEFENSE_STATES = [];
withRng(STARTUP_RNG, () => {
  const genEng = new WdbEngine(), chkEng = new WdbEngine();
  const rb0 = new JsRuleBoss(true, true, 1, true, false, BOOK);
  const rb1 = new JsRuleBoss(true, true, 1, false, false, BOOK);
  for (let gi = 0; gi < 40 && BACKPLAY_STATES.length < 140; gi++) {
    genEng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 7000 + gi, { skipCountdown: true });
    rb0.reset(); rb1.reset();
    const tape = (gi % 3 === 0 && SIM_TAPES.length) ? SIM_TAPES[gi % SIM_TAPES.length] : null;
    for (let t = 0; t < 240; t++) {
      const st = genEng.getState();
      const b1 = tape && t < tape.canon.length ? tape.canon[t] : rb1.act(st, 1, 0, t);
      const b0 = rb0.act(st, 0, 1, t);
      const res = genEng.step({ '0': b0, '1': b1 }, 1);
      if (res.winner !== null) break;
      const d0 = res.state.discs['0'], d1 = res.state.discs['1'], bb = res.state.ball;
      if (t >= 35 && (t % 16 === 0) && d0?.alive && d1?.alive && Math.hypot(bb.xv, bb.yv) >= 100) {
        BACKPLAY_STATES.push(structuredClone(genEng.state));
      }
    }
  }
  for (let ti = 0; ti < SIM_TAPES.length && DEFENSE_STATES.length < 120; ti++) {
    const tape = SIM_TAPES[ti];
    genEng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 8100 + ti, { skipCountdown: true });
    let captured = 0;
    for (let t = 0; t < tape.canon.length && captured < 2; t++) {
      const res = genEng.step({ '0': mirrorBits(tape.canon[t]), '1': 0 }, 1);
      if (res.winner !== null) break;
      const b = res.state.ball, d0 = res.state.discs['0'];
      if (t >= 20 && d0?.alive && !d0.holdingBall && b.xv < -115 && b.x > 110 && b.x < 420) {
        const snap = structuredClone(genEng.state);
        const defX = Math.max(55, Math.min(265, b.x - 75 - Math.random() * 80));
        if (Math.hypot(defX - b.x, 463 - b.y) >= 62 && snap.discs[1]) {
          snap.discs[1].x = defX / PPM; snap.discs[1].y = 463 / PPM;
          snap.discs[1].xv = 0; snap.discs[1].yv = 0;
          snap.discs[1].a1 = false; snap.discs[1].a1a = 1000; snap.discs[1].swing = null; snap.discs[1].ds = 0;
          chkEng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 1, { initialState: structuredClone(snap) });
          const rchk = chkEng.step({ '0': 0, '1': 0 }, 1);
          if (rchk.winner === null && rchk.state.discs['1']?.alive) { DEFENSE_STATES.push(snap); captured++; }
        }
      }
    }
  }
  for (let si = 0; si < 160 && DEFENSE_STATES.length < 220; si++) {
    genEng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 9100 + si, { skipCountdown: true });
    const raw = structuredClone(genEng.state);
    const bi = genEng.ballIdx, bb = raw.physics?.bodies?.[bi];
    if (!bb || !raw.discs[1] || !raw.discs[0]) continue;
    const kind = si % 4;
    let bx, by, bvx, bvy, defX;
    if (kind === 0) { bx = 75 + Math.random() * 165; by = 462.5; bvx = -(95 + Math.random() * 240); bvy = 0; defX = Math.random() < 0.45 ? Math.max(30, bx - 45 - Math.random() * 40) : Math.min(280, bx + 65 + Math.random() * 60); }
    else if (kind === 1) { bx = 160 + Math.random() * 180; by = 220 + Math.random() * 190; bvx = -(180 + Math.random() * 240); bvy = -60 + Math.random() * 150; defX = 80 + Math.random() * 160; }
    else if (kind === 2) { bx = 60 + Math.random() * 160; by = 50 + Math.random() * 150; bvx = -(60 + Math.random() * 180); bvy = 80 + Math.random() * 180; defX = 50 + Math.random() * 160; }
    else { bx = 42 + Math.random() * 70; by = 350 + Math.random() * 112; bvx = -(70 + Math.random() * 140); bvy = -30 + Math.random() * 70; defX = bx + 55 + Math.random() * 65; }
    if (Math.hypot(defX - bx, 463 - by) < 62) continue;
    bb.p[0] = bx / PPM; bb.p[1] = by / PPM; bb.lv[0] = bvx / PPM; bb.lv[1] = bvy / PPM;
    raw.discs[1].x = defX / PPM; raw.discs[1].y = 463 / PPM; raw.discs[1].xv = 0; raw.discs[1].yv = 0;
    raw.discs[1].a1 = false; raw.discs[1].a1a = 1000; raw.discs[1].swing = null; raw.discs[1].ds = 0;
    raw.discs[0].x = (420 + Math.random() * 140) / PPM; raw.discs[0].y = 463 / PPM;
    raw.discs[0].xv = 0; raw.discs[0].yv = 0; raw.discs[0].swing = null;
    chkEng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 1, { initialState: structuredClone(raw) });
    const rchk = chkEng.step({ '0': 0, '1': 0 }, 1);
    if (rchk.winner === null && rchk.state.discs['1']?.alive && rchk.state.discs['0']?.alive) DEFENSE_STATES.push(raw);
  }
});

const MODE_IDLE = 0, MODE_EASY = 1, MODE_MED = 2, MODE_HARD = 3, MODE_TAPE = 4, MODE_SP = 5, MODE_TAPEBOSS = 6, MODE_AGGRO = 7;
const TIER_MIX = {
  0: [[MODE_IDLE, 1.0]],
  1: [[MODE_EASY, 0.80], [MODE_IDLE, 0.20]],
  2: [[MODE_MED,  0.75], [MODE_EASY, 0.25]],
  3: [[MODE_HARD, 0.30], [MODE_TAPE, 0.25], [MODE_TAPEBOSS, 0.15], [MODE_AGGRO, 0.10], [MODE_SP, 0.15], [MODE_MED, 0.05]],
  4: [[MODE_SP,   0.50], [MODE_TAPE, 0.20], [MODE_TAPEBOSS, 0.12], [MODE_HARD, 0.08], [MODE_AGGRO, 0.05], [MODE_MED, 0.05]],
  8: [[MODE_HARD, 0.50], [MODE_TAPE, 0.50]],
  9: [[MODE_TAPE, 1.0]],
  10: [[MODE_SP,  1.0]],
  11: [[MODE_SP,  1.0]],
  12: [[MODE_HARD, 1.0]],
};
const SHAPING_SCALE = { 0: 1.0, 1: 0.75, 2: 0.45, 3: 0.35, 4: 0.25 };

let currentTier = 3;
let poolList = [];
const poolCache = new Map();
let tapeWeights = SIM_TAPES.map(() => 1.0);

const decompSum = emptyRewardBreakdown();
let decompEpisodes = 0;
const telemetry = { defense_blue_resets: 0, defense_red_resets: 0, tape_episodes: 0, tape_aborts: 0, ball_left_flips: 0 };

function reloadPool(cfg) {
  const dir = cfg.dir, weights = cfg.weights || {};
  if (!dir || !fs.existsSync(dir)) { poolList = []; return; }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  const next = [];
  for (const fn of files) {
    const fp = path.join(dir, fn);
    const mt = fs.statSync(fp).mtimeMs;
    let c = poolCache.get(fp);
    if (!c || mt > c.mt) { c = { mt, pol: WdbPolicy.fromFile(fp) }; poolCache.set(fp, c); }
    next.push({ name: fn, weight: Math.max(0.05, Number(weights[fn] ?? 1.0)), policy: c.pol });
  }
  poolList = next;
}

class SlotEnv {
  constructor() {
    this.eng = new WdbEngine();
    this.selfTracker = new ObsV3Tracker({ includeRays: !NO_RAYS });
    this.oppTracker = new ObsV3Tracker();
    this.easyBoss = new JsRuleBoss(false, false, 3, false, false, BOOK);
    this.medBoss  = new JsRuleBoss(false, false, 1, false, false, BOOK);
    this.hardBoss = new JsRuleBoss(true,  true,  1, false, true,  BOOK);
    this.evalHardBoss = new JsRuleBoss(true, true, 1, false, false, BOOK);
    this.aggroBoss = new JsRuleBoss(true, true,  1, true,  false, BOOK);
    this.tapeBoss = new JsTapeBoss(BOOK);
    this.activeBoss = this.hardBoss;
    this.mode = MODE_HARD; this.oppIdx = -1; this.oppPolicy = null; this.oppTemp = 0.65;
    this.tape = null; this.tapeIdx = -1; this.tapeBroken = false;
    this.mirror = false; this.selfId = 1; this.oppId = 0; this.selfTeam = TEAM_BLUE; this.oppTeam = TEAM_RED;
    this.steps = 0; this.activeSteps = 0; this.centerIdleTicks = 0; this.wasGoalThreat = false;
    this.lagTicks = 0; this.actQueue = []; this.lastSentBits = 0; this.oppLastSentBits = 0;
    this.epTerms = emptyRewardBreakdown();
    this.state = null; this.rng = makeRng(1); this.useDefense = false; this.prevBallLeft = 0;
  }
  reset(seed) {
    this.rng = makeRng(seed);
    return withRng(this.rng, () => this._resetInner(seed));
  }
  _resetInner(seed) {
    this.steps = 0; this.activeSteps = 0; this.centerIdleTicks = 0; this.wasGoalThreat = false;
    this.epTerms = emptyRewardBreakdown();
    this.selfTracker.reset(); this.oppTracker.reset();
    this.easyBoss.reset(); this.medBoss.reset(); this.hardBoss.reset();
    this.evalHardBoss.reset(); this.aggroBoss.reset(); this.tapeBoss.reset();
    this.tape = null; this.tapeIdx = -1; this.tapeBroken = false; this.oppIdx = -1; this.oppPolicy = null;

    const isTrain = currentTier < 8;
    const useDefense = (currentTier === 12 && DEFENSE_STATES.length)
      || (isTrain && currentTier >= 3 && DEFENSE_STATES.length && Math.random() < 0.25);

    this.mirror = (Math.random() < 0.5);
    this.useDefense = useDefense;
    this.selfTeam = this.mirror ? TEAM_RED : TEAM_BLUE;
    this.oppTeam = this.mirror ? TEAM_BLUE : TEAM_RED;
    this.selfId = this.selfTeam === TEAM_RED ? 0 : 1;
    this.oppId = 1 - this.selfId;

    if (currentTier === 11) this.lagTicks = 2;
    else if (currentTier >= 8) this.lagTicks = 0;
    else if (currentTier >= 3) this.lagTicks = [0, 1, 2, 2, 3, 3][Math.floor(Math.random() * 6)];
    else this.lagTicks = 0;
    this.actQueue = new Array(this.lagTicks).fill(0);
    this.lastSentBits = 0; this.oppLastSentBits = 0;

    const mix = TIER_MIX[currentTier] || TIER_MIX[4];
    let r = Math.random(), chosen = mix[mix.length - 1][0];
    for (const [m, p] of mix) { r -= p; if (r <= 0) { chosen = m; break; } }
    if (useDefense && chosen === MODE_TAPE) chosen = MODE_HARD;

    if (chosen === MODE_SP) {
      if (poolList.length) {
        let tot = 0; for (const it of poolList) tot += it.weight;
        let rp = Math.random() * tot, idx = poolList.length - 1;
        for (let i = 0; i < poolList.length; i++) { rp -= poolList[i].weight; if (rp <= 0) { idx = i; break; } }
        this.oppIdx = idx; this.oppPolicy = poolList[idx].policy;
        this.oppTemp = currentTier >= 8 ? 0.0 : (Math.random() < 0.30 ? 0.0 : 0.65);
      } else chosen = MODE_HARD;
    }
    if (chosen === MODE_TAPE && !SIM_TAPES.length) chosen = MODE_HARD;
    this.mode = chosen;

    if (chosen === MODE_TAPE) {
      if (currentTier >= 8 || tapeWeights.length !== SIM_TAPES.length) this.tapeIdx = Math.floor(Math.random() * SIM_TAPES.length);
      else {
        let tot = 0; for (let i = 0; i < SIM_TAPES.length; i++) tot += (tapeWeights[i] || 1.0);
        let rp = Math.random() * tot, pick = SIM_TAPES.length - 1;
        for (let i = 0; i < SIM_TAPES.length; i++) { rp -= (tapeWeights[i] || 1.0); if (rp <= 0) { pick = i; break; } }
        this.tapeIdx = pick;
      }
      this.tape = SIM_TAPES[this.tapeIdx];
      this.activeBoss = currentTier >= 8 ? this.evalHardBoss : this.hardBoss;
    }
    else if (chosen === MODE_EASY) this.activeBoss = this.easyBoss;
    else if (chosen === MODE_MED) this.activeBoss = this.medBoss;
    else if (chosen === MODE_AGGRO) this.activeBoss = this.aggroBoss;
    else if (chosen === MODE_TAPEBOSS) this.activeBoss = this.tapeBoss;
    else this.activeBoss = currentTier >= 8 ? this.evalHardBoss : this.hardBoss;

    const useBackplay = !useDefense && isTrain && currentTier >= 2 && chosen !== MODE_TAPE && BACKPLAY_STATES.length && Math.random() < 0.18;
    if (useDefense) {
      const snap = DEFENSE_STATES[Math.floor(Math.random() * DEFENSE_STATES.length)];
      const initSt = this.mirror ? mirrorRawState(snap, findBallIdx(snap)) : structuredClone(snap);
      this.eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seed, { initialState: initSt });
      this.eng.winner = null; this.eng.frame = 0; this.eng.lastBits = {};
      if (this.mirror) telemetry.defense_red_resets++; else telemetry.defense_blue_resets++;
      this.state = this.eng.getState();
    } else if (useBackplay) {
      const snap = BACKPLAY_STATES[Math.floor(Math.random() * BACKPLAY_STATES.length)];
      this.eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seed, { initialState: structuredClone(snap) });
      this.eng.winner = null; this.eng.frame = 0; this.eng.lastBits = {};
      this.state = this.eng.getState();
    } else if (isTrain && chosen !== MODE_TAPE && Math.random() < 0.15) {
      this.eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seed, { skipCountdown: false });
      const skip = 55 + Math.floor(Math.random() * 30);
      const res = this.eng.step({ '0': 0, '1': 0 }, skip);
      this.eng.frame = 0;
      this.state = res.state;
    } else {
      this.state = this.eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seed, { skipCountdown: true });
    }
    const allowJitter = isTrain && JITTER_STAGE > 0 && (chosen !== MODE_TAPE || JITTER_CFG.jitter_tape_kickoffs);
    if (allowJitter && !useDefense && !useBackplay) {
      const u = (amp) => (this.rng() * 2 - 1) * amp;
      if (JITTER_CFG.reset_disc_x_px > 0) {
        if (this.eng.state?.discs?.[this.selfId]) this.eng.state.discs[this.selfId].x += u(JITTER_CFG.reset_disc_x_px) / PPM;
        if (this.eng.state?.discs?.[this.oppId]) this.eng.state.discs[this.oppId].x += u(JITTER_CFG.reset_disc_x_px) / PPM;
      }
      if (JITTER_CFG.reset_ball_x_px > 0 && this.eng.ballIdx >= 0 && this.eng.state?.physics?.bodies?.[this.eng.ballIdx]) {
        this.eng.state.physics.bodies[this.eng.ballIdx].p[0] += u(JITTER_CFG.reset_ball_x_px) / PPM;
      }
      this.state = this.eng.getState();
    }
    const ob0State = allowJitter ? jitterStateForObs(this.state, this.eng.ballIdx, this.rng) : this.state;
    const ob0 = this.selfTracker.observe(ob0State, this.selfId, this.oppId, this.mirror, 0);
    this.prevBallLeft = ob0[28];
    return ob0;
  }
  step(actionIdx, outBuf, off) {
    return withRng(this.rng, () => this._stepInner(actionIdx, outBuf, off));
  }
  _stepInner(actionIdx, outBuf, off) {
    this.steps++;
    const prev = this.state;
    const inCd = prev.ftu >= 0;
    if (!inCd) this.activeSteps++;

    const rawBits = ACTION_TABLE_V2[actionIdx] ?? 0;
    this.lastSentBits = inCd ? 0 : rawBits;
    let execRaw = rawBits;
    if (this.lagTicks > 0) {
      this.actQueue.push(inCd ? 0 : rawBits);
      execRaw = this.actQueue.shift();
    }
    const botBits = (inCd || !execRaw) ? 0 : (this.mirror ? mirrorBits(execRaw) : execRaw);

    let oppBits = 0;
    if (!inCd) {
      const aStep = Math.max(0, this.activeSteps - 1);
      if (this.mode === MODE_IDLE) oppBits = 0;
      else if (this.mode === MODE_SP && this.oppPolicy) {
        const trk = (this.oppPolicy.obsSize === OBS_SIZE || this.oppPolicy.obsSize === 316) ? this.oppTracker : null;
        const oppObs = buildObsForSize(this.oppPolicy.obsSize, prev, trk, this.oppId, this.selfId, !this.mirror, this.oppLastSentBits);
        const oppRaw = this.oppPolicy.actRawBits(oppObs, this.oppTemp, this.rng);
        this.oppLastSentBits = oppRaw;
        oppBits = (!this.mirror) ? mirrorBits(oppRaw) : oppRaw;
      } else if (this.mode === MODE_TAPE && !this.tapeBroken && this.tape && aStep < this.tape.canon.length) {
        const tr = this.tape.canon[aStep];
        oppBits = this.oppTeam === TEAM_RED ? mirrorBits(tr) : tr;
      } else {
        oppBits = this.activeBoss.act(prev, this.oppId, this.selfId, aStep);
      }
    }

    const res = this.eng.step({ [String(this.selfId)]: botBits, [String(this.oppId)]: oppBits }, 1);
    const curr = res.state, winner = res.winner;
    this.state = curr;

    if (!inCd && this.mode === MODE_TAPE && !this.tapeBroken && this.tape) {
      const exp = expectedBallAt(this.tape.traj, Math.max(0, this.activeSteps - 1));
      if (exp) {
        const bn = curr.ball, bxc = this.oppTeam === TEAM_RED ? WIDTH - bn.x : bn.x;
        if (Math.hypot(bxc - exp[0], bn.y - exp[1]) > 55) { this.tapeBroken = true; telemetry.tape_aborts++; }
      }
    }

    const sc = SHAPING_SCALE[currentTier] ?? 0.25;
    const rwRes = stepReward({
      prev, curr, winner, selfId: this.selfId, selfTeam: this.selfTeam, oppTeam: this.oppTeam,
      mirror: this.mirror, execRaw, activeSteps: this.activeSteps,
      centerIdleTicks: this.centerIdleTicks, wasGoalThreat: this.wasGoalThreat, sc,
    });
    this.centerIdleTicks = rwRes.nextCenterIdle;
    this.wasGoalThreat = rwRes.nextGoalThreat;
    for (const k of REWARD_TERM_NAMES) this.epTerms[k] += rwRes.terms[k];
    this.epTerms.total += rwRes.total;

    const done = winner !== null || this.steps >= MAX_STEPS;
    if (done) {
      for (const k of REWARD_TERM_NAMES) decompSum[k] += this.epTerms[k];
      decompSum.total += this.epTerms.total;
      decompEpisodes++;
      if (this.mode === MODE_TAPE) telemetry.tape_episodes++;
    }
    const winCode = winner === this.selfTeam ? 1 : (winner === this.oppTeam ? 0 : -1);
    const doneMode = this.mode, doneOpp = this.oppIdx, doneTape = this.tapeIdx;
    const nextObs = done
      ? this.reset(((this.rng() * 1e9) | 0) + 1)
      : this.selfTracker.observe((currentTier < 8 && JITTER_STAGE > 0 && (this.mode !== MODE_TAPE || JITTER_CFG.jitter_tape_kickoffs)) ? jitterStateForObs(curr, this.eng.ballIdx, this.rng) : curr, this.selfId, this.oppId, this.mirror, this.lastSentBits);
    if (!done && nextObs[28] !== this.prevBallLeft) { telemetry.ball_left_flips++; this.prevBallLeft = nextObs[28]; }

    for (let i = 0; i < ACTIVE_OBS_SIZE; i++) outBuf.writeFloatLE(nextObs[i], off + i * 4);
    const metaOff = off + ACTIVE_OBS_SIZE * 4;
    outBuf.writeFloatLE(rwRes.total, metaOff);
    outBuf.writeUInt8(done ? 1 : 0, metaOff + 4);
    outBuf.writeInt8(winCode, metaOff + 5);
    outBuf.writeUInt8(doneMode, metaOff + 6);
    outBuf.writeInt16LE(doneOpp, metaOff + 7);
    outBuf.writeInt16LE(doneTape, metaOff + 9);
  }
}

const envs = Array.from({ length: K }, () => new SlotEnv());
const outBuf = Buffer.allocUnsafe(K * REC_BYTES);

let pending = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  while (pending.length >= 1) {
    const cmd = pending[0];
    if (cmd === 1) {
      if (pending.length < 6) break;
      currentTier = pending[1];
      const seed = pending.readUInt32LE(2);
      pending = pending.subarray(6);
      outBuf.fill(0);
      for (let i = 0; i < K; i++) {
        const obs = envs[i].reset(seed + i * 7919);
        const off = i * REC_BYTES;
        for (let j = 0; j < ACTIVE_OBS_SIZE; j++) outBuf.writeFloatLE(obs[j], off + j * 4);
      }
      process.stdout.write(outBuf);
    } else if (cmd === 2) {
      if (pending.length < 2) break;
      currentTier = pending[1];
      pending = pending.subarray(2);
    } else if (cmd === 3) {
      if (pending.length < 5) break;
      const len = pending.readUInt32LE(1);
      if (pending.length < 5 + len) break;
      reloadPool(JSON.parse(pending.subarray(5, 5 + len).toString('utf8')));
      pending = pending.subarray(5 + len);
    } else if (cmd === 4) {
      if (pending.length < 1 + K) break;
      for (let i = 0; i < K; i++) envs[i].step(pending[1 + i], outBuf, i * REC_BYTES);
      pending = pending.subarray(1 + K);
      process.stdout.write(outBuf);
    } else if (cmd === 5) {
      process.exit(0);
    } else if (cmd === 6) {
      if (pending.length < 5) break;
      const len = pending.readUInt32LE(1);
      if (pending.length < 5 + len) break;
      const arr = JSON.parse(pending.subarray(5, 5 + len).toString('utf8'));
      pending = pending.subarray(5 + len);
      if (Array.isArray(arr) && arr.length === SIM_TAPES.length) tapeWeights = arr;
    } else if (cmd === 7) {
      pending = pending.subarray(1);
      const payload = Buffer.from(JSON.stringify({ n_episodes: decompEpisodes, sums: decompSum, telemetry }), 'utf8');
      const hdr = Buffer.allocUnsafe(4);
      hdr.writeUInt32LE(payload.length, 0);
      process.stdout.write(Buffer.concat([hdr, payload]));
      for (const k of REWARD_TERM_NAMES) decompSum[k] = 0.0;
      decompSum.total = 0.0;
      decompEpisodes = 0;
      for (const k of Object.keys(telemetry)) telemetry[k] = 0;
    } else {
      process.exit(1);
    }
  }
});
