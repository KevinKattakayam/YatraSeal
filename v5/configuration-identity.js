import { createHash } from 'node:crypto';
import { canonical } from '../shared.js';
import { validateVersionedDepartureConfig } from './versioned-config.js';

export const CONFIGURATION_IDENTITY_SCHEMA = 'YATRASEAL_RECOVERY_CONFIGURATION_IDENTITY';
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
export function configurationIdentity(config, departureId) {
  const validated = validateVersionedDepartureConfig(config);
  if (!validated.departures.some(row => row.id === departureId)) throw Error('CONFIGURATION_DEPARTURE_MISSING');
  return Object.freeze({ schema:CONFIGURATION_IDENTITY_SCHEMA, schemaVersion:1, departureId,
    configurationVersion:validated.version, revision:validated.revision,
    digest:digest(validated) });
}
export function historicalConfiguration(state, identity) {
  if (!identity) throw Error('LEGACY_UNBOUND');
  if (identity.schema !== CONFIGURATION_IDENTITY_SCHEMA || identity.schemaVersion !== 1 || !Number.isSafeInteger(identity.revision)) throw Error('CONFIGURATION_IDENTITY_INVALID');
  const config = state.configurationHistory?.[identity.revision];
  if (!config) throw Error('HISTORICAL_CONFIGURATION_MISSING');
  if (canonical(configurationIdentity(config, identity.departureId)) !== canonical(identity)) throw Error('HISTORICAL_CONFIGURATION_DIGEST_MISMATCH');
  return config;
}
