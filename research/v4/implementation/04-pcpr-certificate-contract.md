# V4-M0 — Proof-Carrying Passenger Recovery contract (proposal)

## Meaning and non-meaning

A PCPR certificate is a portable, versioned **feasibility witness** for a proposed recovery assignment under a particular evidence snapshot. It is not evidence authenticity by itself, not an optimality proof, not a capacity reservation, not an authorization, and not a boarding credential. Existing operator authentication and transactional authorization remain mandatory.

## Schema sketch

```json
{
  "schemaVersion": 1,
  "certificateId": "uuid",
  "departureId": "DEMO-RECOVERY-001",
  "createdAt": "RFC3339",
  "validUntil": "RFC3339-or-null",
  "assignment": [{"passengerRef": "PAX-SYN-001", "originalEntitlementRef": "passId", "recoveryDepartureId": "...", "groupId": "..."}],
  "groups": [{"groupId": "...", "policy": "KEEP_TOGETHER|SPLIT_ALLOWED", "members": [], "constraintsDigest": "sha256"}],
  "eligibilityEvidenceRefs": [{"passengerRef": "...", "decision": "PROVABLY_INACTIVE", "evidenceRevision": "...", "recordDigest": "sha256"}],
  "capacityRefs": [{"departureId": "...", "poolRevision": "...", "owner": "CENTRAL_RECOVERY", "capacity": 3, "assigned": 1}],
  "deviceScope": {"gateId": null, "deviceId": null, "epoch": null, "ownershipId": null},
  "constraints": {"accessibility": [], "temporal": [], "groupIntegrity": []},
  "claim": {"feasible": true, "objective": null, "optimality": "NOT_CLAIMED"},
  "evidenceDigest": "sha256 of canonical referenced normalized evidence",
  "certificateDigest": "sha256 of canonical certificate excluding this field"
}
```

Passenger references must remain synthetic or pseudonymous. Do not duplicate full passenger PII or private keys. `objective` is an explanatory optimizer value only and is recomputed if displayed; it is not needed for feasibility. The verifier rejects unknown fields in security-critical signed references or certificate version it does not support.

## Independent verification algorithm

1. Validate size, canonical schema/version, identifiers, assignment uniqueness, and digest.
2. Load trusted evidence through an adapter pinned to the stated departure and revision. Verify issuer/device signatures and each referenced record against native V3 validators; never trust `decision`, `feasible`, pool totals, or signature-valid booleans supplied by the certificate.
3. Recompute entitlement status using the accepted entitlement resolver from authoritative evidence. Require the allowed state and scope-complete evidence.
4. Recompute current eligible central recovery capacity from the non-overlapping ownership ledger; compare its revision to certificate references and confirm `assigned ≤ available`.
5. Recompute every member's temporal, accessibility, group, departure, device-epoch, and assignment constraints. Check each passenger exactly once and each capacity unit at most once.
6. Require nonempty consistent-world set. Contradictions, unavailable authoritative source, or revision mismatch reject or return `STALE_CERTIFICATE`.
7. Return `FEASIBLE_AT_REVISION` plus recomputed witness and reason codes; pass that witness to existing commit-time revalidation. No state mutation occurs.

## Rejections

`CERTIFICATE_VERSION_UNSUPPORTED`, `CERTIFICATE_MALFORMED`, `CERTIFICATE_TAMPERED`, `WRONG_DEPARTURE`, `DUPLICATE_ENTITLEMENT`, `ENTITLEMENT_EVIDENCE_MISSING`, `ENTITLEMENT_SIGNATURE_INVALID`, `ENTITLEMENT_NOT_INACTIVE`, `STALE_EVIDENCE_REVISION`, `CAPACITY_OVERALLOCATED`, `OWNERSHIP_INCONSISTENT`, `GROUP_INTEGRITY_VIOLATION`, `ACCESSIBILITY_INFEASIBLE`, `TEMPORAL_INFEASIBLE`, `DEVICE_EPOCH_INVALID`, `CONTRADICTORY_EVIDENCE`, `AUTHORITATIVE_SOURCE_UNAVAILABLE`, `BUDGET_EXCEEDED`.

## TOCTOU and claims

A certificate can become stale immediately after verification. Authorization must revalidate its evidence and pool revisions inside its actual transactional boundary. Certificate expiration is an additional bound, not a substitute for revision checking. No optimality claim is made unless a separate trusted proof and proof checker are designed; a search status saying `OPTIMAL` from the existing optimizer remains only the optimizer's bounded search result, not proof that its operational inputs were authoritative.
