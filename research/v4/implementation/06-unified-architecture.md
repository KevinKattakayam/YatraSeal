# V4-M0 — Unified read-only architecture

## Data flow

```mermaid
flowchart LR
  A[Local or supported read-only evidence adapter] --> B[Schema and signature validation]
  B --> C[Evidence dependency graph]
  C --> D[Consistent-world / ownership bounds]
  D --> E[Robust safe-action shield]
  E --> F[VoI evidence recommendation]
  E --> G[Existing passenger recovery optimizer]
  F --> G
  G --> H[PCPR feasibility certificate]
  H --> I[Independent certificate verifier]
  I --> J[Existing operator UI review]
  J -. later explicit action only .-> K[Existing transactional authorization API]
```

M0/M1-M4 V4 modules never write production operational state. The only later commit route is the existing accepted authorization API after credentialed operator action; a PCPR certificate is input evidence, not authority. No new pass, gate grant, admission or cloud behavior is proposed in this architecture.

## Proposed module boundaries

Under a future `v4/` implementation namespace: `evidence-schema.js` validates wrappers; `evidence-adapter.js` snapshots supported repository evidence; `dependency-graph.js` records AND/OR obligations and evidence revisions; `world-model.js` computes bounded consistent sets; `emca.js` partitions ownership and calculates robust bounds/actions; `voi.js` ranks acquisition actions; `pcpr.js` produces a certificate; `pcpr-verify.js` independently reconstructs feasibility; `read-only-engine.js` composes modules and returns a versioned decision; `explanation.js` records counterfactual evidence paths. These names are proposals and no files were added to production.

## Contracts and trust boundaries

Inputs must be departure-scoped, versioned native V3 evidence with an explicit capability result. Trusted validators remain `resolveEntitlement`, `verifyRecoveryPass`, `verifyRecoveryHandoffGrant`, gate identity/history validators, transfer/replacement validators, and `departureAssurance`. The V4 engine accepts neither client assertions nor unverified planner totals as authoritative. A read adapter must return coherent revisions or mark consistency unavailable. Existing M11C.3 operator credential remains distinct from gate credentials; V4 advisory analysis is public/read-only, while any later commit is operator-protected. Gate keys never enter V4 planner or browser static assets.

## Failure semantics and resources

Errors are structured, never optimistic: `INCOMPLETE`, `INCONSISTENT`, `STALE`, `UNSUPPORTED_SOURCE`, `BUDGET_EXCEEDED`, `INVALID_SIGNATURE`, `OWNERSHIP_MISMATCH`. Missing data yields unknown bounds and no action depending on them. Keep analysis isolated from `LocalRepository.mutate`; do not make the in-process queue look distributed. AWS cannot supply authorization-grade V4 output unless consistent read revisions cover all relevant writer paths. No AWS operation is enabled at M0.

## Resource bounds

Initial limits are as in `03-evidence-state-contract.md` and `05-voi-algorithm-specification.md`. Numeric quantities use safe integers, checked sum arithmetic, bounded canonical serialization, and deterministic ordering. A request over limits returns incomplete before allocating large intermediate structures. Memory target under 64 MiB for the bounded fixture set; measure in M6 rather than assert as known performance.
