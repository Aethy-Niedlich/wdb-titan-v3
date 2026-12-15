import fs from 'node:fs';
import { WdbEngine, RAW_MAP, TEAM_RED, TEAM_BLUE, PPM } from '../sim/wdb_engine.mjs';
import { WdbPolicy } from '../sim/policy.mjs';
import {
  WIDTH, OBS_V3_SIZE, OBS_V3_FIELD_NAMES, ObsV3Tracker, buildObsForSize, mirrorBits,
} from '../sim/features.mjs';
import { loadTapeBook, ShooterBot, KeeperBot, JsRuleBoss, A1IdleGoalCamper, A4HeavyMode } from '../sim/scripted_bots.mjs';

function getArg(flag, def = '') {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

const pol444Path = getArg('--policy', '');
const pol44Path = getArg('--control', 'eval_pool/boss_v3_run5.json');
const seedBase = Number(getArg('--seed', '10000'));
const book = loadTapeBook('train_pool/kickoff_tapes.json');

function argmaxInfo(pol, obs) {
  const logits = pol.logits(obs);
  let i1 = 0, v1 = -Infinity, i2 = 0, v2 = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    const v = logits[i];
    if (v > v1) { v2 = v1; i2 = i1; v1 = v; i1 = i; }
    else if (v > v2) { v2 = v; i2 = i; }
  }
  return {
    idx: i1,
    mask: pol.actionTable[i1] ?? 0,
    v1,
    idx2: i2,
    mask2: pol.actionTable[i2] ?? 0,
    v2,
    margin: v1 - v2,
    logits,
  };
}

function canonView(st, selfId, oppId, mirror) {
  const cx = (x) => (mirror ? WIDTH - x : x);
  const cvx = (v) => (mirror ? -v : v);
  const s = st.discs[String(selfId)];
  const o = st.discs[String(oppId)];
  const b = st.ball;
  return {
    sx: s ? cx(s.x) : NaN, sy: s ? s.y : NaN, sxv: s ? cvx(s.xv) : NaN, syv: s ? s.yv : NaN,
    sStam: s?.stamina ?? -1, sFloor: s?.onFloor ? 1 : 0, sHold: s?.holdingBall ? 1 : 0, sAlive: s?.alive ? 1 : 0,
    ox: o ? cx(o.x) : NaN, oy: o ? o.y : NaN, oxv: o ? cvx(o.xv) : NaN, oyv: o ? o.yv : NaN,
    oStam: o?.stamina ?? -1, oFloor: o?.onFloor ? 1 : 0, oHold: o?.holdingBall ? 1 : 0, oAlive: o?.alive ? 1 : 0,
    bx: cx(b.x), by: b.y, bxv: cvx(b.xv), byv: b.yv,
    ftu: st.ftu, fte: st.fte,
  };
}

// ======================= A4 SANITY CHECK =======================
{
  const eng = new WdbEngine();
  let goals = 0, wins = 0;
  for (let g = 0; g < 10; g++) {
    const a4 = new A4HeavyMode(book);
    a4.reset();
    const mirror = (g % 2) === 1;
    const selfTeam = mirror ? TEAM_RED : TEAM_BLUE;
    const selfId = mirror ? 0 : 1, oppId = 1 - selfId;
    let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 2000 + g, { skipCountdown: true });
    for (let t = 0; t < 1200; t++) {
      const b = a4.act(st, selfId, oppId, t);
      const out = eng.step({ [String(selfId)]: b, [String(oppId)]: 0 }, 1);
      st = out.state;
      if (out.winner !== null) {
        if (out.winner === selfTeam) { wins++; if (out.winInfo?.cause === 'goal') goals++; }
        break;
      }
    }
  }
  console.log(`A4_HeavyMode sanity (10 games vs DoNothing): wins=${wins}/10, goals=${goals}/10\n`);
}

// ======================= D1: INITIAL-STATE & TICK 0-50 DIFF =======================
console.log('====================================================================');
console.log('D1: INITIAL-STATE & ENGINE MIRROR DIFF (Blue vs Red, DoNothing 0/0)');
console.log('====================================================================');
{
  const engPre = new WdbEngine();
  const stPre = engPre.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seedBase, { skipCountdown: false });
  const preB = canonView(stPre, 1, 0, false);
  const preR = canonView(stPre, 0, 1, true);
  console.log('RAW_MAP spawns:', JSON.stringify(RAW_MAP.spawns || RAW_MAP.discs || []));
  console.log(`Pre-countdown t=0 (skip=false, seed=${seedBase}): ftu=${stPre.ftu} | `
    + `Blue sx=${preB.sx.toFixed(6)} Red sx=${preR.sx.toFixed(6)} | `
    + `Blue bx=${preB.bx.toFixed(6)} Red bx=${preR.bx.toFixed(6)} | `
    + `|dsx|=${Math.abs(preB.sx - preR.sx).toExponential(3)} |dbx|=${Math.abs(preB.bx - preR.bx).toExponential(3)}`);

  const engB = new WdbEngine();
  const engR = new WdbEngine();
  let stB = engB.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seedBase, { skipCountdown: true });
  let stR = engR.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seedBase + 1, { skipCountdown: true });

  console.log(`Post-countdown t=0: Blue(seed=${seedBase}) ftu=${stB.ftu} vs Red(seed=${seedBase + 1}) ftu=${stR.ftu}`);
  console.log(`  Blue world discs: id0(RED)=${stB.discs['0'].x.toFixed(6)},${stB.discs['0'].y.toFixed(6)} id1(BLUE)=${stB.discs['1'].x.toFixed(6)},${stB.discs['1'].y.toFixed(6)} ball=${stB.ball.x.toFixed(6)},${stB.ball.y.toFixed(6)}`);
  console.log(`  Red  world discs: id0(RED)=${stR.discs['0'].x.toFixed(6)},${stR.discs['0'].y.toFixed(6)} id1(BLUE)=${stR.discs['1'].x.toFixed(6)},${stR.discs['1'].y.toFixed(6)} ball=${stR.ball.x.toFixed(6)},${stR.ball.y.toFixed(6)}`);
  const samp = new Set([0, 1, 2, 5, 10, 20, 30, 38, 39, 40, 41, 45, 50]);
  console.log('tick | Blue_bx  Red_bx   |dbx|     | Blue_bvx  Red_bvx  |dbvx|    | |dsx|     |dox|     | disc_diffs');
  for (let t = 0; t <= 50; t++) {
    const vB = canonView(stB, 1, 0, false);
    const vR = canonView(stR, 0, 1, true);
    const discDiffs = [];
    for (const k of ['sFloor', 'oFloor', 'sHold', 'oHold', 'sAlive', 'oAlive', 'sStam', 'oStam', 'ftu', 'fte']) {
      if (vB[k] !== vR[k]) discDiffs.push(`${k}:${vB[k]}!=${vR[k]}`);
    }
    if ((vB.bx < 365) !== (vR.bx < 365)) discDiffs.push(`raw_bx<365:${vB.bx < 365}!=${vR.bx < 365}`);
    if (samp.has(t) || discDiffs.length) {
      console.log(
        `${String(t).padStart(4)} | ${vB.bx.toFixed(4).padStart(8)} ${vR.bx.toFixed(4).padStart(8)} ${Math.abs(vB.bx - vR.bx).toExponential(2)} | `
        + `${vB.bxv.toFixed(4).padStart(9)} ${vR.bxv.toFixed(4).padStart(9)} ${Math.abs(vB.bxv - vR.bxv).toExponential(2)} | `
        + `${Math.abs(vB.sx - vR.sx).toExponential(2)} ${Math.abs(vB.ox - vR.ox).toExponential(2)} | ${discDiffs.join(',') || 'none'}`
      );
    }
    if (t < 50) {
      stB = engB.step({ '0': 0, '1': 0 }, 1).state;
      stR = engR.step({ '0': 0, '1': 0 }, 1).state;
    }
  }
}

// ======================= D2: PER-SLOT OBS DIFF + ACTIONS =======================
function slotName(obsSize, i) {
  if (obsSize === OBS_V3_SIZE) return OBS_V3_FIELD_NAMES[i] || `slot_${i}`;
  return OBS_V3_FIELD_NAMES[i]?.replace(/^t-0:/, '') || `slot_${i}`;
}

function runD2Policy(label, polPath, oppName, oppFactory) {
  const pol = WdbPolicy.fromFile(polPath);
  const isV3 = pol.obsSize === OBS_V3_SIZE || pol.obsSize === 316;
  const fieldNames = (i) => slotName(pol.obsSize, i);

  console.log('\n====================================================================');
  console.log(`D2 [${label} vs ${oppName}] (obs=${pol.obsSize}, act=${pol.actionTable.length})`);
  console.log('====================================================================');

  for (const temp of [0.0, 0.05]) {
    let bWin = 0, bLoss = 0, bNg = 0, rWin = 0, rLoss = 0, rNg = 0;
    const bDeadT = [], rDeadT = [];
    const nPairs = 10;
    for (let p = 0; p < nPairs; p++) {
      for (const mirror of [false, true]) {
        const eng = new WdbEngine();
        const trk = isV3 ? new ObsV3Tracker({ includeRays: pol.obsSize === OBS_V3_SIZE }) : null;
        const opp = oppFactory(); opp.reset();
        const selfTeam = mirror ? TEAM_RED : TEAM_BLUE, oppTeam = mirror ? TEAM_BLUE : TEAM_RED;
        const selfId = selfTeam === TEAM_RED ? 0 : 1, oppId = 1 - selfId;
        const seed = seedBase + p * 2 + (mirror ? 1 : 0);
        let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seed, { skipCountdown: true });
        if (trk) trk.reset();
        let prevRaw = 0, winner = null, winInfo = null, deadTick = 1200;
        for (let t = 0; t < 1200; t++) {
          const obs = buildObsForSize(pol.obsSize, st, trk, selfId, oppId, mirror, prevRaw);
          const raw = pol.actRawBits(obs, temp);
          prevRaw = raw;
          const selfW = mirror ? mirrorBits(raw) : raw;
          const oppW = opp.act(st, oppId, selfId, t, raw);
          const out = eng.step({ [String(selfId)]: selfW, [String(oppId)]: oppW }, 1);
          st = out.state;
          if (out.winner !== null) { winner = out.winner; winInfo = out.winInfo; deadTick = t + 1; break; }
        }
        if (!mirror) {
          if (winner === selfTeam) bWin++; else if (winner === oppTeam) bLoss++; else bNg++;
          bDeadT.push(`${deadTick}:${winInfo?.cause || 'ng'}`);
        } else {
          if (winner === selfTeam) rWin++; else if (winner === oppTeam) rLoss++; else rNg++;
          rDeadT.push(`${deadTick}:${winInfo?.cause || 'ng'}`);
        }
      }
    }
    console.log(`Quick ${nPairs}-pair check (temp=${temp}): Blue W/L/NG=${bWin}/${bLoss}/${bNg} [${bDeadT.slice(0, 6).join(',')}] | Red W/L/NG=${rWin}/${rLoss}/${rNg} [${rDeadT.slice(0, 6).join(',')}]`);
  }

  const engB = new WdbEngine(), engR = new WdbEngine();
  const trkB = isV3 ? new ObsV3Tracker({ includeRays: pol.obsSize === OBS_V3_SIZE }) : null;
  const trkR = isV3 ? new ObsV3Tracker({ includeRays: pol.obsSize === OBS_V3_SIZE }) : null;
  const oppB = oppFactory(), oppR = oppFactory();
  oppB.reset(); oppR.reset();
  let stB = engB.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seedBase, { skipCountdown: true });
  let stR = engR.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seedBase, { skipCountdown: true });
  if (trkB) trkB.reset(); if (trkR) trkR.reset();
  let prevB = 0, prevR = 0, firstDiv = -1, bEnd = null, rEnd = null;
  const DISCRETE_BASE = new Set([6, 7, 8, 22, 23, 28, 29, 31, 32, 33, 35, 36, 39, 42, 43]);

  console.log(`\nDeterministic trace (seed=${seedBase}, temp=0.0):`);
  console.log('t  | actB(mB,mrgB)   | actR(mR,mrgR)   | maxDiff  | coreDiff | traceDiff | rayDiff  | discrete_diffs | top3_diffs');

  for (let t = 0; t <= 55; t++) {
    if (bEnd && rEnd) break;
    const obsB = !bEnd ? buildObsForSize(pol.obsSize, stB, trkB, 1, 0, false, prevB) : null;
    const obsR = !rEnd ? buildObsForSize(pol.obsSize, stR, trkR, 0, 1, true, prevR) : null;
    const aiB = obsB ? argmaxInfo(pol, obsB) : null;
    const aiR = obsR ? argmaxInfo(pol, obsR) : null;

    if (aiB && aiR) {
      let maxD = 0, coreD = 0, traceD = 0, rayD = 0;
      const diffs = [];
      const discDiffs = [];
      for (let i = 0; i < pol.obsSize; i++) {
        const d = Math.abs(obsB[i] - obsR[i]);
        if (d > maxD) maxD = d;
        if (i < (isV3 ? 308 : 44)) { if (d > coreD) coreD = d; }
        else if (i < 316) { if (d > traceD) traceD = d; }
        else { if (d > rayD) rayD = d; }
        if (d > 1e-7) diffs.push({ i, name: fieldNames(i), b: obsB[i], r: obsR[i], d });
        const slot = i % 44;
        if (i < (isV3 ? 308 : 44) && DISCRETE_BASE.has(slot) && d > 1e-6) {
          discDiffs.push(`${fieldNames(i)}(${obsB[i]}!=${obsR[i]})`);
        }
      }
      diffs.sort((a, b) => b.d - a.d);
      const actDiff = aiB.idx !== aiR.idx;
      if (actDiff && firstDiv < 0) firstDiv = t;

      if (t <= 6 || (t >= 30 && t <= 50) || actDiff || discDiffs.length > 0 || t === firstDiv + 1) {
        const top3 = diffs.slice(0, 3).map((x) => `${x.name}:${x.d.toExponential(1)}`).join(' ');
        const bStr = `${String(aiB.idx).padStart(2)}(${String(aiB.mask).padStart(2)},${aiB.margin.toFixed(2)})`;
        const rStr = `${String(aiR.idx).padStart(2)}(${String(aiR.mask).padStart(2)},${aiR.margin.toFixed(2)})`;
        console.log(
          `${String(t).padStart(2)}${actDiff ? '*' : ' '}| ${bStr.padEnd(15)} | ${rStr.padEnd(15)} | `
          + `${maxD.toExponential(2)} | ${coreD.toExponential(2)} | ${traceD.toExponential(2)}  | ${rayD.toExponential(2)} | `
          + `${(discDiffs.slice(0, 3).join(',') || '-').padEnd(14)} | ${top3}`
        );
      }

      if (t === firstDiv) {
        console.log(`\n  >>> FIRST ACTION DIVERGENCE at t=${t}: Blue=${aiB.idx}(mask=${aiB.mask}, top2=${aiB.idx2}/${aiB.mask2}, mrg=${aiB.margin.toFixed(4)}) vs Red=${aiR.idx}(mask=${aiR.mask}, top2=${aiR.idx2}/${aiR.mask2}, mrg=${aiR.margin.toFixed(4)})`);
        console.log('  Top 12 differing slots at t_div:');
        for (const x of diffs.slice(0, 12)) {
          console.log(`    [${String(x.i).padStart(3)}] ${x.name.padEnd(24)} Blue=${x.b.toFixed(6)} Red=${x.r.toFixed(6)} |diff|=${x.d.toExponential(3)}`);
        }
        const testSwap = (name, start, end) => {
          const sw = obsB.slice();
          for (let k = start; k < end; k++) sw[k] = obsR[k];
          const sInfo = argmaxInfo(pol, sw);
          return `${name}->act=${sInfo.idx}(mask=${sInfo.mask})`;
        };
        const groups = isV3
          ? [testSwap('core_all', 0, 308), testSwap('core_t0', 0, 44), testSwap('trace', 308, 316), testSwap('rays_all', 316, 444)]
          : [testSwap('core_all', 0, pol.obsSize)];
        const singles = [];
        for (const x of diffs.slice(0, 20)) {
          const sw = obsB.slice(); sw[x.i] = obsR[x.i];
          const sInfo = argmaxInfo(pol, sw);
          if (sInfo.idx !== aiB.idx) singles.push(`${x.name}[${x.i}]->${sInfo.idx}(${sInfo.mask})`);
        }
        console.log('  Counterfactual group swaps (Blue obs + Red slice):', groups.join(' | '));
        console.log('  Single-slot swaps that flip Blue at t_div:', singles.length ? singles.join(', ') : '(none alone; cumulative continuous shift)');
      }
    } else {
      const bStat = bEnd ? `DEAD(${bEnd.cause},m=${bEnd.deaths?.[0]?.m},v=${bEnd.deathDetails?.[0]?.preBallSpeed?.toFixed(1)})` : `act=${aiB.idx}(${aiB.mask})`;
      const rStat = rEnd ? `DEAD(${rEnd.cause},m=${rEnd.deaths?.[0]?.m},v=${rEnd.deathDetails?.[0]?.preBallSpeed?.toFixed(1)})` : `act=${aiR.idx}(${aiR.mask})`;
      console.log(`${String(t).padStart(2)} | Blue=${bStat} | Red=${rStat}`);
    }

    if (!bEnd) {
      prevB = aiB.mask;
      const oppW = oppB.act(stB, 0, 1, t, aiB.mask);
      const outB = engB.step({ '1': aiB.mask, '0': oppW }, 1);
      stB = outB.state;
      if (outB.winner !== null) { bEnd = outB.winInfo; console.log(`  [BLUE ENDED t=${t + 1}] winner=${outB.winner === TEAM_BLUE ? 'BLUE' : 'RED'} cause=${bEnd?.cause} details=${JSON.stringify(bEnd?.deathDetails)}`); }
    }
    if (!rEnd) {
      prevR = aiR.mask;
      const oppW = oppR.act(stR, 1, 0, t, aiR.mask);
      const outR = engR.step({ '0': mirrorBits(aiR.mask), '1': oppW }, 1);
      stR = outR.state;
      if (outR.winner !== null) { rEnd = outR.winInfo; console.log(`  [RED  ENDED t=${t + 1}] winner=${outR.winner === TEAM_RED ? 'RED' : 'BLUE'} cause=${rEnd?.cause} details=${JSON.stringify(rEnd?.deathDetails)}`); }
    }
  }
}

// ======================= D3: CHAOS PROBE (500 BLUE + 500 RED) =======================
function runD3Chaos(label, polPath) {
  const pol = WdbPolicy.fromFile(polPath);
  const isV3 = pol.obsSize === OBS_V3_SIZE || pol.obsSize === 316;
  const includeRays = pol.obsSize === OBS_V3_SIZE;
  const epsList = [1e-4, 1e-3, 1e-2, 1e-1, 1.0];

  console.log('\n====================================================================');
  console.log(`D3 CHAOS PROBE [${label}] (obs=${pol.obsSize}, act=${pol.actionTable.length}, 500 Blue + 500 Red states)`);
  console.log('====================================================================');

  const opps = [
    ['DoNothing', () => new A1IdleGoalCamper()],
    ['Keeper', () => new KeeperBot(book)],
    ['Shooter', () => new ShooterBot(book)],
    ['RuleBoss', () => new JsRuleBoss(true, true, 1, false, false, book)],
  ];

  const samples = { blue: [], red: [] };
  let rng = 20261215;
  const nextRand = () => { rng = (rng * 1664525 + 1013904223) >>> 0; return (rng / 4294967296); };

  for (const mirror of [false, true]) {
    const sideKey = mirror ? 'red' : 'blue';
    let oi = 0, g = 0;
    while (samples[sideKey].length < 500 && g < 400) {
      const [, mkOpp] = opps[oi % opps.length]; oi++;
      const opp = mkOpp(); opp.reset();
      const eng = new WdbEngine();
      const trk = isV3 ? new ObsV3Tracker({ includeRays }) : null;
      const selfTeam = mirror ? TEAM_RED : TEAM_BLUE;
      const selfId = selfTeam === TEAM_RED ? 0 : 1, oppId = 1 - selfId;
      let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seedBase + 500 + g++, { skipCountdown: true });
      if (trk) trk.reset();
      let prevRaw = 0, taken = 0;
      for (let t = 0; t < 350 && samples[sideKey].length < 500 && taken < 25; t++) {
        const snapTrk = trk ? {
          ring: trk.ring.slice(), sent: trk.sent.slice(),
          heavyTrace: trk.heavyTrace, grappleTrace: trk.grappleTrace,
          hyst: { ...trk.hyst }, initialized: trk.initialized,
        } : null;
        const obs0 = buildObsForSize(pol.obsSize, st, trk, selfId, oppId, mirror, prevRaw);
        const ai0 = argmaxInfo(pol, obs0);

        if ((t === 0 && g <= 4) || (t > 0 && (t % 4 === 0 || nextRand() < 0.2))) {
          const stClone = {
            ...st,
            ball: { ...st.ball },
            discs: { '0': st.discs['0'] ? { ...st.discs['0'] } : null, '1': st.discs['1'] ? { ...st.discs['1'] } : null },
            physics: st.physics ? {
              ...st.physics,
              bodies: st.physics.bodies.map((b, bi) => (bi === eng.ballIdx && b ? { ...b, p: b.p.slice() } : b)),
            } : null,
          };
          samples[sideKey].push({ st: stClone, ballIdx: eng.ballIdx, snapTrk, selfId, oppId, mirror, prevRaw, obs0, a0: ai0.idx, margin: ai0.margin });
          taken++;
        }

        const raw = pol.actRawBits(obs0, 0.05);
        prevRaw = raw;
        const oppW = opp.act(st, oppId, selfId, t, raw);
        const out = eng.step({ [String(selfId)]: mirror ? mirrorBits(raw) : raw, [String(oppId)]: oppW }, 1);
        st = out.state;
        if (out.winner !== null) break;
      }
    }
  }

  const pct = (arr, q) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  };
  for (const sk of ['blue', 'red']) {
    const ms = samples[sk].map((s) => s.margin);
    console.log(`Logit margin (${sk}, n=${ms.length}): p5=${pct(ms, 0.05).toFixed(4)} p10=${pct(ms, 0.10).toFixed(4)} p25=${pct(ms, 0.25).toFixed(4)} p50=${pct(ms, 0.50).toFixed(4)}`);
  }

  const evalPerturb = (modeName, perturbFn) => {
    console.log(`\nPerturbation mode: ${modeName}`);
    console.log('eps (px) | Blue Flip%     | Red Flip%      | Total Flip%     | DiscBitFlip%');
    for (const eps of epsList) {
      let bF = 0, rF = 0, bitF = 0;
      for (const sk of ['blue', 'red']) {
        for (let si = 0; si < samples[sk].length; si++) {
          const sm = samples[sk][si];
          const stP = {
            ...sm.st,
            ball: { ...sm.st.ball },
            discs: { '0': sm.st.discs['0'] ? { ...sm.st.discs['0'] } : null, '1': sm.st.discs['1'] ? { ...sm.st.discs['1'] } : null },
            physics: sm.st.physics ? {
              ...sm.st.physics,
              bodies: sm.st.physics.bodies.map((b, bi) => (bi === sm.ballIdx && b ? { ...b, p: b.p.slice() } : b)),
            } : null,
          };
          perturbFn(stP, sm, eps, nextRand);
          if (stP.physics?.bodies?.[sm.ballIdx]) {
            stP.physics.bodies[sm.ballIdx].p[0] = stP.ball.x / PPM;
            stP.physics.bodies[sm.ballIdx].p[1] = stP.ball.y / PPM;
          }
          let trkP = null;
          if (sm.snapTrk) {
            trkP = new ObsV3Tracker({ includeRays });
            trkP.ring = sm.snapTrk.ring.slice();
            trkP.sent = sm.snapTrk.sent.slice();
            trkP.heavyTrace = sm.snapTrk.heavyTrace;
            trkP.grappleTrace = sm.snapTrk.grappleTrace;
            trkP.hyst = { ...sm.snapTrk.hyst };
            trkP.initialized = sm.snapTrk.initialized;
          }
          const obsP = buildObsForSize(pol.obsSize, stP, trkP, sm.selfId, sm.oppId, sm.mirror, sm.prevRaw);
          const aiP = argmaxInfo(pol, obsP);
          if (aiP.idx !== sm.a0) {
            if (sk === 'blue') bF++; else rF++;
            let flippedBit = false;
            for (const bIdx of [6, 28, 31, 33, 35]) {
              if (Math.abs(obsP[bIdx] - sm.obs0[bIdx]) > 0.5) flippedBit = true;
            }
            if (flippedBit) bitF++;
          }
        }
      }
      const totF = bF + rF;
      const nb = Math.max(1, samples.blue.length), nr = Math.max(1, samples.red.length), nt = nb + nr;
      console.log(
        `${String(eps).padEnd(8)} | ${(100 * bF / nb).toFixed(2).padStart(5)}% (${String(bF).padStart(3)}) | `
        + `${(100 * rF / nr).toFixed(2).padStart(5)}% (${String(rF).padStart(3)}) | `
        + `${(100 * totF / nt).toFixed(2).padStart(5)}% (${String(totF).padStart(4)}) | ${(100 * bitF / nt).toFixed(2)}%`
      );
    }
  };

  evalPerturb('All pos (ball x/y, self x/y, opp x/y) uniform [-eps, +eps] px', (stP, _sm, eps, rnd) => {
    const u = () => (rnd() * 2 - 1) * eps;
    stP.ball.x += u(); stP.ball.y += u();
    for (const id of ['0', '1']) {
      if (stP.discs[id]?.alive) { stP.discs[id].x += u(); stP.discs[id].y += u(); }
    }
  });
  evalPerturb('Ball-X only uniform [-eps, +eps] px', (stP, _sm, eps, rnd) => {
    stP.ball.x += (rnd() * 2 - 1) * eps;
  });
}

if (pol444Path && fs.existsSync(pol444Path)) {
  runD2Policy('444d/42a', pol444Path, 'DoNothing', () => new A1IdleGoalCamper());
  runD2Policy('444d/42a', pol444Path, 'Keeper', () => new KeeperBot(book));
  runD3Chaos('444d/42a', pol444Path);
} else {
  console.log('\n[SKIPPED 444d D2/D3: wdb.policy.json not found — upload wdb.policy.json to /content/ or run on Kaggle]');
}

if (pol44Path && fs.existsSync(pol44Path)) {
  runD2Policy('44d/36a_control', pol44Path, 'DoNothing', () => new A1IdleGoalCamper());
  runD3Chaos('44d/36a_control', pol44Path);
}
