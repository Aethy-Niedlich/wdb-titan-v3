"""Honest WDB scoreboard & Pass 4 diagnostic rig (two-sided cause split, medians, probe audit)."""
from __future__ import annotations
import argparse, json, math, os, resource, statistics, subprocess, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKER = ROOT / "rig" / "eval_worker.mjs"
PROBES_13 = [
    ("RuleBoss(hard)", {"kind": "scripted", "mode": "rule_hard"}),
    ("TapeBoss", {"kind": "scripted", "mode": "tape_boss"}),
    ("BaiterBoss", {"kind": "scripted", "mode": "baiter_boss"}),
    ("A1_IdleGoalCamper", {"kind": "scripted", "mode": "A1_IdleGoalCamper"}),
    ("A2_BallCuller", {"kind": "scripted", "mode": "A2_BallCuller"}),
    ("A3_WallHugger", {"kind": "scripted", "mode": "A3_WallHugger"}),
    ("A4_HeavyMode", {"kind": "scripted", "mode": "A4_HeavyMode"}),
    ("A5_FeintChaser", {"kind": "scripted", "mode": "A5_FeintChaser"}),
    ("A6_AngleShooter", {"kind": "scripted", "mode": "A6_AngleShooter"}),
    ("A7_Spammer", {"kind": "scripted", "mode": "A7_Spammer"}),
    ("A8_FixedSide", {"kind": "scripted", "mode": "A8_FixedSide"}),
    ("A9_Mirror", {"kind": "scripted", "mode": "A9_Mirror"}),
    ("A10_GrappleHugger", {"kind": "scripted", "mode": "A10_GrappleHugger"}),
]
PROBE_MAP = {k: v for k, v in PROBES_13}
PROBE_MAP["DoNothing"] = {"kind": "scripted", "mode": "DoNothing"}


def wilson_ci(wins: int, n: int, z: float = 1.959963984540054) -> tuple[float, float, float]:
    if n <= 0:
        return 0.0, 0.0, 1.0
    p = wins / n
    denom = 1.0 + (z * z) / n
    center = (p + (z * z) / (2.0 * n)) / denom
    half = (z / denom) * math.sqrt((p * (1.0 - p)) / n + (z * z) / (4.0 * n * n))
    return p, max(0.0, center - half), min(1.0, center + half)


def _median(arr: list[float]) -> float | None:
    return round(float(statistics.median(arr)), 2) if arr else None


def run_matchup(candidate: str | None, cand_spec: dict | None, opp_spec: dict, games: int, workers: int, lag: int, temp: float) -> dict:
    per = [games // workers + (1 if i < (games % workers) else 0) for i in range(workers)]
    per = [g for g in per if g > 0]
    n_w = len(per)

    def _run_one(idx: int):
        g = per[idx]
        payload = json.dumps({
            "candidate": candidate,
            "candidateSpec": cand_spec,
            "opponent": opp_spec,
            "games": g,
            "seedBase": 10000 + sum(per[:idx]),
            "seedOffset": sum(per[:idx]),
            "lag": lag,
            "temp": temp,
            "bookPath": str(ROOT / "data" / "kickoff_tapes.json"),
        })
        p = subprocess.run(["node", str(WORKER)], input=payload, cwd=ROOT, capture_output=True, text=True, check=True)
        return json.loads(p.stdout)

    ru0 = resource.getrusage(resource.RUSAGE_CHILDREN)
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=n_w) as ex:
        parts = list(ex.map(_run_one, range(n_w)))
    wall_s = time.perf_counter() - t0
    ru1 = resource.getrusage(resource.RUSAGE_CHILDREN)
    child_cpu_s = max(0.0, (ru1.ru_utime - ru0.ru_utime) + (ru1.ru_stime - ru0.ru_stime))

    int_keys = (
        "n", "wins", "losses", "no_goal",
        "goals_scored", "opp_self_kills", "goals_conceded", "own_self_kills",
        "tt1g_sum", "tt1g_n",
        "self_m1", "self_m3", "self_m4", "self_m1_fast_ball", "self_m1_slow_ball",
        "opp_m1", "opp_m3", "opp_m4", "opp_m1_shot", "opp_m1_blunder",
    )
    list_keys = ("self_m1_speeds", "opp_m1_speeds", "goal_speeds", "self_survival_ticks", "decision_ticks")
    agg = {k: 0 for k in int_keys}
    for lk in list_keys:
        agg[lk] = []
    agg.update({"rew_sums": {}, "goal_sources": {}, "wall_s": wall_s, "child_cpu_s": child_cpu_s, "n_workers_used": n_w})

    for pr in parts:
        for k in int_keys:
            agg[k] += pr[k]
        for lk in list_keys:
            agg[lk].extend(pr[lk])
        for rk, rv in pr["rew_sums"].items():
            agg["rew_sums"][rk] = agg["rew_sums"].get(rk, 0.0) + float(rv)
        for gk, gv in pr["goal_sources"].items():
            agg["goal_sources"][gk] = agg["goal_sources"].get(gk, 0) + int(gv)
    agg["total_ticks"] = agg["tt1g_sum"] + agg["no_goal"] * 1200
    agg["ticks_per_s"] = agg["total_ticks"] / max(1e-9, wall_s)
    agg["per_worker_cpu_pct"] = 100.0 * child_cpu_s / max(1e-9, wall_s * n_w)
    return agg


def run_probe_audit(games: int, workers: int, out_json: str, out_md: str):
    print(f"\n=== PROBE AUDIT (13 probes vs DoNothing + 13x12 probe-vs-probe, n={games}/pair, workers={workers}) ===")
    tot_wall, tot_ticks, tot_cpu = 0.0, 0, 0.0
    vs_passive_rows = []
    vs_all_rows = []
    matrix = {}

    for pname, pspec in PROBES_13:
        rp = run_matchup(None, pspec, PROBE_MAP["DoNothing"], games, workers, 0, 0.0)
        tot_wall += rp["wall_s"]; tot_ticks += rp["total_ticks"]; tot_cpu += rp["child_cpu_s"]
        p_wr, p_lo, p_hi = wilson_ci(rp["wins"], rp["n"])
        sk_rate = (rp["self_m1"] + rp["self_m4"]) / max(1, rp["n"])
        med_surv = (_median(rp["self_survival_ticks"]) or 0.0) / 30.0

        # Probe vs all 12 other probes
        agg_n = agg_w = agg_l = agg_ng = agg_gs = agg_gc = agg_sm1 = agg_sm4 = 0
        surv_all = []
        matrix[pname] = {}
        for oname, ospec in PROBES_13:
            if oname == pname:
                continue
            r = run_matchup(None, pspec, ospec, games, workers, 0, 0.0)
            tot_wall += r["wall_s"]; tot_ticks += r["total_ticks"]; tot_cpu += r["child_cpu_s"]
            agg_n += r["n"]; agg_w += r["wins"]; agg_l += r["losses"]; agg_ng += r["no_goal"]
            agg_gs += r["goals_scored"]; agg_gc += r["goals_conceded"]
            agg_sm1 += r["self_m1"]; agg_sm4 += r["self_m4"]
            surv_all.extend(r["self_survival_ticks"])
            matrix[pname][oname] = round(r["wins"] / max(1, r["n"]), 4)

        all_wr, all_lo, all_hi = wilson_ci(agg_w, agg_n)
        all_sk_rate = (agg_sm1 + agg_sm4) / max(1, agg_n)
        med_surv_all = (_median(surv_all) or 0.0) / 30.0

        reasons = []
        if sk_rate > 0.50 or all_sk_rate > 0.50:
            reasons.append(f"self_kill_rate>50% (vs_passive={100*sk_rate:.0f}%, vs_probes={100*all_sk_rate:.0f}%)")
        if rp["goals_scored"] == 0:
            reasons.append("0_goals_vs_DoNothing")
        valid = len(reasons) == 0

        vs_passive_rows.append({
            "probe": pname, "n": rp["n"], "wins": rp["wins"], "losses": rp["losses"], "no_goal": rp["no_goal"],
            "win_rate": round(p_wr, 4), "wilson_ci_95": [round(p_lo, 4), round(p_hi, 4)],
            "self_kill_rate": round(sk_rate, 4), "goals_scored": rp["goals_scored"], "goals_conceded": rp["goals_conceded"],
            "median_survival_s": round(med_surv, 2),
        })
        vs_all_rows.append({
            "probe": pname, "n": agg_n, "wins": agg_w, "losses": agg_l, "no_goal": agg_ng,
            "win_rate": round(all_wr, 4), "wilson_ci_95": [round(all_lo, 4), round(all_hi, 4)],
            "self_kill_rate": round(all_sk_rate, 4), "goals_scored": agg_gs, "goals_conceded": agg_gc,
            "median_survival_s": round(med_surv_all, 2),
            "valid": valid, "invalid_reasons": reasons,
        })

    md = [
        f"# Probe Validity Audit (n={games}/pair, workers={workers})",
        "",
        "| Probe | vs DoNothing WR | vs DoNothing SelfKill% | vs DoNothing Goals | vs DoNothing MedSurv | vs Probes WR | vs Probes SelfKill% | vs Probes Goals (GF/GA) | MedSurv | Valid? | Reason |",
        "|---|---:|---:|---:|---:|---:|---:|---|---:|---|---|",
    ]
    print(f"\n{'Probe':20s} | {'vsDoNothing WR':>14s} | {'SK%':>5s} | {'Goals':>5s} | {'vsProbes WR':>11s} | {'SK%':>5s} | {'GF/GA':>9s} | {'MedSurv':>7s} | {'Valid?':6s} | Reason")
    print("-" * 125)
    for vp, va in zip(vs_passive_rows, vs_all_rows):
        status = "VALID" if va["valid"] else "INVALID"
        rsn = ", ".join(va["invalid_reasons"]) if va["invalid_reasons"] else "-"
        print(f"{vp['probe']:20s} | {100*vp['win_rate']:13.1f}% | {100*vp['self_kill_rate']:4.0f}% | {vp['goals_scored']:5d} | {100*va['win_rate']:10.1f}% | {100*va['self_kill_rate']:4.0f}% | {va['goals_scored']:4d}/{va['goals_conceded']:<4d} | {va['median_survival_s']:6.1f}s | {status:6s} | {rsn}")
        md.append(
            f"| {vp['probe']} | {100*vp['win_rate']:.1f}% | {100*vp['self_kill_rate']:.0f}% | {vp['goals_scored']} | {vp['median_survival_s']:.1f}s | "
            f"{100*va['win_rate']:.1f}% | {100*va['self_kill_rate']:.0f}% | {va['goals_scored']}/{va['goals_conceded']} | {va['median_survival_s']:.1f}s | {status} | {rsn} |"
        )
    ticks_s = tot_ticks / max(1e-9, tot_wall)
    cpu_pct = 100.0 * tot_cpu / max(1e-9, tot_wall * workers)
    print(f"\nAUDIT THROUGHPUT: wall={tot_wall:.2f}s | total_ticks={tot_ticks:,} | ticks/s={ticks_s:.1f} | per_worker_cpu={cpu_pct:.1f}%")
    md.append(f"\n- Throughput: `wall={tot_wall:.2f}s`, `total_ticks={tot_ticks:,}`, `ticks/s={ticks_s:.1f}`, `per_worker_cpu={cpu_pct:.1f}%`")

    if out_json:
        p = Path(out_json); p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps({
            "games_per_pair": games, "workers": workers,
            "throughput": {"wall_s": round(tot_wall, 2), "total_ticks": tot_ticks, "ticks_per_s": round(ticks_s, 1), "per_worker_cpu_pct": round(cpu_pct, 1)},
            "vs_passive": vs_passive_rows, "vs_probes": vs_all_rows, "matrix": matrix,
        }, indent=2) + "\n", encoding="utf-8")
    if out_md:
        p = Path(out_md); p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("\n".join(md) + "\n", encoding="utf-8")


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
    ap.add_argument("--out-json", type=str, default="")
    ap.add_argument("--out-md", type=str, default="")
    args = ap.parse_args()

    if args.audit_probes:
        run_probe_audit(args.games, args.workers, args.out_json, args.out_md)
        return

    cand_spec = None
    cand_path = None
    if args.candidate_probe:
        assert args.candidate_probe in PROBE_MAP, f"Unknown probe {args.candidate_probe}"
        cand_spec = PROBE_MAP[args.candidate_probe]
        cand_name = args.candidate_probe
        cand_obs, cand_nact = 0, 0
    else:
        cand_path = Path(args.candidate).resolve()
        if not cand_path.exists():
            raise FileNotFoundError(f"BLOCKED: Candidate policy missing: {cand_path}")
        cand_doc = json.loads(cand_path.read_text(encoding="utf-8"))
        cand_obs = int(cand_doc["obsSize"])
        cand_nact = len(cand_doc["actionTable"])
        cand_name = cand_path.name

    opponents: list[tuple[str, dict]] = []
    if args.include_donothing:
        opponents.append(("DoNothing", PROBE_MAP["DoNothing"]))
    opponents.extend(PROBES_13[:3])
    if not args.no_battery:
        opponents.extend(PROBES_13[3:])

    pool_dir = Path(args.eval_pool)
    if pool_dir.exists() and not args.candidate_probe:
        for fp in sorted(pool_dir.glob("*.json")):
            if fp.name == "MANIFEST.json":
                continue
            doc = json.loads(fp.read_text(encoding="utf-8"))
            same_feat = (int(doc["obsSize"]) == cand_obs and len(doc["actionTable"]) == cand_nact)
            if same_feat or args.include_legacy:
                tag = f"{fp.stem} ({doc['obsSize']}d/{len(doc['actionTable'])}a)"
                opponents.append((tag, {"kind": "policy", "path": str(fp.resolve())}))

    print(f"\n=== HONEST SCOREBOARD | candidate={cand_name} ({cand_obs}d/{cand_nact}a) | games/pair={args.games} | lag={args.lag} ===")
    print(f"{'Opponent':24s} | {'n':>4s} | {'WR [Wilson 95% CI]':23s} | {'NG%':>5s} | {'MedSurv':>7s} | {'MedDec':>6s} | {'OurDeaths m1(F/S)/m3/m4':23s} | {'OppDeaths m1(Shot/Blnd)/m3/m4':29s}")
    print("-" * 144)

    all_rew, tot_n, tot_ticks, tot_wall, tot_cpu = {}, 0, 0, 0.0, 0.0
    worst = probe_worst = None
    rows_json = []
    md_lines = [
        f"# Diagnostic Scoreboard (`{cand_name}`, {cand_obs}d/{cand_nact}a, n={args.games}/pair, lag={args.lag})",
        "",
        "| Opponent | n | Wins | Losses | NoGoal | WR [Wilson 95% CI] | MedSurv (s) | MedDec (s) | Our m1 (Fast/Slow) / m3 / m4 | Opp m1 (Shot/Blunder) / m3(Goal) / m4 | Med Goal Spd (px/s) | Med Opp m1 Ball Spd (px/s) | Ticks/s | Worker CPU% |",
        "|---|---:|---:|---:|---:|---|---:|---:|---|---|---:|---:|---:|---:|",
    ]
    probe_names = {n for n, _ in PROBES_13[3:]} | {"DoNothing"}

    for label, spec in opponents:
        r = run_matchup(str(cand_path) if cand_path else None, cand_spec, spec, args.games, args.workers, args.lag, args.temp)
        n = r["n"]
        p, lo, hi = wilson_ci(r["wins"], n)
        ng_pct = 100.0 * r["no_goal"] / max(1, n)
        med_surv_s = (_median(r["self_survival_ticks"]) or 0.0) / 30.0
        med_dec_s = ((_median(r["decision_ticks"]) or 0.0) / 30.0) if r["decision_ticks"] else 0.0
        med_gspd = _median(r["goal_speeds"])
        med_m1_spd = _median(r["opp_m1_speeds"])

        our_str = f"{r['self_m1']:3d}({r['self_m1_fast_ball']}/{r['self_m1_slow_ball']})/{r['self_m3']:2d}/{r['self_m4']}"
        opp_str = f"{r['opp_m1']:3d}({r['opp_m1_shot']}/{r['opp_m1_blunder']})/{r['opp_m3']:3d}/{r['opp_m4']}"
        ci_str = f"{100*p:5.1f}% [{100*lo:4.1f}%, {100*hi:4.1f}%]"
        print(f"{label:24s} | {n:4d} | {ci_str:23s} | {ng_pct:4.1f}% | {med_surv_s:6.2f}s | {med_dec_s:5.2f}s | {our_str:23s} | {opp_str:29s}")

        tot_n += n; tot_ticks += r["total_ticks"]; tot_wall += r["wall_s"]; tot_cpu += r["child_cpu_s"]
        for k, v in r["rew_sums"].items():
            all_rew[k] = all_rew.get(k, 0.0) + v

        entry = (p, lo, hi, label, n)
        if worst is None or p < worst[0]: worst = entry
        if label in probe_names and (probe_worst is None or p < probe_worst[0]): probe_worst = entry

        rows_json.append({
            "opponent": label, "games": n, "wins": r["wins"], "losses": r["losses"], "no_goal": r["no_goal"],
            "win_rate": round(p, 6), "wilson_ci_95": [round(lo, 6), round(hi, 6)],
            "median_self_survival_s": round(med_surv_s, 3), "median_decision_s": round(med_dec_s, 3),
            "our_deaths": {"m1": r["self_m1"], "m1_fast_ball": r["self_m1_fast_ball"], "m1_slow_ball": r["self_m1_slow_ball"], "m3": r["self_m3"], "m4": r["self_m4"], "median_ball_speed_px_s": _median(r["self_m1_speeds"])},
            "opp_deaths": {"m1": r["opp_m1"], "m1_shot": r["opp_m1_shot"], "m1_blunder": r["opp_m1_blunder"], "m3_goal": r["opp_m3"], "m4": r["opp_m4"], "median_ball_speed_px_s": med_m1_spd},
            "goals": {"scored": r["goals_scored"], "conceded": r["goals_conceded"], "median_entry_speed_px_s": med_gspd, "sources": r["goal_sources"]},
            "wall_s": round(r["wall_s"], 3), "total_ticks": r["total_ticks"], "ticks_per_s": round(r["ticks_per_s"], 1), "per_worker_cpu_pct": round(r["per_worker_cpu_pct"], 1),
        })
        md_lines.append(
            f"| {label} | {n} | {r['wins']} | {r['losses']} | {r['no_goal']} | {100*p:.1f}% [{100*lo:.1f}%, {100*hi:.1f}%] | "
            f"{med_surv_s:.2f} | {med_dec_s:.2f} | {our_str} | {opp_str} | {med_gspd if med_gspd is not None else '-'} | {med_m1_spd if med_m1_spd is not None else '-'} | {r['ticks_per_s']:.1f} | {r['per_worker_cpu_pct']:.1f}% |"
        )

    overall_ticks_s = tot_ticks / max(1e-9, tot_wall)
    overall_worker_cpu_pct = 100.0 * tot_cpu / max(1e-9, tot_wall * args.workers)
    agg = {
        "wins": sum(x["wins"] for x in rows_json),
        "goals": sum(x["goals"]["scored"] for x in rows_json),
        "opp_m1": sum(x["opp_deaths"]["m1"] for x in rows_json),
        "opp_m1_shot": sum(x["opp_deaths"]["m1_shot"] for x in rows_json),
        "opp_m1_blunder": sum(x["opp_deaths"]["m1_blunder"] for x in rows_json),
        "opp_m4": sum(x["opp_deaths"]["m4"] for x in rows_json),
        "self_m1": sum(x["our_deaths"]["m1"] for x in rows_json),
        "self_m1_fast": sum(x["our_deaths"]["m1_fast_ball"] for x in rows_json),
        "self_m1_slow": sum(x["our_deaths"]["m1_slow_ball"] for x in rows_json),
        "self_m3": sum(x["our_deaths"]["m3"] for x in rows_json),
        "self_m4": sum(x["our_deaths"]["m4"] for x in rows_json),
    }
    print(f"\nTHROUGHPUT: wall={tot_wall:.2f}s | total_ticks={tot_ticks:,} | ticks/s={overall_ticks_s:.1f} | per_worker_cpu={overall_worker_cpu_pct:.1f}% (workers={args.workers}, nproc={os.cpu_count()})")
    print(f"AGG TWO-SIDED SPLIT: Wins={agg['wins']} (Goals={agg['goals']}, Opp_m1_Shot={agg['opp_m1_shot']}, Opp_m1_Blunder={agg['opp_m1_blunder']}, Opp_m4={agg['opp_m4']}) | OurDeaths: m1={agg['self_m1']} (fast={agg['self_m1_fast']}, slow={agg['self_m1_slow']}), m3={agg['self_m3']}, m4={agg['self_m4']}")
    if worst: print(f"worst_opponent_win_rate: {100*worst[0]:.1f}% [{100*worst[1]:.1f}%, {100*worst[2]:.1f}%] vs {worst[3]} | exploitability_proxy = {1.0 - worst[0]:.4f}")

    decomp_means = {k: round(all_rew[k] / max(1, tot_n), 6) for k in sorted(all_rew.keys(), key=lambda x: abs(all_rew[x]), reverse=True)}
    if args.out_json:
        out_p = Path(args.out_json); out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json.dumps({
            "candidate": {"name": cand_name, "obsSize": cand_obs, "nActions": cand_nact},
            "games_per_pair": args.games, "lag": args.lag, "temp": args.temp,
            "fast_shot_threshold_px_s": 150.0,
            "throughput": {"wall_s": round(tot_wall, 3), "total_ticks": tot_ticks, "ticks_per_s": round(overall_ticks_s, 1), "per_worker_cpu_pct": round(overall_worker_cpu_pct, 1), "workers": args.workers, "nproc": os.cpu_count()},
            "aggregate_cause_split": agg,
            "worst_opponent_win_rate": round(worst[0], 6) if worst else None, "worst_opponent_name": worst[3] if worst else None, "exploitability_proxy": round(1.0 - worst[0], 6) if worst else None,
            "reward_decomposition_mean": decomp_means, "opponents": rows_json,
        }, indent=2) + "\n", encoding="utf-8")
    if args.out_md:
        md_p = Path(args.out_md); md_p.parent.mkdir(parents=True, exist_ok=True)
        md_lines.append("")
        md_lines.append(f"- Aggregate Cause Split: **Wins={agg['wins']}** (`Goals={agg['goals']}`, `Opp m=1 Shot={agg['opp_m1_shot']}`, `Opp m=1 Blunder={agg['opp_m1_blunder']}`, `Opp m=4={agg['opp_m4']}`) | **Our Deaths:** `m=1={agg['self_m1']}` (`fast={agg['self_m1_fast']}`, `slow={agg['self_m1_slow']}`), `m=3={agg['self_m3']}`, `m=4={agg['self_m4']}`")
        md_lines.append(f"- Throughput: `wall={tot_wall:.2f}s`, `total_ticks={tot_ticks:,}`, `ticks/s={overall_ticks_s:.1f}`, `per_worker_cpu={overall_worker_cpu_pct:.1f}%` (`workers={args.workers}`, `nproc={os.cpu_count()}`)")
        if worst: md_lines.append(f"- `worst_opponent_win_rate`: **{100*worst[0]:.1f}% [{100*worst[1]:.1f}%, {100*worst[2]:.1f}%]** vs `{worst[3]}` (`exploitability_proxy = {1.0 - worst[0]:.4f}`)")
        md_p.write_text("\n".join(md_lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
