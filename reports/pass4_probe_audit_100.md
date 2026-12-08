# Probe Validity Audit (n=100/pair, workers=4)

| Probe | vs DoNothing WR | vs DoNothing SelfKill% | vs DoNothing Goals | vs DoNothing MedSurv | vs Probes WR | vs Probes SelfKill% | vs Probes Goals (GF/GA) | MedSurv | Valid? | Reason |
|---|---:|---:|---:|---:|---:|---:|---|---:|---|---|
| RuleBoss(hard) | 0.0% | 100% | 0 | 1.7s | 20.8% | 79% | 0/0 | 1.7s | INVALID | self_kill_rate>50% (vs_passive=100%, vs_probes=79%), 0_goals_vs_DoNothing |
| TapeBoss | 0.0% | 100% | 0 | 1.2s | 25.0% | 75% | 0/0 | 1.3s | INVALID | self_kill_rate>50% (vs_passive=100%, vs_probes=75%), 0_goals_vs_DoNothing |
| BaiterBoss | 0.0% | 100% | 0 | 1.2s | 25.0% | 75% | 0/0 | 1.3s | INVALID | self_kill_rate>50% (vs_passive=100%, vs_probes=75%), 0_goals_vs_DoNothing |
| A1_IdleGoalCamper | 0.0% | 0% | 0 | 40.0s | 66.7% | 4% | 0/50 | 5.6s | INVALID | 0_goals_vs_DoNothing |
| A2_BallCuller | 0.0% | 0% | 0 | 40.0s | 66.7% | 8% | 0/0 | 5.5s | INVALID | 0_goals_vs_DoNothing |
| A3_WallHugger | 0.0% | 0% | 0 | 40.0s | 66.7% | 4% | 0/0 | 5.6s | INVALID | 0_goals_vs_DoNothing |
| A4_HeavyMode | 100.0% | 0% | 50 | 14.9s | 75.0% | 21% | 50/0 | 4.2s | VALID | - |
| A5_FeintChaser | 0.0% | 100% | 0 | 1.2s | 25.0% | 83% | 0/0 | 1.2s | INVALID | self_kill_rate>50% (vs_passive=100%, vs_probes=83%), 0_goals_vs_DoNothing |
| A6_AngleShooter | 0.0% | 100% | 0 | 1.7s | 20.8% | 79% | 0/0 | 1.7s | INVALID | self_kill_rate>50% (vs_passive=100%, vs_probes=79%), 0_goals_vs_DoNothing |
| A7_Spammer | 0.0% | 100% | 0 | 8.6s | 62.5% | 38% | 0/0 | 3.9s | INVALID | self_kill_rate>50% (vs_passive=100%, vs_probes=38%), 0_goals_vs_DoNothing |
| A8_FixedSide | 0.0% | 100% | 0 | 5.9s | 54.2% | 46% | 0/0 | 5.2s | INVALID | self_kill_rate>50% (vs_passive=100%, vs_probes=46%), 0_goals_vs_DoNothing |
| A9_Mirror | 0.0% | 0% | 0 | 40.0s | 37.5% | 38% | 0/0 | 4.0s | INVALID | 0_goals_vs_DoNothing |
| A10_GrappleHugger | 0.0% | 100% | 0 | 5.2s | 41.7% | 58% | 0/0 | 4.9s | INVALID | self_kill_rate>50% (vs_passive=100%, vs_probes=58%), 0_goals_vs_DoNothing |

- Throughput: `wall=971.50s`, `total_ticks=3,623,800`, `ticks/s=3730.1`, `per_worker_cpu=97.3%`
