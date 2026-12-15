# Training / Eval Net Role Audit (n=100/pair, workers=4)

| Net | Obs/Act | vs DoNothing WR | SK% | Goals Scored | vs Keeper WR | vs Shooter WR | Block Eff | MedSurv (DN/Kp/Sh) | Role Verdict |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| boss_v1 | 30d/27a | 85.0% | 15% | 74 | 50.0% | 81.0% | 97.8% | 7.4s/7.1s/7.0s | score=True, surv=True, block=True |
| boss_v2_run4 | 36d/36a | 0.0% | 0% | 0 | 0.0% | 87.0% | 93.5% | 40.0s/40.0s/3.3s | score=False, surv=True, block=True |
| boss_v3_run5 | 44d/36a | 55.0% | 0% | 13 | 0.0% | 45.0% | 73.9% | 35.0s/40.0s/8.3s | score=True, surv=True, block=True |
