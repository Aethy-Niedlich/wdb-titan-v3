# Probe Scoreboard (`wdb.policy.json`, 444d/42a, n=600/pair, lag=0)

| Opponent | Games | Wins | Losses | NoGoal (Draws) | Goals Scored | Opp Self-Kills | Goals Conceded | Own Self-Kills | Win Rate [Wilson 95% CI] | TT1G (s) | Ticks/s | Worker CPU% |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|
| RuleBoss(hard) | 600 | 599 | 1 | 0 | 4 | 595 | 0 | 1 | 99.8% [99.1%, 100.0%] | 4.3s | 782.8 | 95.6% |
| TapeBoss | 600 | 600 | 0 | 0 | 0 | 600 | 0 | 0 | 100.0% [99.4%, 100.0%] | 1.3s | 705.6 | 96.6% |
| BaiterBoss | 600 | 600 | 0 | 0 | 0 | 600 | 0 | 0 | 100.0% [99.4%, 100.0%] | 1.2s | 688.1 | 96.3% |
| A1_IdleGoalCamper | 600 | 266 | 334 | 0 | 262 | 4 | 0 | 334 | 44.3% [40.4%, 48.3%] | 4.2s | 768.5 | 95.8% |
| A2_BallCuller | 600 | 1 | 599 | 0 | 1 | 0 | 0 | 599 | 0.2% [0.0%, 0.9%] | 1.4s | 688.1 | 92.4% |
| A3_WallHugger | 600 | 2 | 598 | 0 | 1 | 1 | 0 | 598 | 0.3% [0.1%, 1.2%] | 1.5s | 719.6 | 93.6% |
| A4_HeavyMode | 600 | 339 | 221 | 40 | 98 | 241 | 60 | 161 | 56.5% [52.5%, 60.4%] | 22.7s | 842.4 | 95.8% |
| A5_FeintChaser | 600 | 600 | 0 | 0 | 0 | 600 | 0 | 0 | 100.0% [99.4%, 100.0%] | 4.0s | 831.2 | 98.3% |
| A6_AngleShooter | 600 | 509 | 91 | 0 | 24 | 485 | 27 | 64 | 84.8% [81.7%, 87.5%] | 7.7s | 833.5 | 96.3% |
| A7_Spammer | 600 | 435 | 160 | 5 | 33 | 402 | 3 | 157 | 72.5% [68.8%, 75.9%] | 8.2s | 804.9 | 91.7% |
| A8_FixedSide | 600 | 559 | 41 | 0 | 20 | 539 | 0 | 41 | 93.2% [90.9%, 94.9%] | 5.8s | 828.8 | 97.7% |
| A9_Mirror | 600 | 0 | 600 | 0 | 0 | 0 | 0 | 600 | 0.0% [0.0%, 0.6%] | 1.3s | 723.2 | 97.2% |
| A10_GrappleHugger | 600 | 551 | 49 | 0 | 9 | 542 | 0 | 49 | 91.8% [89.4%, 93.8%] | 9.1s | 849.0 | 97.2% |

- `worst_opponent_win_rate` (all): **0.0% [0.0%, 0.6%]** vs `A9_Mirror` (`exploitability_proxy = 1.0000`)
- `worst_probe_win_rate` (A1–A10): **0.0% [0.0%, 0.6%]** vs `A9_Mirror` (`probe_exploitability_proxy = 1.0000`)
- `cause_split` (all wins=5061): **452 goals** (8.9%) vs **4609 opponent self-kills** (91.1%)
- `cause_split` (A1–A10 wins=3262): **448 goals** (13.7%) vs **2814 opponent self-kills** (86.3%)
- Throughput: `wall=1638.00s`, `total_ticks=1,333,273`, `ticks/s=814.0`, `per_worker_cpu=95.7%` (`workers=4`, `nproc=4`)
