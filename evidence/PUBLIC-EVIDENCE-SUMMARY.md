# Public evidence summary

These are reviewed summaries of prior isolated local runs, not new test executions. The detailed historical logs were removed from the public candidate and preserved privately. Historical reports and source-hash lists remain dated records; prior manifests are not manifests of the reduced public candidate. The current repository manifest is `SHA256SUMS`.

## Fresh consolidated audit

The audit reported 16 named checks passing. Individual logs recorded 31 SQLite tests, 362 npm tests, 96 recovery tests, 19 Evidence Center tests, two trusted-time simulator tests and 83 resilience scenario lines; these counts overlap. The test setup used synthetic original-gate evidence and isolated stores. Packaging passed locally; this was not a live AWS test. See [the audit report](audit-20261220/AUDIT-REPORT.md) for scope and qualifications.

## Final local public review

The separately recorded clean run passed 37 npm test files and 46 focused tests. Real local SAM with a synthetic local JSON repository asserted one claim, two gate events, one conflict and a successful exact retry. SAM is not a DynamoDB or live AWS test.

The V3 browser record reports one committed and two available in each recovery pool, two central admissions, two receipts, one second-departure admission, and zero pending events and pending online operations. The consumed-original branch deferred recovery in both pools. The record reports zero page errors and zero filtered unexpected network errors, alongside six `net::ERR_FAILED` console messages during simulated failures; their individual causes were not established. Test fixture original-gate records were synthetic. See [the publication review](final-public-review-20261220/PUBLICATION-REVIEW.md) and [tested source hashes](final-public-review-20261220/tested-source-sha256.txt).

V3 recovery is online-only. V2 offline recovery, automatic quarantine release and AWS recovery remain disabled. Live AWS, independently disconnected-device behavior and production readiness were not established.

Fixture hash records use repository-relative paths in place of temporary checkout paths; the recorded hash values are unchanged. The SAM command record replaces its temporary build path with a placeholder. Original records are preserved privately.
