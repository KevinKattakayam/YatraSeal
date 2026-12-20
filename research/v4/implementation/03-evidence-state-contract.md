# V4-M0 — Evidence state contract (proposal)

This is a proposed read-only V4 input/output contract; it is not implemented production schema.

## Input envelope

```json
{
  "schemaVersion": 1,
  "departureId": "DEMO-RECOVERY-001",
  "observedAt": "RFC3339",
  "scope": {"gateId": "A", "deviceId": "uuid-or-null", "epoch": 1, "ownershipId": "uuid-or-null"},
  "evidence": {
    "events": [], "signedHistoryHeads": [], "checkpoints": [],
    "closures": [], "transfers": [], "recoveryAuthorizations": [],
    "recoveryHandoffs": [], "admissions": [], "deviceRegistry": [],
    "issuerKeyIds": [], "evidenceRevision": "opaque authoritative revision"
  },
  "sourceCapability": "LOCAL_READ_ONLY | AWS_READ_ONLY | UNSUPPORTED"
}
```

All records retain native V3 schema and signature bytes. V4 wraps by reference; it must not rewrite existing signed event payloads or interpret missing optional records as verified absence. Include a canonical SHA-256 digest over normalized read-only evidence references, but do not treat that digest as signer authentication.

## Output

```json
{
  "schemaVersion": 1,
  "departureId": "...",
  "status": "CONSISTENT | INCONSISTENT | INCOMPLETE | UNSUPPORTED",
  "worldModel": {"worldCount": 0, "representation": "bounded symbolic constraints"},
  "ownership": {"configuredTotal": 20, "partition": [], "conserved": null},
  "admissions": {"confirmedLower": 0, "possibleUpper": 0, "uncertainByScope": []},
  "safeActions": [],
  "unresolvedDependencies": [],
  "evidenceRevision": "...",
  "evidenceDigest": "sha256 hex",
  "reasonCodes": []
}
```

`null` means unavailable/unknown, never zero. `INCOMPLETE` can report known lower/upper bounds but returns no action whose preconditions depend on unresolved facts. `INCONSISTENT` has empty world set, no safe actions, and requires evidence review. `UNSUPPORTED` means the configured backend cannot provide the needed authoritative read set; no local fallback.

## Evidence dependency graph

Proposed node types: departure config/revision; signed passenger entitlement and issuer key; gate/device/epoch/ownership; ordered signed events and history head; admission/claim; signed closure; final checkpoint; transfer request/surrender/grant/activation; replacement grant and activation; recovery authorization/commitment; recovery pass issuance; recovery handoff; local admission/pending sync; central reconciliation.

Edges encode `signed-by`, `sequence-after`, `same-departure`, `same-device-epoch`, `same-ownership`, `consumes`, `surrenders`, `commits`, `hands-off-to`, `checkpoint-covers`, and `reconciles`. Each edge has source revision and verification status. A missing node is `UNKNOWN`; a contradictory edge is `CONFLICT`; it is never silently dropped.

## Revision and snapshot contract

The input adapter must return a consistency token/revision with every authoritative collection. The V3 local repository can form a serialized snapshot inside its process mutation/read queue. For AWS, collection reads are not one atomic snapshot merely because each read is strongly consistent. Until a backend provides coherent revision fencing for every writer and negative-evidence dependency, V4 output is `UNSUPPORTED` for authorization-grade use. V4 remains advisory and cannot call a mutating endpoint.

## Limits and errors

Initial proposed bounds: one departure per evaluation; at most 16 gate/device scopes; 2,000 event references; 128 evidence objects per scope; 64 unresolved obligations; 4,096 dependency edges; 1 MiB normalized evidence payload; 10,000 symbolic-state nodes; 100 ms synchronous evaluation budget. Any bound exhaustion returns `INCOMPLETE/BUDGET_EXCEEDED` with no optimistic action. Detect duplicate IDs, invalid shapes, bad signatures, unknown key, stale revisions, contradictory chain, unmatched checkpoint, negative ownership, double ownership, and missing source capability with structured reason codes.
