# YatraSeal

A local prototype for investigating disrupted shuttle departures and managing recovery seats when gate evidence is incomplete.

## The problem

A winter shuttle is cancelled after passengers may already have boarded. One gate has synchronized its records; another may still be offline. An operator needs to arrange a replacement departure, but a missing record does not prove that a passenger stayed behind—or that a seat can safely be reused.

YatraSeal brings that evidence together for review and keeps a recovery proposal separate from an actual capacity commitment.

**Demo video:** [YouTube link to be added]

## What people can do

Operators can inspect a departure in the Evidence Center, review uncertainty, and explicitly authorize, issue and hand off a recovery right. Gate staff can record ordinary boarding under the existing offline workflow or request an online V3 recovery admission. Assurance distinguishes committed capacity from centrally recorded admissions and unresolved evidence.

## Two demonstrated paths

- **Local SQLite V3 recovery:** the production workbench, API and gate use synthetic original-gate setup to exercise authorization through online admission and assurance. In the recorded two-departure browser journey, each pool ended at **1 committed / 2 available**, with **2 central admissions**, **2 receipts**, and **0 pending events**. A consumed-original case was deferred. V3 boarding requires the server and assumes its clock. [Evidence](evidence/PUBLIC-EVIDENCE-SUMMARY.md).
- **Local AWS SAM conflict fixture:** SAM invokes the real YatraSeal application logic through its Lambda request adapter using a temporary, synthetic **local JSON** repository. Two ordinary gate events yield **1 claim, 1 conflict and an exact retry**. This is not the V3 recovery flow, DynamoDB, or a live AWS deployment. [SAM guide](sam-local/README.md).

### Recovery: evidence to admission

```mermaid
flowchart LR
  G[Gate-local evidence] -->|later sync and reconciliation| E[Evidence Center]
  F[Synthetic original-gate fixture] -->|test setup| E
  E -->|review and explicit action| O[Operator authorization]
  O -->|eligibility and pool checks| C[Local SQLite commitment]
  C -->|issue and hand off V3 right| V[Enrolled recovery gate]
  V -->|online V3 admission request| T[Local service and SQLite admission transaction]
  T -->|central admission records| A[Central assurance]
```

### SAM: ordinary-boarding conflict fixture

```mermaid
flowchart LR
  F[Synthetic ordinary gate events] --> S[Local SAM CLI]
  S --> L[Lambda request adapter and application]
  L --> J[Temporary local JSON repository]
  J --> R[Claim and conflict]
  L -->|exact retry| R
```

Each supported recovery departure has its own configured recovery pool; a recommendation does not commit a seat. Gate evidence may remain on an offline device until synchronization, so missing evidence never releases capacity. V3 admission requires the online service and an enrolled device; the browser fixture supplies synthetic original-gate evidence. The SAM fixture is separate and calls no live AWS service or DynamoDB. See the [architecture guide](docs/ARCHITECTURE.md) for the trust and transaction boundaries.

## Quick start

### Run the app

Use Node.js 22 and npm. From the repository root:

```bash
npm ci --no-audit --no-fund
export YATRASEAL_OPERATOR_TOKEN='local-demo-operator-token-0123456789'
export YATRASEAL_GATE_TOKEN='local-demo-gate-token-01234567890123'
npm start
```

Open `http://127.0.0.1:3000/issuer`, `/gate/A`, `/gate/B`, `/dashboard`, or `/passenger-recovery`. These example credentials are synthetic and for an isolated local demo only; enter the appropriate operator or gate token when prompted. The default **JSON-mode** server stores local state and a generated issuer key under `.local/`. Stop it with Ctrl+C. It is not the SQLite V3 fixture.

### Run the recovery browser fixture

Install Chrome and the pinned Playwright client; local loopback must be available:

```bash
npm install --prefix "$HOME/.local/yatraseal-browser-tools" --no-save playwright@1.57.0
YATRASEAL_CHROME_CONTEXT=1 node test/v5e3-online-http.mjs
```

The fixture creates an isolated SQLite store plus synthetic original passes and signed gate closure/checkpoint evidence. It defaults to `/usr/bin/google-chrome`; set `CHROME_BIN` if needed. See [SQLite setup](docs/ARCHITECTURE.md) and the [demo script](DEMO.md).

### Run the SAM demo

Install SAM CLI and Docker and ensure `node:22-trixie-slim` is **already cached locally**. The runtime build downloads lockfile-pinned npm dependencies; its Docker build does not pull the base image.

```bash
bash sam-local/build-runtime.sh
bash sam-local/run-workstation.sh
```

See [SAM prerequisites and isolation limits](sam-local/README.md). Docker bridge networking remains available; the application-level socket guard is not an OS network sandbox.

## Recorded local evidence

| Check | Recorded result | Scope |
| --- | --- | --- |
| Final V3 Chrome journey | 2 pools, 2 central admissions, 2 receipts; 0 pending events | Synthetic original-gate setup; [publication review](evidence/final-public-review-20261220/PUBLICATION-REVIEW.md) |
| Final focused regression | 46/46 tests; no skips | [Publication review](evidence/final-public-review-20261220/PUBLICATION-REVIEW.md) |
| Final `npm test` | 37/37 test files | [Publication review](evidence/final-public-review-20261220/PUBLICATION-REVIEW.md) |
| Local SAM | 1 claim, 2 gate events, 1 conflict, exact retry | Synthetic local JSON; [evidence summary](evidence/PUBLIC-EVIDENCE-SUMMARY.md) |
| Earlier consolidated audit | 16 named checks passed | Counts overlap; two browser fixtures did not run. [Historical audit](evidence/audit-20261220/AUDIT-REPORT.md) |

The final browser record included six unattributed console request-failure messages during failure scenarios; see the [evidence summary](evidence/PUBLIC-EVIDENCE-SUMMARY.md). The Evidence Center stale-checkpoint and accepted-contradictory-history browser fixtures remain **NOT RUN**. The full consolidated suite was not rerun during the final publication review.

## Limits and further reading

V2 offline recovery boarding is disabled because trusted offline time has not been established. Restored SQLite stores remain quarantined; inspection does not authorize release. AWS recovery is disabled. Live AWS/DynamoDB, independently disconnected-device behavior and production readiness are unverified.

- [Demo and video script](DEMO.md) · [Submission handoff](SUBMISSION-HANDOFF.md) · [Write-up](docs/WRITEUP-AND-VIDEO.md)
- [Architecture and trust boundaries](docs/ARCHITECTURE.md) · [AI and rights disclosure](docs/AI-AND-RIGHTS.md)
- [Third-party notices](THIRD-PARTY-NOTICES.md) · [MIT license](LICENSE)
