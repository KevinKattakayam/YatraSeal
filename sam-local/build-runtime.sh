#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d /tmp/yatraseal-sam-runtime-XXXXXXXX)
trap 'rm -rf "$work"' EXIT
# Do not pull a base image from AWS or any registry. It must already be local.
docker image inspect node:22-trixie-slim >/dev/null
mkdir -p "$work/home" "$work/build"
cd "$work/build"
cp "$root/sam-local/runtime/package.json" "$root/sam-local/runtime/package-lock.json" .
env -i "PATH=$PATH" "HOME=$work/home" npm ci --no-audit --no-fund --omit=dev
cp "$root/sam-local/runtime/Dockerfile" .
docker build --network none --pull=false -t yatraseal-sam-local-ric:demo .
printf 'PASS local runtime image built from its npm lockfile\n'
