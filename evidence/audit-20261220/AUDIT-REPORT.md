> Historical report: detailed logs are preserved privately; see the [reviewed public evidence summary](../PUBLIC-EVIDENCE-SUMMARY.md). Statements about the then-current license and runtime lockfile describe that historical audit, not the current candidate.

# Submission audit — 20 December 2026

**Repository preparation note:** At audit time the isolated candidate had no license file. The existing public repository has an MIT LICENSE, which is preserved unchanged in this prepared checkout. Historical audit observations below remain as recorded. A later review pinned the local SAM runtime dependencies; the historical audit statements below describe the earlier test source.

## FIXED

- **Second-departure online gate readiness:** before the fix, the actual browser displayed `ONLINE-ONLY RECOVERY GATE` and simultaneously `Initialize this gate before scanning.` while the Initialize button was hidden. It also described the operation as a local admission. [Before-fix log (reviewed summary)](../PUBLIC-EVIDENCE-SUMMARY.md) records that state. The configured online gate now says a server decision is required, reports unavailable while offline, and describes central admission. Existing V1/default gate labels remain in their original path. The [final production browser log (reviewed summary)](../PUBLIC-EVIDENCE-SUMMARY.md) covers initialization, reload, offline warning, mobile gate controls, operator actions, admission, duplicate rejection and assurance. This is a presentation correction; it does not change the admission or capacity algorithm.
- **Browser setup documentation:** the README now names the Playwright client location/version used by the browser scripts and the Chrome executable override. Installation into the specified home prefix is a user action.
- **Browser diagnostics:** the production journey now records page errors, console errors, filtered unexpected network failures and intentional workbench abort count instead of silently omitting the second-journey network count.

## Final clean-copy checks

A separate temporary copy was installed with `npm ci --no-audit --no-fund` (PASS, 38 packages). The initial sandboxed npm attempt failed; the separately authorized registry retry passed. `npm run build:aws` passed locally; this is packaging, not a cloud deployment. `bash sam-local/run-workstation.sh` passed the real local SAM build/invocation and independent assertions: one claim, two events, one conflict and exact retry. [SAM response](sam-response.json), [assertions (reviewed summary)](../PUBLIC-EVIDENCE-SUMMARY.md), [runtime log (reviewed summary)](../PUBLIC-EVIDENCE-SUMMARY.md), and [source hashes](sam-source-sha256.txt) are retained. Focused application/SAM/sync regression: **13/13 tests**, zero skipped.

`bash test/v5e2-workstation-acceptance.sh` exited **0**, with **16 named PASS checks** in [consolidated.log (reviewed summary)](../PUBLIC-EVIDENCE-SUMMARY.md). Individual logs report SQLite **31/31 tests**, npm **362/362 tests**, recovery **96/96 tests**, Evidence Center focused **19/19 tests**, trusted-time simulator **2/2 tests**, each zero skipped; resilience reports **83 passing scenario lines**. Counts overlap. Syntax, static build and local AWS package verification passed. All work used isolated synthetic stores; the original gate passes and original signed closure/checkpoint in the V3 fixture were generated as test setup.

[Chrome V3 log (reviewed summary)](../PUBLIC-EVIDENCE-SUMMARY.md): first and second pools each **1 committed / 2 available**; **2 central admissions**, **2 receipts**, **1 second-departure admission**, **0 pending events**, **0 pending online**. The consumed-original branch passed without an extra authorization. The browser log reports **0 page errors** and **0 filtered unexpected network failures**; it also observed **6 console `net::ERR_FAILED` messages** while the fixture exercised simulated offline/unreachable and deliberately aborted requests. Four workbench aborts are explicitly counted; the generic console messages do not independently attribute each failure. Both workbench and second gate were checked at 390px for document width and visible primary controls. Desktop flow also passed; this is not a comprehensive accessibility audit. The [V1 browser summary](v1-summary.json) is a redacted derivation of the separate original log: PASS, one local and one centrally reconciled recovery admission, zero page/console/network errors.

The [Evidence Center browser summary](evidence-center-summary.json) is `PASS_WITH_NOT_RUN_CASES`: stale-checkpoint and accepted-contradictory-history browser fixtures did not run. The stale-recommendation and independent-recheck assertions in the V3 browser fixture passed; these do not replace those two fixtures.

The clean-copy [tested-source manifest](tested-source-sha256.txt) was captured before post-test documentation and evidence updates. Final changed code hashes:

- `web/app.js`: `89cab1cec7b1732c9666c76d468d17b2a8232ff45e3388d7438010fb9c0ec909`
- `web/index.html`: `50126016d77519c698b29c05fd2eb7d76ae5fb6288d030da2f5ebc68bada70cb`
- `test/v5e3-online-http.mjs`: `28f2ac4367acb194d5ca23233d8fe7c0d1304febce072165a00995f9f9400e0b`
- `sam-local/adapter.mjs`: `13acb0450c8364749f054ef9639a1730a8d7cf01454f82b4a21beffb4c90a32c`

## STILL OPEN

- The project owner must choose a top-level license and confirm authorship and redistribution rights. The replacement SVG was programmatically drawn for this candidate; the original image with unverified rights is absent. Npm lockfile metadata shows 34 Apache-2.0, 3 MIT and 1 0BSD package entries; this is not a legal dependency or notice review. `web/vendor/jsqr-LICENSE` and qrcode-generator's MIT notice exist. The separately downloaded `aws-lambda-ric@4.0.2` runtime's transitive dependencies are not lockfile-pinned or fully notice-reviewed.
- A prior V1 browser run timed out; [its retained account](../fresh-sam-candidate/previous-v1-failure.md) records that its cause was not established. Later V1 browser runs passed; they do not establish the cause.
- A limited text scan for private-key blocks, AWS access-key-shaped strings, email addresses and local account paths is not a complete privacy or secrets audit. Synthetic identifiers and `/tmp` paths remain in logs. Review before public sharing.
- SAM uses an empty temporary HOME, synthetic AWS credential placeholders and a temporary Node socket guard. Docker bridge networking remains available to the runtime; the guard is not an OS-level sandbox or defense against malicious native code. The fixture uses local JSON and calls no production AWS initializer.

## NOT TESTED / disabled

V2 offline recovery and synchronization with trusted offline time; quarantine release; AWS recovery; live AWS/DynamoDB behavior; independent disconnected-device duplicate prevention; production readiness; comprehensive keyboard/screen-reader accessibility. The 390px tests cover selected primary controls and horizontal document overflow, not all devices or content states. The two Evidence Center browser fixtures listed above remain NOT RUN.

## Public repository and video checklist

1. Owner selects a license and confirms image, source and dependency redistribution rights and AI disclosure.
2. Review synthetic identifiers and retained logs, and verify `sha256sum -c SHA256SUMS` after final packaging. Do not publish unreviewed credentials.
3. Confirm event start-time eligibility, student verification and deadline with organizers.
4. Rehearse the [under-three-minute script](../../docs/WRITEUP-AND-VIDEO.md) with synthetic setup clearly disclosed. Distinguish local SAM ordinary conflict from local SQLite V3 online-only recovery; never claim a live AWS/DynamoDB test.
5. Publishing, video upload, deployment and submission require separate authorization and have not been performed.

The tested-source manifest has 231 entries. After post-test updates, 228 still match; the three differences are documentation only: `README.md`, `SUBMISSION-HANDOFF.md`, and `docs/AI-AND-RIGHTS.md`. The audit report and evidence were added after testing. A relative Markdown link check covered 32 links with zero missing file targets; external URLs and anchors were not checked. The limited pattern scan found zero files matching private-key blocks, AWS access-key-shaped strings, email addresses or local account paths, and zero `.db`, `.sqlite*`, `.pem` or `.key` files. It is not an exhaustive scan. The prior candidate manifest was preserved as `SHA256SUMS.pre-audit` before regenerating the final manifest.
