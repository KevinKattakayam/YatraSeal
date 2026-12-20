# V4-M0 — Reproducible experimental protocol

## Question and comparator

Compare current V3 pipeline against isolated V4 decision variants on identical, pre-generated synthetic traces. V3 remains unmodified; no production safety check is disabled. Variants: V3 advisory/commit-validation path (simulated authorization boundary); EMCA only; EMCA+PCPR; full EMCA+PCPR+VoI; ablations without EMCA, without VoI, and with independent verifier omitted only in an isolated simulation harness. The latter is an adversarial control, never a candidate deployment.

## Scenario design

Use predetermined seed schedule with training 1,000 traces, validation 250, held-out 1,000; publish exact seeds and hashes before run. Include balanced/asymmetric synthetic demand; temporary/prolonged partitions; delayed and correlated evidence; device/key/storage failure; burst/surge; groups and accessibility; tight deadlines; no recoverable central pool; checkpoint without closure; closure without surrender; contradictory evidence; stale revision; route/time distribution shift. Model adverse evidence outcomes (late unseen admissions, inconsistent event/head, unavailable recovery) instead of only successful evidence collection. Each policy receives the exact same trace/outcome stream (common random numbers).

## Outcomes

Safety primary: unsafe capacity authorization, duplicate entitlement, ownership/conservation violation, vacuous-empty-world action, unsupported admission claim, invalid certificate acceptance. These must be zero in all valid candidate policies; one occurrence is a release-stopping counterexample. Utility: valid recovery assignments, deferred/unserved passengers, recovery loss under fixed disclosed weights, evidence cost/delay, time-to-safe-decision, verifier latency, runtime/memory. For exact baseline cases report optimality gap against bounded exhaustive oracle; omit it when oracle budget is exhausted and label FEASIBLE_NOT_PROVEN. Report every seed, failures and unfavorable policy results.

## Statistics and integrity

Report raw paired per-trace outcomes plus mean/median/quantiles and paired bootstrap intervals with fixed resampling seed and method. Do not infer statistical significance from aggregate counts alone. Pre-register objective weights, scenario distributions, seed schedule, exclusion rules, and safety thresholds. Store JSONL raw traces, config, source hashes, result digest, runtime version, and verifier version. Never change scenario assumptions after seeing a favorable result without issuing a new protocol version.

## Limits

Initial offline experiments bound each trace to 20 seats, ≤20 passengers, ≤16 groups, ≤12 departures, ≤12 evidence actions and ≤4 outcomes/action. Node-only research first; browser and AWS are separate. Resource ceiling: 8 GB workstation, 2 CPU minutes per 100 traces for prototype evaluation; timeout yields incomplete results. No external LLM, network access, physical devices, real transport records, or AWS calls. The simulation cannot establish real outcome probabilities or production scalability.
