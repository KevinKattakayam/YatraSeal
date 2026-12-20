#!/usr/bin/env bash
# Fresh local candidate; creates only synthetic stores and a new evidence folder.
set -u
set -o pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/evidence"
evidence=$(mktemp -d "$root/evidence/local-rc-XXXXXXXX")
scratch=$(mktemp -d /tmp/yatraseal-local-rc-XXXXXXXX)
trap 'rm -rf "$scratch"' EXIT
copy="$scratch/source"
mkdir -p "$copy/evidence"
tar --exclude=.git --exclude=.agents --exclude=.codex --exclude=.local --exclude=.aws --exclude=.aws-build --exclude=.static-build --exclude=node_modules --exclude=evidence --exclude='.env*' --exclude='credentials*' --exclude=secrets.json --exclude='*.log' --exclude='*.db' --exclude='*.db-*' --exclude='*.pem' --exclude='*.key' --exclude='*.p12' --exclude='*.pfx' -C "$root" -cf - . | tar -C "$copy" -xf - || exit 1
for file in capture.mjs static-check.mjs verify.mjs counterfactual-results.json counterfactual-results.md passenger-recovery-results.json passenger-recovery-results.md optimization-results.json optimization-results.md local-benchmark.json engineering-checks.json; do
  cp "$root/evidence/$file" "$copy/evidence/" || exit 1
done
cd "$copy" || exit 1
find . -type f -print0 | sort -z | xargs -0 sha256sum > "$evidence/source-sha256.txt"
{ printf 'UTC: '; date -u +%FT%TZ; node --version; npm --version; printf 'Scratch filesystem: '; stat -f -c %T "$scratch"; printf 'Commands and exits:\n'; } > "$evidence/summary.txt"
failed=0
run() { local name=$1; shift; printf '%s:' "$name" >> "$evidence/summary.txt"; printf ' %q' "$@" >> "$evidence/summary.txt"; printf '\n' >> "$evidence/summary.txt"; "$@" > "$evidence/$name.log" 2>&1; local rc=$?; printf '%s exit=%s\n' "$name" "$rc" | tee -a "$evidence/summary.txt"; if ((rc)); then failed=1; fi; return "$rc"; }
if run install npm ci --no-audit --no-fund; then
  run startup node test/v5-local-startup.mjs || true
  run aws_package_build npm run build:aws || true
  run acceptance bash test/v5e2-workstation-acceptance.sh || true
  logs=$(sed -n 's/^Logs //p' "$evidence/acceptance.log" | tail -1)
  if [[ -n "$logs" && -d "$logs" ]]; then cp -R "$logs" "$evidence/check-logs"; fi
else
  printf '%s\n' 'NOT RUN startup, AWS package build and acceptance: fresh install failed' | tee -a "$evidence/summary.txt"
fi
printf 'Evidence: %s\n' "$evidence" | tee -a "$evidence/summary.txt"
exit "$failed"
