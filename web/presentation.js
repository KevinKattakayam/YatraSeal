const messages = Object.freeze({
  ACCEPTED_OFFLINE: ['Accepted locally', 'One seat used. This admission is provisional until synchronization.', 'success'],
  ACCEPTED_ONLINE: ['Accepted locally', 'One seat used. Central accounting follows after sync.', 'success'],
  MANUAL_PHYSICAL_RECORDED: ['Manual boarding recorded', 'One seat used; this is not cryptographic verification.', 'warning'],
  OBSERVATION_RECORDED: ['Observation recorded', 'No physical admission or seat use was recorded.', 'neutral'],
  INVALID_SIGNATURE: ['Pass rejected', 'The signed payload could not be verified. No seat was used.', 'danger'],
  MALFORMED_PASS: ['Pass rejected', 'The signed payload format is invalid. No seat was used.', 'danger'],
  EXPIRED_PASS: ['Pass rejected', 'This pass has expired. No seat was used.', 'danger'],
  WRONG_GATE: ['Pass rejected', 'This gate is not authorized for the pass. No seat was used.', 'danger'],
  WRONG_DEPARTURE: ['Pass rejected', 'This pass belongs to another departure. No seat was used.', 'danger'],
  DUPLICATE_LOCAL: ['Repeat scan rejected', 'This gate already recorded the pass. No additional seat was used.', 'warning'],
  ALLOCATION_EXHAUSTED: ['Admission refused', 'The gate allocation is full. No seat was used.', 'warning'],
  ALLOCATION_VERSION_MISMATCH: ['Pass rejected', 'The pass allocation version differs from this gate. No seat was used.', 'danger'],
  GATE_CLOSED: ['Gate closed', 'Further admissions are blocked in this workspace.', 'warning'],
  INITIALIZATION_REQUIRED: ['Initialization required', 'Connect and initialize this gate before boarding.', 'warning'],
  VERIFICATION_KEY_UNAVAILABLE: ['Verification unavailable', 'The required public key is not cached. No admission was recorded.', 'danger'],
  ACCOUNTING_INCONSISTENT: ['Boarding blocked', 'Local admission history and allocation do not agree.', 'danger'],
  STORAGE_UNAVAILABLE: ['Boarding blocked', 'Local accounting is unavailable. No admission was recorded.', 'danger']
});
export function admissionFeedback(code, { passId = null, remaining = null, pending = null } = {}) {
  const [title, explanation, tone] = messages[code] || ['Boarding blocked', 'The operation could not be completed safely.', 'danger'];
  const context = [passId, remaining == null ? null : `${remaining} seats remaining`, pending == null ? null : `${pending} pending sync`].filter(Boolean).join(' · ');
  return { code, title, explanation, tone, text: `${title} · ${code}. ${explanation}${context ? ` ${context}.` : ''}` };
}
