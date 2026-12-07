# wdb-titan-v3

Weird Death Ball RL bot v3 (~1.25M params: `[512, 512, 256]` actor & critic):
- **obs.v3 (444 floats)**: 44-dim core stacked at `{0, 1, 3, 7, 15, 30, 60}` ticks (2 s memory), 8-dim action trace (last 6 raw masks + decaying heavy/grapple counters), 16-ray 2-channel lidar (wall + death-zone) stacked at `{0, 1, 3, 7}`.
- **action-v2 (42 labels / 36 exec)**: stores and trains on all 42 real corpus masks without collapsing the 11 colliding `L+R` masks; sanitizes only at execution.
- **Honest scoreboard (`rig/measure_rig.py`)**: >= 600 games/pair, Wilson 95% CI, no-goal rate, TT1G, goal vs opponent self-kill cause split, per-term reward decomposition, against a frozen `eval_pool/` never read by training.
- **No vendored engine**: pinned to `Bonk.io-Simulator` `ENGINE_PIN` + SHA-256 verified runtime assets via `node scripts/fetch_engine.mjs`.
