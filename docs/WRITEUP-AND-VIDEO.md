# Submission write-up

YatraSeal helps a winter-shuttle operator investigate disrupted departures without treating missing gate evidence as free capacity. The Evidence Center displays uncertainty and advisory next steps. The operator can explicitly authorize recovery capacity, issue a pass and hand off an online-only V3 right to an enrolled gate. The server admits it transactionally and assurance distinguishes committed capacity and central admission.

The local two-departure browser journey uses synthetic original passenger passes and original-gate closure/checkpoint evidence. Both pools ended 1 committed / 2 available, with two central admissions and two receipts. A separate local AWS SAM CLI demo invokes YatraSeal's real application logic and Lambda adapter against a synthetic local JSON store: two gate events result in one claim, one conflict and an exact retry. It does not use DynamoDB or call live AWS. V3 recovery requires the server and assumes its clock. V2 offline recovery and AWS recovery remain disabled, and restored SQLite stores remain quarantined. Independently disconnected-device behavior and live AWS/DynamoDB remain unverified.

# Video sequence — about 2 minutes 30 seconds

- **0:00–0:20:** Explain disruption and why missing original-gate evidence must remain unknown.
- **0:20–0:40:** Show the Evidence Center. Disclose that original passes and gate closure/checkpoint evidence are synthetic fixture setup.
- **0:40–1:15:** Select the second recovery departure; show explicit authorization, issuance and handoff. Explain each pool has its own committed capacity.
- **1:15–1:40:** Show online gate admission, duplicate rejection and assurance. Report both pool balances and central admission counts from the actual run.
- **1:40–2:05:** Run `bash sam-local/run-workstation.sh`; show its local SAM output and independent assertion. Explain that this is ordinary conflict reconciliation using temporary JSON, not a live AWS/DynamoDB or V3 recovery test.
- **2:05–2:30:** Show the consumed-original branch and explain V3's online requirement, disabled V2 offline recovery, quarantined restores, and unverified live AWS behavior.

Rehearse using isolated synthetic data; show only actual outputs and redact credentials. The tested commands and evidence are in [the handoff](../SUBMISSION-HANDOFF.md).
