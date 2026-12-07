"""Honest WDB scoreboard: >=600 games/pair, Wilson 95% CI, cause split, A1-A10 adversary battery, worst-case & exploitability proxy."""
from __future__ import annotations
import argparse, json, math, subprocess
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

    with ThreadPoolExecutor(max_workers=len(per)) as ex:
        parts = list(ex.map(_run_one, range(len(per))))

    agg = {
        "n": 0, "wins": 0, "losses": 0, "no_goal": 0,
        "goals_scored": 0, "opp_self_kills": 0, "goals_conceded": 0, "own_self_kills": 0,
        "tt1g_sum": 0, "tt1g_n": 0, "rew_sums": {},
    }
    for pr in parts:
        for k in ("n", "wins", "losses", "no_goal", "goals_scored", "opp_self_kills", "goals_conceded", "own_self_kills", "tt1g_sum", "tt1g_n"):
            agg[k] += pr[k]
        for rk, rv in pr["rew_sums"].items():
            agg["rew_sums"][rk] = agg["rew_sums"].get(rk, 0.0) + float(rv)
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
    args = ap.parse_args()

    cand_path = Path(args.candidate).resolve()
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
    worst = None
    probe_worst = None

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
        for k, v in r["rew_sums"].items():
            all_rew[k] = all_rew.get(k, 0.0) + v
        entry = (p, lo, hi, label, n)
        if worst is None or p < worst[0]:
            worst = entry
        if label in ADVERSARIES and (probe_worst is None or p < probe_worst[0]):
            probe_worst = entry

    if worst is not None:
        print(f"\nworst_opponent_win_rate (all): {100*worst[0]:.1f}% [{100*worst[1]:.1f}%, {100*worst[2]:.1f}%] vs {worst[3]} (n={worst[4]}) | exploitability_proxy = {1.0 - worst[0]:.4f}")
    if probe_worst is not None:
        print(f"worst_probe_win_rate (A1-A10): {100*probe_worst[0]:.1f}% [{100*probe_worst[1]:.1f}%, {100*probe_worst[2]:.1f}%] vs {probe_worst[3]} (n={probe_worst[4]}) | probe_exploitability_proxy = {1.0 - probe_worst[0]:.4f}")

    print("\n=== REWARD DECOMPOSITION (mean per episode across scoreboard) ===")
    for k in sorted(all_rew.keys(), key=lambda x: abs(all_rew[x]), reverse=True):
        print(f"  {k:20s}: {all_rew[k] / max(1, tot_n):+.4f}")


if __name__ == "__main__":
    main()
