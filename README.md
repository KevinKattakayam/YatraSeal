# YatraSeal

When winter weather interrupts a shuttle, an operator needs to move passengers without assuming that missing gate records mean empty seats. YatraSeal is a local prototype for investigating that uncertainty, recording gate activity and explicitly committing recovery capacity. Operators use the Evidence Center and recovery workbench; gate staff use the gate interface; assurance shows what the central service can and cannot establish.

## What the demo shows

- **SQLite V3 recovery:** an operator reviews synthetic original-gate evidence, authorizes a recovery seat, issues and hands off a right, and an enrolled gate requests an **online** admission. In the recorded two-departure browser run, each pool ended at **1 committed / 2 available**, with **2 central admissions**, **2 receipts** and **0 pending events**. A consumed-original case was deferred. [Evidence and qualifications](evidence/PUBLIC-EVIDENCE-SUMMARY.md).
- **Local SAM ordinary-boarding conflict:** AWS SAM CLI runs the real application logic and Lambda request adapter against a temporary synthetic **local JSON** repository. Two gate events produce one claim and one conflict; an exact retry is checked. This is not the SQLite V3 flow, DynamoDB, or a live AWS deployment. [SAM guide](sam-local/README.md).

```mermaid
flowchart LR
  O[Operator workbench] -->|explicit recovery actions| S[Local service and SQLite]
  S -->|V3 right| G[Enrolled recovery gate]
  G -->|online admission| S
  S --> A[Central assurance]
  B[Ordinary / V1 gate] -->|offline events; later sync| H[Local history and reconciliation]
  M[Local SAM fixture] --> J[Synthetic local JSON]
```

Ordinary and V1 boarding retain their existing offline assumptions: device-local events are not automatically known centrally. V3 recovery admission requires the server and assumes its clock; it is unavailable offline. The SAM fixture is a separate local ordinary-conflict demonstration.

## Quick start

Use Node.js 22 and npm. For a local JSON-mode exploration, from the repository root:

```bash
npm ci --no-audit --no-fund
export YATRASEAL_OPERATOR_TOKEN='local-demo-operator-token-0123456789'
export YATRASEAL_GATE_TOKEN='local-demo-gate-token-01234567890123'
npm start
```

Open `http://127.0.0.1:3000/issuer`, `/gate/A`, `/gate/B`, `/dashboard`, or `/passenger-recovery`. The example credentials are synthetic, distinct and for an isolated local demo only; enter the appropriate operator or gate token when prompted and never use them for real operations. The default JSON state and generated issuer key are under `.local/`. Stop the server with Ctrl+C.

This default server is **not** the SQLite V3 recovery fixture. For that journey, the browser test creates an isolated SQLite store and synthetic original passes and signed gate closure/checkpoint evidence. It requires Chrome, local loopback and the pinned Playwright client:

```bash
npm install --prefix "$HOME/.local/yatraseal-browser-tools" --no-save playwright@1.57.0
YATRASEAL_CHROME_CONTEXT=1 node test/v5e3-online-http.mjs
```

The fixture defaults to `/usr/bin/google-chrome`; set `CHROME_BIN` if needed. It uses temporary data. See [architecture and SQLite setup](docs/ARCHITECTURE.md) and the [demo script](DEMO.md) for the distinction between fixture setup and operator actions.

For local SAM, install SAM CLI and Docker and make sure `node:22-trixie-slim` is **already cached locally**. The runtime build downloads lockfile-pinned npm dependencies, but its Docker build does not pull the base image:

```bash
bash sam-local/build-runtime.sh
bash sam-local/run-workstation.sh
```

See [SAM prerequisites and isolation limits](sam-local/README.md). Docker bridge networking remains available; the fixture's application-level socket guard is not an OS network sandbox.

## Recorded local evidence

| Check | Recorded result | Scope |
| --- | --- | --- |
| Final V3 Chrome journey | 2 pools, 2 central admissions, 2 receipts; 0 pending events | Synthetic original-gate setup; [publication review](evidence/final-public-review-20261220/PUBLICATION-REVIEW.md) |
| Final focused regression | 46/46 tests; no skips | [Publication review](evidence/final-public-review-20261220/PUBLICATION-REVIEW.md) |
| Final `npm test` | 37/37 test files | [Publication review](evidence/final-public-review-20261220/PUBLICATION-REVIEW.md) |
| Local SAM | 1 claim, 2 gate events, 1 conflict, exact retry | Local synthetic JSON; [public evidence summary](evidence/PUBLIC-EVIDENCE-SUMMARY.md) |
| Earlier consolidated audit | 16 named checks passed | Counts overlap; two Evidence Center browser fixtures did not run. [Historical audit](evidence/audit-20261220/AUDIT-REPORT.md) |

The final V3 record reported zero page errors and zero filtered unexpected network errors. Six generic `net::ERR_FAILED` console messages occurred during failure scenarios; their individual causes were not established. The Evidence Center stale-checkpoint and accepted-contradictory-history browser fixtures remain **NOT RUN**. The full consolidated suite was not rerun during the final publication review.

## Limits and documentation

V2 offline recovery boarding is disabled because trusted offline time has not been established. Restored SQLite stores remain quarantined; inspection does not authorize release. AWS recovery is disabled. Live AWS/DynamoDB, independently disconnected-device behavior and production readiness are unverified.

- [Demo and video sequence](DEMO.md) · **YouTube demo: link to be added**
- [Submission handoff](SUBMISSION-HANDOFF.md) · [Write-up](docs/WRITEUP-AND-VIDEO.md) · [AI and rights disclosure](docs/AI-AND-RIGHTS.md)
- [Third-party notices](THIRD-PARTY-NOTICES.md) · [MIT license](LICENSE)
