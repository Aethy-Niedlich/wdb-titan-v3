import os
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

import argparse, base64, json, random, shutil, sys
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
import torch
import torch.nn.functional as F
from stable_baselines3 import PPO
from stable_baselines3.common.callbacks import BaseCallback
from wdb_turbo_env import ACTION_TABLE, OBS_SIZE, WdbTurboVecEnv


def export_policy_json(model: PPO, path: str, with_meta: bool = False) -> None:
    policy = model.policy
    layers = [m for m in list(policy.mlp_extractor.policy_net) + [policy.action_net] if isinstance(m, torch.nn.Linear)]
    layers_json = [{
        "in": int(l.weight.shape[1]),
        "out": int(l.weight.shape[0]),
        "w": base64.b64encode(np.ascontiguousarray(l.weight.detach().cpu().numpy(), dtype="<f4").tobytes()).decode("ascii"),
        "b": base64.b64encode(np.ascontiguousarray(l.bias.detach().cpu().numpy(), dtype="<f4").tobytes()).decode("ascii"),
    } for l in layers]
    tp_man = Path("train_pool/MANIFEST.json")
    tp_sha = json.loads(tp_man.read_text(encoding="utf-8"))["poolSha256"] if tp_man.exists() else None
    out = {"format": "wdb-rl-policy/1", "obsSize": int(layers_json[0]["in"]), "actionTable": ACTION_TABLE, "activation": "tanh", "trainPoolSha256": tp_sha, "layers": layers_json}
    if with_meta:
        out["timesteps"] = int(model.num_timesteps)
        out["exportedAt"] = datetime.now(timezone.utc).isoformat()
    Path(path).write_text(json.dumps(out), encoding="utf-8")


def sync_kaggle_out(out_model: str) -> None:
    kw = Path("/kaggle/working")
    if not kw.exists():
        return
    dst = kw / "ready_models"
    dst.mkdir(parents=True, exist_ok=True)
    for src in [out_model, "models/wdb.policy.json", "models/train_state.json", "models/rng_state.pt", "models/wdb_bc.zip"]:
        p = Path(src)
        if p.exists():
            shutil.copy2(p, dst / p.name)
    sp_src = Path("models/selfplay_pool")
    if sp_src.exists():
        shutil.copytree(sp_src, dst / "selfplay_pool", dirs_exist_ok=True)


class TierTrackerCallback(BaseCallback):
    def __init__(self, outcomes: deque, pfsp_ema: dict[str, float], tape_ema: dict[int, float]):
        super().__init__()
        self.outcomes = outcomes
        self.by_mode: dict[str, deque[float]] = {}
        self.pfsp_ema = pfsp_ema
        self.tape_ema = tape_ema

    def _on_step(self) -> bool:
        for info in self.locals.get("infos", []):
            w = info.get("win")
            if w is None: continue
            self.outcomes.append(float(w))
            mode = info.get("opp_mode", "?")
            self.by_mode.setdefault(mode, deque(maxlen=400)).append(float(w))
            tag = info.get("opp_tag")
            if mode == "selfplay" and tag:
                self.pfsp_ema[tag] = 0.90 * self.pfsp_ema.get(tag, 0.52) + 0.10 * float(w)
            ti = int(info.get("tape_idx", -1))
            if mode == "tape" and ti >= 0:
                self.tape_ema[ti] = 0.85 * self.tape_ema.get(ti, 0.45) + 0.15 * float(w)
        return True

    def win_rate(self) -> tuple[float, int]:
        return (float(sum(self.outcomes) / len(self.outcomes)), len(self.outcomes)) if self.outcomes else (0.0, 0)

    def mode_wr(self, mode: str) -> tuple[float, int]:
        q = self.by_mode.get(mode)
        return (float(sum(q) / len(q)), len(q)) if q else (0.0, 0)


def compute_pfsp_weights(sp_pool: Path, pfsp_ema: dict[str, float]) -> dict[str, float]:
    return {f.name: round(float((1.05 - pfsp_ema.get(f.name, 0.52)) ** 2), 4) for f in sorted(sp_pool.glob("*.json"))}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--k", type=int, default=16)
    ap.add_argument("--steps", type=int, default=11_000_000)
    ap.add_argument("--chunk", type=int, default=245_760)
    ap.add_argument("--resume", type=str, default="models/wdb_bc.zip")
    ap.add_argument("--lr", type=float, default=1.2e-4)
    ap.add_argument("--start-tier", type=int, default=3)
    ap.add_argument("--no-rays", action="store_true")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--jitter-stage", type=int, default=1)
    ap.add_argument("--arch", choices=["titan", "256x256"], default="titan")
    ap.add_argument("--out", type=str, default="models/wdb_ppo.zip")
    args = ap.parse_args()

    t_file = Path("train_pool/kickoff_tapes.json")
    n_tapes = sum(1 for t in json.loads(t_file.read_text(encoding="utf-8")).get("tapes", []) if t.get("simVerified", True) is not False) if t_file.exists() else 0

    import hashlib as _hl
    _tp = json.loads(Path("train_pool/MANIFEST.json").read_text(encoding="utf-8"))
    for _row in _tp["files"]:
        _b = Path(_row["file"]).read_bytes()
        assert len(_b) == _row["bytes"] and _hl.sha256(_b).hexdigest() == _row["sha256"], f"train_pool mismatch: {_row}"
    Path("models").mkdir(exist_ok=True)
    sp_pool = Path("models/selfplay_pool")
    sp_pool.mkdir(parents=True, exist_ok=True)
    assert "eval_pool" not in str(sp_pool.resolve()), "Trainer must NEVER touch eval_pool!"
    state_path = Path("models/train_state.json")

    tier, tier_steps_done = args.start_tier, 0
    pool_idx = len(list(sp_pool.glob("sp_*.json")))
    anchor_idx = len(list(sp_pool.glob("anchor_*.json")))
    pfsp_ema: dict[str, float] = {}
    tape_ema: dict[int, float] = {}
    if state_path.exists():
        try:
            st = json.loads(state_path.read_text(encoding="utf-8"))
            tier = int(st.get("tier", tier))
            pfsp_ema = dict(st.get("pfsp_ema", {}))
            tape_ema = {int(k): float(v) for k, v in st.get("tape_ema", {}).items()}
            pool_idx = max(pool_idx, int(st.get("pool_idx", pool_idx)))
            anchor_idx = max(anchor_idx, int(st.get("anchor_idx", anchor_idx)))
        except Exception:
            pass

    random.seed(args.seed); np.random.seed(args.seed); torch.manual_seed(args.seed)
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"Starting wdb-titan-v3 PPO ({args.workers}x{args.k}={args.workers*args.k} envs, obs={OBS_SIZE}, act={len(ACTION_TABLE)}) on {dev}")
    env = WdbTurboVecEnv(n_workers=args.workers, k_per_worker=args.k, tier=tier, selfplay_dir=str(sp_pool), no_rays=args.no_rays, seed=args.seed, jitter_stage=args.jitter_stage)
    env.reload_pool(compute_pfsp_weights(sp_pool, pfsp_ema))

    if args.resume and Path(args.resume).exists():
        print("Loading checkpoint:", args.resume)
        model = PPO.load(args.resume, env=env, device=dev)
        model.verbose = 1
        model.learning_rate = args.lr
        model.lr_schedule = lambda _: args.lr
    else:
        model = PPO(
            "MlpPolicy", env, learning_rate=args.lr, n_steps=256, batch_size=256, n_epochs=6,
            gamma=0.9985, gae_lambda=0.97, ent_coef=0.0055, clip_range=0.15,
            policy_kwargs={"net_arch": ({"pi": [256, 256], "vf": [256, 256]} if args.arch == "256x256" else {"pi": [512, 512, 256], "vf": [512, 512, 256]}), "activation_fn": torch.nn.Tanh},
            verbose=1, device=dev,
        )

    bc_obs_t = bc_probs_t = bc_opt = None
    if Path("data/bc_obs.bin").exists() and Path("models/wdb_bc.zip").exists():
        bc_np = np.fromfile("data/bc_obs.bin", dtype="<f4").reshape(-1, OBS_SIZE)
        if args.no_rays: bc_np = bc_np[:, :316].copy()
        bc_model = PPO.load("models/wdb_bc.zip", device=dev)
        bc_obs_t = torch.from_numpy(bc_np).to(dev)
        probs_chunks = []
        with torch.no_grad():
            bp = bc_model.policy
            for i in range(0, len(bc_obs_t), 2048):
                xb = bc_obs_t[i : i + 2048]
                bf = bp.extract_features(xb, bp.pi_features_extractor)
                probs_chunks.append(torch.softmax(bp.action_net(bp.mlp_extractor.forward_actor(bf)), dim=-1))
        bc_probs_t = torch.cat(probs_chunks, dim=0).detach()
        del bc_model
        actor_params = list(model.policy.mlp_extractor.policy_net.parameters()) + list(model.policy.action_net.parameters())
        bc_opt = torch.optim.Adam(actor_params, lr=3e-5)
        print(f"Human BC KL anchor ready ({len(bc_obs_t)} frames)")

    remaining, last_snap_step, last_anchor_step = args.steps, 0, 0
    tier4_total_est = max(1, args.steps - 1_200_000)
    tier_outcomes = deque(maxlen=250)

    while remaining > 0:
        step_n = min(args.chunk, remaining)
        env.set_tier(tier)
        if tier < 4:
            model.n_epochs = 6; model.target_kl = None; ent = 0.0055
        else:
            model.n_epochs = 4; model.target_kl = 0.02
            frac = min(1.0, tier_steps_done / tier4_total_est)
            ent = round(0.0050 - 0.0030 * frac, 5)
        model.ent_coef = ent

        cb = TierTrackerCallback(outcomes=tier_outcomes, pfsp_ema=pfsp_ema, tape_ema=tape_ema)
        print(f"\n=== Tier {tier} | +{step_n:,} steps (remaining={remaining:,}) | ent={ent} ===")
        model.learn(total_timesteps=step_n, reset_num_timesteps=False, callback=cb)

        if tier == 3 and bc_obs_t is not None and bc_opt is not None:
            model.policy.train()
            for _ in range(10):
                ib = torch.randint(0, len(bc_obs_t), (512,), device=dev)
                xb = bc_obs_t[ib]
                feat = model.policy.extract_features(xb, model.policy.pi_features_extractor)
                cur_logp = F.log_softmax(model.policy.action_net(model.policy.mlp_extractor.forward_actor(feat)), dim=-1)
                kl = F.kl_div(cur_logp, bc_probs_t[ib], reduction="batchmean")
                bc_opt.zero_grad(); kl.backward(); bc_opt.step()

        remaining -= step_n; tier_steps_done += step_n
        wr, n_ep = cb.win_rate()
        mode_str = ", ".join(f"{k}:{100*sum(v)/len(v):.0f}%({len(v)})" for k, v in sorted(cb.by_mode.items()))
        print(f"Tier {tier} report: rolling_wr={wr*100:.1f}% ({n_ep} eps) | {mode_str}")

        n_dec, means = env.pop_reward_decomp()
        top_terms = " ".join(f"{k}={means[k]:+.2f}" for k in means if abs(means[k]) >= 0.005 or k in ("win", "loss", "death", "total"))
        print(f"Reward decomp ({n_dec} eps): {top_terms}")
        print(f"Telemetry (stage={args.jitter_stage}): {env.last_telemetry}")

        model.save(args.out)
        export_policy_json(model, "models/wdb.policy.json", with_meta=True)

        hard_wr, hard_n = cb.mode_wr("hard")
        tape_wr, tape_n = cb.mode_wr("tape")
        gate_ok = (n_ep >= 200 and wr >= 0.58 and hard_n >= 40 and hard_wr >= 0.52 and (n_tapes == 0 or (tape_n >= 30 and tape_wr >= 0.52)))
        if tier < 4 and (gate_ok or tier_steps_done >= 2_200_000):
            print(f">>> PROMOTING Tier {tier} -> Tier {tier+1} <<<")
            tier += 1; tier_steps_done = 0; tier_outcomes = deque(maxlen=250)
            pool_idx += 1; fn = f"sp_{pool_idx:03d}.json"
            export_policy_json(model, str(sp_pool / fn))
            pfsp_ema[fn] = 0.52; last_snap_step = model.num_timesteps; last_anchor_step = model.num_timesteps
        elif tier == 4 and (model.num_timesteps - last_snap_step >= 300_000) and (wr >= 0.50 or model.num_timesteps - last_snap_step >= 450_000):
            pool_idx += 1; fn = f"sp_{pool_idx:03d}.json"
            export_policy_json(model, str(sp_pool / fn))
            pfsp_ema[fn] = 0.52; last_snap_step = model.num_timesteps
            if anchor_idx < 4 and (model.num_timesteps - last_anchor_step >= 1_800_000):
                anchor_idx += 1; afn = f"anchor_{anchor_idx:02d}.json"
                shutil.copy2(sp_pool / fn, sp_pool / afn)
                pfsp_ema[afn] = 0.52; last_anchor_step = model.num_timesteps
            for old in sorted(sp_pool.glob("sp_*.json"))[:-10]:
                old.unlink(missing_ok=True)

        env.reload_pool(compute_pfsp_weights(sp_pool, pfsp_ema))
        if n_tapes > 0:
            env.reload_tapes([round(float((1.05 - tape_ema.get(i, 0.45)) ** 2), 4) for i in range(n_tapes)])
        torch.save({"torch_rng": torch.get_rng_state(), "np_rng": np.random.get_state(), "py_rng": random.getstate(), "seed": int(args.seed), "jitter_stage": int(args.jitter_stage), "timesteps": int(model.num_timesteps)}, "models/rng_state.pt")
        state_path.write_text(json.dumps({
            "tier": tier, "pool_idx": pool_idx, "anchor_idx": anchor_idx,
            "pfsp_ema": pfsp_ema, "tape_ema": {str(k): round(v, 4) for k, v in tape_ema.items()},
            "trainPoolSha256": _tp["poolSha256"], "timesteps": int(model.num_timesteps),
            "seed": int(args.seed), "jitter_stage": int(args.jitter_stage), "vec_normalize": False,
            "last_telemetry": env.last_telemetry,
        }), encoding="utf-8")
        sync_kaggle_out(args.out)

    env.close()
    print(f"\nDONE! Saved model -> {args.out} & models/wdb.policy.json")


if __name__ == "__main__":
    main()
