# YatraSeal

A winter shuttle is cancelled after boarding has begun. One gate has synchronized its records, but another is offline. Before assigning a passenger a seat on a replacement shuttle, an operator needs to know whether that passenger has already boarded—and cannot assume a missing record means they have not.

YatraSeal helps the operator review what is known, identify missing evidence and make an explicit recovery decision. Gate staff request admission for an authorized recovery right, while assurance shows committed seats, recorded admissions and unresolved evidence.

**Demo video: YouTube link to be added**

## How it works

1. Gates record boarding activity; offline records can be synchronized later.
2. An operator reviews available and missing evidence in the Evidence Center.
3. If the evidence supports recovery, the operator explicitly commits capacity.
4. The recovery gate requests an online admission decision from the service.
5. Assurance shows central records alongside remaining uncertainty.

A recommendation is read-only; it does not reserve a seat. Authorization rechecks the evidence and commits capacity against the selected departure’s pool. A V3 gate admission requires the online service. Durable receipts let an exact retry return its original result without creating another right or admission.

## Two demonstrated paths

- **Local SQLite V3 recovery:** the production workbench, API and gate use synthetic original-gate setup to exercise authorization through online admission and assurance. In the recorded two-departure browser journey, each pool ended at **1 committed / 2 available**, with **2 central admissions**, **2 receipts**, and **0 pending events**. A consumed-original case was deferred. V3 boarding requires the server and assumes its clock. [Evidence](evidence/PUBLIC-EVIDENCE-SUMMARY.md).
- **Local AWS SAM conflict fixture:** SAM invokes the real YatraSeal application logic through its Lambda request adapter using a temporary, synthetic **local JSON** repository. Two ordinary gate events yield **1 claim, 1 conflict and an exact retry**. This is not the V3 recovery flow, DynamoDB, or a live AWS deployment. [SAM guide](sam-local/README.md).

## Architecture

```mermaid
flowchart TB
    subgraph V3["Local SQLite V3 recovery"]
        subgraph Browser["Browser"]
            Workbench["Operator workbench"]
            Gate["Enrolled recovery gate"]
        end
        API["Local application API<br/>Review · Authorization · Admission · Assurance"]
        DB[("SQLite<br/>Commitments · Admissions · Receipts")]
        Workbench -->|"Review and authorize"| API
        Gate -->|"Online V3 admission"| API
        API <-->|"Central records"| DB
        API -->|"Assurance projection"| Workbench
    end

    subgraph SAM["Separate AWS SAM local demonstration"]
        Events["Synthetic ordinary gate events"] --> Adapter["SAM CLI / Lambda adapter"]
        Adapter --> JSON[("Temporary local JSON")]
    end
```

The browser workbench and enrolled gate communicate with the local application API. SQLite holds the commitments, admissions and receipts that the API uses for central assurance. The recorded recovery fixture supplies synthetic original-gate evidence; unsynchronized device evidence remains uncertain.

[Architecture and trust boundaries](docs/ARCHITECTURE.md) · [Architecture graphic SVG](docs/assets/yatraseal-architecture.svg) · [PNG](docs/assets/yatraseal-architecture.png)

## Technology

The local application uses Node.js, a browser interface and either JSON storage or SQLite. The separate AWS SAM demonstration runs the application’s Lambda request adapter locally with synthetic ordinary-gate events and temporary JSON storage. It does not exercise DynamoDB or a live AWS deployment. See the [SAM guide](sam-local/README.md).

## Quick start

### Run the local app

**Prerequisites:** Node.js 22 and npm. From the repository root:

```bash
npm ci --no-audit --no-fund
export YATRASEAL_OPERATOR_TOKEN='local-demo-operator-token-0123456789'
export YATRASEAL_GATE_TOKEN='local-demo-gate-token-01234567890123'
npm start
```

Open `http://127.0.0.1:3000/issuer`, `/gate/A`, `/gate/B`, `/dashboard`, or `/passenger-recovery`. These example credentials are synthetic and for an isolated local demo only; enter the appropriate operator or gate token when prompted. The default **JSON-mode** server stores local state and a generated issuer key under `.local/`. Stop it with Ctrl+C. It is not the SQLite V3 fixture.

### Reproduce the SQLite recovery browser fixture

**Prerequisites:** Node.js 22, npm, Chrome and local loopback. Install the pinned Playwright client, then run the fixture:

```bash
npm install --prefix "$HOME/.local/yatraseal-browser-tools" --no-save playwright@1.57.0
YATRASEAL_CHROME_CONTEXT=1 node test/v5e3-online-http.mjs
```

The fixture creates an isolated SQLite store plus synthetic original passes and signed gate closure/checkpoint evidence. It defaults to `/usr/bin/google-chrome`; set `CHROME_BIN` if needed. See [SQLite setup](docs/ARCHITECTURE.md) and the [demo script](DEMO.md).

### Run the AWS SAM local demonstration

**Prerequisites:** Node.js 22, npm, SAM CLI and Docker. Ensure `node:22-trixie-slim` is **already cached locally**. The runtime build downloads lockfile-pinned npm dependencies; its Docker build does not pull the base image.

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
