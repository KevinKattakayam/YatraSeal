# Counterfactual disruption experiment

Generated 2026-12-19T10:11:57.342Z; simulator 1.0.0; local runtime 643.608 ms.

## Method

12 presets × 5 predetermined evaluation seeds (101, 202, 303, 404, 505) = 60 external traces. All six strategies receive each identical trace. evaluation seed + 100000; optimization training scenarios never use the held-out trace. Fixed allocation is the paired reference.

## Metric definitions

Completion = physical admissions / eligible arrivals (N/A for zero demand). Elapsed time is arrival to admission in simulated milliseconds. Unserved waiting is censored at departure closure. Median averages the two middle observations for even samples; p95 uses nearest rank. Recovery duration is N/A if no recovery occurs.

Fixed temporal loss weights: 10 × unserved + 0.01 × mean admitted elapsed milliseconds + stranded capacity + unused reserve + 2 × historical uncertain capacity. This differs from the Capacity Planner aggregate objective. Raw metrics accompany the loss in JSON.

## Scenario definitions

- S01: Normal departure; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S02: Strongly asymmetric demand; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S03: Temporary network partition; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S04: Prolonged network partition; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S05: Common-cause connectivity outage; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S06: Single-gate device failure; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S07: Device failure without independently available reserve; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S08: Reserve-funded replacement recovery; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S09: Demand surge during network partition; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S10: Interrupted capacity transfer; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S11: Tight boarding deadline; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 1500 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.
- S12: Combined demand, connectivity and device disruption; capacity 20, fixed allocation 12/8, forecast 13/11, processing 1000 ms, deadline 60000 ms. Synthetic arrivals and disruptions; one authorized active device per allocated gate.

## Strategies

- fixed: Configured 12/8 initial allocation; no reserve, transfer or replacement action.
- demand-proportional: Initial allocation follows the configured demand forecast; no future trace access or dynamic action.
- dynamic-escrow: Configured 12/8 start; connected source may durably surrender observed unused capacity when destination queue exceeds its current allocation. Activation follows modeled latency.
- risk-aware: Initial allocation and reserve use the existing stochastic optimizer with a separate training seed; no dynamic transfer or replacement action.
- recovery-aware: Configured 10/7 plus three reserve units; observed failure and replacement availability may activate an independently funded grant.
- combined: Risk-aware initial allocation and reserve, connected-source escrow transfers, and independently funded replacement when observed conditions permit.

## Strategy comparison

| Strategy | Completed | Mean admitted | Mean unserved | Mean completion | Mean elapsed ms | Mean loss | Worst loss |
|---|---:|---:|---:|---:|---:|---:|---:|
| fixed | 60 | 14.58 | 6.92 | 0.64 | 2077.73 | 96.69 | 213.00 |
| demand-proportional | 60 | 14.50 | 7.00 | 0.63 | 2005.86 | 96.06 | 210.00 |
| dynamic-escrow | 60 | 15.37 | 6.13 | 0.67 | 2320.95 | 93.04 | 234.00 |
| risk-aware | 60 | 12.48 | 9.02 | 0.55 | 1988.49 | 118.38 | 225.00 |
| recovery-aware | 60 | 12.75 | 8.75 | 0.56 | 1955.48 | 115.05 | 207.00 |
| combined | 60 | 13.32 | 8.18 | 0.59 | 2206.93 | 113.02 | 225.00 |

## Scenario-level outcomes

| Scenario | Fixed admissions | Combined admissions | Fixed loss | Combined loss |
|---|---:|---:|---:|---:|
| S01 | 20.00 | 16.80 | 51.65 | 87.11 |
| S02 | 16.00 | 16.40 | 92.32 | 91.60 |
| S03 | 20.00 | 16.80 | 51.65 | 86.97 |
| S04 | 20.00 | 16.80 | 51.65 | 87.05 |
| S05 | 20.00 | 16.80 | 51.65 | 87.05 |
| S06 | 12.00 | 11.40 | 155.29 | 156.71 |
| S07 | 12.00 | 12.60 | 155.29 | 144.80 |
| S08 | 1.00 | 4.00 | 213.00 | 224.60 |
| S09 | 19.00 | 16.00 | 64.05 | 95.88 |
| S10 | 14.00 | 16.80 | 117.86 | 114.80 |
| S11 | 1.00 | 1.00 | 40.00 | 43.20 |
| S12 | 20.00 | 14.40 | 115.93 | 136.46 |

## Paired differences from fixed

| Strategy | Pairs | Mean admission difference | Mean unserved difference | Mean loss difference |
|---|---:|---:|---:|---:|
| fixed | 60 | 0.00 | 0.00 | 0.00 |
| demand-proportional | 60 | -0.08 | 0.08 | -0.64 |
| dynamic-escrow | 60 | 0.78 | -0.78 | -3.65 |
| risk-aware | 60 | -2.10 | 2.10 | 21.69 |
| recovery-aware | 60 | -1.83 | 1.83 | 18.36 |
| combined | 60 | -1.27 | 1.27 | 16.33 |

## Combined strategy win/tie/loss

| Against | Admissions | Unserved | Modeled loss |
|---|---:|---:|---:|
| fixed | 18/7/35 | 18/7/35 | 13/0/47 |
| demand-proportional | 16/9/35 | 16/9/35 | 14/0/46 |
| dynamic-escrow | 10/6/44 | 10/6/44 | 11/0/49 |
| risk-aware | 20/34/6 | 20/34/6 | 22/27/11 |
| recovery-aware | 18/33/9 | 18/33/9 | 22/22/16 |
| combined | 0/60/0 | 0/60/0 | 0/60/0 |

## Unfavorable outcomes versus fixed

- S01, seed 101, trace trace-7e3ac8e947879e5c: loss difference +33.28; admission difference -3.
- S01, seed 202, trace trace-d02672a4e3bb5a69: loss difference +33.12; admission difference -3.
- S01, seed 303, trace trace-1c37a2dbee5bf4a2: loss difference +33.18; admission difference -3.
- S01, seed 404, trace trace-63a50976da969131: loss difference +44.31; admission difference -4.
- S01, seed 505, trace trace-abee2beb9e8fe08c: loss difference +33.44; admission difference -3.
- S02, seed 404, trace trace-132b380608936d41: loss difference +14.10; admission difference -1.
- S02, seed 505, trace trace-382d3d7d4f5f5c66: loss difference +3.30; admission difference 0.
- S03, seed 101, trace trace-0c70a4a9b25213a6: loss difference +33.28; admission difference -3.
- S03, seed 202, trace trace-0242dfe6697cdf81: loss difference +33.12; admission difference -3.
- S03, seed 303, trace trace-442e0e5d43f1ae3e: loss difference +33.18; admission difference -3.
- S03, seed 404, trace trace-5082386eccc3efa7: loss difference +43.88; admission difference -4.
- S03, seed 505, trace trace-7694b723a4b4432e: loss difference +33.16; admission difference -3.
- S04, seed 101, trace trace-ce8afa6c5814d74f: loss difference +33.28; admission difference -3.
- S04, seed 202, trace trace-73e456917bc5e6a2: loss difference +33.12; admission difference -3.
- S04, seed 303, trace trace-71892432c64b2e25: loss difference +33.18; admission difference -3.
- S04, seed 404, trace trace-ed36b11b2ace1c46: loss difference +44.26; admission difference -4.
- S04, seed 505, trace trace-90cdd2247362dd8d: loss difference +33.16; admission difference -3.
- S05, seed 101, trace trace-3fac2c00c17e2413: loss difference +33.28; admission difference -3.
- S05, seed 202, trace trace-9e8f702171fb4d6a: loss difference +33.12; admission difference -3.
- S05, seed 303, trace trace-71745d86b95bb479: loss difference +33.18; admission difference -3.
- S05, seed 404, trace trace-8308030b266f9b26: loss difference +44.26; admission difference -4.
- S05, seed 505, trace trace-07992830d0ae55d9: loss difference +33.16; admission difference -3.
- S06, seed 101, trace trace-d9ed5553f51e4cdc: loss difference +7.07; admission difference -1.
- S06, seed 202, trace trace-771e9928be652233: loss difference +33.00; admission difference -3.
- S06, seed 303, trace trace-e04d6b4dec9f5eba: loss difference +7.05; admission difference -1.
- S07, seed 202, trace trace-771e9928be652233: loss difference +24.00; admission difference -2.
- S08, seed 101, trace trace-c4b69c3414b317c9: loss difference +12.00; admission difference 3.
- S08, seed 202, trace trace-dfbd26a83d2350fd: loss difference +12.00; admission difference 3.
- S08, seed 303, trace trace-36b5328b4937c1d2: loss difference +12.00; admission difference 3.
- S08, seed 404, trace trace-0679783f5cd1df96: loss difference +10.00; admission difference 3.
- S08, seed 505, trace trace-59cdb0366b2843fb: loss difference +12.00; admission difference 3.
- S09, seed 101, trace trace-b6ab826fc9262e2c: loss difference +22.72; admission difference -2.
- S09, seed 202, trace trace-c4224c9a2f92e5d7: loss difference +24.41; admission difference -2.
- S09, seed 303, trace trace-f03a0b1765e8ca0c: loss difference +21.17; admission difference -2.
- S09, seed 404, trace trace-b7a6b4a2381deab5: loss difference +49.62; admission difference -5.
- S09, seed 505, trace trace-059939f4711acf23: loss difference +41.26; admission difference -4.
- S10, seed 404, trace trace-1128dae5feb276f6: loss difference +1.77; admission difference 2.
- S11, seed 101, trace trace-e2fcf6f14c26139a: loss difference +3.00; admission difference 0.
- S11, seed 202, trace trace-65c20c7d5951c466: loss difference +3.00; admission difference 0.
- S11, seed 303, trace trace-a551dfec5c02cfbd: loss difference +3.00; admission difference 0.
- S11, seed 404, trace trace-63114e50f8742e99: loss difference +4.00; admission difference 0.
- S11, seed 505, trace trace-8c41b915cf082320: loss difference +3.00; admission difference 0.
- S12, seed 101, trace trace-ba23665cdb708bb9: loss difference +37.03; admission difference -7.
- S12, seed 202, trace trace-be44bac7253e6d4a: loss difference +46.73; admission difference -7.
- S12, seed 303, trace trace-d29d9828b9ba84d5: loss difference +6.89; admission difference -7.
- S12, seed 404, trace trace-22265da36c181080: loss difference +1.48; admission difference -2.
- S12, seed 505, trace trace-7c5bfc54854e701b: loss difference +10.52; admission difference -5.

## Conservation and completion

360 runs: 360 completed, 0 incomplete, 0 infeasible/failed; 360 valid paired results.
21652 executed transition checks; 0 violations; 60 preset semantic checks; 0 failures.

## Limitations

- Synthetic assumptions are not measured transportation statistics.
- Node simulation abstracts Ed25519 verification, IndexedDB transactions, DynamoDB, Lambda and Step Functions.
- Physical admissions are simulator ground truth; central counts depend on modeled connectivity.
- Five replications per preset support descriptive comparison only; no statistical significance claim.

Reproduce with `npm run test:counterfactual`. Full per-run metrics and trace identities are in `evidence/counterfactual-results.json`.
