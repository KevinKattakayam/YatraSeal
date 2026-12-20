# YatraSeal V4-M0 admission report

## Verdict: PARTIAL — engineering direction is specifiable; research provenance is incomplete

The repository inspection and formal admission specification are complete. The V4 source proposal and research artifacts were not present locally (`research/` contained no files before these outputs). The following requested inputs are missing: existing system audit; literature review; verified bibliography; prior-art comparison; research gap analysis; innovation candidates/rankings; mathematical framework; proposed architecture; experimental methodology; critical peer review; final research proposal; implementation roadmap; and hackathon upgrade plan. Consequently, bibliography, prior-art comparison, verified citations, critical review and novelty ranking could not be checked. No novelty claim is made. M11C.3's implementation exists and local checks pass, but UI-07 browser acceptance is not complete. V4-M0 is read-only and made no production source, API, protocol, dependency or UI changes.

## Protected baseline and evidence

- Bounded pre-M0 snapshot: `.local/snapshots/YatraSeal-V4M0-before-20261219.tar.gz`, 704 KiB, 158 archive entries; SHA-256 `108ab3fc34e5f3d182c219412dd79c1119f104fde63440247bb401657a066eb0`.
- M11C.3 source manifest: all 22 listed files verify. Manifest SHA-256: `661ce5e1e660134706800a1890babc05e2c7994c274272b1a7f69c05f05a2f52` as inspected before V4 outputs.
- M11C.1 retained browser acceptance JSON is intact; SHA-256 `c485e90634210ab7aea8edceda95207ae58a34b072b65900e14b88f2ac3e0edf`.
- Latest M11C.3 recovery browser artifact reports PASS for authorization/issuance/handoff, two-page same-origin activation contention, 10 shared-IndexedDB scans (one accepted, nine rejected), reload duplicate rejection, signed reconciliation and assurance. All 8 source hashes in that record were recomputed and match. This runner constructs the authorization/handoff through repository/API setup and validates the gate browser workflow; it does not interact with the new operational workbench login and controls. It is not UI-07 browser acceptance.
- Existing final release-readiness manifest verifies its historical browser artifact, lockfile, and unchanged protocol sources. It reports the expected three post-manifest mismatches (`web/app.js`, `test/browser-recovery-handoff.mjs`, `README.md`) caused by M11C.3. The original manifest was not rewritten.
- `package-lock.json` matches the protected snapshot hash.

## M11C.3 status

Secure operator access and UI-07 operational recovery code are implemented. Local reported checks: 28/28 test files; syntax/check, resilience, static build, operator-access, authorization and handoff suites passed. Operator and gate credentials are distinct, server-configured bearer values, held in page memory and sent as separate headers; missing credentials fail closed. Local mode does not bypass roles. Public advisory planning remains public. AWS recovery authorization, issuance, handoff and reconciliation remain disabled. The actual UI-07 login-to-assurance browser workflow remains **NOT RUN** after a restricted child-server bind failure (`listen EPERM`).

## Mathematical corrections and assumptions

The critical correction is to avoid treating uncertain ownership as an additive capacity bucket. It is a set-valued uncertainty over mutually exclusive owner states. In each consistent world, seat ownership categories partition total physical capacity exactly once. Physical admissions are a consumption view of those same units. Evidence refinement at fixed operational state narrows a nonempty consistent-world set and therefore cannot lower the minimum admission bound or raise the maximum. It does not establish monotonicity across operational state changes, and safe action generation explicitly rejects an empty consistent-world set.

A valid checkpoint is not closure; closure is not surrender; empty-looking seats are not central recovery pool. The M0 specification requires the robust action to be valid in every consistent world and to preserve exact ownership/entitlement invariants. Probabilities rank evidence work only; they cannot override safety constraints. VoI may be complementary/non-submodular, so no greedy approximation guarantee is claimed.

## Reused capabilities and proposed additions

Reuse V3 `capacityUncertainty`, `recoveryPoolAvailability`, `resolveEntitlement`, signed history/checkpoint/closure validators, transfer and replacement ownership validators, `verifyRecoveryPlan`, existing optimizer, `LocalRepository` read projection, and the existing authorization transaction as final commit boundary. Proposed additions are read-only evidence dependency/world model, robust EMCA projection, PCPR feasibility witness and independent verifier, VoI evidence action ranking, and adversarial comparison harness. No proposed module has been implemented.

## Open research questions

1. Obtain the referenced V4 proposal, bibliography and review package; then assess prior art and refine terminology/novelty claims.
2. Specify precisely which evidence source/revision guarantees are coherent in the local adapter; AWS remains unsupported for authorization-grade snapshots until all writers share a safe fence.
3. Validate the worlds abstraction for correlated and partially trusted evidence, including compromised devices and signed-but-semantically-invalid records.
4. Establish loss calibration and evidence acquisition outcome distributions; current V3 data is synthetic and not calibrated to transport operations.
5. Determine whether a useful formal certificate can stay compact while binding enough evidence for independent verification; hash references are not proof of authenticity.
6. Study group identity, consent, accessibility and privacy requirements before handling anything but synthetic passenger IDs.

## Feasibility and M1 admission

V4-M1 is **ready to begin as an isolated, read-only engineering prototype** using deterministic fixtures and existing V3 validators. It is not ready for production integration or publication-grade novelty claims. M1 must start with partition/bounds fixtures, property tests, a no-mutation test, and an explicit `UNSUPPORTED` adapter result where coherent evidence cannot be obtained. Do not start M1 automatically; this report is the stopping point for M0.

## Deliverables

The ten M0 artifacts are in this directory. `07-worked-regression-fixtures.json` is a specified fixture set and has not been executed. The implementation roadmap is proposed only. No research experiment has been run and no numerical performance/utility result is claimed.
