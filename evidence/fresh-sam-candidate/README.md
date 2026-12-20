# Clean-copy submission checks

A fresh isolated copy of this submission source was tested locally on 2026-12-20 with Node v22.23.2 and SAM CLI 1.175.0. These results are separate from `../accepted-run/` and `../sam-local-7ZJs7RtH/`. The code and fixture were unchanged after testing; review documents were updated afterward. `tested-source-sha256.txt` records the copied files before those documentation changes. `source-sha256.txt` is the SAM runner's source manifest; `fixture-sha256.txt` contains temporary-copy paths from the run.

| Command | Actual result |
| --- | --- |
| `npm ci --no-audit --no-fund` | PASS, 38 packages installed in isolated copy. The initial sandboxed attempt failed due to registry access; the separately authorized registry attempt passed. |
| `bash sam-local/run-workstation.sh` | PASS: real SAM build and local Docker invocation, then independent assertion; see `response.json`, the private detailed log, the private detailed log, the private detailed log, and `image-id.txt`. Input: `{"scenario":"ordinary-conflict"}`. |
| `node --experimental-test-isolation=none --test sam-local/adapter.test.mjs test/application.test.js test/sync.test.js` | PASS 13/13 tests, zero skipped; the private detailed log. |
| `npm test` | PASS 37/37 test files, zero failed/skipped; the private detailed log. This is a file-level count. |
| `npm run check`; `npm run build:static` | PASS; the private detailed log, the private detailed log. |
| `YATRASEAL_CHROME_CONTEXT=1 node test/v5e3-online-http.mjs` | PASS via separately authorized loopback: production workbench/API/gate, consumed-original branch and second departure; the private detailed log. Both pools: 1 committed/2 available. Central admissions 2, receipts 2, second-departure admissions 1, pending events/online 0, browser errors 0. The second result has no separate network-error count. |
| `node test/browser-recovery-handoff.mjs` | PASS via separately authorized loopback; the private detailed log: one locally recorded and centrally reconciled V1 admission, zero page/console/network errors. An earlier timeout and an intervening incorrect-output-path invocation are documented in `previous-v1-failure.md`. |

Original passenger passes and original-gate signed evidence were synthetic fixture setup. The SAM test used an ephemeral key and local JSON; no DynamoDB or AWS cloud call was made by the fixture. The SAM process used an empty HOME, dummy AWS credentials, disabled metadata and an application-level Node socket guard. Docker bridge networking remained available to the SAM runtime; this is not an OS network sandbox or a defense against malicious native code. The runtime image ID is recorded; its `aws-lambda-ric@4.0.2` npm transitive dependencies were not lockfile-pinned.

After the run, the SAM source manifest was compared against this candidate: 118 copied source files match, zero changed or missing. The one generated SAM fixture `package.json` is intentionally different from the repository's dependency manifest and was excluded from that comparison. The broader clean-copy tested-source manifest contained 230 entries: 226 still match and four review documents changed after testing (`README.md`, `docs/AI-AND-RIGHTS.md`, `docs/ARCHITECTURE.md`, and `docs/WRITEUP-AND-VIDEO.md`). No runtime or test file changed after the clean-copy run. `SUBMISSION-HANDOFF.md` and this evidence record were added later.

The earlier public candidate contained an unmanifested failed V1 run, excluded from this curated copy after the relevant failure was recorded in `previous-v1-failure.md`. The original candidate and full old log remain preserved. No personal-account path was retained in the selected new evidence; `/tmp` paths and synthetic identifiers remain.
