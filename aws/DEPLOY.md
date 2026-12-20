# YatraSeal AWS deployment runbook — synthetic prototype

**Deployment blocked:** `aws/template.yaml` contains `dynamodb:TransactWriteItems`, which IAM Access Analyzer rejected as an invalid IAM action. Do not deploy this template. The commands below are historical preparation and must not be run unchanged. `aws/template-reviewed.yaml` is a separately validated structural review version with corrected IAM action, disabled schedule, and required boundary parameters; it still requires reviewed permissions, a non-root identity, simulation and separate authorization. Live AWS recovery remains disabled.

**Status: NOT DEPLOYED / NOT VERIFIED ON AWS.** The local tests use in-memory or file repositories and mock DynamoDB operations. Run the opt-in live test only in an authorized, isolated demo account. The browser gate continues verifying signed passes with its cached public key and IndexedDB while disconnected.

## Resources and access

The stack creates `${stack}-events` and `${stack}-claims` DynamoDB on-demand tables, `${stack}-api` Lambda, one API Gateway HTTP API, `${stack}-conflicts` Step Functions **Standard** workflow, a five-minute EventBridge recovery rule, two CloudWatch log groups, and scoped Lambda/Step Functions roles. The claims table also holds `CONFLICT#`, `CHECKPOINT#`, `ALERT#`, and `TRANSFER#` rows, so no new table is needed for assurance or capacity transfer. DynamoDB has no public endpoint or browser credentials. Lambda stays outside a VPC. CloudFormation names are scoped to the chosen stack. The issuer secret is **created separately** and is not deleted with the stack.

The deployer needs permission to create/update/delete this project's CloudFormation stack and these resource types, pass the stack's Lambda and Step Functions roles, and upload the Lambda artifact to the packaging bucket. The reviewed template grants GetItem/PutItem/UpdateItem/Scan/ConditionCheckItem on the two tables for its DynamoDB operations, GetSecretValue on the selected secret, StartExecution on the project's state machine, SendTaskSuccess for callback tokens, and writes to its log group. The Step Functions role invokes this Lambda and writes workflow logs. EventBridge may invoke this Lambda only from the stack's recovery rule. The live test role additionally needs GetItem/DeleteItem on the two test tables and DescribeExecution on the test workflow for isolated verification and cleanup; ordinary browser users do not.

## Prepare

Install Node.js 22, npm, AWS CLI v2, and configure a selected AWS profile. Choose a region where Lambda Node.js 22, HTTP API, DynamoDB, Secrets Manager, EventBridge, and Step Functions Standard are available; `ap-south-1` is a suggested region, subject to your account and service availability. Use a private S3 bucket for CloudFormation packaging. Do not commit PEM files, tokens, or `.aws-build`.

Generate one Ed25519 key and two independent random demo tokens **outside the repository**. Store a Secrets Manager JSON secret with `privateKeyPem`, `operatorToken`, and `gateToken`. Each token must be at least 24 characters. Use your organization's secure secret creation process; avoid placing a raw secret in shell command arguments or logs. Keep this key stable while passes are outstanding. Rotate only after all passes signed by the old key have expired and all gate queues have synchronized, or add multi-key verification before rotating. A Lambda cold start must never create a replacement key.

```sh
npm install
npm test
npm run check
npm run test:resilience
export AWS_REGION=ap-south-1
export STACK_NAME=yatraseal-prototype
export ISSUER_SECRET_ARN='arn:aws:secretsmanager:REGION:ACCOUNT:secret:YOUR-SECRET'
export FRONTEND_ORIGIN='https://YOUR-STATIC-FRONTEND-ORIGIN'
export ARTIFACT_BUCKET='YOUR-PRIVATE-PACKAGING-BUCKET'
aws cloudformation validate-template --template-body file://aws/template.yaml --region "$AWS_REGION"
npm run build:aws
aws cloudformation package --template-file aws/template.yaml --s3-bucket "$ARTIFACT_BUCKET" --output-template-file /tmp/yatraseal-packaged.yaml --region "$AWS_REGION"
aws cloudformation deploy --template-file /tmp/yatraseal-packaged.yaml --stack-name "$STACK_NAME" --capabilities CAPABILITY_IAM --parameter-overrides IssuerSecretArn="$ISSUER_SECRET_ARN" FrontendOrigin="$FRONTEND_ORIGIN" --region "$AWS_REGION"
aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" --query 'Stacks[0].Outputs'
```

The secret value and test tokens are intentionally absent from these commands. Supply them through a secure secret manager or protected environment at deployment/test time. The stack returns `ApiBaseUrl`, `EventsTableName`, `ClaimsTableName`, and `StateMachineArn`. The Lambda handler serves `/api/*` through the shared `application.js` service. It returns mode, repository dependency status, and workflow configuration at `/api/health`. The API Gateway stage limits routes to a burst of five and a steady rate of two requests per second; this is a demo bound, not a spending cap.

## Frontend and local modes

`npm start` defaults to the local JSON repository at `.local/sync.json`. For a local Node server backed by AWS, explicitly set `YATRASEAL_REPOSITORY=aws`, `AWS_REGION`, `YATRASEAL_EVENTS_TABLE`, `YATRASEAL_CLAIMS_TABLE`, `YATRASEAL_PRIVATE_KEY_FILE` (external PEM), `YATRASEAL_OPERATOR_TOKEN`, and `YATRASEAL_GATE_TOKEN`; optionally set `YATRASEAL_STATE_MACHINE_ARN`. This mode uses the standard AWS SDK credential chain **server-side only** and is separate from the deployed Lambda path.

For static hosting, run `npm run build:static`. Deploy `.static-build` to a private build pipeline for AWS Amplify Hosting or equivalent. Configure rewrites of `/issuer`, `/dashboard`, `/gate/A`, and `/gate/B` to `/index.html`; map `/recovery-original/A`, `/replacement/A`, `/lab`, and `/evidence` to their generated `index.html` files. Confirm that the host serves `/console-data.js`, `/evidence.js`, `/styles.css`, and the other root asset paths without applying the page rewrite. Edit `.static-build/runtime-config.js` with the API Gateway base URL and `YATRASEAL_BACKEND_MODE='aws'` before upload. The exact static origin must equal `FrontendOrigin`. Keep the operator and gate demo tokens out of static files: the frontend asks for them per browser session and keeps them in memory only. This shared-token demo control is **not** individual operator identity, attestation, or suitable for public production use. Do not publish a broadly accessible demo with reusable privileged tokens.

## Live verification — opt in only

After deployment, configure the following through a protected terminal session. The test generates a unique synthetic multi-gate pass; it concurrently submits Gate A/B events, checks actual DynamoDB records, retries one event, waits for the Step Functions review callback, acknowledges the conflict, waits for the audit step, and deletes only its own event and claim records after successful workflow completion.

```sh
export YATRASEAL_LIVE_API_BASE='https://API-ID.execute-api.REGION.amazonaws.com'
export YATRASEAL_EVENTS_TABLE="$STACK_NAME-events"
export YATRASEAL_CLAIMS_TABLE="$STACK_NAME-claims"
export YATRASEAL_LIVE_OPERATOR_TOKEN='PROVIDE_SECURELY'
export YATRASEAL_LIVE_GATE_TOKEN='PROVIDE_SECURELY'
npm run test:aws:live
```

Do not run against production or real passenger data. If the workflow cannot be confirmed, the script retains test records for diagnosis and exits nonzero. The test requires permission to inspect/delete its own synthetic test records in both tables. Run it only after checking the target URL, tables, account, and region.

## Conflict operation and recovery

The first committed `(departureId, passId)` claim wins centrally. Each accepted physical event is preserved. An exact event retry returns its stored outcome; a mismatched reused event ID is rejected. A different gate's event creates a durable `CONFLICT#eventId` record in the **same transaction** as its event. Step Functions is started afterward using the stable event ID as its execution name. If start fails, the conflict remains `START_FAILED`; the scheduled recovery invocation processes at most ten pending conflicts every five minutes, with five attempts per conflict. Callback completion also stops automatic retries after five failures. Inspect these retained records and investigate the dependency before further manual action. Operators may also call protected `POST /api/workflows/recover`. This outbox bridges the DynamoDB/Step Functions transaction gap without pretending those services commit atomically.

The Standard workflow validates the conflict, waits for a protected operator review callback, then records an audit status. The callback token remains in DynamoDB and is never returned by `/api/conflicts`. Operator review moves from `UNREVIEWED` to `ACKNOWLEDGED` to `REVIEWED`; repeated or out-of-order actions return HTTP 409 and add no history entry. Review preserves original admissions. It does not reverse boarding, restore capacity, or certify departure safety. Acknowledgements and conflict records are synthetic demo records only.

Gate checkpoints use protected `POST /api/checkpoint`; operator `GET /api/assurance` and `GET /api/evidence` return the same production accounting result and its canonical SHA-256 evidence bundle. A closed checkpoint is required from every configured gate before `RECONCILED` can be reported. This depends on a trusted gate runtime and intact storage. The existing opt-in live test exercises reconciliation and Step Functions but does **not** establish live assurance or browser checkpoint correctness; those require a separate authorized deployment check. The template was parsed locally as YAML, not validated by CloudFormation in this environment.

## Capacity transfer path (not verified on AWS)

The existing Lambda and Claims table implement protected `POST /api/transfers` and `GET /api/transfers` for operators, plus `GET /api/gate-transfers/A|B`, `POST /api/gate-transfers/{transferId}/surrender`, and `POST /api/gate-transfers/{transferId}/activate` for gates. The same gate demo token controls both gate routes; it is not device attestation. A request is a conditional `PutItem` under `TRANSFER#transferId`. Surrender and completion use conditional state updates (`REQUESTED → GRANT_COMMITTED → COMPLETED`) with strongly consistent reads for exact retries. A source gate must first persist its local surrender in IndexedDB; the server then signs a destination grant bound to that receipt. The destination verifies the signature and records activation locally before acknowledgement. The central record and local IndexedDB are not one transaction. A failed or uncertain acknowledgement must be retried by stable transfer ID. No scheduled process reclaims surrendered capacity.

The transfer implementation adds no new AWS resources, secrets, or IAM actions beyond the existing table permissions and issuer signing key. Inspect the selected account, region, Claims table, and gate workspace before attempting recovery. The existing live test does **not** cover transfers. A separate authorized real-browser and DynamoDB test must verify source surrender, conditional writes, repeated grants, lost acknowledgements, destination activation, and checkpoints before claiming AWS transfer correctness. The static bundle includes `/capacity-transfer.js`; rebuild it before hosting. Preserve a stable issuer key while transfer grants or signed passes remain outstanding.

## Signed gate identity and history (not verified on AWS)

The existing Claims table also stores `CHALLENGE#`, `DEVICE#`, `GATEDEVICE#`, and `HISTORY#` records. No new service or IAM permission is added. Protected operator routes issue a five-minute enrollment challenge, complete proof-of-possession enrollment, list devices, and change logical device status. The shared gate token is still required to call signed sync, but the device Ed25519 signature supplies separate key-possession evidence. A conditional transaction advances the device sequence/digest and stores the signed history reference with the admission, first claim, and conflict where applicable. Exact retries read the stored reference. Sequence gaps remain pending; divergence creates an integrity alert. Source surrender and destination activation APIs require matching accepted signed history references for enrolled devices. A failed grant transition never restores surrendered capacity.

The static frontend bundle includes `/gate-identity.js`. Gate private keys are browser-generated non-extractable Web Crypto `CryptoKey` objects stored in IndexedDB; no key or operator token is included in the static bundle. Real-browser compatibility, Lambda packaging, CloudFormation validation, and real DynamoDB transaction behavior remain **NOT RUN**. The existing `npm run test:aws:live` does not exercise enrollment or signed history. Before enabling an enrolled gate in an AWS demo, separately verify Web Crypto Ed25519, IndexedDB key persistence across restart, concurrent signed uploads, conditional history updates, signed checkpoints, signed escrow transfer references, quarantine behavior, and safe cleanup using synthetic test records. Do not interpret a shared token or browser key as physical-device attestation.

## Cost and cleanup

Replacement ownership uses `REPLACEMENT#`, `REPLACEMENTDEVICE#`, `REPLACEMENTENROLLMENT#`, and `REPLACEMENTPOOL#` items in the existing Claims table. A conditional transaction reserves only the separately configured unallocated capacity in `DEMO-RECOVERY-001` (20 total, 10 + 7 assigned, 3 reserve). A second conditional transaction verifies the signed replacement activation, advances the enrolled device sequence, marks the grant confirmed, stores the immutable history record, and updates the recovery case. Exact retries return the first history result and never release the reservation pool. Replacement admissions are checked against the confirmed grant amount and ownership ID; signed checkpoints have a separate ownership-scoped key. No new AWS service or IAM action was added. These semantics are covered by local and mock-backed tests only. **Live DynamoDB transaction behavior and the browser activation path remain NOT RUN**. Do not publish a live boarding demonstration before running those checks with isolated synthetic data.

Recovery cases reuse the Claims table under `RECOVERY#` and `RECOVERYDEVICE#` keys. Case creation is a conditional two-item transaction; subsequent evidence and review actions use conditional revision writes. The API Gateway catch-all `/api/{proxy+}` route carries the protected recovery and assurance endpoints, including `/api/evidence/recovery`. No new IAM action, table, or service is required. Review authorization and original-device completion release zero seats. Historical uncertain capacity is never reassigned. The existing `npm run test:aws:live` does not exercise replacement enrollment, activation, or checkpoints; those need an additional authorized live integration run. Lambda packaging and CloudFormation validation remain **NOT VERIFIED** unless run separately with the required dependencies and tools.

Potential charges include API Gateway requests, Lambda requests/duration, DynamoDB on-demand reads/writes/storage and transactions, Step Functions Standard transitions and open executions, Secrets Manager storage/API calls, EventBridge invocations, CloudWatch ingestion/storage, and static hosting/packaging S3. Free Tier coverage is not guaranteed. Configure an AWS Budget alert, but note that alerts do not cap spending. Use a short demo window, the 5 concurrent Lambda limit, 20-event sync batches, and the five-minute ten-conflict recovery bound. Stop public access after the demo.

To remove **only this stack**, first verify the selected account, region, stack, and that its synthetic data may be deleted:

```sh
aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" --query 'Stacks[0].StackId'
aws cloudformation delete-stack --stack-name "$STACK_NAME" --region "$AWS_REGION"
aws cloudformation wait stack-delete-complete --stack-name "$STACK_NAME" --region "$AWS_REGION"
```

Delete the separately created issuer secret, packaging artifact, and static hosting project only after separate review; those are not owned by this stack. Do not delete shared buckets or unrelated resources.

## Evidence checklist

All items remain **NOT RUN** until a real AWS/browser run: Lambda pass issuance; cached-key offline gate verification; local allocation limit; pending event upload; DynamoDB event and first-claim records; cross-gate conflict; Step Functions execution; protected review and audit; physical-versus-unique dashboard. Mock-backed tests and the deterministic Resilience Lab are local evidence only.
