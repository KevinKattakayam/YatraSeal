# Local AWS SAM synthetic ordinary-boarding demo

This deliberately local-only AWS SAM fixture calls YatraSeal's actual `createApplication`, `adaptLambda` and `LocalRepository`: issue a synthetic signed ordinary pass, sync a Gate A event, sync a Gate B conflict, and retry the Gate A event. It asserts two retained events, one claim and one conflict. It is a single invocation, not a DynamoDB, live AWS, physical-device or V3 recovery demonstration. The fixture generates an ephemeral key and uses an isolated temporary JSON repository, removed after invocation. It rejects other scenarios.

Requirements: Node 22, SAM CLI, Docker and a locally cached `node:22-trixie-slim` image. `bash sam-local/build-runtime.sh` downloads the open-source `aws-lambda-ric@4.0.2` npm package and builds a local image with Docker build networking disabled; this requires npm registry access but no AWS API or real AWS credentials. The runtime dependency tree is pinned by `sam-local/runtime/package-lock.json` and installed using `npm ci`. The script refuses a missing cached base image rather than fetching one. Then `bash sam-local/run-workstation.sh` performs the local SAM build, uses the prebuilt image with `--skip-pull-image`, invokes the function and independently asserts the response. It records actual logs, input hashes, source hashes and image ID under a new `evidence/sam-local-*` directory. These scripts do not deploy or create cloud resources.

SAM is launched with an empty temporary HOME, `env -i`, synthetic dummy AWS credentials and metadata disabled. The function blocks Node `Socket.connect` while the application executes, verifies that the guard rejects a connection, constructs no AWS SDK client, and never calls the production AWS initializer. SAM Docker runtime communication uses a default bridge; the application-level guard is not an OS network sandbox or defense against malicious native code. Do not use this fixture as a hostile-code sandbox. No user database, private key, or browser profile is used.

Earlier local result: [SAM evidence](../evidence/sam-local-7ZJs7RtH/README.md). The lockfile-built runtime was subsequently verified in the [final public review](../evidence/final-public-review-20261220/PUBLICATION-REVIEW.md). V3 recovery remains online-only; V2 offline recovery and AWS recovery are disabled. This does not establish live AWS acceptance.

## 25-second video segment

- 0–5s: “This is AWS SAM CLI running YatraSeal locally with synthetic passengers and temporary JSON storage.”
- 5–15s: Run `bash sam-local/run-workstation.sh`; show the invocation and independent PASS assertions.
- 15–25s: Show `response.json`: one claim, two events, one conflict and exact retry. “SAM runs locally here; this is not DynamoDB or a live AWS deployment. V3 recovery requires the online server.”
