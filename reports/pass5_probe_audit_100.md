# Role-Aware Probe Validity Audit (n=100/pair, workers=4)

| Probe | Role | vs DN WR | SK% (DN) | Goals (DN) | Block Eff | vs Probes WR | SK% (Prb) | MedSurv (DN/Prb) | Valid? | Reason |
|---|---|---:|---:|---:|---:|---:|---:|---|---|---|
| RuleBoss(hard) | shooter | 99.0% | 1% | 91 | 84.1% | 70.9% | 21% | 7.5s / 7.6s | VALID | - |
| TapeBoss | shooter | 99.0% | 1% | 90 | 88.6% | 79.7% | 14% | 7.7s / 7.1s | VALID | - |
| BaiterBoss | shooter | 99.0% | 1% | 89 | 92.0% | 70.8% | 20% | 7.8s / 7.5s | VALID | - |
| A1_IdleGoalCamper | defender | 0.0% | 0% | 0 | -1.1% | 4.7% | 5% | 40.0s / 22.8s | VALID | - |
| A2_BallCuller | defender | 0.0% | 0% | 0 | 20.5% | 4.6% | 12% | 40.0s / 40.0s | INVALID | block_eff<50% (20%) |
| A3_WallHugger | defender | 0.0% | 0% | 0 | 18.2% | 7.4% | 8% | 40.0s / 40.0s | INVALID | block_eff<50% (18%) |
| A4_HeavyMode | shooter | 0.0% | 0% | 0 | 26.1% | 8.7% | 13% | 40.0s / 40.0s | INVALID | 0_goals_vs_DoNothing |
| A5_FeintChaser | feint | 0.0% | 0% | 0 | 11.4% | 7.7% | 8% | 40.0s / 40.0s | VALID | - |
| A6_AngleShooter | shooter | 100.0% | 0% | 90 | 89.8% | 72.3% | 20% | 7.8s / 7.6s | VALID | - |
| A7_Spammer | chaos | 0.0% | 50% | 0 | 21.6% | 10.5% | 31% | 33.7s / 27.3s | VALID | - |
| A8_FixedSide | shooter | 98.0% | 2% | 85 | 88.6% | 72.0% | 21% | 7.4s / 7.5s | VALID | - |
| A9_Mirror | shooter | 100.0% | 0% | 88 | 42.0% | 13.4% | 18% | 7.7s / 18.2s | VALID | - |
| A10_GrappleHugger | defender | 0.0% | 0% | 0 | 42.0% | 14.8% | 10% | 40.0s / 40.0s | INVALID | block_eff<50% (42%) |
| Keeper | defender | 0.0% | 0% | 0 | 85.2% | 15.2% | 24% | 40.0s / 40.0s | VALID | - |
| Shooter | shooter | 99.0% | 1% | 89 | 83.0% | 72.6% | 19% | 7.5s / 7.7s | VALID | - |

- Baseline `Shooter` vs `DoNothing`: **88/100** goals
- Throughput: `wall=2544.21s`, `total_ticks=13,262,490`, `ticks/s=5212.8`, `per_worker_cpu=96.9%`
