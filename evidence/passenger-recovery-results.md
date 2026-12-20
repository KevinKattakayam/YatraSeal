# Synthetic passenger recovery comparison

Generated 2026-12-19T17:50:00.467Z; 360 runs; 0 failures; 4168.01 ms total.

| Strategy | Runs | Mean served | Mean unserved | Mean objective | Proven optimal |
|---|---:|---:|---:|---:|---:|
| first-come-first-served | 60 | 8.00 | 2.83 | 28538.33 | 0 |
| earliest-available | 60 | 8.00 | 2.83 | 28538.33 | 0 |
| minimum-wait | 60 | 8.00 | 2.83 | 28538.33 | 0 |
| greedy-capacity | 60 | 8.00 | 2.83 | 28538.33 | 0 |
| constrained-recovery | 60 | 8.00 | 2.83 | 28538.33 | 0 |
| exact | 60 | 8.17 | 2.67 | 26877.50 | 55 |

## Proven-optimal paired comparison

first-come-first-served: served 0/50/5 and objective 0/50/5 wins/ties/losses for the heuristic against 55 proven exact optima; 5 feasible but unproven exact cases excluded from optimality gaps; mean gap 6.9685.
earliest-available: served 0/50/5 and objective 0/50/5 wins/ties/losses for the heuristic against 55 proven exact optima; 5 feasible but unproven exact cases excluded from optimality gaps; mean gap 6.9685.
minimum-wait: served 0/50/5 and objective 0/50/5 wins/ties/losses for the heuristic against 55 proven exact optima; 5 feasible but unproven exact cases excluded from optimality gaps; mean gap 6.9685.
greedy-capacity: served 0/50/5 and objective 0/50/5 wins/ties/losses for the heuristic against 55 proven exact optima; 5 feasible but unproven exact cases excluded from optimality gaps; mean gap 6.9685.
constrained-recovery: served 0/50/5 and objective 0/50/5 wins/ties/losses for the heuristic against 55 proven exact optima; 5 feasible but unproven exact cases excluded from optimality gaps; mean gap 6.9685.

## All strategy pairs

| Strategy A | Strategy B | Valid | Excluded | Served W/T/L for A | Objective W/T/L for A | Mean served A−B | Mean objective A−B |
|---|---|---:|---:|---|---|---:|---:|
| first-come-first-served | earliest-available | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| first-come-first-served | minimum-wait | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| first-come-first-served | greedy-capacity | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| first-come-first-served | constrained-recovery | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| first-come-first-served | exact | 60 | 0 | 0/55/5 | 0/55/5 | -0.167 | 1660.833 |
| earliest-available | minimum-wait | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| earliest-available | greedy-capacity | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| earliest-available | constrained-recovery | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| earliest-available | exact | 60 | 0 | 0/55/5 | 0/55/5 | -0.167 | 1660.833 |
| minimum-wait | greedy-capacity | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| minimum-wait | constrained-recovery | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| minimum-wait | exact | 60 | 0 | 0/55/5 | 0/55/5 | -0.167 | 1660.833 |
| greedy-capacity | constrained-recovery | 60 | 0 | 0/60/0 | 0/60/0 | 0.000 | 0.000 |
| greedy-capacity | exact | 60 | 0 | 0/55/5 | 0/55/5 | -0.167 | 1660.833 |
| constrained-recovery | exact | 60 | 0 | 0/55/5 | 0/55/5 | -0.167 | 1660.833 |

## Scalability status

| Passengers | Algorithm | Attempted | Completed feasible | Proven optimal | Budget exhausted | Invalid | Independently verified | Verification failures | Constraint violations | Median ms | P95 ms |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | BOUNDED_GREEDY_GROUP_CANDIDATES | 20 | 20 | N/A | 0 | 0 | 20 | 0 | 0 | 0.223 | 0.284 |
| 25 | BOUNDED_GREEDY_GROUP_CANDIDATES | 20 | 20 | N/A | 0 | 0 | 20 | 0 | 0 | 0.836 | 1.245 |
| 50 | BOUNDED_GREEDY_GROUP_CANDIDATES | 20 | 20 | N/A | 0 | 0 | 20 | 0 | 0 | 1.363 | 2.610 |
| 100 | BOUNDED_GREEDY_GROUP_CANDIDATES | 20 | 20 | N/A | 0 | 0 | 20 | 0 | 0 | 4.920 | 7.726 |
| 250 | BOUNDED_GREEDY_GROUP_CANDIDATES | 20 | 20 | N/A | 0 | 0 | 20 | 0 | 0 | 21.783 | 32.786 |
| 500 | BOUNDED_GREEDY_GROUP_CANDIDATES | 20 | 20 | N/A | 0 | 0 | 20 | 0 | 0 | 76.709 | 82.945 |

All strategies use identical synthetic inputs for each family and seed. The exact solver is bounded; only OPTIMAL results prove the minimum objective. Proposals do not change operational ownership.
