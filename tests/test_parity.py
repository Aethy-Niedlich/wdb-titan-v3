"""Gate: JS <-> Python obs.v3 parity <= 1e-6 over >= 10,000 real states + zero duplicate channels."""
from __future__ import annotations
import json, subprocess, sys
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "train"))
from features import OBS_V3_SIZE, ObsV3Tracker

JS_GEN = r"""
import { WdbEngine, TEAM_RED, TEAM_BLUE, PPM } from './sim/wdb_engine.mjs';
import { ObsV3Tracker, ACTION_TABLE_V2 } from './sim/features.mjs';
import { JsRuleBoss } from './sim/scripted_bots.mjs';

const eng = new WdbEngine();
const trk = new ObsV3Tracker();
const boss0 = new JsRuleBoss(false, true, 1, true, false);
const boss1 = new JsRuleBoss(false, true, 1, false, false);
const EPISODES = 18;
const TICKS = 600;
let seed = 100;

for (let ep = 0; ep < EPISODES; ep++) {
  const skip = ep >= 4;
  const mirror = (ep % 2) === 1;
  const selfId = mirror ? 0 : 1, oppId = 1 - selfId;
  let st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seed++, { skipCountdown: skip });
  trk.reset();
  boss0.reset(); boss1.reset();
  let lastSent = 0;

  for (let t = 0; t < TICKS; t++) {
    const jsObs = trk.observe(st, selfId, oppId, mirror, lastSent);
    const physOut = {
      bodies: st.physics.bodies.map((b) => (b ? { p: b.p, a: b.a, fx: b.fx } : null)),
      ss: st.physics.ss,
    };
    if (t === 0) {
      physOut.shapes = st.physics.shapes;
      physOut.fixtures = st.physics.fixtures;
    }
    const rec = {
      reset: t === 0,
      tick: t,
      selfId, oppId, mirror, lastSent,
      state: { ball: st.ball, discs: st.discs, ftu: st.ftu, capZones: st.capZones, physics: physOut },
      jsObs: Array.from(jsObs),
    };
    process.stdout.write(JSON.stringify(rec) + '\n');
    const rawMask = (ep % 3 === 0)
      ? (mirror ? boss0.act(st, selfId, oppId, t) : boss1.act(st, selfId, oppId, t))
      : ACTION_TABLE_V2[(ep * 131 + t * 17) % ACTION_TABLE_V2.length];
    const oppMask = (ep % 2 === 0)
      ? (mirror ? boss1.act(st, oppId, selfId, t) : boss0.act(st, oppId, selfId, t))
      : ACTION_TABLE_V2[(ep * 59 + t * 29) % ACTION_TABLE_V2.length];
    lastSent = rawMask;
    const res = eng.step({ [String(selfId)]: rawMask, [String(oppId)]: oppMask }, 1);
    if (res.winner !== null) {
      st = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], seed++, { skipCountdown: true });
      boss0.reset(); boss1.reset();
    } else {
      st = res.state;
    }
  }
}

// Edge-case sweep (200 ticks) exercising rare channels (holdingBall, opp_cliff, net_threat, heavy, ropes)
{
  const base = eng.reset([{ id: 0, team: TEAM_RED }, { id: 1, team: TEAM_BLUE }], 999, { skipCountdown: true });
  trk.reset();
  for (let t = 0; t < 200; t++) {
    const st = structuredClone(base);
    const sx = 200 + (t % 7) * 5;
    const sy = (t % 10 < 3) ? (443 + (t % 3) * 3) : (230 + (t % 5) * 6);
    const threat = (t % 5 === 0);
    const deadbandTest = (t % 16 === 0 && !threat);
    const rayAng = (t % 16) * (2 * Math.PI / 16);
    const bx = threat ? 45 : (deadbandTest ? (364 + (t % 3) * 0.5) : (sx + 55 * Math.cos(rayAng)));
    const by = threat ? 410 : (sy + 55 * Math.sin(rayAng));
    const bvx = threat ? -160 : ((t % 11) - 5) * 35;
    st.ball = { x: bx, y: by, xv: bvx, yv: (t % 7 - 3) * 20 };
    if (st.physics?.bodies?.[4]) st.physics.bodies[4].p = [bx / PPM, by / PPM];
    st.discs['1'].x = sx;
    st.discs['1'].y = sy;
    st.discs['1'].holdingBall = (t % 4 === 0);
    st.discs['1'].heavy = (t % 3 === 0);
    st.discs['1'].rope = (t % 4 === 0) ? [bx, by] : null;
    st.discs['0'].alive = (t % 11 !== 0);
    st.discs['0'].x = 460 + (t % 17) * 8;
    st.discs['0'].stamina = (t % 6 === 0) ? 350 : 950;
    st.discs['0'].holdingBall = (t % 13 === 0);
    st.discs['0'].rope = (t % 7 === 0) ? [bx, by] : null;
    st.ftu = (t % 9 === 0) ? 45 : -1;

    const raw = ACTION_TABLE_V2[t % ACTION_TABLE_V2.length];
    const jsObs = trk.observe(st, 1, 0, false, raw);
    const physOut = {
      bodies: st.physics.bodies.map((b) => (b ? { p: b.p, a: b.a, fx: b.fx } : null)),
      ss: st.physics.ss,
    };
    if (t === 0) { physOut.shapes = st.physics.shapes; physOut.fixtures = st.physics.fixtures; }
    process.stdout.write(JSON.stringify({
      reset: t === 0, tick: t, selfId: 1, oppId: 0, mirror: false, lastSent: raw,
      state: { ball: st.ball, discs: st.discs, ftu: st.ftu, capZones: st.capZones, physics: physOut },
      jsObs: Array.from(jsObs),
    }) + '\n');
  }
}
"""

def main():
    proc = subprocess.Popen(
        ["node", "--input-type=module", "-e", JS_GEN],
        cwd=ROOT, stdout=subprocess.PIPE, text=True, bufsize=1,
    )
    trk = ObsV3Tracker()
    cached_shapes = None
    cached_fixtures = None
    max_diff = 0.0
    worst_idx = -1
    count = 0
    active_rows = []

    assert proc.stdout is not None
    for line in proc.stdout:
        rec = json.loads(line)
        st = rec["state"]
        if rec["reset"]:
            trk.reset()
            cached_shapes = st["physics"]["shapes"]
            cached_fixtures = st["physics"]["fixtures"]
        else:
            st["physics"]["shapes"] = cached_shapes
            st["physics"]["fixtures"] = cached_fixtures

        py_obs = trk.observe(st, rec["selfId"], rec["oppId"], rec["mirror"], rec["lastSent"])
        js_obs = np.asarray(rec["jsObs"], dtype=np.float32)
        diff = np.abs(py_obs - js_obs)
        md = float(diff.max())
        if md > max_diff:
            max_diff = md
            worst_idx = int(diff.argmax())
        if rec["tick"] >= 65:
            active_rows.append(py_obs.copy())
        count += 1

    rc = proc.wait()
    assert rc == 0, f"Node parity generator failed with exit code {rc}"
    assert count >= 10_000, f"Expected >= 10,000 states, got {count}"
    print(f"PARITY RESULT: states={count} | dims={OBS_V3_SIZE} | max_abs_diff={max_diff:.3e} (worst_col={worst_idx})")
    assert max_diff <= 1e-6, f"PARITY FAILED: max_abs_diff={max_diff} > 1e-6 (col={worst_idx})"

    X = np.vstack(active_rows)
    zero_cols = [i for i in range(OBS_V3_SIZE) if float(np.max(np.abs(X[:, i]))) < 1e-8]
    dups = []
    for i in range(OBS_V3_SIZE):
        for j in range(i + 1, OBS_V3_SIZE):
            if np.allclose(X[:, i], X[:, j], atol=1e-6):
                dups.append((i, j))
    if zero_cols or dups:
        raise AssertionError(f"Duplicate/dead observation channels: dups={dups[:5]}, zero_cols={zero_cols[:10]}")
    print(f"DUPLICATE CHECK OK: 0 dead channels, 0 duplicate pairs across all {OBS_V3_SIZE} features (over {len(X)} post-fill rows)!")


if __name__ == "__main__":
    main()
