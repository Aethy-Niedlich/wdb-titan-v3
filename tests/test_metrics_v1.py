# Unit tests for contracts/metrics_v1.json formulas & missing-value rules.
from __future__ import annotations
import json, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "rig"))
import measure_rig as mr

doc = json.loads((ROOT / "contracts" / "metrics_v1.json").read_text(encoding="utf-8"))
assert doc["version"] == "1.0.0"
assert "UNVERIFIED" in doc["reference_status"]

b0 = mr._empty_bucket()
b0["n"] = 10
s0 = mr._summarize_bucket(b0)
assert s0["g_share"] is None and s0["kill_share"] is None and s0["otd_win_share"] is None
assert s0["m2"]["far_side_pct"] is None and s0["m7_titan_def"]["attack_pct"] is None
assert s0["launch"]["h_ang_bits"] is None and s0["launch"]["occupied_bins"] == 0
assert s0["max_bx"]["p50"] is None

b1 = mr._empty_bucket()
b1["n"] = 10; b1["wins"] = 4; b1["goals_scored"] = 1; b1["opp_self_kills"] = 3
b1["max_bx"] = [365.0, 400.0, 450.0, 500.0, 550.0, 600.0, 650.0, 690.0, 700.0, 707.5]
b1["launch_bins"][18] = 5; b1["launch_bins"][19] = 5; b1["launch_bins"][20] = 5; b1["launch_bins"][21] = 5
b1["jumps"] = 8; b1["jumps_far_side"] = 2; b1["jumps_opp_half"] = 1
b1["releases"] = 10; b1["releases_attack"] = 7
s1 = mr._summarize_bucket(b1)
assert abs(s1["g_share"] - 0.25) < 1e-6 and abs(s1["kill_share"] - 0.75) < 1e-6
assert abs(s1["otd_rate"] - 0.30) < 1e-6
assert abs(s1["launch"]["h_ang_bits"] - 2.0) < 1e-6 and s1["launch"]["occupied_bins"] == 4
assert abs(s1["m2"]["far_side_pct"] - 0.25) < 1e-6 and abs(s1["m2"]["opp_half_pct"] - 0.125) < 1e-6
assert abs(s1["m7_titan_def"]["attack_pct"] - 0.70) < 1e-6
assert s1["max_bx"]["p50"] in (550.0, 600.0) and s1["max_bx"]["p99"] == 707.5
assert mr.PROBE_ROLE["A4_HeavyMode"] == "stress"
print("METRICS V1 FIXTURE TESTS OK! Missing-value nulls, H_ang=2.0 bits, gShare+killShare=1, M2, M7, A4=stress verified.")
