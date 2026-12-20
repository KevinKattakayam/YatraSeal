# V4-M0 — Value-of-information evidence acquisition

## Decision model

An evidence action `e` has cost `c_e`, delay distribution `D_e`, outcome set `O_e`, success/failure probabilities conditional on the current latent world, and prerequisites `Pred(e)`. A decision policy `π` selects only actions whose operational preconditions are robustly safe in every current consistent world. Let `L(a,w,t)` be recovery loss for feasible action `a` in world `w` at time `t`, including an explicit penalty for passengers unserved by their actual deadline. Let `V(E,t)=min_{a∈A_safe(E)} E[L(a,W,t)|E]`; if no robust action exists, use a documented defer/reject action with its cost, not an implicit zero.

For acquisition `e`, one-step net value is:

`VOI(e|E,t) = V(E,t) - [c_e + E_{d,o}(V(E∪{o}, t+d) + delayPenalty(d))]`.

Select only actions with positive net value, while preserving the hard safety shield. The expectation must use a declared synthetic or empirically justified joint outcome model; correlated evidence outcomes must not be multiplied as independent probabilities. If evidence reveals extra admissions, the posterior may lower safe capacity and increase loss. An acquisition can have negative value.

The acquisition action never changes ownership. `SURRENDER_CONFIRMED` is evidence about a separately executed authorized protocol; VoI cannot perform surrender or use a forecast to declare seats free.

## AND/OR dependencies

Represent required facts as obligations. AND node: all prerequisites/outcomes needed (e.g. an inactive original entitlement may require accepted signed closure **and** complete signed checkpoint **and** accepted history). OR node: any authoritative alternative can satisfy a fact (e.g. independently accepted sources proving device scope). An action can discharge a subset of obligations or add adverse outcomes. Cycles, unknown dependency semantics, and contradictory sources yield `UNRESOLVED`; no heuristic silently removes them.

## Candidate algorithms and choice

Compare: random; cheapest-first; widest-uncertainty-first; urgency-first; poll-all; greedy marginal VOI; bounded exact subset/policy search. Select a two-tier implementation for a later milestone: evaluate full one-step outcome VOI for every admissible action using common random numbers; for at most 10 obligations and 12 actions, optionally enumerate dependency-feasible subsets/policies up to 4,096 leaves. Above bounds, return a deterministic greedy heuristic ranking with `NO_APPROXIMATION_GUARANTEE`. Recompute after each evidence result. Poll-all is a baseline, never a default action.

Do not claim adaptive submodularity or a greedy approximation ratio: AND dependencies, correlated outcomes, deadline effects, and adverse evidence make marginal value non-diminishing in general. Example: closure alone may have zero value, surrender confirmation alone may have zero value, while the pair makes one seat eligible; this violates diminishing marginal gains.

## Bounded inputs and outputs

Maximum 12 candidate actions, 10 atomic evidence obligations, 4 outcome classes per action, 4,096 complete evaluations, 10,000 posterior-world rows, 100 ms target CPU budget, 256 KiB action/result envelope. Stop at first budget bound; return the best completely evaluated policy so far only as `HEURISTIC_INCOMPLETE`, with no authorization effect. If no complete candidate was evaluated, return `NO_RECOMMENDATION`. Record seed, model ID, conditional probabilities, costs, deadline, explored count, and omitted branches.

## Synthetic outcome model

Candidate actions: request missing signed closure; fetch accepted signed history; recover/reissue missing checkpoint via existing supported operator process; request independently valid ownership surrender evidence; resolve original entitlement evidence. Simulations never contact gates. For each action, model success, delay, stale response, no usable evidence, adverse additional admissions, and contradiction; include correlated outage variable. Probability values are experiment inputs, not learned production reliability.
