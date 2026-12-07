Proposals for promotion into `wdb-bot/DECISIONS.md` — not the record of truth.

## 1. Action Head: `Categorical(42)` over Corpus Raw Masks (`contracts/action_table_v2.json`)
- **Decision:** Use `Categorical(42)` over the exact 42 sorted raw 6-bit masks observed in the 10 official replay files (`wdb-bot/reference/replays/*.json`). Store raw 6-bit masks (`0..63`) in BC datasets (`data/bc_act.bin`), and sanitize conflicting directions (`L|R -> L`, `U|D -> none`) **only at execution** (`sim/wdb_engine.mjs:maskToAct`).
- **Why not `Categorical(64)`:** The vocabulary is frozen at the 42 observed masks; a 64-way head carries 22 permanently dead logits.
- **Main repo note:** `wdb-bot` commit `9e6bea4` (`python/wdb/action_codec.py`) actually holds `OBSERVED_MASKS` of length 26 with `Categorical capacity is 32` (`policy.py:5`), not `ACTION_VOCAB_CAPACITY = 64`; promoting `action-v2` into `wdb-bot` will migrate those vocab IDs to 0..41 cleanly while raw-mask BC data (`0..63`) stays unaffected.

## 2. Policy Trunk Width: `[512, 512, 256]` (`Tanh`, ~1.25M params) vs `256x256`
- **Decision:** Keep `[512, 512, 256]` actor + critic (`1,254,699` total parameters) as the primary `wdb-titan-v3` architecture, while exposing `--arch 256x256` in `pretrain_bc.py` and `train_ppo.py` for an apples-to-apples capacity comparison.
- **Why not overruled by reward-hack risk:** The honest scoreboard (`rig/measure_rig.py`: 600 games/pair, Wilson 95% CI, goal vs self-kill cause split, reward decomposition, and worst-case `A1`–`A10` probe battery) already catches passive self-kill/stall farming and dead reward terms.

## 3. Observation Layout (`contracts/obs_v3.json`: 444 dims) & Ray-Block Ablation (`E2`)
- **Decision:** 44-dim core stacked at `{0, 1, 3, 7, 15, 30, 60}` ticks (308) + 8-dim action trace (6 last raw masks `/63`, 0.9-decaying heavy/grapple counters) + 128-dim lidar (16 rays x `{wall_dist, death_dist}` stacked at `{0, 1, 3, 7}`).
- **Duplicate channel fixes:** Replaced both slot 27 (`goalL_dy == goalR_dy`) with `opp_ball_dist` AND slot 4 (`self_grappleMs == self_stamina` in `wdb-bonk-bot/sim/wdb_engine.mjs:139-140`) with `self_ball_closing`, preserving 444 dims with 0 duplicate channels (`tests/test_parity.py`).
- **Ablation (`E2`):** `turbo_bridge.mjs` and `pretrain_bc.py`/`train_ppo.py` support `--no-rays` (316 dims = 308 core + 8 action traces) to measure whether throws survive without the 128 ray dims.

## 4. Private Engine Assets & Fail-Closed Guards (`F1`, `F2`, `F3`)
- **Engine hosting:** Proprietary bonk.io client bytes (`bonk-core.mjs`, `SafeTrig.js`, `Box2DModuleGlMod.js`, `WDB_live_map.json`) live strictly in private repo `Aethy-Niedlich/wdb-engine-assets` at pinned SHA `43348665aa0b17b4f929694192d5d29c8b9b489e` and are verified by SHA-256 + byte size into gitignored `engine/vendor/`. `Bonk.io-Simulator` stays pinned at `ENGINE_PIN` (`a14751d27ed82fb202ea66afac38758585bd1da7`).
- **Eval pool immutability:** `eval_pool/` anchors (`boss_v1.json`, `boss_v2_run4.json`, `boss_v3_run5.json` — pure MLP JSON weights, zero proprietary client bytes) are committed locally and verified against `eval_pool/MANIFEST.json`.
- **F1 (Fail closed):** `scripts/fetch_engine.mjs:checkNoVendoredEngineInGit()` no longer swallows non-`Vendored` errors from `git ls-files`.
- **F2 (Deleted dead `loss` term):** Deleted `winner === oppTeam && meCurr.alive` (`-3.2`) from `sim/reward.mjs` because `bonk-core.mjs` eliminates losing discs (`m=3`, `alive=false`) on goal capture, leaving `loss` permanently `0.0000` over 3,600 eval episodes.
- **F3 (Stubs removed):** Deleted uncompiled TS stubs `bot/features.ts` and `bot/policy.ts` (`sim/features.ts` did not exist) and moved policy loading into tested ESM module `sim/policy.mjs`.
