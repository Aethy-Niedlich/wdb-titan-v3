"""Honest WDB scoreboard: >=600 games/pair, Wilson 95% CI, cause split, A1-A10 adversary battery, worst-case & exploitability proxy."""
from __future__ import annotations
import argparse, json, math, os, resource, subprocess, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKER = ROOT / "rig" / "eval_worker.mjs"
ADVERSARIES = [
    "A1_IdleGoalCamper", "A2_BallCuller", "A3_WallHugger", "A4_HeavyMode", "A5_FeintChaser",
    "A6_AngleShooter", "A7_Spammer", "A8_FixedSide", "A9_Mirror", "A10_GrappleHugger",
]


def wilson_ci(wins: int, n: int, z: float = 1.959963984540054) -> tuple[float, float, float]:
    if n <= 0:
        return 0.0, 0.0, 1.0
    p = wins / n
    denom = 1.0 + (z * z) / n
    center = (p + (z * z) / (2.0 * n)) / denom
    half = (z / denom) * math.sqrt((p * (1.0 - p)) / n + (z * z) / (4.0 * n * n))
    return p, max(0.0, center - half), min(1.0, center + half)


def run_matchup(candidate: str, opp_spec: dict, games: int, workers: int, lag: int, temp: float) -> dict:
    per = [games // workers + (1 if i < (games % workers) else 0) for i in range(workers)]
    per = [g for g in per if g > 0]
    n_w = len(per)

    def _run_one(idx: int):
        g = per[idx]
        payload = json.dumps({
            "candidate": candidate,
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

    agg = {
        "n": 0, "wins": 0, "losses": 0, "no_goal": 0,
        "goals_scored": 0, "opp_self_kills": 0, "goals_conceded": 0, "own_self_kills": 0,
        "tt1g_sum": 0, "tt1g_n": 0, "rew_sums": {},
        "wall_s": wall_s, "child_cpu_s": child_cpu_s, "n_workers_used": n_w,
    }
    for pr in parts:
        for k in ("n", "wins", "losses", "no_goal", "goals_scored", "opp_self_kills", "goals_conceded", "own_self_kills", "tt1g_sum", "tt1g_n"):
            agg[k] += pr[k]
        for rk, rv in pr["rew_sums"].items():
            agg["rew_sums"][rk] = agg["rew_sums"].get(rk, 0.0) + float(rv)
    agg["total_ticks"] = agg["tt1g_sum"] + agg["no_goal"] * 1200
    agg["ticks_per_s"] = agg["total_ticks"] / max(1e-9, wall_s)
    agg["per_worker_cpu_pct"] = 100.0 * child_cpu_s / max(1e-9, wall_s * n_w)
    return agg


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--candidate", type=str, default="models/wdb.policy.json")
    ap.add_argument("--eval-pool", type=str, default="eval_pool")
    ap.add_argument("--games", type=int, default=600)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--lag", type=int, default=0)
    ap.add_argument("--temp", type=float, default=0.05)
    ap.add_argument("--include-legacy", action="store_true")
    ap.add_argument("--no-battery", action="store_true")
    ap.add_argument("--out-json", type=str, default="")
    ap.add_argument("--out-md", type=str, default="")
    args = ap.parse_args()

    cand_path = Path(args.candidate).resolve()
    if not cand_path.exists():
        raise FileNotFoundError(f"BLOCKED: Candidate policy missing: {cand_path}")
    cand_doc = json.loads(cand_path.read_text(encoding="utf-8"))
    cand_obs = int(cand_doc["obsSize"])
    cand_nact = len(cand_doc["actionTable"])

    opponents: list[tuple[str, dict]] = [
        ("RuleBoss(hard)", {"kind": "scripted", "mode": "rule_hard"}),
        ("TapeBoss", {"kind": "scripted", "mode": "tape_boss"}),
        ("BaiterBoss", {"kind": "scripted", "mode": "baiter_boss"}),
    ]
    if not args.no_battery:
        for name in ADVERSARIES:
            opponents.append((name, {"kind": "scripted", "mode": name}))

    pool_dir = Path(args.eval_pool)
    if pool_dir.exists():
        for fp in sorted(pool_dir.glob("*.json")):
            if fp.name == "MANIFEST.json":
                continue
            doc = json.loads(fp.read_text(encoding="utf-8"))
            same_feat = (int(doc["obsSize"]) == cand_obs and len(doc["actionTable"]) == cand_nact)
            if same_feat or args.include_legacy:
                tag = f"{fp.stem} ({doc['obsSize']}d/{len(doc['actionTable'])}a)"
                opponents.append((tag, {"kind": "policy", "path": str(fp.resolve())}))

    print(f"\n=== HONEST SCOREBOARD | candidate={cand_path.name} ({cand_obs}d/{cand_nact}a) | games/pair={args.games} | lag={args.lag} ===")
    print(f"{'Opponent':28s} | {'n':>4s} | {'Overall WR [Wilson 95% CI]':27s} | {'Decided%':>8s} | {'NoGoal%':>7s} | {'TT1G(s)':>7s} | {'Win Split (Goal/OppSK)':>22s} | {'Loss Split (Goal/SelfK)':>23s}")
    print("-" * 146)

    all_rew = {}
    tot_n = 0
    tot_ticks = 0
    tot_wall = 0.0
    tot_cpu = 0.0
    worst = None
    probe_worst = None
    rows_json = []
    md_lines = [
        f"# Probe Scoreboard (`{cand_path.name}`, {cand_obs}d/{cand_nact}a, n={args.games}/pair, lag={args.lag})",
        "",
        "| Opponent | Games | Wins | Losses | NoGoal (Draws) | Goals Scored | Opp Self-Kills | Goals Conceded | Own Self-Kills | Win Rate [Wilson 95% CI] | TT1G (s) | Ticks/s | Worker CPU% |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|",
    ]

    for label, spec in opponents:
        r = run_matchup(str(cand_path), spec, args.games, args.workers, args.lag, args.temp)
        n = r["n"]
        decided = r["wins"] + r["losses"]
        p, lo, hi = wilson_ci(r["wins"], n)
        dec_str = f"{100.0 * r['wins'] / decided:6.1f}%" if decided > 0 else "   n/a  "
        no_goal_pct = 100.0 * r["no_goal"] / max(1, n)
        tt1g_s = (r["tt1g_sum"] / max(1, r["tt1g_n"])) / 30.0
        win_split = f"{r['goals_scored']:3d} / {r['opp_self_kills']:3d}"
        loss_split = f"{r['goals_conceded']:3d} / {r['own_self_kills']:3d}"
        ci_str = f"{100*p:5.1f}% [{100*lo:5.1f}%, {100*hi:5.1f}%]"
        print(f"{label:28s} | {n:4d} | {ci_str:27s} | {dec_str:>8s} | {no_goal_pct:6.1f}% | {tt1g_s:6.1f}s | {win_split:>22s} | {loss_split:>23s}")

        tot_n += n
        tot_ticks += r["total_ticks"]
        tot_wall += r["wall_s"]
        tot_cpu += r["child_cpu_s"]
        for k, v in r["rew_sums"].items():
            all_rew[k] = all_rew.get(k, 0.0) + v

        entry = (p, lo, hi, label, n)
        if worst is None or p < worst[0]:
            worst = entry
        if label in ADVERSARIES and (probe_worst is None or p < probe_worst[0]):
            probe_worst = entry

        rows_json.append({
            "opponent": label,
            "is_probe": label in ADVERSARIES,
            "games": n,
            "wins": r["wins"],
            "losses": r["losses"],
            "no_goal": r["no_goal"],
            "draws": r["no_goal"],
            "goals_scored": r["goals_scored"],
            "opp_self_kills": r["opp_self_kills"],
            "goals_conceded": r["goals_conceded"],
            "own_self_kills": r["own_self_kills"],
            "win_rate": round(p, 6),
            "wilson_ci_95": [round(lo, 6), round(hi, 6)],
            "decided_win_rate": round(r["wins"] / decided, 6) if decided > 0 else None,
            "tt1g_s": round(tt1g_s, 3),
            "cause_split": {
                "win_goals": r["goals_scored"],
                "win_opp_self_kills": r["opp_self_kills"],
                "loss_goals_conceded": r["goals_conceded"],
                "loss_own_self_kills": r["own_self_kills"],
            },
            "wall_s": round(r["wall_s"], 3),
            "total_ticks": r["total_ticks"],
            "ticks_per_s": round(r["ticks_per_s"], 1),
            "per_worker_cpu_pct": round(r["per_worker_cpu_pct"], 1),
        })
        md_lines.append(
            f"| {label} | {n} | {r['wins']} | {r['losses']} | {r['no_goal']} | {r['goals_scored']} | {r['opp_self_kills']} | "
            f"{r['goals_conceded']} | {r['own_self_kills']} | {100*p:.1f}% [{100*lo:.1f}%, {100*hi:.1f}%] | {tt1g_s:.1f}s | {r['ticks_per_s']:.1f} | {r['per_worker_cpu_pct']:.1f}% |"
        )

    overall_ticks_s = tot_ticks / max(1e-9, tot_wall)
    overall_worker_cpu_pct = 100.0 * tot_cpu / max(1e-9, tot_wall * args.workers)
    tot_goals_scored = sum(r["goals_scored"] for r in rows_json)
    tot_opp_sk = sum(r["opp_self_kills"] for r in rows_json)
    tot_wins = sum(r["wins"] for r in rows_json)
    probe_goals = sum(r["goals_scored"] for r in rows_json if r["is_probe"])
    probe_opp_sk = sum(r["opp_self_kills"] for r in rows_json if r["is_probe"])
    probe_wins = sum(r["wins"] for r in rows_json if r["is_probe"])

    print(f"\nTHROUGHPUT: wall={tot_wall:.2f}s | total_ticks={tot_ticks:,} | ticks/s={overall_ticks_s:.1f} | per_worker_cpu={overall_worker_cpu_pct:.1f}% (workers={args.workers}, nproc={os.cpu_count()})")
    if worst is not None:
        print(f"worst_opponent_win_rate (all): {100*worst[0]:.1f}% [{100*worst[1]:.1f}%, {100*worst[2]:.1f}%] vs {worst[3]} (n={worst[4]}) | exploitability_proxy = {1.0 - worst[0]:.4f}")
    if probe_worst is not None:
        print(f"worst_probe_win_rate (A1-A10): {100*probe_worst[0]:.1f}% [{100*probe_worst[1]:.1f}%, {100*probe_worst[2]:.1f}%] vs {probe_worst[3]} (n={probe_worst[4]}) | probe_exploitability_proxy = {1.0 - probe_worst[0]:.4f}")
    print(f"CAUSE SPLIT (all wins={tot_wins}): goals_scored={tot_goals_scored} ({100*tot_goals_scored/max(1,tot_wins):.1f}%) | opp_self_kills={tot_opp_sk} ({100*tot_opp_sk/max(1,tot_wins):.1f}%)")
    print(f"CAUSE SPLIT (A1-A10 wins={probe_wins}): goals_scored={probe_goals} ({100*probe_goals/max(1,probe_wins):.1f}%) | opp_self_kills={probe_opp_sk} ({100*probe_opp_sk/max(1,probe_wins):.1f}%)")

    decomp_means = {k: round(all_rew[k] / max(1, tot_n), 6) for k in sorted(all_rew.keys(), key=lambda x: abs(all_rew[x]), reverse=True)}
    print("\n=== REWARD DECOMPOSITION (mean per episode across scoreboard) ===")
    for k, v in decomp_means.items():
        print(f"  {k:20s}: {v:+.4f}")

    if args.out_json:
        out_p = Path(args.out_json)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "candidate": {"file": cand_path.name, "obsSize": cand_obs, "nActions": cand_nact},
            "games_per_pair": args.games,
            "lag": args.lag,
            "temp": args.temp,
            "throughput": {
                "wall_s": round(tot_wall, 3),
                "total_ticks": tot_ticks,
                "ticks_per_s": round(overall_ticks_s, 1),
                "per_worker_cpu_pct": round(overall_worker_cpu_pct, 1),
                "workers": args.workers,
                "nproc": os.cpu_count(),
            },
            "worst_opponent_win_rate": round(worst[0], 6) if worst else None,
            "worst_opponent_name": worst[3] if worst else None,
            "worst_opponent_wilson_ci_95": [round(worst[1], 6), round(worst[2], 6)] if worst else None,
            "exploitability_proxy": round(1.0 - worst[0], 6) if worst else None,
            "worst_probe_win_rate": round(probe_worst[0], 6) if probe_worst else None,
            "worst_probe_name": probe_worst[3] if probe_worst else None,
            "worst_probe_wilson_ci_95": [round(probe_worst[1], 6), round(probe_worst[2], 6)] if probe_worst else None,
            "probe_exploitability_proxy": round(1.0 - probe_worst[0], 6) if probe_worst else None,
            "cause_split": {
                "all": {"wins": tot_wins, "goals_scored": tot_goals_scored, "opp_self_kills": tot_opp_sk},
                "probes_a1_a10": {"wins": probe_wins, "goals_scored": probe_goals, "opp_self_kills": probe_opp_sk},
            },
            "reward_decomposition_mean": decomp_means,
            "opponents": rows_json,
        }
        out_p.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        print(f"Saved JSON report -> {out_p}")

    if args.out_md:
        md_p = Path(args.out_md)
        md_p.parent.mkdir(parents=True, exist_ok=True)
        if worst:
            md_lines.append("")
            md_lines.append(f"- `worst_opponent_win_rate` (all): **{100*worst[0]:.1f}% [{100*worst[1]:.1f}%, {100*worst[2]:.1f}%]** vs `{worst[3]}` (`exploitability_proxy = {1.0 - worst[0]:.4f}`)")
        if probe_worst:
            md_lines.append(f"- `worst_probe_win_rate` (A1–A10): **{100*probe_worst[0]:.1f}% [{100*probe_worst[1]:.1f}%, {100*probe_worst[2]:.1f}%]** vs `{probe_worst[3]}` (`probe_exploitability_proxy = {1.0 - probe_worst[0]:.4f}`)")
        md_lines.append(f"- `cause_split` (all wins={tot_wins}): **{tot_goals_scored} goals** ({100*tot_goals_scored/max(1,tot_wins):.1f}%) vs **{tot_opp_sk} opponent self-kills** ({100*tot_opp_sk/max(1,tot_wins):.1f}%)")
        md_lines.append(f"- `cause_split` (A1–A10 wins={probe_wins}): **{probe_goals} goals** ({100*probe_goals/max(1,probe_wins):.1f}%) vs **{probe_opp_sk} opponent self-kills** ({100*probe_opp_sk/max(1,probe_wins):.1f}%)")
        md_lines.append(f"- Throughput: `wall={tot_wall:.2f}s`, `total_ticks={tot_ticks:,}`, `ticks/s={overall_ticks_s:.1f}`, `per_worker_cpu={overall_worker_cpu_pct:.1f}%` (`workers={args.workers}`, `nproc={os.cpu_count()}`)")
        md_p.write_text("\n".join(md_lines) + "\n", encoding="utf-8")
        print(f"Saved Markdown report -> {md_p}")


if __name__ == "__main__":
    main()
