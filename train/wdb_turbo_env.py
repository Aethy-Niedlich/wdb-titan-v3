from __future__ import annotations
import json, struct, subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import numpy as np
from gymnasium import spaces
from stable_baselines3.common.vec_env import VecEnv

_ROOT = Path(__file__).resolve().parent.parent
_V3_DOC = json.loads((_ROOT / "contracts" / "obs_v3.json").read_text(encoding="utf-8"))
_ACT_DOC = json.loads((_ROOT / "contracts" / "action_table_v2.json").read_text(encoding="utf-8"))

ACTION_TABLE = list(_ACT_DOC["actionTable"])
OBS_SIZE = int(_V3_DOC["obsSize"])
REC_BYTES = OBS_SIZE * 4 + 4 + 1 + 1 + 1 + 2 + 2 + 1
STEP_DTYPE = np.dtype([
    ("obs", "<f4", (OBS_SIZE,)), ("rew", "<f4"), ("done", "u1"),
    ("win", "i1"), ("mode", "u1"), ("opp_idx", "<i2"), ("tape_idx", "<i2"), ("pad", "u1", (1,)),
])
assert STEP_DTYPE.itemsize == REC_BYTES
MODE_NAMES = {0: "idle", 1: "easy", 2: "medium", 3: "hard", 4: "tape", 5: "selfplay", 6: "tapeboss", 7: "aggro"}


def _read_exact(stream, n: int) -> bytes:
    buf = bytearray(n)
    mv = memoryview(buf)
    got = 0
    while got < n:
        chunk = stream.read(n - got)
        if not chunk:
            raise RuntimeError("turbo_bridge closed")
        mv[got : got + len(chunk)] = chunk
        got += len(chunk)
    return bytes(buf)


class WdbTurboVecEnv(VecEnv):
    def __init__(self, n_workers: int = 4, k_per_worker: int = 16, tier: int = 3, selfplay_dir: str = "models/selfplay_pool", no_rays: bool = False, seed: int = 42, jitter_stage: int = 1):
        self.n_workers = n_workers
        self.k_per_worker = k_per_worker
        self.tier = tier
        self.selfplay_dir = selfplay_dir
        self.pool_names: list[str] = []
        self.no_rays = bool(no_rays)
        self.seed = int(seed)
        self.jitter_stage = int(jitter_stage)
        self.last_telemetry: dict[str, int] = {}
        self.obs_size = 316 if self.no_rays else OBS_SIZE
        self.rec_bytes = self.obs_size * 4 + 12
        self.step_dtype = np.dtype([("obs", "<f4", (self.obs_size,)), ("rew", "<f4"), ("done", "u1"), ("win", "i1"), ("mode", "u1"), ("opp_idx", "<i2"), ("tape_idx", "<i2"), ("pad", "u1", (1,))])
        super().__init__(
            n_workers * k_per_worker,
            spaces.Box(-5.0, 5.0, shape=(self.obs_size,), dtype=np.float32),
            spaces.Discrete(len(ACTION_TABLE)),
        )
        bridge = Path(__file__).resolve().parent / "turbo_bridge.mjs"
        self.err_logs = [Path(f"/tmp/wdb_turbo_worker_{i}.log") for i in range(n_workers)]
        self._err_handles = [open(p, "w+b") for p in self.err_logs]
        self.procs = [
            subprocess.Popen(["node", str(bridge), str(k_per_worker), "--jitter-stage", str(self.jitter_stage)] + (["--no-rays"] if self.no_rays else []), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self._err_handles[i], bufsize=0)
            for i in range(n_workers)
        ]
        self.pool = ThreadPoolExecutor(max_workers=n_workers)
        self._actions = None

    def set_tier(self, tier: int) -> None:
        self.tier = int(tier)
        msg = bytes([2, self.tier])
        for p in self.procs:
            p.stdin.write(msg); p.stdin.flush()

    def reload_pool(self, weights_map: dict[str, float]) -> None:
        d = Path(self.selfplay_dir)
        assert "eval_pool" not in str(d), "Trainer must NEVER read eval_pool!"
        self.pool_names = sorted(f.name for f in d.glob("*.json")) if d.exists() else []
        payload = json.dumps({"dir": str(d), "weights": weights_map}).encode("utf-8")
        msg = struct.pack("<BI", 3, len(payload)) + payload
        for p in self.procs:
            p.stdin.write(msg); p.stdin.flush()

    def reload_tapes(self, tape_weights: list[float]) -> None:
        payload = json.dumps(tape_weights).encode("utf-8")
        msg = struct.pack("<BI", 6, len(payload)) + payload
        for p in self.procs:
            p.stdin.write(msg); p.stdin.flush()

    def pop_reward_decomp(self) -> tuple[int, dict[str, float]]:
        total_eps = 0
        sums: dict[str, float] = {}
        tel: dict[str, int] = {}
        for p in self.procs:
            p.stdin.write(b"\x07"); p.stdin.flush()
            sz = struct.unpack("<I", _read_exact(p.stdout, 4))[0]
            doc = json.loads(_read_exact(p.stdout, sz).decode("utf-8"))
            total_eps += int(doc["n_episodes"])
            for k, v in doc["sums"].items():
                sums[k] = sums.get(k, 0.0) + float(v)
            for k, v in (doc.get("telemetry") or {}).items():
                if isinstance(v, (int, float)): tel[k] = tel.get(k, 0) + int(v)
        self.last_telemetry = tel
        means = {k: (v / max(1, total_eps)) for k, v in sums.items()}
        return total_eps, means

    def reset(self, seed: int | None = None):
        base = self.seed if seed is None else int(seed)
        def _do(idx):
            p = self.procs[idx]
            p.stdin.write(struct.pack("<BBI", 1, self.tier, (base + idx * 10007) & 0xFFFFFFFF)); p.stdin.flush()
            return np.frombuffer(_read_exact(p.stdout, self.k_per_worker * self.rec_bytes), dtype=self.step_dtype)["obs"].copy()
        return np.concatenate(list(self.pool.map(_do, range(self.n_workers))), axis=0)

    def step_async(self, actions: np.ndarray) -> None:
        self._actions = np.asarray(actions, dtype=np.uint8).reshape(self.n_workers, self.k_per_worker)

    def step_wait(self):
        def _do(idx):
            p = self.procs[idx]
            p.stdin.write(b"\x04" + self._actions[idx].tobytes()); p.stdin.flush()
            try:
                return np.frombuffer(_read_exact(p.stdout, self.k_per_worker * self.rec_bytes), dtype=self.step_dtype).copy()
            except Exception as e:
                err_txt = self.err_logs[idx].read_text(encoding="utf-8", errors="replace") if self.err_logs[idx].exists() else ""
                raise RuntimeError(f"{e}\n[worker {idx} stderr]\n{err_txt}") from e
        all_rec = np.concatenate(list(self.pool.map(_do, range(self.n_workers))), axis=0)
        obs, rews, dones = all_rec["obs"].copy(), all_rec["rew"].copy(), all_rec["done"].astype(bool)
        wins, modes, opp_idxs, tape_idxs = all_rec["win"], all_rec["mode"], all_rec["opp_idx"], all_rec["tape_idx"]
        infos = [{} for _ in range(self.num_envs)]
        for i in np.flatnonzero(dones):
            w_raw, oi, ti = int(wins[i]), int(opp_idxs[i]), int(tape_idxs[i])
            infos[i] = {
                "win": 1.0 if w_raw == 1 else (0.0 if w_raw == 0 else None),
                "opp_mode": MODE_NAMES.get(int(modes[i]), "?"),
                "opp_tag": self.pool_names[oi] if (0 <= oi < len(self.pool_names)) else "",
                "tape_idx": ti,
            }
        return obs, rews, dones, infos

    def close(self):
        for p in getattr(self, "procs", []):
            if p.poll() is None:
                try: p.stdin.write(b"\x05"); p.stdin.flush()
                except Exception: p.kill()
        if getattr(self, "pool", None): self.pool.shutdown(wait=False)

    def get_attr(self, attr_name, indices=None): return [None] * len(self._get_indices(indices))
    def set_attr(self, attr_name, value, indices=None): pass
    def env_method(self, method_name, *method_args, indices=None, **method_kwargs): return [None] * len(self._get_indices(indices))
    def env_is_wrapped(self, wrapper_class, indices=None): return [False] * len(self._get_indices(indices))
