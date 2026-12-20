import { CONFIG } from '../config.js';
import { canonical } from '../shared.js';

// Explicitly accepted gate implementations, not a client-controlled flag.
export function configuredOnlineRecoveryCapabilities(config){
  if(config?.schema!=='YATRASEAL_V5_DURABLE_DEPARTURES'||!Array.isArray(config.departures)||!Array.isArray(config.connections))return [];
  const originals=config.departures.filter(d=>d.id==='DEMO-WINTER-001'),fixed=CONFIG.departures.find(d=>d.id==='DEMO-WINTER-001');
  if(originals.length!==1||!fixed||originals[0].capacity!==fixed.capacity||originals[0].allocationVersion!==fixed.allocationVersion||canonical(originals[0].gates)!==canonical(fixed.gates)||canonical(originals[0].gateGroups)!==canonical(fixed.gateGroups))return [];
  const defaults=config.departures.filter(d=>d.id==='DEMO-RECOVERY-001');if(defaults.length!==1||!Number.isSafeInteger(defaults[0].recoveryPool)||defaults[0].recoveryPool<1||!Array.isArray(defaults[0].gates)||!defaults[0].gates.some(g=>g.id==='A'))return [];
  return ['DEMO-RECOVERY-001','DEMO-RECOVERY-002'].filter(id=>{
    const rows=config.departures.filter(d=>d.id===id);if(rows.length!==1)return false;const d=rows[0];
    if(!Number.isSafeInteger(d.recoveryPool)||d.recoveryPool<1||!Array.isArray(d.gates)||!d.gates.some(g=>g.id==='A'))return false;
    return id==='DEMO-RECOVERY-001'||config.connections.filter(c=>c.from==='DEMO-WINTER-001'&&c.to===id).length===1;
  });
}
