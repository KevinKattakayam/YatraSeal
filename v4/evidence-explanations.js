const classifyFact = fact => ({ id: fact.id, type: fact.type, status: fact.status, scope: fact.scope, sourceRef: fact.sourceRef, reason: fact.status === 'MISSING' ? 'Required evidence is absent.' : fact.status === 'STALE' ? 'Evidence revision is stale.' : fact.status === 'CONTRADICTORY' ? 'Evidence conflicts with another authoritative constraint.' : fact.status === 'UNVERIFIED' ? 'Evidence has not passed its trusted validator.' : fact.status === 'UNSUPPORTED' ? 'The source cannot establish this fact.' : 'Evidence was accepted by the specified validator.' });

export function explainCapacityState(model, analysis) {
  const facts = model.facts.map(classifyFact);
  const ownership = model.variables.map(v => ({ category: v.category, scope: v.scope, lower: v.min, upper: v.max, exact: v.min === v.max }));
  const obligations = facts.filter(f => f.status !== 'VERIFIED').map(f => ({ id: f.id, operator: 'AND', alternatives: [[{ type: f.type, scope: f.scope, status: 'VERIFIED' }]] }));
  const ownershipReasons = [];
  if (model.variables.some(v => v.category === 'TRANSFER_ESCROW' && v.max > 0)) ownershipReasons.push({ code: 'CAPACITY_IN_TRANSFER', explanation: 'Escrow capacity belongs to its named transfer and is not centrally free.' });
  if (model.variables.some(v => v.category === 'RECOVERY_COMMITTED' && v.max > 0)) ownershipReasons.push({ code: 'RECOVERY_CAPACITY_ALREADY_COMMITTED', explanation: 'Committed seats remain owned by their authorization and are not available for another assignment.' });
  if (model.variables.some(v => v.category === 'RECOVERY_HANDOFF' && v.max > 0)) ownershipReasons.push({ code: 'RECOVERY_CAPACITY_HANDED_OFF', explanation: 'The entitlement-specific right belongs to the destination ownership scope.' });
  if (model.variables.some(v => v.category === 'GATE_FREE' && v.max > 0)) ownershipReasons.push({ code: 'GATE_OWNED_CAPACITY', explanation: 'Unused physical gate capacity remains gate-owned without an accepted surrender.' });
  return Object.freeze({ status: analysis.status, departureId: model.departureId, evidenceDigest: model.evidenceDigest, evidenceReferences: facts, ownership, bounds: analysis.admissions, centralRecoveryFree: analysis.centralRecoveryFree, ownershipReasons: Object.freeze(ownershipReasons), unresolvedObligations: Object.freeze(obligations), contradictions: analysis.status === 'INCONSISTENT' ? ['No operational world satisfies the supplied ownership and evidence constraints.'] : [] });
}

export function evidenceObligation({ id, operator = 'AND', alternatives }) {
  if (typeof id !== 'string' || !id || !['AND','OR'].includes(operator) || !Array.isArray(alternatives) || !alternatives.length || alternatives.length > 16) throw Error('EVIDENCE_OBLIGATION_INVALID');
  if (operator === 'AND' && alternatives.some(x => !x || typeof x !== 'object')) throw Error('EVIDENCE_OBLIGATION_INVALID');
  if (operator === 'OR' && alternatives.some(x => !Array.isArray(x) || !x.length)) throw Error('EVIDENCE_OBLIGATION_INVALID');
  return Object.freeze({ id, operator, alternatives: Object.freeze(alternatives.map(x => Object.freeze(Array.isArray(x) ? [...x] : x))) });
}
