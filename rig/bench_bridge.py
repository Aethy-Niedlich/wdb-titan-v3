"""Throughput benchmark for wdb-titan-v3 turbo_bridge (42-label contract), running E1 & E2 comparisons."""
from __future__ import annotations
import argparse, os, struct, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "train"))
from features import ACTION_TABLE_V2, OBS_V3_SIZE

CLK_TCK = os.sysconf("SC_CLK_TCK")


def _proc_cpu_sec(pids: list[int]) -> float:
    tot = 0
    for pid in pids:
        try:
            txt = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
            fields = txt.rsplit(")", 1)[1].split()
            tot += int(fields[11]) + int(fields[12])
        except Exception:
            pass
    return tot / CLK_TCK


def _read_exact(stream, n: int) -> bytes:
    buf = bytearray(n)
    mv = memoryview(buf)
    got = 0
    while got < n:
        c = stream.read(n - got)
        if not c:
            raise RuntimeError("bridge closed during benchmark")
        mv[got : got + len(c)] = c
        got += len(c)
    return bytes(buf)


def bench_one(label: str, n_workers: int, k_per_worker: int, n_calls: int, no_rays: bool, capture_top: bool = False) -> dict:
    assert len(ACTION_TABLE_V2) == 42, f"Expected 42 actions, got {len(ACTION_TABLE_V2)}"
    obs_size = 316 if no_rays else OBS_V3_SIZE
    rec_bytes = obs_size * 4 + 12
    bridge = ROOT / "train" / "turbo_bridge.mjs"
    cmd = ["node", str(bridge), str(k_per_worker)] + (["--no-rays"] if no_rays else [])
    procs = [subprocess.Popen(cmd, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) for _ in range(n_workers)]
    pids = [p.pid for p in procs]
    pool = ThreadPoolExecutor(max_workers=n_workers)
    rng = np.random.default_rng(42)
    top_snap = ""

    try:
        def _reset(idx):
            p = procs[idx]
            p.stdin.write(struct.pack("<BBI", 1, 3, 1000 + idx * 97)); p.stdin.flush()
            return _read_exact(p.stdout, k_per_worker * rec_bytes)

        list(pool.map(_reset, range(n_workers)))
        acts = rng.integers(0, len(ACTION_TABLE_V2), size=(n_calls, n_workers, k_per_worker), dtype=np.uint8)

        for s in range(min(20, n_calls)):
            def _w(idx):
                p = procs[idx]
                p.stdin.write(b"\x04" + acts[s, idx].tobytes()); p.stdin.flush()
                return _read_exact(p.stdout, k_per_worker * rec_bytes)
            list(pool.map(_w, range(n_workers)))

        top_proc = subprocess.Popen(["top", "-bn2", "-d", "0.5"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) if capture_top else None
        cpu0 = os.times()
        child0 = _proc_cpu_sec(pids)
        t0 = time.perf_counter()
        for s in range(n_calls):
            def _step(idx):
                p = procs[idx]
                p.stdin.write(b"\x04" + acts[s, idx].tobytes()); p.stdin.flush()
                return _read_exact(p.stdout, k_per_worker * rec_bytes)
            list(pool.map(_step, range(n_workers)))
        dt = time.perf_counter() - t0
        child1 = _proc_cpu_sec(pids)
        cpu1 = os.times()
        if top_proc is not None:
            out_top, _ = top_proc.communicate(timeout=5)
            lines = [l.strip() for l in out_top.splitlines() if "%Cpu" in l or "Cpu(s)" in l]
            if lines:
                top_snap = lines[-1]
    finally:
        for p in procs:
            try: p.stdin.write(b"\x05"); p.stdin.flush(); p.wait(timeout=2)
            except Exception: p.kill()
        pool.shutdown(wait=False)

    total_ticks = n_calls * n_workers * k_per_worker
    ticks_per_s = total_ticks / dt
    per_worker_dec_s = ticks_per_s / n_workers
    wall_per_1m_s = 1_000_000.0 / ticks_per_s
    parent_cpu_s = (cpu1.user - cpu0.user) + (cpu1.system - cpu0.system)
    child_cpu_s = max(0.0, child1 - child0)
    return {
        "label": label, "workers": n_workers, "k": k_per_worker, "total_envs": n_workers * k_per_worker,
        "obs_size": obs_size, "n_actions": len(ACTION_TABLE_V2), "frame_skip": 1,
        "total_ticks": total_ticks, "wall_s": dt,
        "ticks_per_s": ticks_per_s, "agg_decisions_per_s": ticks_per_s,
        "per_worker_decisions_per_s": per_worker_dec_s, "wall_s_per_1m_ticks": wall_per_1m_s,
        "parent_cpu_pct": 100.0 * parent_cpu_s / dt, "child_cpu_pct": 100.0 * child_cpu_s / dt,
        "top_snap": top_snap,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--calls", type=int, default=500)
    args = ap.parse_args()

    nproc = os.cpu_count() or 1
    print(f"HOST CPU: nproc={nproc} | action_contract=action-v2 ({len(ACTION_TABLE_V2)} labels) | frame_skip=1 (1 decision = 1 physics tick)")

    runs = [
        bench_one("E1_base (1w x 16, 444d)",   1, 16, args.calls, no_rays=False, capture_top=True),
        bench_one("E1_split (2w x 8, 444d)",   2,  8, args.calls, no_rays=False),
        bench_one("E2_norays (1w x 16, 316d)", 1, 16, args.calls, no_rays=True),
        bench_one("E2_split (2w x 8, 316d)",   2,  8, args.calls, no_rays=True),
    ]
    if runs[0]["top_snap"]:
        print("LIVE top during run:", runs[0]["top_snap"])
    print(f"\n{'Benchmark':26s} | {'Envs':>4s} | {'Obs':>3s} | {'Act':>3s} | {'Phys ticks/s':>12s} | {'Dec/s (per-w)':>13s} | {'Dec/s (agg)':>11s} | {'Wall / 1M':>9s} | {'Parent/Node CPU':>15s}")
    print("-" * 120)
    for r in runs:
        print(
            f"{r['label']:26s} | {r['total_envs']:4d} | {r['obs_size']:3d} | {r['n_actions']:3d} | "
            f"{r['ticks_per_s']:12.1f} | {r['per_worker_decisions_per_s']:13.1f} | {r['agg_decisions_per_s']:11.1f} | "
            f"{r['wall_s_per_1m_ticks']:7.1f}s | {r['parent_cpu_pct']:5.1f}% / {r['child_cpu_pct']:5.1f}%"
        )


if __name__ == "__main__":
    main()
