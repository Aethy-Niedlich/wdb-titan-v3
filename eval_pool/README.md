# Frozen Rating Pool (`eval_pool/`)

The RL trainer (`train/train_ppo.py`) NEVER reads from or writes to this folder.
Only `rig/measure_rig.py` evaluates against policies stored here.
