import fs from 'node:fs';

const V3_DOC = JSON.parse(fs.readFileSync(new URL('../contracts/obs_v3.json', import.meta.url), 'utf8'));
const V1_DOC = JSON.parse(fs.readFileSync(new URL('../contracts/obs_v1.json', import.meta.url), 'utf8'));
const ACT_DOC = JSON.parse(fs.readFileSync(new URL('../contracts/action_table_v2.json', import.meta.url), 'utf8'));
const C = V3_DOC.constants;

let _fallbackMap = null;
function getFallbackMap() {
  if (!_fallbackMap) {
    _fallbackMap = JSON.parse(fs.readFileSync(new URL('../engine/vendor/weird_death_ball.json', import.meta.url), 'utf8'));
  }
  return _fallbackMap;
}

export const WIDTH = C.WIDTH, HEIGHT = C.HEIGHT, HALF_W = C.HALF_W, HALF_H = C.HALF_H, PPM = C.PPM;
export const LEFT_WALL_X = C.LEFT_WALL_X, RIGHT_WALL_X = C.RIGHT_WALL_X, FLOOR_Y = C.FLOOR_Y, GOAL_Y = C.GOAL_Y;
export const PLAYER_MAX_V = C.PLAYER_MAX_V, BALL_MAX_V = C.BALL_MAX_V;
export const TEAM_RED = C.TEAM_RED, TEAM_BLUE = C.TEAM_BLUE;
export const LEFT = C.LEFT, RIGHT = C.RIGHT, UP = C.UP, DOWN = C.DOWN, HEAVY = C.HEAVY, GRAPPLE = C.GRAPPLE;

export const OBS_V1_SIZE = V1_DOC.obsSize;
export const OBS_V3_SIZE = V3_DOC.obsSize;
export const OBS_SIZE = OBS_V3_SIZE;
export const CORE_SIZE = V3_DOC.coreSize;
export const CORE_OFFSETS = V3_DOC.coreOffsets.slice();
export const HISTORY_CAP = V3_DOC.historyCapacity;
export const LAST_RAW_MASKS = V3_DOC.actionTrace.lastRawMasks;
export const MASK_DIVISOR = V3_DOC.actionTrace.maskDivisor;
export const COUNTER_DECAY = V3_DOC.actionTrace.counterDecay;
export const N_RAYS = V3_DOC.raycasts.nRays;
export const RAY_OFFSETS = V3_DOC.raycasts.rayOffsets.slice();
export const RAY_MAX_DIST_M = V3_DOC.raycasts.rayMaxDistM;
export const DEAD_RAY_VALUE = V3_DOC.raycasts.deadRayValue;

export const ACTION_TABLE_V1 = ACT_DOC.execTable.slice();
export const ACTION_TABLE_V2 = ACT_DOC.actionTable.slice();
export const ACTION_TABLE = ACTION_TABLE_V2;
const V1_MAP = new Map(ACTION_TABLE_V1.map((b, i) => [b, i]));
const V2_MAP = new Map(ACTION_TABLE_V2.map((b, i) => [b, i]));

export function sanitizeMask(bits) {
  let b = bits & 63;
  if ((b & (LEFT | RIGHT)) === (LEFT | RIGHT)) b = (b & ~(LEFT | RIGHT)) | LEFT;
  if ((b & (UP | DOWN)) === (UP | DOWN)) b &= ~(UP | DOWN);
  return b;
}

export function bitsToActionIndexV1(bits) { return V1_MAP.get(sanitizeMask(bits)) ?? 0; }
export function bitsToActionIndexV2(bits) { const idx = V2_MAP.get(bits & 63); return idx == null ? -1 : idx; }
export function actionIndexToBits(idx, table = ACTION_TABLE_V2) { const b = table[idx]; return b == null ? 0 : b; }
export function mirrorBits(bits) {
  let rest = bits & ~(LEFT | RIGHT);
  if (bits & LEFT) rest |= RIGHT;
  if (bits & RIGHT) rest |= LEFT;
  return rest;
}

const f32 = (v) => Math.fround(v);
const clip5 = (v) => Math.max(-5, Math.min(5, f32(v)));

function ballHazard(sx, sy, sxv, syv, bx, by, bxv, byv, pGravPerTick) {
  let x = bx, y = by, vx = bxv, vy = byv, px = sx, py = sy, pvx = sxv, pvy = syv;
  const inAir = py < 454.5;
  let minGap = Math.hypot(x - px, y - py) - 24.5, netThreat = 0;
  const dt = 1 / 30;
  for (let i = 1; i <= 36; i++) {
    vy += 4.0; x += vx * dt; y += vy * dt;
    if (y > 462.5) { y = 462.5; if (vy > 0) vy = 0; }
    else if (y < 17.5) { y = 17.5; if (vy < 0) vy = 0; }
    if (y < 324.5) {
      if (x < 35.0) { x = 35.0; if (vx < 0) vx = 0; }
      else if (x > 695.0) { x = 695.0; if (vx > 0) vx = 0; }
    } else if (x <= 35.0 && y <= 475.0) netThreat = 1;
    if (i <= 15) {
      if (inAir && py < 462.5) { pvy += pGravPerTick; py = Math.min(463.0, py + pvy * dt); }
      px = Math.max(12.0, Math.min(353.0, px + pvx * dt));
      const g = Math.hypot(x - px, y - py) - 24.5;
      if (g < minGap) minGap = g;
    }
  }
  return [Math.max(-1, Math.min(3, minGap / 100)), netThreat];
}

function buildCore(state, selfId, oppId, mirror, lastSentBits, isV3, hyst = null) {
  const b = state.ball;
  const d = state.discs[String(selfId)];
  const o = oppId == null ? null : state.discs[String(oppId)];
  const cx = (x) => (mirror ? WIDTH - x : x);
  const cvx = (xv) => (mirror ? -xv : xv);
  const sx = cx(d == null ? 265 : d.x), sy = d == null ? FLOOR_Y - 12 : d.y;
  const sxv = cvx(d == null ? 0 : d.xv), syv = d == null ? 0 : d.yv;
  const bx = cx(b.x), by = b.y, bxv = cvx(b.xv), byv = b.yv;
  const oAlive = o != null && !!o.alive;
  const ox = oAlive ? cx(o.x) : HALF_W;
  const oy = oAlive ? o.y : HALF_H;
  const oxv = cvx(o == null ? 0 : o.xv), oyv = o == null ? 0 : o.yv;
  const ostam = oAlive ? (o.stamina == null ? 1000 : o.stamina) : 1000;
  const pGrav = isV3 ? V3_DOC.ballHazardPlayerGravPerTick : V1_DOC.ballHazardPlayerGravPerTick;
  const haz = ballHazard(sx, sy, sxv, syv, bx, by, bxv, byv, pGrav);
  const sr = d != null && d.alive && Array.isArray(d.rope) ? d.rope : null;
  const orp = oAlive && Array.isArray(o.rope) ? o.rope : null;
  const ftu = state.ftu == null ? 0 : state.ftu;
  const bDist = Math.hypot(bx - sx, by - sy);
  let ballLeftBit = bx < HALF_W ? 1 : 0;
  let oppCliffBit = ostam < 500 ? 1 : 0;
  let selfOnFloorBit = (d == null ? true : d.onFloor) ? 1 : 0;
  let oppOnFloorBit = (o == null ? true : o.onFloor) ? 1 : 0;
  if (hyst) {
    const db = bx - HALF_W;
    ballLeftBit = db < -2.0 ? 1 : (db > 2.0 ? 0 : hyst.ballLeft);
    hyst.ballLeft = ballLeftBit;

    oppCliffBit = ostam < 490.0 ? 1 : (ostam > 510.0 ? 0 : hyst.oppCliff);
    hyst.oppCliff = oppCliffBit;

    const sAv = Math.abs(syv);
    selfOnFloorBit = hyst.selfOnFloor
      ? ((sy >= 444.0 && sAv < 28.0) ? 1 : 0)
      : ((sy >= 448.0 && sAv < 22.0) ? 1 : 0);
    hyst.selfOnFloor = selfOnFloorBit;

    if (oAlive) {
      const oAv = Math.abs(oyv);
      oppOnFloorBit = hyst.oppOnFloor
        ? ((oy >= 444.0 && oAv < 28.0) ? 1 : 0)
        : ((oy >= 448.0 && oAv < 22.0) ? 1 : 0);
    } else {
      oppOnFloorBit = 1;
    }
    hyst.oppOnFloor = oppOnFloorBit;
  }
  const slot4 = isV3
    ? (((bx - sx) * (sxv - bxv) + (by - sy) * (syv - byv)) / (Math.max(1.0, bDist) * BALL_MAX_V))
    : ((d == null ? 5000 : (d.grappleMs == null ? 5000 : d.grappleMs)) / 5000);
  const slot27 = isV3 ? (oAlive ? Math.hypot(bx - ox, by - oy) / 400 : 2.0) : (GOAL_Y - by) / HEIGHT;

  const vals = [
    (sx - HALF_W) / HALF_W, (sy - HALF_H) / HALF_H, sxv / PLAYER_MAX_V, syv / PLAYER_MAX_V,
    slot4,
    (d == null ? 1000 : (d.stamina == null ? 1000 : d.stamina)) / 1000,
    selfOnFloorBit, d != null && d.heavy ? 1 : 0, d != null && d.holdingBall ? 1 : 0,
    (bx - HALF_W) / HALF_W, (by - HALF_H) / HALF_H, bxv / BALL_MAX_V, byv / BALL_MAX_V,
    (bx - sx) / HALF_W, (by - sy) / HALF_H, (bxv - sxv) / BALL_MAX_V, (byv - syv) / BALL_MAX_V,
    Math.hypot(bx - sx, by - sy) / 400,
    (ox - HALF_W) / HALF_W, (oy - HALF_H) / HALF_H, oxv / PLAYER_MAX_V, oyv / PLAYER_MAX_V,
    o != null && o.holdingBall ? 1 : 0, oAlive ? 1 : 0,
    (RIGHT_WALL_X - bx) / WIDTH, (GOAL_Y - by) / HEIGHT, (bx - LEFT_WALL_X) / WIDTH, slot27,
    ballLeftBit, Math.min(Math.max(ftu, 0), 90) / 90,
    ostam / 1000, oppCliffBit, o != null && o.heavy ? 1 : 0, oppOnFloorBit,
    haz[0], haz[1],
    sr ? 1 : 0, sr ? (cx(sr[0]) - sx) / 120 : 0, sr ? (sr[1] - sy) / 120 : 0,
    orp ? 1 : 0, orp ? (cx(orp[0]) - ox) / 120 : 0, orp ? (orp[1] - oy) / 120 : 0,
    (lastSentBits & GRAPPLE) ? 1 : 0, (lastSentBits & HEAVY) ? 1 : 0,
  ];
  const out = new Float32Array(CORE_SIZE);
  for (let i = 0; i < CORE_SIZE; i++) out[i] = clip5(vals[i]);
  return out;
}

const RAY_DIRS_16 = Array.from({ length: N_RAYS }, (_, k) => {
  const angle = k * ((2 * Math.PI) / N_RAYS);
  return [Math.cos(angle), Math.sin(angle)];
});
const _topoCache = new WeakMap();

function getWorldShapeTransform(sh, b) {
  const bx = b && b.p ? b.p[0] : 0, by = b && b.p ? b.p[1] : 0;
  const ba = b && b.a !== undefined ? b.a : 0;
  const lcx = sh && sh.c ? sh.c[0] : 0, lcy = sh && sh.c ? sh.c[1] : 0;
  const cosB = ba === 0 ? 1 : Math.cos(ba), sinB = ba === 0 ? 0 : Math.sin(ba);
  const angle = (sh && sh.a !== undefined ? sh.a : 0) + ba;
  const cosNeg = angle === 0 ? 1 : Math.cos(-angle), sinNeg = angle === 0 ? 0 : Math.sin(-angle);
  return { cx: lcx * cosB - lcy * sinB + bx, cy: lcx * sinB + lcy * cosB + by, angle, cosNeg, sinNeg };
}

function rayIntersectShape(ox, oy, dx, dy, sh, tr, ss, shapeIdx) {
  if (!sh) return -1;
  let w = Math.min(sh.w || 0, 10000) * 0.5, h = Math.min(sh.h || 0, 10000) * 0.5, r = Math.min(sh.r || 0, 10000);
  if ((sh.sk === 1 || sh.sk === true) && ss.length) {
    for (let i = 0; i < ss.length; i++) if (ss[i][0] === shapeIdx) { const s = ss[i][1]; w *= s; h *= s; r *= s; }
  }
  if (sh.type === 'ci') {
    const lox = ox - tr.cx, loy = oy - tr.cy;
    const bVal = lox * dx + loy * dy, cVal = lox * lox + loy * loy - r * r;
    const disc = bVal * bVal - cVal;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      const t1 = -bVal - sq; if (t1 >= 0) return t1;
      const t2 = -bVal + sq; if (t2 >= 0) return t2;
    }
    return -1;
  }
  if (sh.type === 'bx') {
    const rx = ox - tr.cx, ry = oy - tr.cy;
    let lox, loy, ldx, ldy;
    if (tr.angle === 0) {
      lox = rx; loy = ry; ldx = dx; ldy = dy;
    } else {
      lox = rx * tr.cosNeg - ry * tr.sinNeg;
      loy = rx * tr.sinNeg + ry * tr.cosNeg;
      ldx = dx * tr.cosNeg - dy * tr.sinNeg;
      ldy = dx * tr.sinNeg + dy * tr.cosNeg;
    }
    let tmin = -Infinity, tmax = Infinity;
    if (Math.abs(ldx) < 1e-8) { if (lox < -w || lox > w) return -1; }
    else { const inv = 1 / ldx; const t1 = (-w - lox) * inv, t2 = (w - lox) * inv; if (t1 < t2) { if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2; } else { if (t2 > tmin) tmin = t2; if (t1 < tmax) tmax = t1; } }
    if (Math.abs(ldy) < 1e-8) { if (loy < -h || loy > h) return -1; }
    else { const inv = 1 / ldy; const t1 = (-h - loy) * inv, t2 = (h - loy) * inv; if (t1 < t2) { if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2; } else { if (t2 > tmin) tmin = t2; if (t1 < tmax) tmax = t1; } }
    if (tmax >= tmin && tmax >= 0) return tmin >= 0 ? tmin : tmax;
  }
  return -1;
}

function getPhysEntries(shapes, fixtures, bodies, ss, capZones) {
  let c = _topoCache.get(fixtures);
  if (!c || c.capCount !== capZones.length || c.bodyCount !== bodies.length) {
    const capZoneSet = new Set();
    for (const cz of capZones) if (cz && cz.i !== undefined) capZoneSet.add(cz.i);
    const f2b = new Int32Array(fixtures.length).fill(-1);
    for (let bi = 0; bi < bodies.length; bi++) {
      const b = bodies[bi];
      if (b && b.fx) for (const fi of b.fx) f2b[fi] = bi;
    }
    const entries = [];
    for (let i = 0; i < fixtures.length; i++) {
      const f = fixtures[i];
      if (!f || f.np || capZoneSet.has(i)) continue;
      const sh = shapes[f.sh];
      if (!sh) continue;
      const bi = f2b[i];
      const b = bi >= 0 ? bodies[bi] : null;
      const isStatic = !!(b && b.s && b.s.type === 's' && !sh.sk);
      entries.push({ f, sh, shapeIdx: f.sh, bi, isDeath: !!f.d, isStatic, tr: isStatic ? getWorldShapeTransform(sh, b) : null });
    }
    c = { capCount: capZones.length, bodyCount: bodies.length, entries };
    _topoCache.set(fixtures, c);
  }
  return c.entries;
}

export function computeRays16(state, selfId, mirror) {
  const out = new Float32Array(N_RAYS * 2);
  const d = state.discs[String(selfId)];
  if (!d || !d.alive) { out.fill(DEAD_RAY_VALUE); return out; }
  const ox = d.x / PPM, oy = d.y / PPM;

  let shapes, fixtures, bodies, ss, capZones;
  if (state.physics && state.physics.shapes && state.physics.fixtures && state.physics.bodies) {
    shapes = state.physics.shapes; fixtures = state.physics.fixtures; bodies = state.physics.bodies;
    ss = state.physics.ss || []; capZones = state.capZones || [];
  } else {
    const fb = getFallbackMap();
    shapes = fb.physics.shapes; fixtures = fb.physics.fixtures;
    bodies = fb.physics.bodies.map((b, bi) => (bi === 4 ? { ...b, p: [state.ball.x / PPM, state.ball.y / PPM], a: 0 } : b));
    ss = fb.physics.ss || []; capZones = fb.capZones || [];
  }

  const entries = getPhysEntries(shapes, fixtures, bodies, ss, capZones);
  const active = entries.map((e) => e.isStatic ? e : { ...e, tr: getWorldShapeTransform(e.sh, e.bi >= 0 ? bodies[e.bi] : null) });

  for (let k = 0; k < N_RAYS; k++) {
    const dir = RAY_DIRS_16[k];
    const dx = mirror ? -dir[0] : dir[0], dy = dir[1];
    let wall = RAY_MAX_DIST_M, death = RAY_MAX_DIST_M;
    for (let j = 0; j < active.length; j++) {
      const e = active[j];
      const hit = rayIntersectShape(ox, oy, dx, dy, e.sh, e.tr, ss, e.shapeIdx);
      if (hit >= 0 && hit < RAY_MAX_DIST_M) {
        if (e.isDeath) { if (hit < death) death = hit; }
        else { if (hit < wall) wall = hit; }
      }
    }
    out[k * 2] = clip5(wall / RAY_MAX_DIST_M);
    out[k * 2 + 1] = clip5(death / RAY_MAX_DIST_M);
  }
  return out;
}

export class ObsV3Tracker {
  constructor(opts = {}) {
    this.includeRays = opts.includeRays !== false;
    this.reset();
  }
  reset() {
    this.ring = [];
    this.sent = new Array(LAST_RAW_MASKS).fill(0);
    this.heavyTrace = 0.0;
    this.grappleTrace = 0.0;
    this.hyst = { ballLeft: 0, oppCliff: 0, selfOnFloor: 1, oppOnFloor: 1 };
    this.initialized = false;
  }
  observe(state, selfId, oppId, mirror, lastSentBits = 0) {
    const core = buildCore(state, selfId, oppId, mirror, lastSentBits, true, this.hyst);
    const rays = this.includeRays ? computeRays16(state, selfId, mirror) : null;
    const raw = (lastSentBits ?? 0) & 63;

    this.sent.pop();
    this.sent.unshift(raw);
    this.heavyTrace = (raw & HEAVY) ? 1.0 : f32(this.heavyTrace * COUNTER_DECAY);
    this.grappleTrace = (raw & GRAPPLE) ? 1.0 : f32(this.grappleTrace * COUNTER_DECAY);

    if (!this.initialized) {
      for (let i = 0; i < HISTORY_CAP; i++) this.ring.push({ core, rays });
      this.initialized = true;
    } else {
      this.ring.unshift({ core, rays });
      if (this.ring.length > HISTORY_CAP) this.ring.pop();
    }

    const outLen = this.includeRays ? OBS_V3_SIZE : 316;
    const out = new Float32Array(outLen);
    let p = 0;
    for (const off of CORE_OFFSETS) { out.set(this.ring[off].core, p); p += CORE_SIZE; }
    for (let i = 0; i < LAST_RAW_MASKS; i++) out[p++] = clip5(this.sent[i] / MASK_DIVISOR);
    out[p++] = clip5(this.heavyTrace);
    out[p++] = clip5(this.grappleTrace);
    if (this.includeRays) {
      for (const off of RAY_OFFSETS) { out.set(this.ring[off].rays, p); p += N_RAYS * 2; }
    }
    return out;
  }
}

export function buildObsV1(state, selfId, oppId, mirror, lastSentBits = 0) {
  return buildCore(state, selfId, oppId, mirror, lastSentBits, false);
}

export function buildObsForSize(obsSize, state, tracker, selfId, oppId, mirror, lastSentBits = 0) {
  if (obsSize === OBS_V3_SIZE || obsSize === 316) {
    if (!tracker) throw new Error(`obsSize=${obsSize} requires an ObsV3Tracker instance`);
    return tracker.observe(state, selfId, oppId, mirror, lastSentBits);
  }
  const v1 = buildObsV1(state, selfId, oppId, mirror, lastSentBits);
  if (obsSize === OBS_V1_SIZE) return v1;
  if (obsSize > 0 && obsSize < OBS_V1_SIZE) return v1.subarray(0, obsSize);
  throw new Error(`Unsupported obsSize: ${obsSize}`);
}

export const OBS_V3_FIELD_NAMES = (() => {
  const names = [];
  for (const off of CORE_OFFSETS) for (const f of V3_DOC.fields) names.push(`t-${off}:${f.name}`);
  for (let i = 0; i < LAST_RAW_MASKS; i++) names.push(`act_mask_t-${i + 1}`);
  names.push('trace_heavy', 'trace_grapple');
  for (const off of RAY_OFFSETS) for (let k = 0; k < N_RAYS; k++) names.push(`t-${off}:ray${k}_wall`, `t-${off}:ray${k}_death`);
  return names;
})();
