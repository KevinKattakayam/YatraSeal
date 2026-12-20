# Architecture and operation

YatraSeal has separate paths for gate-local boarding and local SQLite V3 recovery. Both help an operator reason about evidence; neither makes an offline device's unseen state centrally knowable.

## Gate-local activity and evidence

In the ordinary and V1 workflows, a gate can record activity locally under its existing offline assumptions. It later synchronizes signed history for central reconciliation. Until that evidence is accepted centrally, assurance must distinguish a device's local state from what the service knows. Two independently disconnected devices are not made mutually aware by a local same-origin test.

This distinction matters after a disruption: a missing checkpoint or unsynchronized gate might hold an admission or an unused right. Missing evidence is uncertainty, not proof that a passenger did not board or that capacity can be reused. Previously delivered V2 rights of unknown use remain unresolved.

## From advice to a V3 admission

The operator workbench can examine evidence and suggest next steps without committing seats. An operator must explicitly authorize, issue and hand off. The SQLite authorization transaction rechecks eligibility and the selected departure's capacity; each configured departure has its own pool. The resulting commitment retains its historical configuration identity and durable operation receipts support exact retries. Planning alone does not consume a recovery seat.

A V3 right is online-only. The enrolled gate obtains a one-use server challenge and proves possession of its device key. In the SQLite write transaction, the server checks the right and its authorization, handoff, device and epoch, departure, ownership, retained configuration, evidence and capacity; it also checks server-side validity and prior consumption. On acceptance it records the admission and signed receipt together with the operation result and consumes the challenge. An exact retry returns its stored result; a conflict or duplicate cannot create another admission. Issuance and handoff are not boarding. Central assurance reports the committed and admitted state; it cannot assert knowledge of unseen offline events.

The server clock is a deployment assumption, not an attestation of a trustworthy offline device clock. V3 admission is unavailable when the server cannot be reached.

## Local setup and restore

For an isolated SQLite demo, follow `test/v5e3-online-http.mjs` and `test/v5-local-startup.mjs`: an empty store lacks original signed closure/checkpoint evidence. Use random, distinct operator and gate tokens of at least 24 characters, an issuer key outside the repository, an isolated database and synthetic data. The standard JSON mode is `npm start`; its default local state is `.local/sync.json`. SQLite mode requires `YATRASEAL_REPOSITORY=sqlite`, `YATRASEAL_SQLITE_FILE`, `YATRASEAL_PRIVATE_KEY_FILE`, `YATRASEAL_OPERATOR_TOKEN`, and `YATRASEAL_GATE_TOKEN`. Never expose real credentials in a recording or repository.

A restored SQLite backup remains quarantined. Inspection cannot fence earlier writers or prove the absence of later offline evidence, and does not authorize release or recovery of its capacity. See the [submission handoff](../SUBMISSION-HANDOFF.md) and the snapshot tool's documented workflow.

## Local SAM fixture

`sam-local/adapter.mjs` generates a synthetic issuer key and a fresh temporary local JSON repository, calls the real `createApplication` and `adaptLambda`, and submits a signed ordinary pass and two competing gate events. `sam-local/assert-result.mjs` independently checks the returned counts and retry. This wrapper is not the production AWS handler: it never initializes AWS clients or Secrets Manager, and uses no DynamoDB. It is separate from SQLite V3 recovery.

The SAM runtime uses a Docker bridge; the fixture's Node socket guard is not an OS-level network sandbox. See [SAM setup](../sam-local/README.md) and the [recorded evidence](../evidence/PUBLIC-EVIDENCE-SUMMARY.md).

## Trust boundaries

V2 offline recovery boarding remains disabled because no supported trusted offline time has been established. V3 relies on server authentication, enrolled-device proof, SQLite transaction boundaries and the server clock. Quarantine release and AWS recovery remain disabled. Local browser and SAM tests do not establish live AWS/DynamoDB behavior, safety across independently disconnected physical devices, or production readiness.
