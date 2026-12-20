# Synthetic capacity planning experiment

Generated: 2026-12-19T10:12:00.307Z · v22.23.2 · linux/x64

Seeds are independent for optimization and held-out evaluation. Loss is E[L] + λ × empirical CVaRα(L). These are synthetic decision-support experiments, not operational statistics.

| Scenario | Risk-aware allocation | Reserve | Served | Unserved | Stranded | Reserve used | Wait proxy | Recovery events | Expected loss | CVaR | Worst loss | Expected-loss allocation | Underperformed feasible strategies |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| balanced demand | 10/10 | 0 | 17.575 | 2.199 | 2.425 | 0.000 | 0.0503 | 0.095 | 24.797 | 74.171 | 113.692 | 9/10 / 1R | none in this evaluation set |
| strongly asymmetric demand | 15/5 | 0 | 17.730 | 2.202 | 2.270 | 0.000 | 0.0499 | 0.095 | 24.677 | 75.993 | 185.336 | 14/5 / 1R | none in this evaluation set |
| stable connectivity | 9/5 | 6 | 17.909 | 1.213 | 0.555 | 4.464 | 0.0366 | 0.000 | 13.571 | 62.222 | 160.521 | 9/5 / 6R | none in this evaluation set |
| frequent network disruption | 12/8 | 0 | 17.083 | 1.662 | 2.917 | 0.000 | 0.0484 | 0.080 | 19.866 | 61.535 | 122.359 | 12/8 / 0R | none in this evaluation set |
| common-cause outage | 12/8 | 0 | 17.114 | 1.782 | 2.886 | 0.000 | 0.0485 | 0.099 | 21.078 | 66.657 | 124.455 | 11/9 / 0R | none in this evaluation set |
| single-gate device failure | 11/8 | 1 | 16.821 | 2.119 | 2.587 | 0.408 | 0.0463 | 0.315 | 24.895 | 90.258 | 193.996 | 11/8 / 1R | none in this evaluation set |
| high demand uncertainty | 11/8 | 1 | 15.040 | 4.192 | 4.425 | 0.465 | 0.0408 | 0.083 | 47.021 | 148.364 | 361.264 | 10/7 / 3R | existing_fixed, demand_proportional, reliability_weighted |
| tight boarding deadline | 11/8 | 1 | 17.044 | 1.928 | 2.431 | 0.475 | 0.1403 | 0.081 | 22.504 | 79.215 | 202.038 | 11/8 / 1R | none in this evaluation set |
| high risk aversion | 12/8 | 0 | 17.139 | 1.679 | 2.861 | 0.000 | 0.0486 | 0.105 | 20.040 | 68.273 | 215.178 | 11/8 / 1R | none in this evaluation set |
| low reserve availability | 12/8 | 0 | 17.063 | 1.818 | 2.937 | 0.000 | 0.0483 | 0.100 | 21.497 | 68.112 | 183.753 | 11/9 / 0R | none in this evaluation set |
| high reserve availability | 10/7 | 3 | 17.405 | 1.471 | 1.370 | 1.775 | 0.0437 | 0.094 | 17.032 | 65.413 | 147.501 | 9/7 / 4R | none in this evaluation set |

## Sensitivity results

| Factor | Setting | Gate A | Gate B | Reserve | Objective |
|---|---|---:|---:|---:|---:|
| demand uncertainty | sigma=1.5,sigma=1.25 | 11 | 8 | 1 | 24.577 |
| demand uncertainty | sigma=4.5,sigma=3.75 | 11 | 8 | 1 | 78.539 |
| device failure | failure=0.19,sigma=2.5 | 11 | 8 | 1 | 71.556 |
| network correlation | commonCause=0.3 | 12 | 8 | 0 | 49.309 |
| risk aversion | lambda=0 | 10 | 8 | 2 | 19.522 |
| risk aversion | lambda=1.5 | 11 | 8 | 1 | 115.024 |
| minimum reserve | minReserve=2 | 10 | 8 | 2 | 52.216 |
| fairness weight | fairnessWeight=8 | 11 | 8 | 1 | 52.077 |

## Bounded optimizer timings

Twenty Node.js runs per workload; timings are local measurements and do not predict browser or AWS throughput.

| Capacity | Scenarios | Candidates (feasible) | Median ms | p95 ms |
|---:|---:|---:|---:|---:|
| 20 | 100 | 153 (153 feasible) | 9.699 | 14.205 |
| 20 | 500 | 153 (153 feasible) | 38.548 | 49.561 |
| 40 | 200 | 333 (333 feasible) | 31.188 | 43.491 |
| 60 | 100 | 513 (513 feasible) | 22.948 | 26.557 |

## Limits

Two gates only; exact enumeration is bounded by a candidate budget and 2,000,000 candidate-scenario evaluations. Demand, outage and arrival assumptions are synthetic and not calibrated to field data. Reserve is treated as serviceable only when a synthetic grant path is reachable. Recommendations do not alter live allocations.
