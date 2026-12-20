import { canonical } from './shared.js';
import { CONFIG } from './config.js';
import { transferFields, validateTransfer, validateSurrender, validateActivation, grantPayload } from './capacity-transfer.js';

export const transferKey = id => `TRANSFER#${id}`;
const copy = row => structuredClone(row);
export function requestTransfer(state, request, at, config = CONFIG) {
  const error = validateTransfer(request, config); if (error) throw Error(error);
  state.transfers ||= {};
  const prior = state.transfers[request.transferId];
  if (prior) {
    if (canonical(transferFields(prior)) !== canonical(transferFields(request))) throw Error('TRANSFER_ID_MISMATCH');
    return { ...copy(prior), retry: true };
  }
  const row = { ...transferFields(request), state: 'REQUESTED', requestedAt: at, history: [{ state: 'REQUESTED', at }] };
  state.transfers[request.transferId] = row; return copy(row);
}
export function commitSurrender(state, id, receipt, grant, at, config = CONFIG) {
  const row = state.transfers?.[id]; if (!row) throw Error('TRANSFER_NOT_FOUND');
  if (validateSurrender(receipt, row, config) || canonical(grant?.payload) !== canonical(grantPayload(row, receipt, config)) || typeof grant.signature !== 'string') throw Error('INVALID_SURRENDER');
  if (row.state !== 'REQUESTED') {
    if (canonical(row.receipt) !== canonical(receipt) || canonical(row.grant) !== canonical(grant)) throw Error('TRANSFER_ID_MISMATCH');
    return { ...copy(row), retry: true };
  }
  row.receipt = copy(receipt); row.grant = copy(grant); row.state = 'GRANT_COMMITTED'; row.grantedAt = at; row.history.push({ state: row.state, at });
  return copy(row);
}
export function completeTransfer(state, id, ack, at) {
  const row = state.transfers?.[id]; if (!row) throw Error('TRANSFER_NOT_FOUND');
  if (validateActivation(ack, row)) throw Error('INVALID_ACTIVATION');
  if (row.state === 'COMPLETED') {
    if (canonical(row.acknowledgement) !== canonical(ack)) throw Error('TRANSFER_ID_MISMATCH');
    return { ...copy(row), retry: true };
  }
  if (row.state !== 'GRANT_COMMITTED') throw Error('GRANT_NOT_COMMITTED');
  row.acknowledgement = copy(ack); row.state = 'COMPLETED'; row.completedAt = at; row.history.push({ state: row.state, at });
  return copy(row);
}
