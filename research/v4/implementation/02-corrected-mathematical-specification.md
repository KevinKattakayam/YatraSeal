# V4-M0 — Corrected mathematical specification

## State and evidence model

Let a departure have physical capacity `C` and a finite set of seat units `S`, `|S|=C`. For each actual operational world `w`, every unit is in exactly one **ownership/consumption** state:

`CENTRAL_FREE`, `GATE_FREE(g,scope)`, `TRANSFER_ESCROW(t)`, `RECOVERY_COMMITTED(r)`, `RECOVERY_HANDOFF(h,scope)`, `CONSUMED(admissionId)`, or `RETIRED/UNAVAILABLE` only if an explicit contractual rule says that the unit no longer participates in usable capacity while still counted in `C`.

The partition invariant is `Σ_{q∈Q} |owner_w(q)| = C` and `owner_w(q) ∩ owner_w(q') = ∅` for `q≠q'`. A recovery authorization/commitment is a lifecycle label on the same seat units, not another seat category. A handoff moves those units from `RECOVERY_COMMITTED` to `RECOVERY_HANDOFF`; activation changes spendability/scope but does not create units. A consumed right is represented by `CONSUMED`, not both consumed and gate-owned. If a system stores a committed-seat record and a recovery right record, the accounting projection must join them by stable IDs and count the underlying seat once.

**Uncertainty is not an additive owner category.** It is a predicate/set of possible assignments across worlds. For each unit `s`, `owner_w(s)` may differ among `w∈W(E)`. Thus a table can report “uncertain ownership=6” as a derived measure, but must not add six uncertain seats on top of the categories that contain them in each world.

Physical admissions are separately modeled. Let `A_w` be the set of distinct, physically consumed seat/pass identities in world `w`; accepted central admissions are `A_c`. Under valid evidence, `A_c ⊆ A_w`. Bounds are `L(E)=min_{w∈W(E)} |A_w|` and `U(E)=max_{w∈W(E)} |A_w|`; for a specific gate/scope, compute the same bounds on its admissions. Where `W(E)` is empty, the evidence is contradictory and the result is `INCONSISTENT`, not `L=+∞`, `U=-∞`, or “everything safe.”

## Evidence consistency and refinement

`W(E)` is the set of worlds satisfying all verified signatures, protocol schemas, scope/epoch bindings, event-chain constraints, checkpoint relations, accepted central records, capacity constraints, and known operational events. Invalid signature, impossible sequence, mutually inconsistent checkpoints, or non-conserved ownership makes `W(E)=∅`; consumers fail closed.

At a **fixed operational state**, valid evidence refinement `E ⊑ E'` means `W(E') ⊆ W(E)` and `W(E')≠∅`. Then admission bounds are monotone: `L(E')≥L(E)` and `U(E')≤U(E)`. This is a theorem from min/max over a nonempty subset, not an empirical claim.

Evidence refinement does not imply all safe action sets are monotone. For a fixed postcondition invariant `I`, action set `A_safe(E)={a | ∀w∈W(E), Preconditions(a,w) ∧ I(Post(w,a))}` can grow as uncertainty shrinks. But a new commitment, admission, expiry, device epoch change, closure, or ownership transition changes operational state and action preconditions. Compare `A_safe` across such states only after modeling that transition; it may shrink. Never call an action safe by vacuous truth when `W(E)=∅`.

## Capacity definitions and robust actions

For each world, define:

- `P_w`: confirmed physical admissions (consumed units).
- `G_w`: gate-owned unconsumed units by exact device/epoch/ownership.
- `T_w`: transfer escrow units not yet activated at destination.
- `R_w`: centrally committed recovery units not yet assigned to a gate.
- `H_w`: recovery units durably handed to a specific ownership scope, not yet safely consumed.
- `C_w`: general centrally unallocated units eligible for the applicable program.
- `Q_w`: per-unit possible-owner ambiguity; a view over `G,T,R,H,C`, not a disjoint bucket.

For a consistent world, the owner partition counts each physical unit once; admissions are `CONSUMED` units in that partition and `P_w` is a view/count of them. A practical V3-compatible accounting view can retain `total`, `gate allocations`, `recovery pool`, `replacement reservations`, `inTransfer`, and `consumed` as columns, provided overlapping scopes are explicitly disjointed before summing. Existing `recovery.js` upper/lower admission bounds must not be confused with `recoveryPoolAvailability`'s dedicated three-seat pool.

An action that transfers seat set `X` to a new owner is robust only if: (1) `W(E)` is nonempty; (2) in every `w∈W(E)`, `X` is a subset of eligible, unused, centrally spendable units under exact current ownership; (3) no passenger entitlement or departure constraint is violated in any world; (4) `Post(w,a)` satisfies uniqueness and partition conservation. Ordinary unused gate capacity, signed checkpoint evidence without close, closed-but-not-surrendered capacity, in-transfer capacity, uncertain original-device units, and already committed recovery units are not central free units.

The conservative scalar count usable for an action is the minimum eligible central-free balance across worlds, further restricted by authoritative pool status and eligibility. It is not `C - lowerBoundAdmissions`: an empty seat physically present at a gate does not transfer ownership.

## Evidence lifecycle constraints

1. A checkpoint snapshots a scoped history/head/count state. It does not prove the device cannot later act unless closure is authoritatively signed and protocol permits that state.
2. A valid complete closure/checkpoint can resolve possible unreported physical admissions only under the trusted-device, intact-storage, correct-key, correct-protocol assumptions. It still does not surrender unused ownership.
3. Surrender changes ownership only through the accepted durable surrender/transfer mechanism. No timeout, quarantine, retirement, missing heartbeat, or cancellation performs surrender.
4. A later accepted admission, scope/epoch update, recovery authorization, transfer, or revocation is an operational state transition, not mere evidence refinement.
5. Contradictory evidence blocks allocation; no probability-weighted inference can override a hard invariant.

## Counterexamples that constrain claims

- “More evidence always increases available capacity” is false: a new signed admission or conflict can reduce it.
- “More precise uncertainty always shrinks every robust safe-action set” is false: at fixed state it can only relax universal quantification (or leave it unchanged); operational changes are required for shrinkage.
- “Checkpoint says 4 used, therefore 6 can move” is false without valid closure and signed surrender.
- “Closure says no further boarding, therefore 6 is central” is false without surrender.
- If evidence conflicts and `W=∅`, universal quantification alone would make any action appear safe; explicit nonempty-world guard prevents this.
- Expected unused capacity `E[free]=5` does not permit a 5-seat commitment if some consistent world has only 1 eligible central seat.
