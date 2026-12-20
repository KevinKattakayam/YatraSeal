# Earlier public candidate V1 failure

The earlier candidate contained an unmanifested acceptance run `local-rc-YJkQEcId` reporting `FAIL v1_chrome`; its individual log reported `page.waitForFunction: Timeout 15000ms exceeded` in `test/browser-recovery-handoff.mjs:77:45`. The cause was not established. That complete earlier run remains in the original preserved candidate; it is not represented as a passing result here. The full unrelated evidence directory was not copied into this curated public candidate.

A fresh isolated V1 browser rerun for this candidate, recorded in the private V1 browser log, passed with one local and centrally reconciled recovery admission and zero reported page, console or network errors. This passing rerun does not establish the cause of the earlier timeout. An intervening run used an unsupported absolute output path and failed at final artifact writing with ENOENT; the default-output rerun passed. The error was in the invocation used during this review, not a claim of an application failure.
Earlier full V1 log SHA-256: `3e372e645113c1e1f1aba6d481c388c874a2534383124795be21b8f4e1986631`.
