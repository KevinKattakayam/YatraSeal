#!/usr/bin/env bash
set -u
cd "$(dirname "$0")/.." || exit 1
log_dir=$(mktemp -d /tmp/yatraseal-v5e2-acceptance-XXXXXXXX)
failed=0
run_check() {
  local label=$1
  shift
  if "$@" >"$log_dir/$label.log" 2>&1; then
    printf 'PASS %s\n' "$label"
  else
    printf 'FAIL %s (see %s/%s.log)\n' "$label" "$log_dir" "$label"
    tail -20 "$log_dir/$label.log"
    failed=1
  fi
}
printf 'Source SHA-256\n'
sha256sum server.js application.js signed-reconciliation.js passenger-recovery/authorization.js v4/evidence-state.js web/index.html web/passenger-recovery.html web/sw.js gate-identity.js device-registry.js web/app.js web/backend.js web/workspace.js test/workspace-qr.test.js web/passenger-recovery-ops.js web/recovery-control.js web/disruption-journey.js v4/evidence-search.js v4/evidence-search-service.js v5/sqlite-repository.js v5/sqlite-snapshot.js v5/sqlite-snapshot.mjs v5/bound-recovery.js v5/online-admission.js v5/online-api.js v5/online-support.js v5/gate-provisioning.js v5/gate-delivery-api.js v5/v2-reconciliation.js web/v2-gate-context.js web/v2-gate-delivery.js test/v5-sqlite-repository.test.js test/v4/evidence-search.test.js test/recovery-control.test.js test/application.test.js test/browser-evidence-search.mjs test/trusted-time-contract.test.js test/recovery-sync-status.test.js test/v5e2-http.mjs test/v5e3-online-http.mjs test/v5e2-api-races.mjs test/browser-recovery-handoff.mjs test/operator-access.test.js test/support/v5d-worker.mjs test/v5e2-workstation-acceptance.sh
run_check sqlite_chrome env YATRASEAL_CHROME_CONTEXT=1 node test/v5-sqlite-repository.test.js
run_check trusted_time_simulator node --test test/trusted-time-contract.test.js
run_check sqlite_http env YATRASEAL_CHROME_CONTEXT=1 node test/v5e2-http.mjs
run_check sqlite_online_chrome env YATRASEAL_CHROME_CONTEXT=1 node test/v5e3-online-http.mjs
run_check sqlite_api_races node test/v5e2-api-races.mjs
run_check evidence_center_chrome env YATRASEAL_BROWSER_EVIDENCE_OUTPUT="../../../../${log_dir#/}/evidence-center" node test/browser-evidence-search.mjs
run_check v1_chrome env YATRASEAL_RECOVERY_BROWSER_OUTPUT="../../../../${log_dir#/}/v1-browser.json" node test/browser-recovery-handoff.mjs
run_check evidence_center_focused node --experimental-test-isolation=none --test test/recovery-control.test.js test/v4/evidence-search.test.js
run_check recovery node --experimental-test-isolation=none --test test/recovery-handoff.test.js test/passenger-recovery-authorization.test.js
run_check npm_test npm test
run_check syntax npm run check
run_check snapshot_library_syntax node --check v5/sqlite-snapshot.js
run_check snapshot_cli_syntax node --check v5/sqlite-snapshot.mjs
run_check resilience npm run test:resilience
run_check static npm run build:static
run_check aws_package npm run verify:aws-package
printf 'NOT RUN full V2 offline admission and synchronization: trusted offline time unavailable\n'
printf 'NOT RUN live AWS recovery and independently disconnected-device admission\n'
printf 'Logs %s\n' "$log_dir"
exit "$failed"
