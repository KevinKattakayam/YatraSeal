#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d /tmp/yatraseal-sam-work-XXXXXXXX)
evidence=$(mktemp -d "$root/evidence/sam-local-XXXXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/source/sam-local" "$work/home"
cp "$root"/*.js "$work/source/"
for d in v4 v5 passenger-recovery web; do cp -a "$root/$d" "$work/source/$d"; done
cp "$root/sam-local/adapter.mjs" "$work/source/sam-local/adapter.mjs"
printf '{"name":"yatraseal-sam-fixture","version":"1.0.0","private":true,"type":"module"}\n' > "$work/source/package.json"
cp "$root/sam-local/template.yaml" "$root/sam-local/event.json" "$work/"
find "$work/source" -type f -print0 | sort -z | xargs -0 sha256sum | sed "s#$work/source/##" > "$evidence/source-sha256.txt"
sha256sum "$root/sam-local/template.yaml" "$root/sam-local/event.json" "$root/sam-local/assert-result.mjs" > "$evidence/fixture-sha256.txt"
image=${YATR_SEAL_SAM_IMAGE:-yatraseal-sam-local-ric:demo}
docker image inspect "$image" --format '{{.Id}}' > "$evidence/image-id.txt"
# Empty HOME and env prevent importing a user's AWS profile or credentials. Dummy
# credentials are synthetic; the application fixture blocks Node socket connects.
runenv=(env -i "PATH=$PATH" "HOME=$work/home" SAM_CLI_TELEMETRY=0 AWS_EC2_METADATA_DISABLED=true AWS_ACCESS_KEY_ID=LOCALTEST AWS_SECRET_ACCESS_KEY=LOCALTEST AWS_DEFAULT_REGION=us-east-1)
"${runenv[@]}" sam --version | tee "$evidence/sam-version.txt"
cd "$work"
"${runenv[@]}" sam build --template-file template.yaml --no-cached > "$evidence/sam-build.log" 2>&1
"${runenv[@]}" sam local invoke SyntheticConflict --template .aws-sam/build/template.yaml --event event.json --invoke-image "SyntheticConflict=$image" --skip-pull-image --force-image-build > "$evidence/response.json" 2> "$evidence/sam-invoke.log"
node "$root/sam-local/assert-result.mjs" "$evidence/response.json" | tee "$evidence/assertions.log"
printf 'PASS local SAM build and synthetic conflict invocation\nEvidence: %s\n' "$evidence"
