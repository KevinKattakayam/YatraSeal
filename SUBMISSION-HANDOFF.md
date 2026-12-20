# Submission handoff — local prototype

**Final notice and package review:** See [publication review](evidence/final-public-review-20261220/PUBLICATION-REVIEW.md). The corrected AWS template is a structurally validated review copy, not an approved deployment. The SAM runtime now has its own lockfile.

**Earlier audit:** A gate-label correction and browser regression were added after the earlier results below. A fresh-copy full consolidated acceptance and SAM run passed; see [audit report and final evidence](evidence/audit-20261220/AUDIT-REPORT.md). The earlier paragraphs are retained as historical provenance.

This directory is a separate submission candidate. It contains the latest multi-departure runtime, lockfile, original replacement SVG, SAM fixture and selected evidence. The earlier accepted bundle and its manifest remain preserved; `SHA256SUMS.pre-sam-candidate` is the prior public candidate's original manifest, and the new `SHA256SUMS` covers this later candidate. Relative to the earlier accepted runtime/test manifest, 209 files match, four changed (`.gitignore`, `server.js`, `web/index.html`, `web/sw.js`) for public-candidate hygiene and the replacement image, and the earlier rights-unknown `web/winter-shuttle.webp` was omitted. `web/winter-shuttle.svg` is an original programmatic illustration. The SAM files are additions.

The later [clean-copy evidence](evidence/fresh-sam-candidate/README.md) reports `npm ci` PASS, real local SAM PASS, focused regressions 13/13 tests, npm 37/37 test files, syntax and static build PASS, production V3 Chrome PASS and a V1 browser rerun PASS. The [earlier acceptance](evidence/accepted-run/summary.txt) and [initial SAM run](evidence/sam-local-7ZJs7RtH/README.md) are distinct historical records. A previous unmanifested V1 run timed out; [the failure and subsequent rerun](evidence/fresh-sam-candidate/previous-v1-failure.md) are recorded without asserting a cause. The full consolidated suite was not rerun for this candidate.

## Reproduce

1. Node 22 and npm: `npm ci --no-audit --no-fund`.
2. For SAM, obtain SAM CLI, Docker and an already cached `node:22-trixie-slim` image. `bash sam-local/build-runtime.sh` installs `aws-lambda-ric@4.0.2` and its lockfile-pinned runtime dependencies from npm and creates a local image; `bash sam-local/run-workstation.sh` builds and invokes the fixture and asserts the output. Details and network isolation limits: [SAM guide](sam-local/README.md).
3. Run the synthetic V3 application browser fixture with `YATRASEAL_CHROME_CONTEXT=1 node test/v5e3-online-http.mjs`. It requires Chrome, Playwright and local loopback. Original passenger passes and original-gate closure/checkpoint are fixture setup; the recovery workflow uses the workbench/API/gate.
4. Follow [the short write-up and video script](docs/WRITEUP-AND-VIDEO.md), maintaining its distinction between local SAM ordinary-boarding conflict and local SQLite V3 online-only recovery. SAM local is not DynamoDB or live AWS. V2 offline recovery and AWS recovery remain disabled; restored SQLite stores remain quarantined.

The clean-copy V3 result recorded both pools at 1 committed/2 available, two central admissions, two receipts, one second-pool admission, zero pending events/online operations and zero browser errors. A separate second-journey network-error count was not printed. The SAM result was two gate events, one claim, one conflict and an exact retry. Browser same-origin results do not establish protection across independently disconnected physical devices.

## Remaining user actions

- The existing repository MIT LICENSE is preserved unchanged. Confirm authorship and redistribution rights for all contributions. Review transitive npm notices, vendored jsQR and qrcode-generator notices and the separately downloaded SAM runtime dependencies. The original programmatic SVG replaces an image of unknown rights; verify its rights with the owner.
- Review the limited secret/personal-data scan and all retained evidence before sharing. Synthetic identifiers and temporary paths remain; no operational database, private key or browser profile is included. Pattern scanning cannot prove absence of secrets. AWS live and DynamoDB behavior remain NOT VERIFIED.
- Confirm event start-time eligibility and student verification against the organizers' rules; the record does not establish project-start history.
- Review the under-three-minute script, record/upload the video, publish the repository and submit only after separate approval; none has occurred here. Do not present local SAM as a live AWS deployment or claim production readiness.
