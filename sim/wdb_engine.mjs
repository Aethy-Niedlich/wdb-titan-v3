import fs from 'node:fs';
import { box2d } from './bonk_init.mjs';
import { createBonkCore } from '../engine/vendor/bonk-core.mjs';

export const PPM = 12;
export const TEAM_RED = 2;
export const TEAM_BLUE = 3;
export const bonk = createBonkCore(box2d, { thumbScale: 1 });
export const RAW_MAP = JSON.parse(fs.readFileSync(new URL('../engine/vendor/WDB_live_map.json', import.meta.url), 'utf8'));

export const DEFAULT_SETTINGS = {
  map: RAW_MAP, gt: 2, wl: 9999, q: false, tl: false, tea: true, ga: 'b', mo: 'sp', bal: [],
};

export function sanitizeMask(bits) {
  let b = bits & 63;
  if ((b & 3) === 3) b = (b & ~3) | 1;
  if ((b & 12) === 12) b &= ~12;
  return b;
}

export function maskToAct(m) {
  const b = sanitizeMask(m);
  return {
    left: !!(b & 1), right: !!(b & 2), up: !!(b & 4), down: !!(b & 8),
    action: !!(b & 16), action2: !!(b & 32),
  };
}

export function findBallIdx(state) {
  const bodies = state?.physics?.bodies || [];
  const fx = state?.physics?.fixtures || [];
  let idx = bodies.findIndex((b) => b && b.s && b.s.n === 'DeathBall');
  if (idx < 0) {
    idx = bodies.findIndex((b) => b && b.s && b.s.type === 'd' && (b.fx || []).some((fi) => fx[fi]?.d === true));
  }
  return idx;
}

const num = (v, d) => (v == null ? d : v);

export class WdbEngine {
  constructor() {
    this.state = null;
    this.settings = DEFAULT_SETTINGS;
    this.ballIdx = -1;
    this.frame = 0;
    this.winner = null;
    this.lastBits = {};
    this.winInfo = null;
    this.lastHolder = null;
    this.lastHitter = null;
  }

  reset(players = [], seed = 0, opts = null) {
    this.frame = 0;
    this.winner = null;
    this.lastBits = {};
    this.winInfo = null;
    this.lastHolder = null;
    this.lastHitter = null;
    const gs = opts?.gs ? { ...DEFAULT_SETTINGS, ...opts.gs, map: RAW_MAP } : DEFAULT_SETTINGS;
    this.settings = gs;
    if (opts?.initialState) {
      this.state = structuredClone(opts.initialState);
    } else {
      const list = Array.isArray(players) ? players.filter(Boolean) : [];
      this.state = bonk.Physics.createNewState(list, RAW_MAP, seed | 0, false, null, gs, false);
      if (opts?.skipCountdown) {
        for (let k = 0; k < 95 && this.state && this.state.ftu > -1; k++) {
          this.state = bonk.Physics.prototype.step.call(bonk.Physics, this.state, [], null, 30, gs, 1);
        }
      }
    }
    this.ballIdx = findBallIdx(this.state);
    return this.getState();
  }

  step(actions = {}, frames = 1) {
    for (let f = 0; f < frames; f++) {
      this.frame++;
      if (!this.state || !this.state.discs) break;
      const prevFte = this.state.fte;
      const prevS2 = num(this.state.scores?.[TEAM_RED], 0);
      const prevS3 = num(this.state.scores?.[TEAM_BLUE], 0);
      const preDiscs = this.state.discs.map((d) => (d ? {
        x: d.x * PPM, y: d.y * PPM, xv: d.xv * PPM, yv: d.yv * PPM, team: d.team, ds: d.ds,
      } : null));
      const bbPre = this.ballIdx >= 0 ? this.state.physics?.bodies?.[this.ballIdx] : null;
      const preBall = bbPre ? {
        x: bbPre.p[0] * PPM, y: bbPre.p[1] * PPM, xv: bbPre.lv[0] * PPM, yv: bbPre.lv[1] * PPM,
      } : null;

      const inp = new Array(this.state.discs.length);
      for (let slot = 0; slot < this.state.discs.length; slot++) {
        if (!this.state.discs[slot]) continue;
        const raw = actions[String(slot)] ?? actions[slot] ?? this.lastBits[slot] ?? 0;
        const bits = Number(raw) || 0;
        this.lastBits[slot] = bits;
        inp[slot] = maskToAct(bits);
      }
      this.state = bonk.Physics.prototype.step.call(bonk.Physics, this.state, inp, null, 30, this.settings, 1);
      if (!this.state || !this.state.discs) break;

      const bbPost = this.ballIdx >= 0 ? this.state.physics?.bodies?.[this.ballIdx] : null;
      const postBall = bbPost ? {
        x: bbPost.p[0] * PPM, y: bbPost.p[1] * PPM, xv: bbPost.lv[0] * PPM, yv: bbPost.lv[1] * PPM,
      } : null;

      for (let slot = 0; slot < this.state.discs.length; slot++) {
        const d = this.state.discs[slot];
        if (d && d.ds === 0 && d.swing && d.swing.b === this.ballIdx) {
          this.lastHolder = { slot, team: d.team, frame: this.frame };
        }
      }
      if (preBall && postBall && Math.hypot(postBall.xv - preBall.xv, postBall.yv - preBall.yv) > 40) {
        let bestSlot = -1, bestD = 55;
        for (let slot = 0; slot < preDiscs.length; slot++) {
          const pd = preDiscs[slot];
          if (!pd || pd.ds !== 0) continue;
          const dist = Math.hypot(pd.x - preBall.x, pd.y - preBall.y);
          if (dist < bestD) { bestD = dist; bestSlot = slot; }
        }
        if (bestSlot >= 0) this.lastHitter = { slot: bestSlot, team: preDiscs[bestSlot].team, frame: this.frame };
      }

      if (prevFte === -1 && this.state.fte >= 0 && this.winner === null) {
        const s2 = num(this.state.scores?.[TEAM_RED], 0);
        const s3 = num(this.state.scores?.[TEAM_BLUE], 0);
        if (s2 > prevS2) this.winner = TEAM_RED;
        else if (s3 > prevS3) this.winner = TEAM_BLUE;
        else {
          const redAlive = this.state.discs.some((d) => d && d.team === TEAM_RED && d.ds === 0);
          const blueAlive = this.state.discs.some((d) => d && d.team === TEAM_BLUE && d.ds === 0);
          if (redAlive && !blueAlive) this.winner = TEAM_RED;
          else if (blueAlive && !redAlive) this.winner = TEAM_BLUE;
          else if (bbPost) this.winner = bbPost.p[0] < 30.417 ? TEAM_RED : TEAM_BLUE;
        }
        const deaths = (this.state.discDeaths || []).filter((dd) => dd && (dd.f ?? 0) <= 1).map((dd) => ({ i: dd.i, m: dd.m }));
        const capHit = (this.state.capZones || []).some((z) => z && (z.f >= 0 || z.ot === this.winner));
        const ballX = postBall ? postBall.x : 365;
        const isGoalZone = capHit || deaths.some((dd) => dd.m === 3);

        const preBallSpeed = preBall ? Math.hypot(preBall.xv, preBall.yv) : 0;
        const postBallSpeed = postBall ? Math.hypot(postBall.xv, postBall.yv) : 0;
        const deathDetails = deaths.map((dd) => {
          const pd = preDiscs[dd.i];
          const dot = (pd && preBall) ? ((pd.x - preBall.x) * preBall.xv + (pd.y - preBall.y) * preBall.yv) : 0;
          return {
            i: dd.i,
            team: pd ? pd.team : null,
            m: dd.m,
            preBallSpeed,
            postBallSpeed,
            preBallVel: preBall ? [preBall.xv, preBall.yv] : [0, 0],
            preDiscVel: pd ? [pd.xv, pd.yv] : [0, 0],
            preDiscSpeed: pd ? Math.hypot(pd.xv, pd.yv) : 0,
            ballMovingTowardDisc: dot > 0,
          };
        });

        let goalSource = null;
        if (isGoalZone) {
          const recHolder = (this.lastHolder && this.frame - this.lastHolder.frame <= 90) ? this.lastHolder : null;
          const recHitter = (this.lastHitter && this.frame - this.lastHitter.frame <= 90) ? this.lastHitter : null;
          const src = (recHolder && (!recHitter || recHolder.frame >= recHitter.frame - 8)) ? { kind: 'grapple_throw', ...recHolder }
            : (recHitter ? { kind: 'hit', ...recHitter } : null);
          if (!src) goalSource = 'unattributed';
          else if (src.team === this.winner) goalSource = `winner_${src.kind}`;
          else goalSource = `loser_own_goal_${src.kind}`;
        }

        this.winInfo = {
          winner: this.winner,
          cause: isGoalZone ? 'goal' : 'selfkill',
          deaths,
          ballX,
          goalEntrySpeed: isGoalZone ? postBallSpeed : null,
          goalSource,
          deathDetails,
        };
      }
    }
    return { state: this.getState(), frame: this.frame, winner: this.winner, winInfo: this.winInfo };
  }

  getRawState() {
    return {
      state: structuredClone(this.state), frame: this.frame, winner: this.winner,
      lastBits: { ...this.lastBits }, winInfo: this.winInfo ? structuredClone(this.winInfo) : null,
      lastHolder: this.lastHolder ? { ...this.lastHolder } : null,
      lastHitter: this.lastHitter ? { ...this.lastHitter } : null,
    };
  }

  setRawState(raw) {
    if (raw && typeof raw === 'object' && 'state' in raw) {
      this.state = structuredClone(raw.state);
      this.frame = num(raw.frame, 0);
      this.winner = raw.winner ?? null;
      this.lastBits = { ...(raw.lastBits ?? {}) };
      this.winInfo = raw.winInfo ? structuredClone(raw.winInfo) : null;
      this.lastHolder = raw.lastHolder ? { ...raw.lastHolder } : null;
      this.lastHitter = raw.lastHitter ? { ...raw.lastHitter } : null;
    } else {
      this.state = structuredClone(raw);
      this.frame = 0; this.winner = null; this.lastBits = {}; this.winInfo = null;
      this.lastHolder = null; this.lastHitter = null;
    }
    this.ballIdx = findBallIdx(this.state);
  }

  getState() {
    const s = this.state;
    const bb = this.ballIdx >= 0 ? s?.physics?.bodies?.[this.ballIdx] : null;
    const discs = {};
    if (s?.discs) {
      for (let i = 0; i < s.discs.length; i++) {
        const d = s.discs[i];
        if (!d) continue;
        const py = d.y * PPM;
        let rope = null;
        if (d.swing && typeof d.swing.b === 'number' && s?.physics?.bodies?.[d.swing.b]) {
          const rb = s.physics.bodies[d.swing.b];
          const ca = Math.cos(num(rb.a, 0)), sa = Math.sin(num(rb.a, 0));
          const lx = num(d.swing.p?.[0], 0), ly = num(d.swing.p?.[1], 0);
          rope = [(rb.p[0] + ca * lx - sa * ly) * PPM, (rb.p[1] + sa * lx + ca * ly) * PPM];
        }
        const stamina = num(d.a1a, 1000);
        discs[String(i)] = {
          rope, x: d.x * PPM, y: py, xv: d.xv * PPM, yv: d.yv * PPM,
          team: d.team, alive: d.ds === 0, heavy: !!d.a1,
          stamina, grappleMs: (stamina / 1000) * 5000,
          onFloor: py >= 446 && Math.abs(d.yv * PPM) < 25,
          holdingBall: !!(d.swing && d.swing.b === this.ballIdx),
        };
      }
    }
    return {
      ball: bb
        ? { x: bb.p[0] * PPM, y: bb.p[1] * PPM, xv: bb.lv[0] * PPM, yv: bb.lv[1] * PPM }
        : { x: 365, y: 250, xv: 0, yv: 0 },
      discs, ftu: num(s?.ftu, 0), fte: num(s?.fte, -1),
      scores: Array.isArray(s?.scores) ? s.scores.slice() : [],
      physics: s?.physics ?? null, capZones: s?.capZones ?? [],
    };
  }
}
