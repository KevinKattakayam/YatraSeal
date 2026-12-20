# YatraSeal prototype demo (under three minutes)

Use synthetic passes only. This is a proposed script; the real browser and camera flow has not been verified here. AWS use is also unverified and cannot be claimed in a submission shot yet.

1. Open `/issuer`, choose **A and B**, then **Issue synthetic pass**. Show the signed JSON, scannable QR, and **SYNTHETIC DEMO PASS** label. Download the SVG if desired.
2. In separate browser profiles, open `/gate/A` and `/gate/B`; click **Initialize this gate** online. Show the 12 and 8 seat allocations and offline readiness. Profiles have separate storage; two tabs in one profile do not.
3. Disconnect both profiles with Chrome DevTools Network → Offline. Scan or upload the same A+B pass at each gate. Gate A repeats the scan and shows local duplicate rejection. Refresh Gate A and repeat; its admission remains recorded.
4. Record one manual physical admission and one unreadable observation. Show that only the manual action uses a seat.
5. Reconnect and press **Sync queued events** at each gate. Open `/dashboard` and show physical events, unique verified passes, pending events, and the cross-gate conflict as separate figures. Explain that reconciliation cannot undo either offline admission.
6. Open `/lab`, run **Lost ack** or **Outage**, and show its actual timeline and PASS checks. Label this as deterministic simulation evidence.

A Gate A-only pass must be rejected at Gate B. A signature proves issuer origin and unchanged payload, not presenter identity. Do not claim AWS use until the DynamoDB path is deployed and checked against a real account.
