import fs from 'node:fs';
import { WIDTH, HALF_W, LEFT, RIGHT, UP, DOWN, HEAVY, GRAPPLE, TEAM_RED, mirrorBits } from './features.mjs';

const BALL_R = 12.5, FLOOR_Y = 475.0, CEIL_Y = 5.0, NET_Y0 = 324.5, NET_LEFT_X = 22.5, NET_RIGHT_X = 707.5;
const GROUND_VMAX = 120.0, ACCEL_DV = 4.80, GRAV_FREE = 8.04, GRAV_UP = 3.24, BALL_GRAV = 120.0;
const JUMP_MODES = [
  ['up10', -120.0, 0, 10, 0.0, UP],
  ['low_g', -135.0, 2, 2, 620.0, UP | GRAPPLE],
  ['high_g', -145.0, 2, 24, 620.0, UP | GRAPPLE],
  ['super2', -280.0, 2, 2, 640.0, UP | HEAVY | GRAPPLE],
];

export const SAFE_GOAL_TAPE_IDS = new Set([0, 3, 5, 7, 9, 11, 21, 22, 30, 35, 37, 43, 45, 47, 51, 52, 53, 54, 55, 58, 59, 60, 68, 76, 77, 78, 79, 80, 85, 86, 89, 90, 91, 96, 97, 98, 101]);
export function loadTapeBook(tapePath) {
  const resolved = (tapePath && fs.existsSync(tapePath))
    ? tapePath
    : (fs.existsSync('train_pool/kickoff_tapes.json') ? 'train_pool/kickoff_tapes.json' : null);
  const ALL_TAPES = resolved ? (JSON.parse(fs.readFileSync(resolved, 'utf8')).tapes || []) : [];
  const SIM_TAPES = ALL_TAPES.filter((t) => t.simVerified !== false);
  const CLIP_GRID = new Map();
  const KO_OPENERS = [];
  for (let ti = 0; ti < ALL_TAPES.length; ti++) {
    const t = ALL_TAPES[ti], traj = t.traj || [];
    for (const r of traj) {
      if (r[0] < t.canon.length - 14) {
        const key = `${Math.floor(r[5] / 60)},${Math.floor(r[6] / 60)}`;
        let arr = CLIP_GRID.get(key);
        if (!arr) { arr = []; CLIP_GRID.set(key, arr); }
        arr.push([ti, r[0] | 0, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]]);
      }
    }
    if (t.simVerified !== false && traj.length) {
      const b0 = traj[0];
      if (SAFE_GOAL_TAPE_IDS.has(ti)) {
        KO_OPENERS.push([ti, t.canon.length]);
      }
    }
  }
  return { ALL_TAPES, SIM_TAPES, CLIP_GRID, KO_OPENERS };
}

export function inNet(x, y, whose) {
  if (y < NET_Y0 - BALL_R * 0.5 || y > FLOOR_Y) return false;
  return whose === 'ours' ? (x <= NET_LEFT_X + BALL_R) : (x >= NET_RIGHT_X - BALL_R);
}

export function simFlight(bx, by, bvx, bvy, horizonS = 1.6) {
  const path = [[0, bx, by, bvx, bvy]];
  let x = bx, y = by, vx = bvx, vy = bvy;
  const dt = 1 / 30, n = Math.max(1, Math.round(horizonS / dt));
  for (let i = 1; i <= n; i++) {
    vy += BALL_GRAV * dt; x += vx * dt; y += vy * dt;
    if (y > FLOOR_Y - BALL_R) { y = FLOOR_Y - BALL_R; if (vy > 0) vy = 0; }
    else if (y < CEIL_Y + BALL_R) { y = CEIL_Y + BALL_R; if (vy < 0) vy = 0; }
    if (y < NET_Y0) {
      if (x < NET_LEFT_X + BALL_R) { x = NET_LEFT_X + BALL_R; if (vx < 0) vx = 0; }
      else if (x > NET_RIGHT_X - BALL_R) { x = NET_RIGHT_X - BALL_R; if (vx > 0) vx = 0; }
    }
    path.push([i * dt, x, y, vx, vy]);
    if (inNet(x, y, 'ours') || inNet(x, y, 'theirs')) break;
  }
  return path;
}

export function expectedBallAt(traj, fi) {
  if (!traj || !traj.length) return null;
  for (let idx = 0; idx < traj.length; idx++) {
    const row = traj[idx];
    if (row[0] >= fi) {
      if (idx === 0 || row[0] === fi) return [row[5], row[6]];
      const prev = traj[idx - 1], a = (fi - prev[0]) / Math.max(1, row[0] - prev[0]);
      return [prev[5] + a * (row[5] - prev[5]), prev[6] + a * (row[6] - prev[6])];
    }
  }
  const last = traj[traj.length - 1];
  return [last[5], last[6]];
}

const brakeDir = (vx) => (vx > 4 ? LEFT : vx < -4 ? RIGHT : 0);
const _toWorld = (isRed, bits) => (isRed ? mirrorBits(bits) : bits);

export class JsRuleBoss {
  constructor(enablePlaybook, rushKickoff, stride, aggro = false, randomDelay = false, book = null) {
    this.enablePlaybook = enablePlaybook; this.rushKickoff = rushKickoff; this.stride = Math.max(1, stride);
    this.aggro = aggro; this.randomDelay = randomDelay;
    this.book = book || { ALL_TAPES: [], SIM_TAPES: [], CLIP_GRID: new Map(), KO_OPENERS: [] };
    this.reset();
  }
  reset() {
    this.lastBits = 0; this.holdTicks = 0; this.grabStartDist = 0;
    this.noRegrabUntil = -1; this.ownThrowUntil = -1; this.jump = null; this.jumpT = 0;
    this.lastJumpEnd = -99; this.clipIdx = null; this.clipFrame = 0; this.koStop = null; this.clipCd = 0;
    this.rushDelay = (this.randomDelay && Math.random() < 0.35) ? (5 + Math.floor(Math.random() * 20)) : 0;
    this._shootHold = 0; this._shootCd = -1;
  }
  ballNearest(ox, oy, bx, by) {
    const dist = Math.hypot(bx - ox, by - oy), bd = dist - BALL_R;
    if (bd > 112 || dist < 36) return false;
    const od = Math.min(Math.max(0, FLOOR_Y - oy), Math.max(0, 365 - ox), Math.max(0, ox), Math.max(0, oy - CEIL_Y));
    return bd <= od - 4;
  }
  safePerpGrab(ox, oy, ovx, ovy, flight, t0, still) {
    const f0 = flight[Math.min(t0, flight.length - 1)], dist0 = Math.hypot(f0[1] - ox, f0[2] - oy);
    if (still && dist0 < 36) return false;
    const radV = ((f0[1] - ox) * (f0[3] - ovx) + (f0[2] - oy) * (f0[4] - ovy)) / Math.max(1, dist0);
    if (radV < -120 && dist0 < 84) return false;
    if (dist0 < 48 && radV < -35) return false;
    let inAir = oy < 454.5, mx = ox, my = oy, vx = ovx, vy = ovy;
    const dt = 1 / 30, end = Math.min(flight.length, t0 + 10);
    for (let i = t0 + 1; i < end; i++) {
      if (inAir) { vy += GRAV_FREE; my = Math.min(463, my + vy * dt); if (my >= 462.5) { vy = 0; inAir = false; } }
      mx = Math.max(12, Math.min(353, mx + vx * dt));
      if (Math.hypot(flight[i][1] - mx, flight[i][2] - my) - 24.5 < 9.0) return false;
    }
    return true;
  }
  simMotion(ox, oy, ovx, ovy, flight, h, holdTicks, jspec = null) {
    let onFloor = oy >= 454.5, vx = ovx, vy = ovy, mx = ox, my = oy;
    if (jspec && onFloor) { vy = jspec[1]; onFloor = false; }
    const dt = 1 / 30, limit = Math.min(flight.length, 26), hut = jspec ? jspec[3] : 0;
    let minC = Math.hypot(flight[0][1] - mx, flight[0][2] - my) - 24.5;
    for (let i = 1; i < limit; i++) {
      if (i <= holdTicks && h !== 0) vx += h * ACCEL_DV;
      else vx = vx > 0 ? Math.max(0, vx - ACCEL_DV) : Math.min(0, vx + ACCEL_DV);
      if (onFloor) vx = Math.max(-GROUND_VMAX, Math.min(GROUND_VMAX, vx));
      mx = Math.max(12, Math.min(353, mx + vx * dt));
      if (!onFloor) {
        vy += (jspec && i <= hut) ? GRAV_UP : GRAV_FREE; my += vy * dt;
        if (my >= 462.5) { my = 463; vy = 0; onFloor = true; } else if (my < 17) { my = 17; vy = 0; }
      }
      const c = Math.hypot(flight[i][1] - mx, flight[i][2] - my) - 24.5;
      if (c < minC) minC = c;
    }
    return minC;
  }
  planInterceptJump(ox, oy, ovx, flight, stamina, deadline, still) {
    const killM = still ? 6.5 : 10.0, dt = 1 / 30;
    let best = null;
    for (let ij = 0; ij < JUMP_MODES.length; ij++) {
      const [jname, vy0, bt, hut, minSt, jbits] = JUMP_MODES[ij];
      if (stamina < minSt) continue;
      for (const dh of [0, -1, 1]) {
        let mx = ox, my = oy, vx = ovx, vy = vy0, found = null;
        for (let i = 1; i < Math.min(flight.length, 42); i++) {
          const [t, bx, by] = flight[i]; if (t > deadline) break;
          if (i > bt && dh !== 0) vx += dh * ACCEL_DV;
          mx = Math.max(12, Math.min(353, mx + vx * dt)); vy += i <= hut ? GRAV_UP : GRAV_FREE; my += vy * dt;
          if (my >= 462.5) break; if (my < 17) { my = 17; vy = 0; }
          if (jname === 'super2' && by > 380 && i > 6) continue;
          const dist = Math.hypot(bx - mx, by - my); if (dist - 24.5 < killM) break;
          if (i >= bt + 3) {
            const bd = dist - BALL_R, od = Math.min(Math.max(0, FLOOR_Y - my), Math.max(0, 365 - mx), Math.max(0, mx), Math.max(0, my - CEIL_Y));
            if (bd <= 110 && dist >= (still ? 38 : 44) && bd <= od - 4 && this.safePerpGrab(mx, my, vx, vy, flight, i, still)) {
              found = [t, my < by - 35 ? -0.1 : 0]; break;
            }
          }
        }
        if (!found) continue;
        const cost = found[0] + ij * 0.03 + (dh !== 0 ? 0.01 : 0) + found[1];
        if (!best || cost < best.cost) best = { type: jname, vy0, bt, hut, jbits, dh, t: found[0], cost };
      }
    }
    return best;
  }
  airSteer(ox, oy, ovx, ovy, flight, still, holdUp) {
    const killM = still ? 9.5 : 11.0, dt = 1 / 30, limit = Math.min(flight.length, 16);
    let bestH = 0, bestSc = -1e9;
    for (const h of [0, -1, 1]) {
      let x = ox, y = oy, vx = ovx, vy = ovy, minC = 1e9, sc = null;
      for (let i = 1; i < limit; i++) {
        const [t, bx, by] = flight[i]; if (h !== 0) vx += h * ACCEL_DV;
        vy += holdUp ? GRAV_UP : GRAV_FREE; x = Math.max(12, Math.min(353, x + vx * dt)); y = Math.min(463, y + vy * dt);
        const d = Math.hypot(bx - x, by - y); minC = Math.min(minC, d - 24.5); if (minC < killM) break;
        const bd = d - BALL_R, od = Math.min(Math.max(0, FLOOR_Y - y), Math.max(0, 365 - x), Math.max(0, x), Math.max(0, y - CEIL_Y));
        if (sc === null && bd <= 110 && d >= 44 && bd <= od - 4 && this.safePerpGrab(x, y, vx, vy, flight, i, still)) sc = 500 - 100 * t;
      }
      if (minC < killM) continue;
      if (sc === null) { const [, bxE, byE] = flight[limit - 1]; sc = -Math.hypot(bxE - x, Math.max(40, byE - 60) - y) * 0.5 + Math.min(minC, 40) * 0.4; }
      if (sc > bestSc) { bestSc = sc; bestH = h; }
    }
    return bestH;
  }
  releaseValue(bx, by, bvx, bvy, meX, meY, meVx, meVy, ex, ey) {
    let v = -100, crossed = false, mx = meX, my = meY, mvx = meVx, mvy = meVy, inAir = my < 454.5;
    const dt = 1 / 30;
    for (const [t, qx, qy, qvx, qvy] of simFlight(bx, by, bvx, bvy, 1.5)) {
      if (t > 0) {
        mvx = mvx > 0 ? Math.max(0, mvx - ACCEL_DV) : Math.min(0, mvx + ACCEL_DV);
        mx = Math.max(12, Math.min(353, mx + mvx * dt));
        if (inAir) { mvy += GRAV_FREE; my = Math.min(463, my + mvy * dt); if (my >= 462.5) { inAir = false; mvy = 0; } }
      }
      if (inNet(qx, qy, 'ours')) return -1000;
      if (t < 0.9 && Math.hypot(qx - mx, qy - my) - 24.5 < 10) return -1000;
      if (inNet(qx, qy, 'theirs')) return Math.max(v, 1000 - t * 100);
      if (qx > 385) {
        if (!crossed) { crossed = true; v = Math.max(v, 100); }
        const sp = Math.hypot(qvx, qvy);
        if (qx > 460 && sp > 150) v = Math.max(v, 320);
        const dE = Math.hypot(qx - ex, qy - ey);
        if (dE < 65) v = Math.max(v, 320 + 500 * (1 - dE / 65) * (1 - Math.min(1, t / 0.7)) * Math.min(1, sp / 250));
      } else if (crossed) return v - 200;
    }
    return v;
  }
  planRelease(ox, oy, ovx, ovy, bx, by, bvx, bvy, ex, ey) {
    const rx = bx - ox, ry = by - oy, r = Math.hypot(rx, ry) || 1;
    const w = (rx * (bvy - ovy) - ry * (bvx - ovx)) / (r * r), th0 = Math.atan2(ry, rx);
    const nowV = this.releaseValue(bx, by, bvx, bvy, ox, oy, ovx, ovy, ex, ey);
    let bestV = nowV;
    for (const t of [0.06, 0.12, 0.20, 0.30, 0.42, 0.55]) {
      const th = th0 + w * t, mx = Math.max(12, Math.min(353, ox + ovx * t)), my = Math.min(463, oy + ovy * t + 120 * t * t);
      const v = this.releaseValue(mx + r * Math.cos(th), my + r * Math.sin(th), ovx - Math.sin(th) * w * r, ovy + Math.cos(th) * w * r, mx, my, ovx, ovy, ex, ey) - 140 * t;
      if (v > bestV) bestV = v;
    }
    return [nowV, bestV];
  }
  safetyLayer(ox, oy, ovx, ovy, flight, bits, stamina, still, stepNum) {
    const onFloor = oy >= 454.5, h = (bits & RIGHT ? 1 : 0) - (bits & LEFT ? 1 : 0), killM = still ? 6.5 : 10.5;
    const planned = this.simMotion(ox, oy, ovx, ovy, flight, h, 3);
    if (planned >= killM && !(ox < 57 && h < 0)) return bits;
    const bx0 = flight[0][1], away = bx0 > ox ? -1 : 1;
    let bestC = -1e9, bestH = 0;
    for (const hh of new Set([0, away, -away])) {
      let c = this.simMotion(ox, oy, ovx, ovy, flight, hh, 26);
      if (hh < 0 && ox < 60 && bx0 > ox) c -= 22;
      if (c > bestC) { bestC = c; bestH = hh; }
    }
    if (onFloor && bestC < killM + 10 && stepNum - this.lastJumpEnd > 8) {
      let bestJ = null;
      for (const spec of [JUMP_MODES[0], JUMP_MODES[1]]) {
        if (stamina < spec[4]) continue;
        for (const hh of new Set([0, away, -away])) {
          const jc = this.simMotion(ox, oy, ovx, ovy, flight, hh, 18, spec);
          if (jc > bestC + 3 && (!bestJ || jc > bestJ[0])) bestJ = [jc, spec, hh];
        }
      }
      if (bestJ) {
        const [, spec, hh] = bestJ;
        this.jump = { type: spec[0], vy0: spec[1], bt: spec[2], hut: spec[3], jbits: spec[5], dh: hh, grab: true };
        this.jumpT = 1; return spec[5];
      }
    }
    if (bestC > planned || (ox < 57 && h < 0)) return bestH === 0 ? brakeDir(ovx) : (bestH < 0 ? LEFT : RIGHT);
    return bits;
  }
  act(state, oppId, selfId, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)];
    if (!o || !o.alive) { this.reset(); return 0; }
    if (this.rushKickoff) {
      if (!this._shooter) this._shooter = new ShooterBot(this.book);
      if (stepNum === 0) this._shooter.reset();
      return this._shooter.act(state, oppId, selfId, stepNum);
    }
    if (this.stride > 1 && (stepNum % this.stride !== 0) && !o.holdingBall) return this.lastBits;
    const out = this._actCore(state, o, selfId, stepNum);
    this.lastBits = out; return out;
  }
  _actCore(state, o, selfId, stepNum) {
    const e = state.discs[String(selfId)] || {}, b = state.ball, isRed = o.team === TEAM_RED;
    const cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), ovy = o.yv;
    const bx = cx(b.x), by = b.y, bvx = cvx(b.xv), bvy = b.yv;
    const ex = e.alive ? cx(e.x) : 520, ey = e.alive ? e.y : 463;
    const stamina = o.stamina ?? 1000, onFloor = oy >= 454.5, holding = !!o.holdingBall;
    const dist = Math.hypot(bx - ox, by - oy);
    const { ALL_TAPES, CLIP_GRID, KO_OPENERS } = this.book;

    if (holding) {
      if (this.holdTicks === 0) this.grabStartDist = dist;
      this.holdTicks++; this.jump = null;
      if (dist > 154 || (this.holdTicks > 6 && dist > this.grabStartDist + 35)) { this.holdTicks = 0; return 0; }
      const doRel = (mb = 0) => { this.holdTicks = 0; this.noRegrabUntil = stepNum + 12; this.ownThrowUntil = stepNum + 45; return _toWorld(isRed, mb); };
      const radV = ((bx - ox) * (bvx - ovx) + (by - oy) * (bvy - ovy)) / Math.max(1, dist), bspd = Math.hypot(bvx, bvy);
      if ((dist < 38 && radV < -25) || dist < 30) return doRel((bx < ox ? RIGHT : LEFT) | (by > oy && oy < 452 ? UP : 0));
      const [nowV, bestV] = this.planRelease(ox, oy, ovx, ovy, bx, by, bvx, bvy, ex, ey);
      if (this.aggro && this.holdTicks >= 2 && (nowV >= 450 || (nowV >= 190 && bvx >= 180 && nowV >= bestV - 40))) return doRel(0);
      if (this.holdTicks >= 3 && (nowV >= 650 || (nowV >= 280 && bvx >= 250 && nowV >= bestV - 30))) return doRel(0);
      if (this.holdTicks >= 16 && nowV >= 160 && bvx >= 210) return doRel(0);
      if (this.holdTicks >= 28 && nowV >= 90 && bvx >= 150) return doRel(0);
      if (this.holdTicks >= 24 && bspd < 70 && dist >= 44 && radV > -15 && nowV > -900) return doRel(0);
      if ((stamina <= 560 || this.holdTicks > 55) && nowV > -900) return doRel(0);
      if (stamina <= 525 || this.holdTicks > 80) return doRel((bx < ox ? RIGHT : LEFT) | (by > oy && oy < 452 ? UP : 0));
      let bits = GRAPPLE;
      if (ox < 80) { bits |= RIGHT; if (oy < 452) bits |= UP; }
      else if (bx > ox + 15 && by > 360) { bits = GRAPPLE | LEFT | (oy > 340 ? UP : 0); }
      else {
        const dx = bx - ox, dy = by - oy, cross = dx * bvy - dy * bvx;
        let px, py;
        if (bspd < 45 || Math.abs(cross) < 1e-2) { [px, py] = bx >= ox ? [-dy, dx] : [dy, -dx]; if (by > 410) { px = 1; py = -1; } }
        else [px, py] = cross >= 0 ? [-dy, dx] : [dy, -dx];
        if (!(px < 0 && ox < 85)) bits |= px < 0 ? LEFT : RIGHT;
        if (py < 0 && oy < 452) bits |= UP;
        else if (py > 0 && by < oy - 20 && oy < 395) bits |= DOWN;
      }
      return _toWorld(isRed, bits);
    }

    this.holdTicks = 0;
    const flight = simFlight(bx, by, bvx, bvy, 1.6);
    const still = stepNum < 90 && Math.hypot(bvx, bvy) < 40;
    const ownThrow = stepNum < this.noRegrabUntil || (stepNum < this.ownThrowUntil && bvx > 55);
    const bn = this.ballNearest(ox, oy, bx, by);
    const minD = (still || Math.hypot(bvx, bvy) <= 120) ? 38 : 44;

    if (this.rushKickoff && stepNum === this.rushDelay && this.clipIdx === null && KO_OPENERS.length) {
      const pick = KO_OPENERS[Math.floor(Math.random() * KO_OPENERS.length)];
      this.clipIdx = pick[0]; this.koStop = pick[1]; this.clipFrame = 0;
    }
    if (this.clipCd > 0) this.clipCd--;

    if (this.clipIdx !== null) {
      const tape = ALL_TAPES[this.clipIdx], exp = expectedBallAt(tape.traj, this.clipFrame);
      const stopLim = this.koStop !== null ? this.koStop : tape.canon.length;
      if (this.clipFrame >= stopLim || (exp && Math.hypot(bx - exp[0], by - exp[1]) > 50)) {
        this.clipIdx = null; this.koStop = null; this.clipCd = 15;
      } else {
        const cb = tape.canon[this.clipFrame++];
        const hc = (cb & RIGHT ? 1 : 0) - (cb & LEFT ? 1 : 0);
        if (this.koStop === null && this.simMotion(ox, oy, ovx, ovy, flight, hc, 4) < 8) { this.clipIdx = null; this.koStop = null; this.clipCd = 20; }
        if (this.clipIdx !== null) return _toWorld(isRed, cb);
      }
    }

    if (this.enablePlaybook && !still && this.clipCd === 0 && CLIP_GRID.size && stepNum >= 50 && stepNum % 2 === 0 && stamina >= 680 && dist <= 200 && !ownThrow) {
      const bucket = CLIP_GRID.get(`${Math.floor(bx / 60)},${Math.floor(by / 60)}`);
      if (bucket) {
        let bestHit = null, bestSc = 1e9;
        for (const row of bucket) {
          const dp = Math.hypot(ox - row[2], oy - row[3]), db = Math.hypot(bx - row[6], by - row[7]);
          if (dp < 20 && db < 20 && Math.abs(ovx - row[4]) < 70 && Math.abs(bvx - row[8]) < 75 && Math.abs(bvy - row[9]) < 75 && dp + db < bestSc) {
            bestSc = dp + db; bestHit = [row[0], row[1]];
          }
        }
        if (bestHit) {
          this.clipIdx = bestHit[0]; this.clipFrame = bestHit[1]; this.koStop = null;
          return _toWorld(isRed, ALL_TAPES[this.clipIdx].canon[this.clipFrame++]);
        }
      }
    }

    if (!onFloor && (bx - ox) > 14 && dist >= 40 && dist <= 108 && (dist - BALL_R) < (FLOOR_Y - oy - 1.5) && (dist - BALL_R) < (Math.abs(365 - ox) - 1.5) && !ownThrow && stamina >= 600 && this.safePerpGrab(ox, oy, ovx, ovy, flight, 0, still)) {
      return _toWorld(isRed, GRAPPLE);
    }
    if (still && !ownThrow) {
      this.jump = null;
      const tx = 175;
      const dx = tx - ox, wv = Math.max(-GROUND_VMAX, Math.min(GROUND_VMAX, dx * 2.2));
      const b = onFloor ? (wv > ovx + 6 ? RIGHT : (wv < ovx - 6 ? LEFT : 0)) : 0;
      return _toWorld(isRed, this.safetyLayer(ox, oy, ovx, ovy, flight, b, stamina, still, stepNum));
    }

    if (this.jump) {
      const j = this.jump; this.jumpT++;
      let bits = 0; const holdUp = this.jumpT <= j.hut;
      if (this.jumpT <= j.bt) { bits = j.jbits; if (j.dh !== 0 && (j.type === 'super2' || j.type === 'high_g')) bits |= j.dh > 0 ? RIGHT : LEFT; }
      else {
        if (holdUp) bits |= UP;
        if (!onFloor) {
          if (j.grab && !ownThrow && this.jumpT > j.bt + 2 && bn && dist >= minD && stamina >= 540 && this.safePerpGrab(ox, oy, ovx, ovy, flight, 0, still)) {
            this.jump = null; this.lastJumpEnd = stepNum; return _toWorld(isRed, GRAPPLE);
          }
          const ha = this.airSteer(ox, oy, ovx, ovy, flight, still, holdUp);
          if (ha < 0) bits |= LEFT; else if (ha > 0) bits |= RIGHT;
        }
      }
      if ((onFloor && this.jumpT > j.bt + 4) || this.jumpT > 60) { this.jump = null; this.lastJumpEnd = stepNum; }
      return _toWorld(isRed, bits);
    }

    if (!onFloor && (bx <= 385 || stepNum < 75) && bn && dist >= minD && !ownThrow && stamina >= 540 && this.safePerpGrab(ox, oy, ovx, ovy, flight, 0, still)) {
      return _toWorld(isRed, GRAPPLE);
    }

    const hitGoalPt = flight.find((q) => inNet(q[1], q[2], 'ours'));
    const ours = bx <= (this.aggro ? 405 : 380) || stepNum < 50;
    const onTheirRope = !ours && Math.hypot(ex - bx, ey - by) < 140 && dist > 160;
    if (onFloor && !ownThrow && !onTheirRope && (ours || hitGoalPt || (bx <= 380 && bvx < -40)) && stepNum - this.lastJumpEnd > 8) {
      const plan = this.planInterceptJump(ox, oy, ovx, flight, stamina, hitGoalPt ? hitGoalPt[0] - 0.03 : 1.4, still);
      if (plan) { this.jump = { ...plan, grab: true }; this.jumpT = 1; return _toWorld(isRed, plan.jbits); }
    }

    let spotX = 190;
    if (hitGoalPt) {
      const cp = flight.find((q) => q[1] >= 90 && q[1] <= 260) || hitGoalPt;
      spotX = Math.max(75, Math.min(280, cp[1]));
      if (onFloor && cp[2] > 370 && cp[0] <= 0.48 && Math.abs(ox - spotX) < 70 && stepNum - this.lastJumpEnd > 8) {
        const spec = stamina >= 620 ? JUMP_MODES[1] : JUMP_MODES[0];
        if (this.simMotion(ox, oy, ovx, ovy, flight, 0, 12, spec) >= 10) {
          this.jump = { type: spec[0], vy0: spec[1], bt: spec[2], hut: spec[3], jbits: spec[5], dh: 0, grab: true };
          this.jumpT = 1; return _toWorld(isRed, spec[5]);
        }
      }
    } else if (ours && stepNum >= this.ownThrowUntil) spotX = Math.max(75, Math.min(this.aggro ? 330 : 308, bx - (this.aggro ? 48 : 58)));

    let bits = 0;
    if (onFloor) {
      const dx = spotX - ox, wantV = Math.max(-GROUND_VMAX, Math.min(GROUND_VMAX, dx * 2.2));
      if (Math.abs(dx) < 8 && Math.abs(ovx) < 8) bits = 0;
      else if (wantV > ovx + 6) bits = RIGHT;
      else if (wantV < ovx - 6) bits = LEFT;
    } else {
      const ha = this.airSteer(ox, oy, ovx, ovy, flight, still, false);
      if (ha < 0) bits = LEFT; else if (ha > 0) bits = RIGHT;
    }
    return _toWorld(isRed, this.safetyLayer(ox, oy, ovx, ovy, flight, bits, stamina, still, stepNum));
  }
}

export class JsTapeBoss {
  constructor(book = null) { this.book = book || { ALL_TAPES: [], SIM_TAPES: [], CLIP_GRID: new Map(), KO_OPENERS: [] }; this.fallback = new JsRuleBoss(true, false, 1, false, false, this.book); this.reset(); }
  reset() { this.fallback.reset(); this.clipIdx = null; this.clipFrame = 0; this.koStop = null; this.clipCd = 0; }
  act(state, oppId, selfId, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) { this.reset(); return 0; }
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), bx = cx(state.ball.x), by = state.ball.y, bvx = cvx(state.ball.xv), bvy = state.ball.yv;
    const dist = Math.hypot(bx - ox, by - oy), stamina = o.stamina ?? 1000;
    const { ALL_TAPES, CLIP_GRID, KO_OPENERS } = this.book;
    if (stepNum === 0 && this.clipIdx === null && KO_OPENERS.length) {
      const pick = KO_OPENERS[Math.floor(Math.random() * KO_OPENERS.length)];
      this.clipIdx = pick[0]; this.koStop = pick[1]; this.clipFrame = 0;
    }
    if (this.clipCd > 0) this.clipCd--;
    if (this.clipIdx !== null) {
      const tape = ALL_TAPES[this.clipIdx], exp = expectedBallAt(tape.traj, this.clipFrame), stopLim = this.koStop !== null ? this.koStop : tape.canon.length;
      if (this.clipFrame >= stopLim || (exp && Math.hypot(bx - exp[0], by - exp[1]) > 50)) { this.clipIdx = null; this.koStop = null; this.clipCd = 4; }
      else {
        const cb = tape.canon[this.clipFrame++], flight = simFlight(bx, by, bvx, bvy, 1.2), hc = (cb & RIGHT ? 1 : 0) - (cb & LEFT ? 1 : 0);
        if (this.koStop === null && this.fallback.simMotion(ox, oy, ovx, o.yv, flight, hc, 4) < 8) { this.clipIdx = null; this.koStop = null; this.clipCd = 6; }
        if (this.clipIdx !== null) return _toWorld(isRed, cb);
      }
    }
    if (this.clipCd === 0 && CLIP_GRID.size && stamina >= 600 && dist <= 250 && !o.holdingBall) {
      const gx = Math.floor(bx / 60), gy = Math.floor(by / 60);
      let bestHit = null, bestSc = 1e9;
      for (let dxG = -1; dxG <= 1; dxG++) for (let dyG = -1; dyG <= 1; dyG++) {
        const bucket = CLIP_GRID.get(`${gx + dxG},${gy + dyG}`); if (!bucket) continue;
        for (const row of bucket) {
          const dp = Math.hypot(ox - row[2], oy - row[3]), db = Math.hypot(bx - row[6], by - row[7]);
          if (dp < 36 && db < 36 && Math.abs(ovx - row[4]) < 95 && Math.abs(bvx - row[8]) < 105 && Math.abs(bvy - row[9]) < 105) {
            const scG = dp + db + 0.15 * Math.hypot(bvx - row[8], bvy - row[9]);
            if (scG < bestSc) { bestSc = scG; bestHit = [row[0], row[1]]; }
          }
        }
      }
      if (bestHit) { this.clipIdx = bestHit[0]; this.clipFrame = bestHit[1]; this.koStop = null; return _toWorld(isRed, ALL_TAPES[this.clipIdx].canon[this.clipFrame++]); }
    }
    return this.fallback.act(state, oppId, selfId, stepNum);
  }
}

export class JsBaiterBoss {
  constructor(book = null) { this.boss = new JsRuleBoss(true, false, 1, false, false, book); this.shooter = new ShooterBot(book); this.reset(); }
  reset() { this.boss.reset(); this.shooter.reset(); this.triggered = false; this.waitX = 145 + Math.random() * 105; this.baitWait = 45 + Math.floor(Math.random() * 90); }
  act(state, oppId, selfId, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) { this.reset(); return 0; }
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), bx = cx(state.ball.x), by = state.ball.y, bvx = cvx(state.ball.xv), bvy = state.ball.yv;
    if (!this.triggered && (Math.abs(bx - 365) > 20 || Math.hypot(bvx, bvy) > 45 || o.holdingBall || Math.hypot(bx - ox, by - oy) < 135 || stepNum > this.baitWait)) this.triggered = true;
    if (this.triggered) return this.shooter.act(state, oppId, selfId, stepNum);
    const flight = simFlight(bx, by, bvx, bvy, 1.2), goalX = this.waitX + 25 * Math.sin(stepNum * 0.08);
    let bits = 0;
    if (oy >= 454.5) {
      const wv = Math.max(-GROUND_VMAX, Math.min(GROUND_VMAX, (goalX - ox) * 2.0));
      if (wv > ovx + 6) bits = RIGHT; else if (wv < ovx - 6) bits = LEFT;
      if (stepNum % 47 === 0 && Math.random() < 0.35) bits |= UP;
    }
    return _toWorld(isRed, this.boss.safetyLayer(ox, oy, ovx, o.yv, flight, bits, o.stamina ?? 1000, true, stepNum));
  }
}

export class A1IdleGoalCamper { reset() {} act() { return 0; } }

export class A2BallCuller {
  constructor(book = null) { this.helper = new JsRuleBoss(false, false, 1, false, false, book); }
  reset() { this.helper.reset(); }
  act(state, oppId, _s, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), bx = cx(state.ball.x), by = state.ball.y, bvx = cvx(state.ball.xv), bvy = state.ball.yv;
    const flight = simFlight(bx, by, bvx, bvy, 1.4);
    const threat = flight.find((q) => inNet(q[1], q[2], 'ours'));
    const spotX = threat ? Math.max(45, Math.min(130, threat[1])) : (bx < 300 ? Math.max(48, Math.min(140, bx - 48)) : 75);
    let bits = 0;
    if (oy >= 454.5) {
      const wv = Math.max(-GROUND_VMAX, Math.min(GROUND_VMAX, (spotX - ox) * 2.4));
      if (wv > ovx + 6) bits = RIGHT; else if (wv < ovx - 6) bits = LEFT;
      if (threat && threat[0] < 0.65 && Math.abs(ox - spotX) < 55) bits |= UP;
    }
    return _toWorld(isRed, this.helper.safetyLayer(ox, oy, ovx, o.yv, flight, bits, o.stamina ?? 1000, false, stepNum) & ~GRAPPLE);
  }
}

export class A3WallHugger {
  constructor(book = null) { this.helper = new JsRuleBoss(false, false, 1, false, false, book); }
  reset() { this.helper.reset(); }
  act(state, oppId, _s, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), bx = cx(state.ball.x), by = state.ball.y, bvx = cvx(state.ball.xv), bvy = state.ball.yv;
    let bits = (bx < 110 && Math.hypot(bx - ox, by - oy) < 85) ? (RIGHT | (by < oy - 10 ? UP : 0)) : (ox > 48 ? LEFT : 0);
    return _toWorld(isRed, this.helper.safetyLayer(ox, oy, ovx, o.yv, simFlight(bx, by, bvx, bvy, 1.2), bits, o.stamina ?? 1000, false, stepNum) & ~GRAPPLE);
  }
}

export class ShooterBot {
  constructor(book = null) {
    this.book = book || { ALL_TAPES: [], SIM_TAPES: [], CLIP_GRID: new Map(), KO_OPENERS: [] };
    this.keeper = new KeeperBot(this.book);
    this.tapeIdx = null; this.tapeF = 0; this.aborted = false;
  }
  reset() {
    this.keeper.reset(); this.aborted = false;
    const ko = this.book.KO_OPENERS;
    this.tapeIdx = ko.length ? ko[Math.floor(Math.random() * ko.length)][0] : null;
    this.tapeF = 0;
  }
  act(state, oppId, selfId, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const bx = cx(state.ball.x), by = state.ball.y, ox = cx(o.x);
    if (!this.aborted && this.tapeIdx !== null) {
      const tape = this.book.ALL_TAPES[this.tapeIdx];
      const exp = expectedBallAt(tape.traj, this.tapeF);
      if (this.tapeF >= tape.canon.length || (exp && Math.hypot(bx - exp[0], by - exp[1]) > 55)) {
        this.aborted = true;
      } else {
        const cb = tape.canon[this.tapeF++];
        return _toWorld(isRed, cb);
      }
    }
    // After throwing (or if defended), defend & counter-clear safely with KeeperBot!
    return this.keeper.act(state, oppId, selfId, stepNum);
  }
}

export class A4HeavyMode {
  constructor(book = null) { this.helper = new JsRuleBoss(false, false, 1, false, false, book); }
  reset() { this.helper.reset(); }
  act(state, oppId, _s, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), bx = cx(state.ball.x), by = state.ball.y, bvx = cvx(state.ball.xv), bvy = state.ball.yv;
    const dist = Math.hypot(bx - ox, by - oy), onFloor = oy >= 454.5, stamina = o.stamina ?? 1000;
    if (o.holdingBall) return _toWorld(isRed, (bvx > 120 && bx > ox) ? HEAVY : (HEAVY | GRAPPLE | RIGHT | UP));
    const flight = simFlight(bx, by, bvx, bvy, 1.2);
    const wantX = bx < ox ? Math.max(45, ox - 40) : Math.min(345, bx - 42);
    let bits = HEAVY;
    if (onFloor) {
      if (ox < wantX - 6) bits |= RIGHT; else if (ox > wantX + 6) bits |= LEFT;
      if (!o.holdingBall && dist >= 40 && dist <= 95 && ox < bx - 16 && stamina >= 600) bits |= UP | GRAPPLE;
    } else if (dist >= 42 && dist <= 105 && ox < bx - 14 && stamina >= 550 && this.helper.safePerpGrab(ox, oy, ovx, o.yv, flight, 0, false)) {
      bits |= GRAPPLE;
    }
    return _toWorld(isRed, this.helper.safetyLayer(ox, oy, ovx, o.yv, flight, bits, stamina, false, stepNum) | HEAVY);
  }
}

export class A5FeintChaser {
  constructor(book = null) { this.helper = new JsRuleBoss(false, false, 1, false, false, book); }
  reset() { this.helper.reset(); }
  act(state, oppId, _s, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), bx = cx(state.ball.x), by = state.ball.y, bvx = cvx(state.ball.xv), bvy = state.ball.yv;
    const dist = Math.hypot(bx - ox, by - oy);
    let bits = (dist <= 64.0 || (dist < 82.0 && ox < bx && ovx > 30)) ? LEFT : ((ox < Math.min(325, bx - 40) ? RIGHT : LEFT) | (oy >= 454.5 && by < 410 && Math.abs(bx - ox) < 75 && dist > 68 ? UP : 0));
    return _toWorld(isRed, this.helper.safetyLayer(ox, oy, ovx, o.yv, simFlight(bx, by, bvx, bvy, 1.2), bits, o.stamina ?? 1000, false, stepNum) & ~GRAPPLE);
  }
}

export class A6AngleShooter {
  constructor(book = null) { this.sh = new ShooterBot(book); }
  reset() { this.sh.reset(); }
  act(state, oppId, selfId, stepNum) { return this.sh.act(state, oppId, selfId, stepNum); }
}

export class A7Spammer {
  constructor(book = null) { this.seed = 12345; this.hold = 0; this.helper = new JsRuleBoss(false, false, 1, false, false, book); }
  reset() { this.seed = 12345; this.hold = 0; this.helper.reset(); }
  act(state, oppId, _s, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    if (stepNum % 3 === 0) {
      this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
      this.hold = [0, LEFT, RIGHT][this.seed % 3] | [0, UP, DOWN][(this.seed >>> 4) % 3] | [0, HEAVY][(this.seed >>> 8) % 2];
    }
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    return _toWorld(isRed, this.helper.safetyLayer(cx(o.x), o.y, cvx(o.xv), o.yv, simFlight(cx(state.ball.x), state.ball.y, cvx(state.ball.xv), state.ball.yv, 1.2), isRed ? mirrorBits(this.hold) : this.hold, o.stamina ?? 1000, false, stepNum));
  }
}

export class A8FixedSide {
  constructor(book = null) { this.sh = new ShooterBot(book); }
  reset() { this.sh.reset(); }
  act(state, oppId, selfId, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x);
    if (this.sh.aborted && !o.holdingBall && cx(o.x) > cx(state.ball.x) - 24) return _toWorld(isRed, LEFT);
    return this.sh.act(state, oppId, selfId, stepNum);
  }
}

export class KeeperBot {
  constructor(book = null) { this.helper = new JsRuleBoss(false, false, 1, false, false, book); this.jump = null; this.jt = 0; this.ballLeft = false; }
  reset() { this.helper.reset(); this.jump = null; this.jt = 0; this.ballLeft = false; }
  act(state, oppId, _s, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), bx = cx(state.ball.x), by = state.ball.y, bvx = cvx(state.ball.xv), bvy = state.ball.yv;
    const stamina = o.stamina ?? 1000, onFloor = oy >= 454.5, dist = Math.hypot(bx - ox, by - oy);
    if (o.holdingBall) {
      this.jump = null;
      if (bvx > 160 && bx > ox) return 0;
      return _toWorld(isRed, GRAPPLE | LEFT | (oy > 340 ? UP : 0));
    }
    const flight = simFlight(bx, by, bvx, bvy, 1.6);
    const threat = flight.find((q) => inNet(q[1], q[2], 'ours'));
    const incoming = (bx < 430 && bvx < -35) || !!threat;
    if (this.jump) {
      this.jt++;
      let b = this.jt <= this.jump.bt ? this.jump.jbits : (this.jt <= this.jump.hut ? UP : 0);
      if (!onFloor && this.jt > this.jump.bt + 1 && dist >= 40 && dist <= 112 && stamina >= 550 && this.helper.safePerpGrab(ox, oy, ovx, o.yv, flight, 0, false)) {
        this.jump = null; return _toWorld(isRed, GRAPPLE);
      }
      if (!onFloor) { const ha = this.helper.airSteer(ox, oy, ovx, o.yv, flight, false, this.jt <= this.jump.hut); if (ha < 0) b |= LEFT; else if (ha > 0) b |= RIGHT; }
      if ((onFloor && this.jt > this.jump.bt + 4) || this.jt > 45) this.jump = null;
      return _toWorld(isRed, this.helper.safetyLayer(ox, oy, ovx, o.yv, flight, b, stamina, false, stepNum));
    }
    if (onFloor && incoming) {
      const plan = this.helper.planInterceptJump(ox, oy, ovx, flight, stamina, threat ? threat[0] : 1.4, false);
      if (plan) { this.jump = plan; this.jt = 1; return _toWorld(isRed, plan.jbits); }
    }
    if (!onFloor && bx < 380 && dist >= 42 && dist <= 112 && stamina >= 550 && this.helper.safePerpGrab(ox, oy, ovx, o.yv, flight, 0, false)) {
      return _toWorld(isRed, GRAPPLE);
    }
    let spotX = 145;
    const dbK = bx - HALF_W; if (dbK < -2.0) this.ballLeft = true; else if (dbK > 2.0) this.ballLeft = false;
    if (threat) {
      const cp = flight.find((q) => q[1] >= 75 && q[1] <= 240) || threat;
      spotX = Math.max(55, Math.min(235, cp[1] - 15));
    } else if (this.ballLeft) spotX = Math.max(60, Math.min(245, bx - 70));
    let bits = 0;
    if (onFloor) {
      const wv = Math.max(-GROUND_VMAX, Math.min(GROUND_VMAX, (spotX - ox) * 2.5));
      if (wv > ovx + 6) bits = RIGHT; else if (wv < ovx - 6) bits = LEFT;
    } else {
      const ha = this.helper.airSteer(ox, oy, ovx, o.yv, flight, false, false);
      if (ha < 0) bits = LEFT; else if (ha > 0) bits = RIGHT;
    }
    return _toWorld(isRed, this.helper.safetyLayer(ox, oy, ovx, o.yv, flight, bits, stamina, false, stepNum));
  }
}

export class A9Mirror {
  constructor(book = null) { this.q = [0, 0, 0]; this.idleTicks = 0; this.attacker = new ShooterBot(book); this.helper = new JsRuleBoss(false, false, 1, false, false, book); }
  reset() { this.q = [0, 0, 0]; this.idleTicks = 0; this.attacker.reset(); this.helper.reset(); }
  act(state, oppId, selfId, stepNum, learnerCanonRaw = 0) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    if ((learnerCanonRaw & 63) === 0) this.idleTicks++; else this.idleTicks = 0;
    this.q.push(learnerCanonRaw & 63); const delayed = this.q.shift() ?? 0;
    if (this.idleTicks > 10 || o.holdingBall) return this.attacker.act(state, oppId, selfId, stepNum);
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    return _toWorld(isRed, this.helper.safetyLayer(cx(o.x), o.y, cvx(o.xv), o.yv, simFlight(cx(state.ball.x), state.ball.y, cvx(state.ball.xv), state.ball.yv, 1.2), delayed, o.stamina ?? 1000, false, stepNum));
  }
}

export class A10GrappleHugger {
  constructor(book = null) { this.helper = new JsRuleBoss(false, false, 1, false, false, book); }
  reset() { this.helper.reset(); }
  act(state, oppId, _s, stepNum) {
    if (state.ftu >= 0) return 0;
    const o = state.discs[String(oppId)]; if (!o || !o.alive) return 0;
    const isRed = o.team === TEAM_RED, cx = (x) => (isRed ? WIDTH - x : x), cvx = (v) => (isRed ? -v : v);
    const ox = cx(o.x), oy = o.y, ovx = cvx(o.xv), bx = cx(state.ball.x), by = state.ball.y, bvx = cvx(state.ball.xv), bvy = state.ball.yv;
    const dist = Math.hypot(bx - ox, by - oy);
    let bits = (ox < 300 ? RIGHT : 0) | (oy >= 454.5 && dist > 75 ? UP : 0) | (!o.holdingBall && oy < 440 && dist > 125 && (o.stamina ?? 1000) >= 560 ? GRAPPLE : 0);
    return _toWorld(isRed, this.helper.safetyLayer(ox, oy, ovx, o.yv, simFlight(bx, by, bvx, bvy, 1.2), bits, o.stamina ?? 1000, false, stepNum));
  }
}

export const ADVERSARY_MODES = {
  DoNothing: (b) => new A1IdleGoalCamper(b), A1_IdleGoalCamper: (b) => new A1IdleGoalCamper(b),
  A2_BallCuller: (b) => new A2BallCuller(b), A3_WallHugger: (b) => new A3WallHugger(b),
  A4_HeavyMode: (b) => new A4HeavyMode(b), A5_FeintChaser: (b) => new A5FeintChaser(b),
  A6_AngleShooter: (b) => new A6AngleShooter(b), A7_Spammer: (b) => new A7Spammer(b),
  A8_FixedSide: (b) => new A8FixedSide(b), A9_Mirror: (b) => new A9Mirror(b),
  A10_GrappleHugger: (b) => new A10GrappleHugger(b), Keeper: (b) => new KeeperBot(b), Shooter: (b) => new ShooterBot(b),
};
