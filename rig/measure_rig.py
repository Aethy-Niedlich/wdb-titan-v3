"""Honest WDB scoreboard & Pass 5 diagnostic rig (per-side split, blocking symmetry gate, role-aware probe/net audits)."""
from __future__ import annotations
import argparse, json, math, os, resource, statistics, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKER = ROOT / "rig" / "eval_worker.mjs"

ALL_PROBES = [
    ("RuleBoss(hard)",    {"kind": "scripted", "mode": "rule_hard"},         "shooter"),
    ("TapeBoss",          {"kind": "scripted", "mode": "tape_boss"},         "shooter"),
    ("BaiterBoss",        {"kind": "scripted", "mode": "baiter_boss"},       "shooter"),
    ("A1_IdleGoalCamper", {"kind": "scripted", "mode": "A1_IdleGoalCamper"}, "defender"),
    ("A2_BallCuller",     {"kind": "scripted", "mode": "A2_BallCuller"},     "defender"),
    ("A3_WallHugger",     {"kind": "scripted", "mode": "A3_WallHugger"},     "defender"),
    ("A4_HeavyMode",      {"kind": "scripted", "mode": "A4_HeavyMode"},      "stress"),
    ("A5_FeintChaser",    {"kind": "scripted", "mode": "A5_FeintChaser"},    "feint"),
    ("A6_AngleShooter",   {"kind": "scripted", "mode": "A6_AngleShooter"},   "shooter"),
    ("A7_Spammer",        {"kind": "scripted", "mode": "A7_Spammer"},        "chaos"),
    ("A8_FixedSide",      {"kind": "scripted", "mode": "A8_FixedSide"},      "shooter"),
    ("A9_Mirror",         {"kind": "scripted", "mode": "A9_Mirror"},         "shooter"),
    ("A10_GrappleHugger", {"kind": "scripted", "mode": "A10_GrappleHugger"}, "defender"),
    ("Keeper",            {"kind": "scripted", "mode": "Keeper"},            "defender"),
    ("Shooter",           {"kind": "scripted", "mode": "Shooter"},           "shooter"),
]
PROBE_MAP = {k: v for k, v, _ in ALL_PROBES}
PROBE_MAP["DoNothing"] = {"kind": "scripted", "mode": "DoNothing"}
PROBE_ROLE = {k: role for k, _, role in ALL_PROBES}
PROBE_ROLE["DoNothing"] = "control"


def wilson_ci(wins: int, n: int, z: float = 1.959963984540054) -> tuple[float, float, float]:
    if n <= 0: return 0.0, 0.0, 1.0
    p = wins / n; denom = 1.0 + (z * z) / n; center = (p + (z * z) / (2.0 * n)) / denom
    half = (z / denom) * math.sqrt((p * (1.0 - p)) / n + (z * z) / (4.0 * n * n))
    return p, max(0.0, center - half), min(1.0, center + half)


def _median(arr: list[float]) -> float | None:
    return round(float(statistics.median(arr)), 2) if arr else None


def _pct(arr: list[float], q: float) -> float | None:
    if not arr: return None
    s = sorted(arr)
    idx = min(len(s) - 1, max(0, int(round(q * (len(s) - 1)))))
    return round(float(s[idx]), 1)


def _fmt_pct_pair(a: float | None, b: float | None) -> str:
    sa = f"{100*a:3.0f}%" if a is not None else "n/a"
    sb = f"{100*b:3.0f}%" if b is not None else "n/a"
    return f"{sa}/{sb}"


def _empty_bucket() -> dict:
    int_keys = ("n", "wins", "losses", "no_goal", "goals_scored", "opp_self_kills", "goals_conceded", "own_self_kills", "tt1g_sum", "tt1g_n", "self_m1", "self_m3", "self_m4", "self_m1_fast_ball", "self_m1_slow_ball", "opp_m1", "opp_m3", "opp_m4", "opp_m1_shot", "opp_m1_blunder", "n_launches", "jumps", "jumps_far_side", "jumps_opp_half", "releases", "releases_attack")
    d = {k: 0 for k in int_keys}
    for lk in ("self_m1_speeds", "opp_m1_speeds", "goal_speeds", "self_survival_ticks", "decision_ticks", "max_bx"): d[lk] = []
    d["launch_bins"] = [0] * 36
    d["goal_sources"] = {}
    return d


def _merge_bucket(dst: dict, src: dict) -> None:
    for k in ("n", "wins", "losses", "no_goal", "goals_scored", "opp_self_kills", "goals_conceded", "own_self_kills", "tt1g_sum", "tt1g_n", "self_m1", "self_m3", "self_m4", "self_m1_fast_ball", "self_m1_slow_ball", "opp_m1", "opp_m3", "opp_m4", "opp_m1_shot", "opp_m1_blunder", "n_launches", "jumps", "jumps_far_side", "jumps_opp_half", "releases", "releases_attack"): dst[k] += src[k]
    for lk in ("self_m1_speeds", "opp_m1_speeds", "goal_speeds", "self_survival_ticks", "decision_ticks", "max_bx"): dst[lk].extend(src[lk])
    for i in range(36): dst["launch_bins"][i] += src["launch_bins"][i]
    for gk, gv in src["goal_sources"].items(): dst["goal_sources"][gk] = dst["goal_sources"].get(gk, 0) + int(gv)


def _summarize_bucket(b: dict) -> dict:
    n = b["n"]; p, lo, hi = wilson_ci(b["wins"], n); wins = b["wins"]
    bins = b["launch_bins"]; n_l = sum(bins)
    h_ang = round(-sum((c / n_l) * math.log2(c / n_l) for c in bins if c > 0), 4) if n_l > 0 else None
    occ_bins = sum(1 for c in bins if c > 0)
    j = b["jumps"]; rel = b["releases"]
    return {
        "games": n, "wins": wins, "losses": b["losses"], "no_goal": b["no_goal"],
        "win_rate": round(p, 6), "wilson_ci_95": [round(lo, 6), round(hi, 6)],
        "g_share": round(b["goals_scored"] / wins, 4) if wins > 0 else None,
        "kill_share": round(b["opp_self_kills"] / wins, 4) if wins > 0 else None,
        "otd_win_share": round(b["opp_self_kills"] / wins, 4) if wins > 0 else None,
        "otd_rate": round(b["opp_self_kills"] / n, 4) if n > 0 else None,
        "max_bx": {"p50": _pct(b["max_bx"], 0.50), "p90": _pct(b["max_bx"], 0.90), "p99": _pct(b["max_bx"], 0.99)},
        "launch": {"h_ang_bits": h_ang, "occupied_bins": occ_bins, "grid_bins": 36, "range_deg": [-180, 180], "n_launches": n_l, "bins": bins},
        "m2": {"jumps": j, "jumps_per_ep": round(j / n, 3) if n > 0 else None, "far_side_pct": round(b["jumps_far_side"] / j, 4) if j > 0 else None, "opp_half_pct": round(b["jumps_opp_half"] / j, 4) if j > 0 else None},
        "m7_titan_def": {"releases": rel, "releases_per_ep": round(rel / n, 3) if n > 0 else None, "attack_pct": round(b["releases_attack"] / rel, 4) if rel > 0 else None},
        "median_self_survival_s": round((_median(b["self_survival_ticks"]) or 0.0) / 30.0, 3),
        "median_decision_s": round(((_median(b["decision_ticks"]) or 0.0) / 30.0) if b["decision_ticks"] else 0.0, 3),
        "our_deaths": {"m1": b["self_m1"], "m1_fast_ball": b["self_m1_fast_ball"], "m1_slow_ball": b["self_m1_slow_ball"], "m3": b["self_m3"], "m4": b["self_m4"], "median_ball_speed_px_s": _median(b["self_m1_speeds"])},
        "opp_deaths": {"m1": b["opp_m1"], "m1_shot": b["opp_m1_shot"], "m1_blunder": b["opp_m1_blunder"], "m3_goal": b["opp_m3"], "m4": b["opp_m4"], "median_ball_speed_px_s": _median(b["opp_m1_speeds"])},
        "goals": {"scored": b["goals_scored"], "conceded": b["goals_conceded"], "median_entry_speed_px_s": _median(b["goal_speeds"]), "sources": b["goal_sources"]},
    }


def run_matchup(candidate: str | None, cand_spec: dict | None, opp_spec: dict, games: int, workers: int, lag: int, temp: float) -> dict:
    per = [g for g in [games // workers + (1 if i < (games % workers) else 0) for i in range(workers)] if g > 0]
    n_w = len(per)
    def _run_one(idx: int):
        payload = json.dumps({"candidate": candidate, "candidateSpec": cand_spec, "opponent": opp_spec, "games": per[idx], "seedBase": 10000 + sum(per[:idx]), "seedOffset": sum(per[:idx]), "lag": lag, "temp": temp, "bookPath": str(ROOT / "train_pool" / "kickoff_tapes.json")})
        return json.loads(subprocess.run(["node", str(WORKER)], input=payload, cwd=ROOT, capture_output=True, text=True, check=True).stdout)
    ru0 = resource.getrusage(resource.RUSAGE_CHILDREN); t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=n_w) as ex: parts = list(ex.map(_run_one, range(n_w)))
    wall_s = time.perf_counter() - t0; ru1 = resource.getrusage(resource.RUSAGE_CHILDREN)
    child_cpu_s = max(0.0, (ru1.ru_utime - ru0.ru_utime) + (ru1.ru_stime - ru0.ru_stime))
    agg = _empty_bucket(); agg["rew_sums"] = {}; agg["by_side"] = {"blue": _empty_bucket(), "red": _empty_bucket()}
    agg["wall_s"] = wall_s; agg["child_cpu_s"] = child_cpu_s; agg["n_workers_used"] = n_w
    for pr in parts:
        _merge_bucket(agg, pr); _merge_bucket(agg["by_side"]["blue"], pr["by_side"]["blue"]); _merge_bucket(agg["by_side"]["red"], pr["by_side"]["red"])
        for rk, rv in pr["rew_sums"].items(): agg["rew_sums"][rk] = agg["rew_sums"].get(rk, 0.0) + float(rv)
    agg["total_ticks"] = agg["tt1g_sum"] + agg["no_goal"] * 1200
    agg["ticks_per_s"] = agg["total_ticks"] / max(1e-9, wall_s)
    agg["per_worker_cpu_pct"] = 100.0 * child_cpu_s / max(1e-9, wall_s * n_w)
    return agg


def run_probe_audit(games: int, workers: int, out_json: str, out_md: str):
    print(f"\n=== ROLE-AWARE PROBE AUDIT (n={games}/pair, workers={workers}) ===", flush=True)
    tot_wall, tot_ticks, tot_cpu = 0.0, 0, 0.0
    dn_spec = PROBE_MAP["DoNothing"]
    sh_dn = run_matchup(None, PROBE_MAP["Shooter"], dn_spec, games, workers, 0, 0.0)
    tot_wall += sh_dn["wall_s"]; tot_ticks += sh_dn["total_ticks"]; tot_cpu += sh_dn["child_cpu_s"]
    shooter_dn_goals = max(1, sh_dn["goals_scored"])
    print(f"Baseline Shooter vs DoNothing: {sh_dn['goals_scored']}/{games} goals, self_kill={100*(sh_dn['self_m1']+sh_dn['self_m4'])/games:.1f}%", flush=True)
    rows = []
    md = [f"# Role-Aware Probe Validity Audit (n={games}/pair, workers={workers})", "", "| Probe | Role | vs DN WR | SK% (DN) | Goals (DN) | Block Eff | vs Probes WR | SK% (Prb) | MedSurv (DN/Prb) | Valid? | Reason |", "|---|---|---:|---:|---:|---:|---:|---:|---|---|---|"]
    print(f"{'Probe':19s} | {'Role':8s} | {'vsDN WR':>7s} | {'SK%':>4s} | {'Goals':>5s} | {'BlockEff':>8s} | {'vsPrb WR':>8s} | {'SK%':>4s} | {'MedSurv':>11s} | {'Valid?':7s} | Reason", flush=True)
    print("-" * 130, flush=True)
    for pname, pspec, role in ALL_PROBES:
        rp = run_matchup(None, pspec, dn_spec, games, workers, 0, 0.0)
        tot_wall += rp["wall_s"]; tot_ticks += rp["total_ticks"]; tot_cpu += rp["child_cpu_s"]
        dn_wr = rp["wins"] / max(1, rp["n"]); dn_sk = (rp["self_m1"] + rp["self_m4"]) / max(1, rp["n"]); dn_surv = (_median(rp["self_survival_ticks"]) or 0.0) / 30.0
        sh_vs_p = run_matchup(None, PROBE_MAP["Shooter"], pspec, games, workers, 0, 0.0)
        tot_wall += sh_vs_p["wall_s"]; tot_ticks += sh_vs_p["total_ticks"]; tot_cpu += sh_vs_p["child_cpu_s"]
        block_eff = 1.0 - (sh_vs_p["goals_scored"] / shooter_dn_goals)
        agg = _empty_bucket()
        for oname, ospec, _ in ALL_PROBES:
            if oname == pname: continue
            r = run_matchup(None, pspec, ospec, games, workers, 0, 0.0)
            tot_wall += r["wall_s"]; tot_ticks += r["total_ticks"]; tot_cpu += r["child_cpu_s"]; _merge_bucket(agg, r)
        pr_wr = agg["wins"] / max(1, agg["n"]); pr_sk = (agg["self_m1"] + agg["self_m4"]) / max(1, agg["n"]); pr_surv = (_median(agg["self_survival_ticks"]) or 0.0) / 30.0
        reasons = []
        if dn_sk > 0.50 or pr_sk > 0.50: reasons.append(f"SK>50% (dn={100*dn_sk:.0f}%, pr={100*pr_sk:.0f}%)")
        if role == "shooter" and rp["goals_scored"] == 0: reasons.append("0_goals_vs_DoNothing")
        if role == "defender" and pname != "A1_IdleGoalCamper" and block_eff < 0.50: reasons.append(f"block_eff<50% ({100*block_eff:.0f}%)")
        valid = len(reasons) == 0; status = "VALID" if valid else "INVALID"; rsn = ", ".join(reasons) if reasons else "-"
        print(f"{pname:19s} | {role:8s} | {100*dn_wr:6.1f}% | {100*dn_sk:3.0f}% | {rp['goals_scored']:5d} | {100*block_eff:7.1f}% | {100*pr_wr:7.1f}% | {100*pr_sk:3.0f}% | {dn_surv:4.1f}s/{pr_surv:4.1f}s | {status:7s} | {rsn}", flush=True)
        md.append(f"| {pname} | {role} | {100*dn_wr:.1f}% | {100*dn_sk:.0f}% | {rp['goals_scored']} | {100*block_eff:.1f}% | {100*pr_wr:.1f}% | {100*pr_sk:.0f}% | {dn_surv:.1f}s / {pr_surv:.1f}s | {status} | {rsn} |")
        rows.append({"probe": pname, "role": role, "valid": valid, "invalid_reasons": reasons, "vs_donothing": {"wr": round(dn_wr, 4), "self_kill_rate": round(dn_sk, 4), "goals": rp["goals_scored"], "med_surv_s": round(dn_surv, 2)}, "blocking_efficacy_vs_shooter": round(block_eff, 4), "vs_probes": {"wr": round(pr_wr, 4), "self_kill_rate": round(pr_sk, 4), "goals_for": agg["goals_scored"], "goals_against": agg["goals_conceded"], "med_surv_s": round(pr_surv, 2)}})
    ticks_s = tot_ticks / max(1e-9, tot_wall); cpu_pct = 100.0 * tot_cpu / max(1e-9, tot_wall * workers)
    print(f"\nAUDIT THROUGHPUT: wall={tot_wall:.2f}s | total_ticks={tot_ticks:,} | ticks/s={ticks_s:.1f} | per_worker_cpu={cpu_pct:.1f}%", flush=True)
    if out_json: p = Path(out_json); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({"games_per_pair": games, "shooter_vs_dn_goals": sh_dn["goals_scored"], "probes": rows, "throughput": {"wall_s": round(tot_wall, 2), "total_ticks": tot_ticks, "ticks_per_s": round(ticks_s, 1), "per_worker_cpu_pct": round(cpu_pct, 1)}}, indent=2) + "\n", encoding="utf-8")
    if out_md: p = Path(out_md); p.parent.mkdir(parents=True, exist_ok=True); md.append(f"\n- Baseline `Shooter` vs `DoNothing`: **{sh_dn['goals_scored']}/{games}** goals\n- Throughput: `wall={tot_wall:.2f}s`, `total_ticks={tot_ticks:,}`, `ticks/s={ticks_s:.1f}`, `per_worker_cpu={cpu_pct:.1f}%`"); p.write_text("\n".join(md) + "\n", encoding="utf-8")


def run_net_audit(eval_dir: Path, games: int, workers: int, out_json: str, out_md: str):
    print(f"\n=== TRAINING / EVAL NET AUDIT (role-aware bar vs DoNothing, Keeper, Shooter, n={games}/pair) ===", flush=True)
    sh_dn = run_matchup(None, PROBE_MAP["Shooter"], PROBE_MAP["DoNothing"], games, workers, 0, 0.0)
    sh_dn_goals = max(1, sh_dn["goals_scored"])
    rows = []
    md = [f"# Training / Eval Net Role Audit (n={games}/pair, workers={workers})", "", "| Net | Obs/Act | vs DoNothing WR | SK% | Goals Scored | vs Keeper WR | vs Shooter WR | Block Eff | MedSurv (DN/Kp/Sh) | Role Verdict |", "|---|---|---:|---:|---:|---:|---:|---:|---|---|"]
    print(f"{'Net':22s} | {'Obs/Act':7s} | {'vsDN WR':>7s} | {'SK%':>4s} | {'Goals':>5s} | {'vsKeeper':>8s} | {'vsShooter':>9s} | {'BlockEff':>8s} | {'MedSurv(DN/Kp/Sh)':>17s} | Verdict", flush=True)
    print("-" * 125, flush=True)
    for fp in sorted(eval_dir.glob("*.json")):
        if fp.name == "MANIFEST.json": continue
        doc = json.loads(fp.read_text(encoding="utf-8"))
        r_dn = run_matchup(str(fp.resolve()), None, PROBE_MAP["DoNothing"], games, workers, 0, 0.05)
        r_kp = run_matchup(str(fp.resolve()), None, PROBE_MAP["Keeper"], games, workers, 0, 0.05)
        r_sh = run_matchup(str(fp.resolve()), None, PROBE_MAP["Shooter"], games, workers, 0, 0.05)
        sk_dn = (r_dn["self_m1"] + r_dn["self_m4"]) / max(1, r_dn["n"]); block_eff = 1.0 - (r_sh["goals_conceded"] / sh_dn_goals)
        verdict = f"score={r_dn['goals_scored'] > 0}, surv={sk_dn <= 0.50}, block={block_eff >= 0.50}"
        s_dn, s_kp, s_sh = (_median(r_dn["self_survival_ticks"]) or 0) / 30.0, (_median(r_kp["self_survival_ticks"]) or 0) / 30.0, (_median(r_sh["self_survival_ticks"]) or 0) / 30.0
        tag = f"{doc['obsSize']}d/{len(doc['actionTable'])}a"
        print(f"{fp.stem:22s} | {tag:7s} | {100*r_dn['wins']/r_dn['n']:6.1f}% | {100*sk_dn:3.0f}% | {r_dn['goals_scored']:5d} | {100*r_kp['wins']/r_kp['n']:7.1f}% | {100*r_sh['wins']/r_sh['n']:8.1f}% | {100*block_eff:7.1f}% | {s_dn:4.1f}/{s_kp:4.1f}/{s_sh:4.1f}s | {verdict}", flush=True)
        md.append(f"| {fp.stem} | {tag} | {100*r_dn['wins']/r_dn['n']:.1f}% | {100*sk_dn:.0f}% | {r_dn['goals_scored']} | {100*r_kp['wins']/r_kp['n']:.1f}% | {100*r_sh['wins']/r_sh['n']:.1f}% | {100*block_eff:.1f}% | {s_dn:.1f}s/{s_kp:.1f}s/{s_sh:.1f}s | {verdict} |")
        rows.append({"net": fp.stem, "obsSize": doc["obsSize"], "nActions": len(doc["actionTable"]), "vs_donothing": _summarize_bucket(r_dn), "vs_keeper": _summarize_bucket(r_kp), "vs_shooter": _summarize_bucket(r_sh), "blocking_efficacy_vs_shooter": round(block_eff, 4)})
    if out_json: p = Path(out_json); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({"games_per_pair": games, "shooter_vs_dn_goals": sh_dn["goals_scored"], "nets": rows}, indent=2) + "\n", encoding="utf-8")
    if out_md: p = Path(out_md); p.parent.mkdir(parents=True, exist_ok=True); p.write_text("\n".join(md) + "\n", encoding="utf-8")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--candidate", type=str, default="models/wdb.policy.json")
    ap.add_argument("--candidate-probe", type=str, default="")
    ap.add_argument("--eval-pool", type=str, default="eval_pool")
    ap.add_argument("--games", type=int, default=600)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--lag", type=int, default=0)
    ap.add_argument("--temp", type=float, default=0.05)
    ap.add_argument("--include-legacy", action="store_true")
    ap.add_argument("--include-donothing", action="store_true")
    ap.add_argument("--no-battery", action="store_true")
    ap.add_argument("--audit-probes", action="store_true")
    ap.add_argument("--audit-nets", action="store_true")
    ap.add_argument("--symmetry-gate", action="store_true")
    ap.add_argument("--out-json", type=str, default="")
    ap.add_argument("--out-md", type=str, default="")
    args = ap.parse_args()

    if args.audit_probes: run_probe_audit(args.games, args.workers, args.out_json, args.out_md); return
    if args.audit_nets: run_net_audit(Path(args.eval_pool), args.games, args.workers, args.out_json, args.out_md); return

    cand_spec = cand_path = None
    if args.candidate_probe:
        assert args.candidate_probe in PROBE_MAP, f"Unknown probe {args.candidate_probe}"
        cand_spec = PROBE_MAP[args.candidate_probe]; cand_name, cand_obs, cand_nact = args.candidate_probe, 0, 0
    else:
        cand_path = Path(args.candidate).resolve()
        if not cand_path.exists(): raise FileNotFoundError(f"BLOCKED: Candidate policy missing: {cand_path}")
        cand_doc = json.loads(cand_path.read_text(encoding="utf-8"))
        cand_obs = int(cand_doc["obsSize"]); cand_nact = len(cand_doc["actionTable"]); cand_name = cand_path.name

    opponents: list[tuple[str, dict]] = []
    if args.include_donothing: opponents.append(("DoNothing", PROBE_MAP["DoNothing"]))
    opponents.extend([(n, s) for n, s, _ in ALL_PROBES[:3]])
    if not args.no_battery: opponents.extend([(n, s) for n, s, _ in ALL_PROBES[3:]])

    pool_dir = Path(args.eval_pool)
    if pool_dir.exists() and not args.candidate_probe:
        for fp in sorted(pool_dir.glob("*.json")):
            if fp.name == "MANIFEST.json": continue
            doc = json.loads(fp.read_text(encoding="utf-8"))
            if (int(doc["obsSize"]) == cand_obs and len(doc["actionTable"]) == cand_nact) or args.include_legacy:
                opponents.append((f"{fp.stem} ({doc['obsSize']}d/{len(doc['actionTable'])}a)", {"kind": "policy", "path": str(fp.resolve())}))

    print(f"\n=== PER-SIDE SCOREBOARD [metrics-v1: UNVERIFIED_LOCAL_FALLBACK] | candidate={cand_name} ({cand_obs}d/{cand_nact}a) | n={args.games} ===", flush=True)
    if cand_obs == 44:
        print("NOTE: 44d obs-v1 control intentionally retains stateless raw bx<365 slot-28 knife edge (non-comparable on side symmetry to deadbanded 44d policies).", flush=True)
    print(f"{'Opponent':22s} | {'n':>4s} | {'B/R WR%':>10s} | {'Gap':>5s} | {'gSh(B/R)':>9s} | {'OTD(B/R)':>9s} | {'maxBx50/90(B|R)':>16s} | {'Hang(B|R)':>17s} | {'M2f(B/R)':>9s} | {'M7(B/R)':>9s} | {'Sym':4s}", flush=True)
    print("-" * 145, flush=True)

    all_rew, tot_n, tot_ticks, tot_wall, tot_cpu, worst, sym_failures, rows_json = {}, 0, 0, 0.0, 0.0, None, [], []
    md_lines = [f"# Per-Side Scoreboard (`{cand_name}`, {cand_obs}d/{cand_nact}a, n={args.games}/pair, lag={args.lag})", "", "| Opponent | Role | n | Overall WR [95% CI] | Blue WR | Red WR | |WR Gap| | Blue/Red MedSurv | Blue/Red MedDec | Blue m1(F/S) | Red m1(F/S) | Blue Opp m1(Sh/Bl) | Red Opp m1(Sh/Bl) | Goals B/R | Conceded B/R | CauseGap | SymGate |", "|---|---|---:|---|---:|---:|---:|---|---|---|---|---|---|---|---:|---:|---|"]

    for label, spec in opponents:
        r = run_matchup(str(cand_path) if cand_path else None, cand_spec, spec, args.games, args.workers, args.lag, args.temp)
        agg_s, bs, rs = _summarize_bucket(r), _summarize_bucket(r["by_side"]["blue"]), _summarize_bucket(r["by_side"]["red"])
        wr_gap_pp = abs(bs["win_rate"] - rs["win_rate"]) * 100.0; surv_gap_s = abs(bs["median_self_survival_s"] - rs["median_self_survival_s"])
        nb, nr = max(1, bs["games"]), max(1, rs["games"])
        cause_gap_pp = max(abs(bs["goals"]["scored"]/nb - rs["goals"]["scored"]/nr), abs(bs["opp_deaths"]["m1"]/nb - rs["opp_deaths"]["m1"]/nr), abs(bs["our_deaths"]["m1"]/nb - rs["our_deaths"]["m1"]/nr)) * 100.0
        sym_ok = (wr_gap_pp <= 5.0) and (cause_gap_pp <= 5.0) and (surv_gap_s <= 2.0)
        if not sym_ok: sym_failures.append(f"{label}: WR_gap={wr_gap_pp:.1f}pp, Cause_gap={cause_gap_pp:.1f}pp, Surv_gap={surv_gap_s:.2f}s")
        tot_n += r["n"]; tot_ticks += r["total_ticks"]; tot_wall += r["wall_s"]; tot_cpu += r["child_cpu_s"]
        for k, v in r["rew_sums"].items(): all_rew[k] = all_rew.get(k, 0.0) + v
        entry = (agg_s["win_rate"], agg_s["wilson_ci_95"][0], agg_s["wilson_ci_95"][1], label, r["n"])
        if worst is None or agg_s["win_rate"] < worst[0]: worst = entry
        hb_s = f"{bs['launch']['h_ang_bits']:4.2f}" if bs['launch']['h_ang_bits'] is not None else " n/a"
        hr_s = f"{rs['launch']['h_ang_bits']:4.2f}" if rs['launch']['h_ang_bits'] is not None else " n/a"
        mb_s = f"{bs['max_bx']['p50']:3.0f}/{bs['max_bx']['p90']:3.0f}" if bs['max_bx']['p50'] is not None else "n/a/n/a"
        mr_s = f"{rs['max_bx']['p50']:3.0f}/{rs['max_bx']['p90']:3.0f}" if rs['max_bx']['p50'] is not None else "n/a/n/a"
        print(f"{label:22s} | {r['n']:4d} | {100*bs['win_rate']:4.0f}/{100*rs['win_rate']:<4.0f}% | {wr_gap_pp:4.1f}p | {_fmt_pct_pair(bs['g_share'], rs['g_share']):>9s} | {_fmt_pct_pair(bs['otd_win_share'], rs['otd_win_share']):>9s} | {mb_s:>7s}|{mr_s:<8s} | {hb_s}({bs['launch']['occupied_bins']:2d})|{hr_s}({rs['launch']['occupied_bins']:2d}) | {_fmt_pct_pair(bs['m2']['far_side_pct'], rs['m2']['far_side_pct']):>9s} | {_fmt_pct_pair(bs['m7_titan_def']['attack_pct'], rs['m7_titan_def']['attack_pct']):>9s} | {'PASS' if sym_ok else 'FAIL'}", flush=True)
        role = PROBE_ROLE.get(label, "net"); p, lo, hi = agg_s["win_rate"], agg_s["wilson_ci_95"][0], agg_s["wilson_ci_95"][1]
        md_lines.append(f"| {label} | {role} | {r['n']} | {100*p:.1f}% [{100*lo:.1f}%, {100*hi:.1f}%] | {100*bs['win_rate']:.1f}% | {100*rs['win_rate']:.1f}% | {wr_gap_pp:.1f}pp | {bs['median_self_survival_s']:.2f}s / {rs['median_self_survival_s']:.2f}s | {bs['median_decision_s']:.2f}s / {rs['median_decision_s']:.2f}s | {bs['our_deaths']['m1']}({bs['our_deaths']['m1_fast_ball']}/{bs['our_deaths']['m1_slow_ball']}) | {rs['our_deaths']['m1']}({rs['our_deaths']['m1_fast_ball']}/{rs['our_deaths']['m1_slow_ball']}) | {bs['opp_deaths']['m1']}({bs['opp_deaths']['m1_shot']}/{bs['opp_deaths']['m1_blunder']}) | {rs['opp_deaths']['m1']}({rs['opp_deaths']['m1_shot']}/{rs['opp_deaths']['m1_blunder']}) | {bs['goals']['scored']}/{rs['goals']['scored']} | {bs['goals']['conceded']}/{rs['goals']['conceded']} | {cause_gap_pp:.1f}pp | {'PASS' if sym_ok else 'FAIL'} |")
        rows_json.append({"opponent": label, "role": role, "aggregate": agg_s, "blue": bs, "red": rs, "side_gaps": {"wr_gap_pp": round(wr_gap_pp, 3), "cause_gap_pp": round(cause_gap_pp, 3), "surv_gap_s": round(surv_gap_s, 3), "symmetry_pass": sym_ok}, "wall_s": round(r["wall_s"], 3), "total_ticks": r["total_ticks"], "ticks_per_s": round(r["ticks_per_s"], 1), "per_worker_cpu_pct": round(r["per_worker_cpu_pct"], 1)})

    overall_ticks_s = tot_ticks / max(1e-9, tot_wall); overall_worker_cpu_pct = 100.0 * tot_cpu / max(1e-9, tot_wall * args.workers); gate_passed = len(sym_failures) == 0
    print(f"\nSIDE-SYMMETRY GATE: {'PASS' if gate_passed else f'FAIL ({len(sym_failures)} opponents)'}", flush=True)
    for sf in sym_failures: print("  FAIL:", sf, flush=True)
    print(f"THROUGHPUT: wall={tot_wall:.2f}s | total_ticks={tot_ticks:,} | ticks/s={overall_ticks_s:.1f} | per_worker_cpu={overall_worker_cpu_pct:.1f}%", flush=True)
    if worst: print(f"worst_opponent_win_rate: {100*worst[0]:.1f}% [{100*worst[1]:.1f}%, {100*worst[2]:.1f}%] vs {worst[3]} | exploitability_proxy = {1.0 - worst[0]:.4f}", flush=True)

    decomp_means = {k: round(all_rew[k] / max(1, tot_n), 6) for k in sorted(all_rew.keys(), key=lambda x: abs(all_rew[x]), reverse=True)}
    if args.out_json:
        p = Path(args.out_json); p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps({"candidate": {"name": cand_name, "obsSize": cand_obs, "nActions": cand_nact}, "games_per_pair": args.games, "lag": args.lag, "temp": args.temp, "symmetry_gate": {"passed": gate_passed, "failures": sym_failures}, "throughput": {"wall_s": round(tot_wall, 3), "total_ticks": tot_ticks, "ticks_per_s": round(overall_ticks_s, 1), "per_worker_cpu_pct": round(overall_worker_cpu_pct, 1), "workers": args.workers, "nproc": os.cpu_count()}, "worst_opponent_win_rate": round(worst[0], 6) if worst else None, "worst_opponent_name": worst[3] if worst else None, "exploitability_proxy": round(1.0 - worst[0], 6) if worst else None, "reward_decomposition_mean": decomp_means, "opponents": rows_json}, indent=2) + "\n", encoding="utf-8")
    if args.out_md:
        p = Path(args.out_md); p.parent.mkdir(parents=True, exist_ok=True)
        md_lines.append(f"\n- Side-Symmetry Gate (`<=5pp WR/Cause, <=2s Surv`): **{'PASS' if gate_passed else 'FAIL'}** ({len(sym_failures)} failures)")
        md_lines.append(f"- Throughput: `wall={tot_wall:.2f}s`, `total_ticks={tot_ticks:,}`, `ticks/s={overall_ticks_s:.1f}`, `per_worker_cpu={overall_worker_cpu_pct:.1f}%`")
        if worst: md_lines.append(f"- `worst_opponent_win_rate`: **{100*worst[0]:.1f}% [{100*worst[1]:.1f}%, {100*worst[2]:.1f}%]** vs `{worst[3]}` (`exploitability_proxy = {1.0 - worst[0]:.4f}`)")
        p.write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    if args.symmetry_gate and not gate_passed: sys.exit(2)


if __name__ == "__main__":
    main()
