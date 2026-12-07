# wdb-titan-v3

Experimental side project (to be promoted into `wdb-bot` via PR):
- **obs.v3 (444 floats)**: 44-dim core stacked at `{0, 1, 3, 7, 15, 30, 60}` ticks (2 s memory), 8-dim action trace (last 6 raw masks + decaying heavy/grapple counters), 16-ray 2-channel lidar (`wall_dist`, `death_dist`) stacked at `{0, 1, 3, 7}`.
- **action-v2 (42 labels / 36 exec)**: `Categorical(42)` over all 42 observed corpus masks without collapsing the 11 colliding `L+R` masks; sanitizes only at execution.
- **Honest scoreboard (`rig/measure_rig.py`)**: >= 600 games/pair, Wilson 95% CI, no-goal%, TT1G, goal vs self-kill cause split, per-term reward decomposition, and 10 scripted adversary probes (`A1`–`A10`) reporting worst-case win rate & exploitability proxy against an immutable `eval_pool/` never read by training.

## Private Engine Assets & GitHub Actions Secret

Bonk.io's client assets (`bonk-core.mjs`, `SafeTrig.js`, `Box2DModuleGlMod.js`, `WDB_live_map.json`) are **never** committed or vendored in this public repo. They live in the private repo `Aethy-Niedlich/wdb-engine-assets` pinned by SHA in `ENGINE_ASSETS_PIN` and verified by SHA-256 + byte length in `scripts/fetch_engine.mjs`.

Because GitHub Actions' default `GITHUB_TOKEN` cannot read across repositories into another private repo, CI on this public repo requires a repository secret named **`WDB_ASSETS_TOKEN`** (a PAT with `Contents: Read-only` access to `Aethy-Niedlich/wdb-engine-assets`):

    WDB_ASSETS_TOKEN=ghp_... node scripts/fetch_engine.mjs
