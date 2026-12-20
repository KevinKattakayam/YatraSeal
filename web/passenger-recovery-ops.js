import { apiFetch, setOperatorCredential, clearOperatorCredential } from '/backend.js';
import { planPassengerRecovery } from '/passenger-recovery.js';
import { verifyRecoveryPlan } from '/passenger-recovery/verify.js';
import { projectDisruptionJourney } from '/disruption-journey.js';
import { evidenceRecommendationState, evidenceSnapshotBinding, projectRecoveryCase, sortRecoveryQueue } from '/recovery-control.js';

const $ = id => document.getElementById(id);
const state = { config: null, departures: null, authenticated: false, eligibility: null, proposal: null, authorization: null, issued: null, handoffOperationId: null };
const operationalRecoveryTarget = id => state.config?.mode === 'sqlite' ? state.config.capabilities?.onlineRecoveryDepartures?.includes(id) === true : state.config?.mode === 'local' && id === 'DEMO-RECOVERY-001';
const status = (id, message, tone = 'neutral') => { const node = $(id); node.textContent = message; node.dataset.tone = tone; renderDisruptionJourney(); };
const safeJSON = async response => { try { return await response.json(); } catch { return {}; } };
const responseError = (body, response) => body.errorCode || body.error || `HTTP ${response.status}`;
const operatorHeaders = { 'content-type': 'application/json' };
const journalPrefix='yatraseal:v2:pending:';
const journalKinds=['authorization','issuance','handoff'];
const onlineModeLabel=document.createElement('label');onlineModeLabel.hidden=true;onlineModeLabel.innerHTML='<input id="onlineOnlyMode" type="checkbox"> Create a new online-only recovery commitment';
const modesNote=document.createElement('p');modesNote.textContent='V3 boarding requires the server. Existing V2 offline use can remain unknown; do not release or reissue those rights. V1 retains its device-clock and offline assumptions. After an unknown result, recover the operation or check assurance before retrying physical boarding. Restored SQLite copies are quarantined: fence all prior writers and reconcile later central and offline evidence before any recovery decision. The service cannot automatically release a restore; consult the local operations procedure.';
const journalStatus=document.createElement('p');journalStatus.id='operatorPendingStatus';journalStatus.setAttribute('role','status');
journalStatus.textContent='Pending operation identifiers stay in this tab session. Closing the tab can discard them; record an unresolved operation ID before closing.';
const abandonPending=document.createElement('button');abandonPending.type='button';abandonPending.textContent='Forget pending operation';
const recoveryTools=document.createElement('details');
recoveryTools.innerHTML='<summary>Recover an operation in another tab</summary><p>Before closing a tab with an unresolved operation, copy its recovery code to a secure place. It contains an operation identifier and request fingerprint, not credentials or passenger details. Only the matching operation is looked up after operator authentication.</p><button id="exportOperationCode" type="button">Show pending recovery code</button><label for="operatorRecoveryCode">Recovery code</label><textarea id="operatorRecoveryCode" rows="3" spellcheck="false"></textarea><button id="importOperationCode" type="button">Recover this operation</button>';
$('operatorAccessForm').after(onlineModeLabel,modesNote,journalStatus,abandonPending,recoveryTools);
const evidenceOutcome=document.createElement('p');evidenceOutcome.id='evidenceVerifiedOutcome';evidenceOutcome.hidden=true;evidenceOutcome.setAttribute('role','status');$('evidenceSearchResult').after(evidenceOutcome);
const evidenceScope=document.createElement('div');evidenceScope.className='ops-form-grid';evidenceScope.innerHTML='<label for="evidenceOriginalDeparture">Original departure<select id="evidenceOriginalDeparture"></select></label><label for="evidenceRecoveryDeparture">Evidence target<select id="evidenceRecoveryDeparture"></select></label>';const evidenceScopeNote=document.createElement('p');evidenceScopeNote.id='evidenceScopeNote';evidenceScopeNote.textContent='Evidence search is advisory. Operational departures are determined by the server; other configured pools remain read-only.';$('prepareEvidenceCandidate').before(evidenceScope,evidenceScopeNote);
function populateEvidenceDepartures(){
  const rows=state.departures?.departures??[],original=$('evidenceOriginalDeparture'),recovery=$('evidenceRecoveryDeparture'),oldOriginal=original.value,oldRecovery=recovery.value;
  const fill=(element,items,previous)=>{element.replaceChildren();if(previous&&!items.some(x=>x[0]===previous))element.dataset.selectionRequired='true';if(element.dataset.selectionRequired==='true'){const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Previously selected departure unavailable; select again';element.append(placeholder);}for(const [value,label] of items){const option=document.createElement('option');option.value=value;option.textContent=label;element.append(option);}if(items.some(x=>x[0]===previous))element.value=previous;};
  fill(original,rows.filter(d=>d.id==='DEMO-WINTER-001').map(d=>[d.id,`${d.id} · supported original`]),oldOriginal);
  fill(recovery,rows.filter(d=>d.id!=='DEMO-WINTER-001'&&((d.recoveryPool??0)>0||state.config?.mode==='local'&&d.id==='DEMO-RECOVERY-001')).map(d=>[d.id,`${d.id} · ${operationalRecoveryTarget(d.id)?'commitment supported':'advisory only'}`]),oldRecovery);
}
function pendingRecord(kind){try{const raw=sessionStorage.getItem(journalPrefix+kind);return raw?JSON.parse(raw):null;}catch{throw Error('OPERATION_JOURNAL_UNAVAILABLE');}}
async function beginOperation(kind,request){
  if(state.config?.mode!=='sqlite')return request;
  const {operationId,...content}=request,bytes=new TextEncoder().encode(JSON.stringify(content));
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
  const previous=pendingRecord(kind);if(previous&&previous.digest!==digest)throw Error('PENDING_OPERATION_CONTENT_CHANGED: recover or explicitly forget the previous operation first');
  const record=previous||{version:1,kind,operationId,digest};
  if(!/^[0-9a-f-]{36}$/i.test(record.operationId)||record.kind!==kind||record.version!==1)throw Error('OPERATION_JOURNAL_INVALID');
  try{sessionStorage.setItem(journalPrefix+kind,JSON.stringify(record));if(sessionStorage.getItem(journalPrefix+kind)!==JSON.stringify(record))throw Error();}catch{throw Error('OPERATION_JOURNAL_UNAVAILABLE: operation was not submitted');}
  journalStatus.textContent=`${kind} operation ${record.operationId} is pending until a durable receipt is confirmed.`;
  return {...content,operationId:record.operationId};
}
function clearOperation(kind){if(state.config?.mode!=='sqlite')return;try{sessionStorage.removeItem(journalPrefix+kind);}catch{throw Error('OPERATION_JOURNAL_UNAVAILABLE');}}
async function recoverPendingOperations(){
  if(state.config?.mode!=='sqlite')return;
  for(const kind of journalKinds){const record=pendingRecord(kind);if(!record)continue;
    const response=await apiFetch(`/api/v2/recovery/operations/${kind}/${encodeURIComponent(record.operationId)}`,{headers:{'x-yatraseal-operation-proof':record.digest}});const result=await safeJSON(response);if(!response.ok)throw Error(responseError(result,response));
    if(result.status==='NOT_FOUND'){journalStatus.textContent=`${kind} ${record.operationId}: no receipt found; the outcome may still be pending. Recreate the identical request to retry, or explicitly forget it.`;continue;}
    if(result.authorizationId&&!onlineModeLabel.hidden)$('onlineOnlyMode').checked=result.onlineOnly===true;
    if(result.authorizationId){$('opsAuthorizationId').value=result.authorizationId;$('opsAuthorizationId').dispatchEvent(new Event('change'));}
    if(result.status==='COMMITTED'&&kind==='authorization'){const authResponse=await apiFetch(`/api/passenger-recovery/authorizations/${encodeURIComponent(result.authorizationId)}`);const authorization=await safeJSON(authResponse);if(!authResponse.ok)throw Error(responseError(authorization,authResponse));state.authorization=authorization;status('recoveryAuthorizationStatus',`${authorization.status} · ${authorization.capacity?.seats??0} committed seat(s).`,'success');}
    if(result.status==='COMMITTED'&&kind==='issuance'){const passResponse=await apiFetch(`/api/passenger-recovery/passes/${encodeURIComponent(result.authorizationId)}`);const passes=await safeJSON(passResponse);if(!passResponse.ok)throw Error(responseError(passes,passResponse));state.issued=passes;$('opsPassOutput').value=JSON.stringify(passes.passes||[],null,2);}
    if(result.status==='COMMITTED'&&kind==='handoff')await refreshHandoffStatus(result.authorizationId);
    clearOperation(kind);
    journalStatus.textContent=`${kind} ${record.operationId}: ${result.status}${result.errorCode?' · '+result.errorCode:''}${result.authorizationId?' · authorization '+result.authorizationId:''}.`;
  }
}
abandonPending.addEventListener('click',()=>{try{const kinds=journalKinds.filter(kind=>pendingRecord(kind));if(!kinds.length){journalStatus.textContent='No pending operation in this tab.';return;}if(!confirm('Forget pending operation identifiers in this tab? A request may already have committed; forgetting cannot undo it.'))return;for(const kind of kinds)clearOperation(kind);journalStatus.textContent='Pending identifiers forgotten. Previously submitted operations may still have committed.';}catch(error){journalStatus.textContent=error.message;}});
$('exportOperationCode').addEventListener('click',()=>{try{requireLocalOperator();const records=journalKinds.map(pendingRecord).filter(Boolean);if(records.length!==1)throw Error('Exactly one pending operation is required to export a code.');$('operatorRecoveryCode').value=JSON.stringify(records[0]);journalStatus.textContent='Recovery code shown. Store it securely; it identifies a specific operation.';}catch(error){journalStatus.textContent=error.message;}});
$('importOperationCode').addEventListener('click',async()=>{try{requireLocalOperator();if(state.config?.mode!=='sqlite')throw Error('UNSUPPORTED_BACKEND_CAPABILITY');const record=JSON.parse($('operatorRecoveryCode').value);if(!record||Object.keys(record).sort().join(',')!=='digest,kind,operationId,version'||record.version!==1||!journalKinds.includes(record.kind)||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record.operationId)||!/^[0-9a-f]{64}$/.test(record.digest))throw Error('INVALID_RECOVERY_CODE');const prior=pendingRecord(record.kind);if(prior&&JSON.stringify(prior)!==JSON.stringify(record))throw Error('A different operation is already pending in this tab.');sessionStorage.setItem(journalPrefix+record.kind,JSON.stringify(record));$('operatorRecoveryCode').value='';await recoverPendingOperations();}catch(error){journalStatus.textContent=`Recovery unavailable: ${error.message}`;}});
const list = value => value.split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
const inputs = ids => Object.fromEntries(ids.map(id => [id, $(id).value]));
const journeyInputIds = ['opsGroupId','opsGroupPolicy','opsOrigin','opsReason','opsAssistance','opsDepartureAssistance','opsReadyAt','opsDepartureAt','opsDeadline','opsMaxWait','opsTravel'];
const journeyInputs = () => JSON.stringify(inputs(journeyInputIds));
const evidenceAssumptionIds=['evidenceGateACost','evidenceGateADelay','evidenceGateBCost','evidenceGateBDelay','evidenceDeadline'];
const evidenceAssumptionInputs=()=>JSON.stringify([inputs(evidenceAssumptionIds),$('evidenceOriginalDeparture').value,$('evidenceRecoveryDeparture').value]);
const currentCaseKey = () => JSON.stringify([journeyInputs(), $('recoveryEntitlements').value,$('evidenceOriginalDeparture').value,$('evidenceRecoveryDeparture').value]);
const trackedCases = new Map();
let snapshotRefreshGeneration = 0;
let evidenceRequestGeneration = 0;
let journeyRequestGeneration = 0;
let optionsRequestGeneration = 0;
const connectedInputIds = ['journeyOriginalStatus','journeyArrivalMin','journeyArrivalMax','journeyTransfer','journeyLaterAt','opsGroupId','opsGroupPolicy','opsOrigin','opsReadyAt','opsDepartureAt','opsDeadline','opsTravel','opsAssistance','opsDepartureAssistance','recoveryEntitlements'];
const connectedBinding = () => JSON.stringify(inputs(connectedInputIds));
const optionInputIds=['optionCostA','optionDelayA','optionCostB','optionDelayB','optionDeadline'];
const optionsBinding=()=>JSON.stringify([connectedBinding(),inputs(optionInputIds)]);
function renderRecoveryOptions(){
  const host=$('optionView'),line=$('optionStatus'),result=state.recoveryOptions;host.replaceChildren();
  if(!result){host.textContent='No option comparison checked.';return;}
  const freshness=optionsBinding()!==state.optionsBinding?'STALE_DECLARATIONS':state.optionsFreshness?.status??'CHECKING';
  const current=freshness==='CURRENT'||freshness==='INCOMPLETE';
  line.textContent=`${current?'READ-ONLY OPTIONS':'DEFERRED'} · ${freshness} · search ${result.status} · case revision ${result.caseSnapshot?.revision?.sequence??'unknown'} · configuration revision ${result.configRevision??'unknown'} · ${state.optionsFreshness?.reasonCode??result.reasonCode??''}`;
  line.dataset.tone=current?'neutral':'warning';
  const rows=current?result.ranked??[]:[];
  if(!rows.length){host.textContent=current?result.reasonCode??'No configured recovery option was established.':'Prior option results are hidden until a fresh comparison.';return;}
  for(const [index,row] of rows.entries()){
    const section=document.createElement('section'),title=document.createElement('strong'),detail=document.createElement('p');
    title.textContent=`Option ${index+1} · ${row.departureId} · ${row.status}`;
    const required=(row.obligations??[]).map(x=>`${x.gateId}/${x.deviceId} epoch ${x.epoch}: signed closure, final checkpoint and no matching admission`).join('; ');
    detail.textContent=`Declared departure minute ${row.departAt??'unknown'}; connection ${row.connectionStatus}; confirmed central rights ${row.confirmedAvailable}, committed ${row.committed}, uncertain gate consumption excluded ${row.uncertainExcluded}. ${row.reasonCodes.join(', ')||'Independent M2 feasibility verified against current accepted evidence.'} ${required?`Required: ${required}.`:''} ${row.bundle?`Assumed shared cost ${row.bundle.declaredCost}; evidence deadline ${new Date(row.bundle.expectedCompletionAt).toISOString()}.`:''} ${row.downstream.length?`Declared downstream links: ${row.downstream.map(x=>`${x.to} ${x.status}`).join(', ')}.`:'No modeled downstream link.'} Group membership, assistance and timetable remain declared. ${row.certificateDigest?`Read-only certificate digest ${row.certificateDigest}.`:''}`;
    section.append(title,detail);host.append(section);
  }
}
async function refreshRecoveryOptions(){
  const result=state.recoveryOptions,generation=++optionsRequestGeneration;
  if(!result?.caseSnapshot||!state.authenticated)return;
  state.optionsFreshness={status:'CHECKING'};renderRecoveryOptions();
  try{const response=await apiFetch('/api/v5/journey/validate',{method:'POST',headers:operatorHeaders,body:JSON.stringify({caseSnapshot:result.caseSnapshot})}),body=await safeJSON(response);
    if(generation!==optionsRequestGeneration||result!==state.recoveryOptions)return;
    state.optionsFreshness=response.ok?{status:body.status,reasonCode:body.reasonCode??null}:{status:'UNSUPPORTED',reasonCode:responseError(body,response)};
  }catch(error){if(generation!==optionsRequestGeneration||result!==state.recoveryOptions)return;state.optionsFreshness={status:'UNSUPPORTED',reasonCode:error.message};}
  renderRecoveryOptions();
}
function renderConnectedJourney() {
  const host=$('journeyView'), line=$('journeyStatus'), result=state.connectedJourney;
  host.replaceChildren();
  if (!result) { host.textContent='No journey snapshot checked.'; return; }
  const declarationChanged=connectedBinding()!==state.connectedJourneyBinding;
  const freshness=declarationChanged?'STALE_DECLARATIONS':state.connectedJourneyFreshness?.status??'CHECKING';
  const current=freshness==='CURRENT'||freshness==='INCOMPLETE';
  line.textContent=`${current?'READ-ONLY JOURNEY': 'DEFERRED'} · ${freshness} · case revision ${result.snapshot?.caseSnapshot?.revision?.sequence ?? 'unknown'} · configuration revision ${result.snapshot?.configRevision??'unknown'} · ${state.connectedJourneyFreshness?.reasonCode ?? (freshness==='INCOMPLETE'?'Offline gate evidence may be pending':'')}${state.connectedJourneyFreshness?.checkedAt ? ` · checked ${state.connectedJourneyFreshness.checkedAt}` : ''}`;
  line.dataset.tone=current?'neutral':'warning';
  const add=(heading,detail)=>{const section=document.createElement('section'),title=document.createElement('strong'),body=document.createElement('p');title.textContent=heading;body.textContent=detail;section.append(title,body);host.append(section);};
  if (!result.snapshot) { add('No supported snapshot',result.reasonCode??'Unknown');return; }
  const snapshot=result.snapshot;
  add('Group and evidence',`${snapshot.groups.map(g=>`${g.id}: ${g.passengerIds.join(', ')} · ${g.policy} · assistance ${g.requiredAssistance.join(', ')||'none'} · DECLARED`).join('; ')}. Signed original outcomes: ${snapshot.entitlements.map(e=>`${e.passengerId} ${e.status}`).join(', ')||'UNKNOWN'}.`);
  for(const row of snapshot.graph.connections) add(`${row.from} → ${row.to} · ${current?row.status:'STALE'}`,`Arrival plus ${row.minTransfer} minute transfer: ${row.earliestReadyAt ?? 'unknown'}–${row.latestReadyAt ?? 'unknown'}; ${row.reasonCode??'declared timetable comparison'}.`);
  for(const row of snapshot.departures) add(`${row.departureId} · ${row.status}`,row.capacity?`Physical ${row.capacity.physicalTotal}; gate-owned ${row.capacity.gateOwned}; recovery pool ${row.capacity.recoveryPoolConfigured}; committed ${row.capacity.recoveryCommitted}; centrally available ${row.capacity.centralRecoveryAvailable}; possible unseen gate admissions ${row.capacity.uncertainGateConsumption}. Ownership conserved: ${row.capacity.conserved}.`:`Central recovery capacity UNKNOWN · ${row.reasonCode}`);
  for(const row of snapshot.graph.alternatives) add(`${row.groupId} on ${row.departureId} · ${current?row.status:'STALE'}`,`${row.reasonCodes.join(', ')||'No modeled blocker; advisory only'} · confirmed central recovery ${row.confirmedCapacity ?? 'UNKNOWN'}; uncertain rights excluded ${row.uncertainCapacityExcluded ?? 'UNKNOWN'}.`);
}
async function refreshConnectedJourney() {
  const result=state.connectedJourney, generation=++journeyRequestGeneration;
  if (!result?.snapshot?.caseSnapshot || !state.authenticated) return;
  state.connectedJourneyFreshness={status:'CHECKING'};renderConnectedJourney();
  try {
    const response=await apiFetch('/api/v5/journey/validate',{method:'POST',headers:operatorHeaders,body:JSON.stringify({caseSnapshot:result.snapshot.caseSnapshot})});
    const body=await safeJSON(response);
    if(generation!==journeyRequestGeneration||result!==state.connectedJourney)return;
    state.connectedJourneyFreshness=response.ok?{status:body.status,reasonCode:body.reasonCode??null,checkedAt:new Date().toISOString()}:{status:'UNSUPPORTED',reasonCode:responseError(body,response)};
  }catch(error){if(generation!==journeyRequestGeneration||result!==state.connectedJourney)return;state.connectedJourneyFreshness={status:'UNSUPPORTED',reasonCode:error.message};}
  renderConnectedJourney();
}
let activeCaseRefresh=null;
function refreshCaseSnapshot() {
  const snapshot=state.caseSnapshot;if(!snapshot||!state.authenticated)return Promise.resolve();
  if(activeCaseRefresh?.snapshot===snapshot)return activeCaseRefresh.promise;
  const generation=++snapshotRefreshGeneration;
  const promise=(async()=>{
    state.caseFreshness={status:'CHECKING',reasonCode:'REVALIDATING_REPOSITORY_REVISION'};renderDisruptionJourney();
    try{
      const response=await apiFetch('/api/v4/case-snapshot/validate',{method:'POST',headers:operatorHeaders,body:JSON.stringify({snapshot})}),result=await safeJSON(response);
      if(generation!==snapshotRefreshGeneration||snapshot!==state.caseSnapshot)return;
      state.caseFreshness=response.ok?{status:result.status,reasonCode:result.reasonCode??null,changedSources:result.changedSources??[],checkedAt:new Date().toISOString()}:{status:'UNSUPPORTED',reasonCode:responseError(result,response)};
    }catch(error){if(generation!==snapshotRefreshGeneration||snapshot!==state.caseSnapshot)return;state.caseFreshness={status:'UNSUPPORTED',reasonCode:error.message};}
    if(state.evidenceVerification?.status==='VERIFIED'){const line=$('evidenceSearchStatus'),current=state.caseFreshness?.status==='CURRENT';line.textContent=current?'VERIFIED · Signed evidence and repository revision checked':`DEFERRED · ${state.caseFreshness?.reasonCode??state.caseFreshness?.status??'Snapshot unavailable'}; recompute before an operational step`;line.dataset.tone=current?'success':'warning';}
    renderDisruptionJourney();
  })();
  activeCaseRefresh={snapshot,promise};promise.finally(()=>{if(activeCaseRefresh?.promise===promise)activeCaseRefresh=null;});return promise;
}
function renderControlCenter(entitlements, eligibilityCurrent, searchCurrent, verificationCurrent) {
  const key = currentCaseKey();
  const ownOperation = state.authorizationCaseKey === key;
  const ownHandoff = state.handoffCaseKey === key;
  const ownAssurance = state.assuranceCaseKey === key;
  const result = projectRecoveryCase({ groupId:$('opsGroupId').value.trim(), groupPolicy:$('opsGroupPolicy').value,
    assistance:list($('opsAssistance').value), departureAt:$('opsDepartureAt').value === '' ? null : Number($('opsDepartureAt').value), deadline:$('opsDeadline').value === '' ? null : Number($('opsDeadline').value),
    entitlements, eligibility:state.eligibility, eligibilityCurrent, evidenceComplete:!state.caseSnapshot||state.caseFreshness?.status==='CURRENT',recoveryDepartureId:$('evidenceRecoveryDeparture').value||null,operationalTarget:operationalRecoveryTarget($('evidenceRecoveryDeparture').value),
    capacity:state.authenticated ? (searchCurrent&&state.evidenceSearchResult?.recoveryCapacity||(state.currentCapacity?.departureId===$('evidenceRecoveryDeparture').value?state.currentCapacity:null)) : null,
    search:searchCurrent ? state.evidenceSearchResult : null, verification:state.evidenceVerification, verificationCurrent,
    authorization:ownOperation ? state.authorization : null, issued:ownOperation && state.issued?.authorizationId === state.authorization?.authorizationId ? state.issued : null,
    handoff:ownHandoff ? state.handoffStatus : null,handoffCheckedAt:ownHandoff?state.handoffCheckedAt:null, assurance:ownAssurance ? state.assuranceReport : null,assuranceCheckedAt:ownAssurance?state.assuranceCheckedAt:null });
  state.currentCaseProjection = result;
  const binding = JSON.stringify([journeyInputs(),entitlements.map(row => row?.envelope?.payload?.passId ?? null).sort(),$('evidenceOriginalDeparture').value,$('evidenceRecoveryDeparture').value]);
  state.currentCaseBinding = binding;
  const facts = $('caseFacts'); facts.replaceChildren();
  const entries = [['Case scope',`${result.caseId || 'Unspecified'} · page session only`],['Original',result.originalDepartureId || 'Unknown'],
    ['Evidence target',result.recoveryDepartureId?`${result.recoveryDepartureId} · ${operationalRecoveryTarget(result.recoveryDepartureId)?'commitment supported after recheck':'advisory only; commitment unsupported'}`:'Unknown · select a configured departure'],['Snapshot revision',state.caseSnapshot ? `${state.caseSnapshot.revision?.sequence ?? 'unknown'} · ${state.caseSnapshot.revision?.digest?.slice(0,12) ?? 'unknown'}` : 'Not established'],['Snapshot freshness',state.caseFreshness ? `${state.caseFreshness.status}${state.caseFreshness.reasonCode ? ` · ${state.caseFreshness.reasonCode}` : ''}${state.caseFreshness.changedSources?.length ? ` · changed ${state.caseFreshness.changedSources.join(', ')}` : ''}${state.caseFreshness.checkedAt ? ` · checked ${state.caseFreshness.checkedAt}` : ''}` : 'Not checked'],['Declared departure',Number.isSafeInteger(result.declaredDepartureAt) ? `Relative minute ${result.declaredDepartureAt} · DECLARED` : 'Unknown'],['Members',result.members.length ? result.members.join(', ') : 'No signed originals entered'],
    ['Group',`${result.groupPolicy} · DECLARED`],['Assistance',result.declaredAssistance.length ? `${result.declaredAssistance.join(', ')} · DECLARED` : 'None declared'],
    ['Deadline',Number.isSafeInteger(result.declaredDeadline) ? `Relative minute ${result.declaredDeadline} · DECLARED` : 'Unknown'],
    ['Configuration revision',state.departures?.revision != null ? `${state.departures.revision} · last loaded central configuration` : 'Unknown or unversioned'],
    ['Store and quarantine',state.config?.mode==='sqlite'?'SQLite service running · quarantine marker checked on open; other writers and offline evidence are not fenced':state.config?.mode==='aws'?'AWS recovery unsupported':'Local JSON or backend status unknown'],
    ['Confirmed recovery available',result.pool ? `${result.pool.available} of ${result.pool.total} · ${searchCurrent && state.evidenceSearchResult?.recoveryCapacity ? 'central value from selected-departure evidence snapshot' : `central value at last check${state.capacityCheckedAt ? ` (${state.capacityCheckedAt})` : ''}`}; transaction rechecks` : 'Unknown; authenticated repository check required'],
    ['Existing recovery commitments',result.pool ? `${result.pool.committed} · central value at last check` : 'Unknown'],
    ['Uncertain original rights','Unknown quantity · excluded from recovery availability']];
  for (const [name,value] of entries) { const wrapper=document.createElement('div'),term=document.createElement('dt'),detail=document.createElement('dd');term.textContent=name;detail.textContent=value;wrapper.append(term,detail);facts.append(wrapper); }
  const conflictingCase = trackedCases.has(result.caseId) && trackedCases.get(result.caseId).binding !== binding;
  $('caseNextAction').textContent=conflictingCase ? 'CASE ID CONFLICT · This name is already tracked with different declared needs or original entitlement references. Choose a new case ID; the old row remains an historical observation.' : `${result.queue.replaceAll('_',' ')} · ${result.reason}`;
  const timeline=$('caseTimeline');timeline.replaceChildren();
  if (!result.timeline.length) { const item=document.createElement('li');item.textContent='No accepted case evidence loaded. Declared inputs are not verified facts.';timeline.append(item); }
  for (const row of result.timeline) { const item=document.createElement('li'),title=document.createElement('strong'),detail=document.createElement('small');title.textContent=`${row.kind.replaceAll('_',' ')} · ${row.label}`;detail.textContent=[row.source,row.deviceId && `device ${row.deviceId}`,row.keyId && `key ${row.keyId}`,row.epoch && `epoch ${row.epoch}`,row.revision && `revision ${row.revision}`,row.references?.length && `refs ${row.references.join(', ')}`,row.at].filter(Boolean).join(' · ');item.append(title,detail);timeline.append(item); }
  if (trackedCases.has(result.caseId) && !conflictingCase) trackedCases.set(result.caseId,{ ...result, binding, observedAt:new Date().toISOString() });
  const queue=$('caseQueue');queue.replaceChildren();const rows=sortRecoveryQueue([...trackedCases.values()],$('caseQueueSort').value);
  if (!rows.length) queue.textContent='No case tracked in this page session.';
  for (const row of rows) { const line=document.createElement('div'),name=document.createElement('strong'),detail=document.createElement('span');name.textContent=row.caseId || 'Unnamed case';detail.textContent=`${row.queue.replaceAll('_',' ')} · ${row.reason} Deadline ${Number.isSafeInteger(row.declaredDeadline)?`minute ${row.declaredDeadline}`:'unknown'} · assistance ${row.declaredAssistance.length?row.declaredAssistance.join(', '):'none declared'} · observed ${row.observedAt}. Refresh only the active case; other rows are historical page observations.`;line.append(name,detail);queue.append(line); }
}
function renderDisruptionJourney() {
  let entitlements = []; try { const parsed = JSON.parse($('recoveryEntitlements').value); if (Array.isArray(parsed)) entitlements = parsed; } catch {}
  const eligibilityCurrent = state.authenticated && state.eligibilityEntitlementsText === $('recoveryEntitlements').value && (!state.caseSnapshot || !!state.eligibilitySnapshotBinding && state.eligibilitySnapshotBinding===evidenceSnapshotBinding(state.caseSnapshot) && ['CURRENT','INCOMPLETE'].includes(state.caseFreshness?.status));
  const evidenceDeclarationsMatch = state.evidenceCandidateText === $('evidenceCandidate').value
    && state.evidenceEntitlementsText === $('recoveryEntitlements').value && state.evidenceInputsSnapshot === journeyInputs()
    && state.evidenceAssumptionSnapshot === evidenceAssumptionInputs();
  const evidenceState=evidenceRecommendationState({hasSearch:!!state.evidenceSearchId,declarationsMatch:evidenceDeclarationsMatch,snapshotStatus:state.caseFreshness?.status,snapshotMatches:!!state.evidenceSearchSnapshotBinding&&state.evidenceSearchSnapshotBinding===evidenceSnapshotBinding(state.caseSnapshot)});
  const searchCurrent = evidenceState === 'CONDITIONAL';
  // A newly rechecked snapshot can establish an outcome without making the
  // older conditional acquisition recommendation current again.
  const verificationCurrent = evidenceDeclarationsMatch && !!state.evidenceVerification && !!state.evidenceVerifiedSnapshotBinding && state.evidenceVerifiedSnapshotBinding===evidenceSnapshotBinding(state.caseSnapshot) && (state.caseFreshness?.status === 'CURRENT' || state.caseFreshness?.status === 'INCOMPLETE' && state.evidenceVerification.reasonCode === 'ORIGINAL_ENTITLEMENT_CONSUMED');
  evidenceOutcome.hidden=!verificationCurrent;
  if(verificationCurrent)evidenceOutcome.textContent=state.evidenceVerification.reasonCode==='ORIGINAL_ENTITLEMENT_CONSUMED'?'ACCEPTED EVIDENCE · Original entitlement consumed; recovery remains deferred. Other offline evidence can still be unknown.':state.evidenceVerification.status==='VERIFIED'?`VERIFIED ADVISORY · Accepted signed evidence and independent constraints were rechecked for ${$('evidenceRecoveryDeparture').value}; no capacity is reserved.${operationalRecoveryTarget($('evidenceRecoveryDeparture').value)?'':' Commitment is unsupported for this target.'}`:`DEFERRED · ${state.evidenceVerification.reasonCode??'Evidence remains incomplete.'}`;
  if(state.evidenceSearchId){
    $('evidenceSearchResult').hidden=!searchCurrent;
    $('verifyRecoveryEvidence').disabled=!state.authenticated||!evidenceDeclarationsMatch;
    if(!searchCurrent&&!verificationCurrent){$('evidenceSearchStatus').textContent=(evidenceState==='STALE_DECLARATIONS'?'STALE · Declared evidence assumptions or case inputs changed; run a fresh search.':'STALE OR UNKNOWN · Repository evidence or configuration needs rechecking; conditional options are hidden.')+(state.evidenceLastError?` Recheck unavailable: ${state.evidenceLastError}`:'');$('evidenceSearchStatus').dataset.tone='warning';}
    else if(searchCurrent&&$('evidenceSearchStatus').textContent.startsWith('STALE')){$('evidenceSearchStatus').textContent='Conditional evidence options only · accepted evidence must still be independently rechecked';$('evidenceSearchStatus').dataset.tone='neutral';}
  }else $('evidenceSearchResult').hidden=false;
  const view = projectDisruptionJourney({ departures:state.departures, entitlements, eligibility:state.eligibility,
    eligibilityCurrent, capacitySnapshot:state.authenticated ? state.currentCapacity : null,
    search:searchCurrent ? state.evidenceSearchResult : null, verification:state.evidenceVerification, verificationCurrent:verificationCurrent&&$('evidenceRecoveryDeparture').value==='DEMO-RECOVERY-001',
    authorization:state.authorizationCaseKey === currentCaseKey() ? state.authorization : null,
    issued:state.authorizationCaseKey === currentCaseKey() && state.issued?.authorizationId === state.authorization?.authorizationId ? state.issued : null });
  $('disruptionOriginal').textContent = view.originalDepartureId ? `${view.originalDepartureId}${view.originalConfigured ? '' : ' · configuration unavailable'}` : 'Awaiting one set of signed originals';
  $('disruptionOriginalEvidence').textContent = !view.passengerIds.length ? 'Enter signed synthetic passes below; no family identity is established.'
    : `${view.passengerIds.length} declared member(s) · ${$('opsGroupPolicy').value} policy · original entitlement ${view.originalStatus} at last check.`;
  $('disruptionRecovery').textContent = view.recoveryDepartureId ?? 'Recovery departure unavailable';
  $('disruptionCapacity').textContent = view.capacity ? `${view.capacity.total} total seats · ${view.capacity.ordinaryGateAllocation} ordinary gate-owned · ${view.capacity.recoveryPool} dedicated recovery · ${view.capacity.committed} committed · ${view.capacity.available} available. ${view.capacity.eligible ? 'Pool eligible at last check.' : 'Pool ineligible.'}` : 'Confirmed central recovery availability unknown until an authenticated repository check.';
  $('disruptionEvidence').textContent = view.gateObligations.length ? `Conditional signed evidence from Gate ${view.gateObligations.join(' and Gate ')}` : 'No supported evidence bundle loaded';
  $('disruptionDecision').textContent = view.outcome === 'VERIFIED_ADVISORY' ? 'Last independent recheck found the declared assignment feasible. Recheck before any operational step; no seat is reserved.'
    : view.outcome === 'CONSUMED' ? 'Accepted admission evidence shows an original entitlement was consumed; this group cannot use that recovery proposal.'
      : 'Deferred until required accepted facts and current revisions support independent verification.';
  const label = view.outcome === 'VERIFIED_ADVISORY' ? 'VERIFIED ADVISORY · LAST CHECK' : view.outcome;
  $('disruptionOutcome').textContent = label; $('disruptionOutcome').dataset.tone = view.outcome === 'VERIFIED_ADVISORY' ? 'success' : 'warning';
  $('disruptionOperation').textContent = view.authorizationStatus ? `Last authorization: ${view.authorizationStatus}` : 'No authorization committed';
  $('disruptionIssued').textContent = view.issuedPassCount !== null ? `${view.issuedPassCount} pass(es) issued for the last committed operation. Issuance is not boarding.` : 'Pass issuance, device handoff and gate boarding are separate explicit actions below.';
  renderControlCenter(entitlements, eligibilityCurrent, searchCurrent, verificationCurrent);
}
function setControls() {
  const local = ['local','sqlite'].includes(state.config?.mode) && state.config.capabilities?.passengerRecoveryAuthorization === true;
  const auth = state.authenticated && local;
  onlineModeLabel.hidden=!(state.config?.mode==='sqlite'&&state.config.capabilities?.onlineRecovery===true);
  for (const id of ['checkRecoveryEligibility','prepareRecoveryPlan','authorizeRecoveryPlan','issueRecoveryPasses','loadIssuedRecoveryPasses','loadRecoveryDevices','handoffRecoveryPasses','refreshRecoveryHandoff','refreshRecoveryAssurance','searchRecoveryEvidence','prepareEvidenceCandidate']) $(id).disabled = !auth;
  for(const id of ['analyzeConnectedJourney','compareRecoveryOptions'])$(id).disabled=!(state.authenticated&&(local||state.config?.mode==='sqlite'&&state.config.capabilities?.v5ReadOnlyJourney===true));
  if (!auth) $('verifyRecoveryEvidence').disabled = true;
  $('operatorLogout').disabled = !state.authenticated;
  $('recoveryCapability').textContent = state.config?.mode === 'aws' ? 'AWS · ADVANCED RECOVERY DISABLED' : state.config?.mode==='sqlite'&&local?(state.config.capabilities.onlineRecovery?'LOCAL SQLITE · ONLINE-ONLY RECOVERY AVAILABLE; V2 OFFLINE BOARDING BLOCKED WITHOUT TRUSTED TIME':'LOCAL SQLITE · AUTHORIZATION, ISSUANCE AND HANDOFF AVAILABLE; V2 BOARDING BLOCKED WITHOUT TRUSTED TIME'):local ? 'LOCAL · OPERATIONAL RECOVERY AVAILABLE' : 'RECOVERY CAPABILITY UNAVAILABLE';
  $('recoveryCapability').dataset.tone = local&&state.config?.mode!=='sqlite' ? 'success' : 'warning';
}
function renderCapacity(capacity) {
  const host = $('recoveryCapacity'); host.replaceChildren();
  const departure = state.departures?.departures?.find(row => row.id === capacity?.departureId);
  const gateAllocations = departure?.gates?.map(gate => `Gate ${gate.id} ${gate.allocation}`).join(' · ') ?? 'Unavailable';
  const rows = [
    ['Recovery departure', capacity?.departureId ?? 'Unknown'],
    ['Total departure capacity', Number.isSafeInteger(departure?.capacity) ? `${departure.capacity} seats` : 'Unavailable'],
    ['Ordinary gate allocation', gateAllocations],
    ['Dedicated recovery pool', Number.isSafeInteger(capacity?.capacity) ? `${capacity.capacity} seats` : 'Unavailable'],
    ['Committed recovery capacity', Number.isSafeInteger(capacity?.committed) ? `${capacity.committed} seats` : 'Unavailable'],
    ['Available recovery capacity', Number.isSafeInteger(capacity?.available) ? `${capacity.available} seats` : 'Unavailable'],
    ['Eligibility', capacity?.eligible === true ? 'Eligible' : capacity?.eligible === false ? (capacity.reasonCodes || []).join(', ') || 'Ineligible' : 'Unknown'],
    ['Ownership check', capacity?.conserved === true ? 'Conserved' : capacity?.conserved === false ? 'Inconsistent' : 'Unknown']
  ];
  for (const [term, value] of rows) { const row = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = term; dd.textContent = value; row.append(dt, dd); host.append(row); }
  renderDisruptionJourney();
}
async function refreshCapacity() {
  requireLocalOperator();
  if (state.config?.mode==='sqlite') { const configResponse = await apiFetch('/api/v5/config', { headers:operatorHeaders, cache:'no-store' }); if (!configResponse.ok) throw Error(`Departure configuration HTTP ${configResponse.status}`); state.departures = (await configResponse.json()).configuration; }
  else if (!state.departures) { const configResponse = await fetch('/api/config', { cache: 'no-store' }); if (!configResponse.ok) throw Error(`Departure configuration HTTP ${configResponse.status}`); state.departures = await configResponse.json(); }
  populateEvidenceDepartures();const selectedRecovery=$('evidenceRecoveryDeparture').value || 'DEMO-RECOVERY-001';const response = await apiFetch('/api/passenger-recovery/eligibility', { method: 'POST', headers: operatorHeaders, body: JSON.stringify({ entitlements: [], recoveryDepartureId:selectedRecovery }) });
  const body = await safeJSON(response); if (!response.ok || body.accepted !== true) throw Error(responseError(body, response));
  if(selectedRecovery!==($('evidenceRecoveryDeparture').value || 'DEMO-RECOVERY-001') || body.recoveryDepartureId!==selectedRecovery)throw Error('Recovery departure changed during capacity refresh; recheck.');state.currentCapacity = body.capacity; state.capacityCheckedAt=new Date().toISOString(); renderCapacity(body.capacity); return body.capacity;
}
function showJSON(id, value) { $(id).textContent = JSON.stringify(value, null, 2); }
function requireLocalOperator() {
  if (!state.authenticated) throw Error('OPERATOR_AUTHORIZATION_REQUIRED');
  if (!['local','sqlite'].includes(state.config?.mode) || !state.config.capabilities?.passengerRecoveryAuthorization) throw Error('UNSUPPORTED_BACKEND_CAPABILITY');
}
function requireReadOnlyJourneyOperator(){
  if(!state.authenticated)throw Error('OPERATOR_AUTHORIZATION_REQUIRED');
  if(state.config?.mode!=='local'&&!(state.config?.mode==='sqlite'&&state.config.capabilities?.v5ReadOnlyJourney))throw Error('UNSUPPORTED_BACKEND_CAPABILITY');
}
function parseEntitlements() {
  let rows; try { rows = JSON.parse($('recoveryEntitlements').value); } catch { throw Error('Enter a valid JSON array of signed entitlements.'); }
  if (!Array.isArray(rows) || !rows.length || rows.length > 20) throw Error('Provide 1 to 20 signed synthetic entitlements.');
  const ids = rows.map(row => row?.passengerId);
  if (ids.some(id => typeof id !== 'string' || !/^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/.test(id)) || new Set(ids).size !== ids.length || rows.some(row => !row.envelope?.payload || typeof row.envelope.signature !== 'string')) throw Error('Each unique PAX identifier must have a signed original envelope.');
  const original = new Set(rows.map(row => row.envelope.payload.departureId));
  if (original.size !== 1 || ![...original][0]) throw Error('A single assignment group must share one original departure.');
  return rows;
}
async function loadBackend() {
  try {
    const response = await fetch('/api/backend-config', { cache: 'no-store' });
    state.config = response.ok ? await response.json() : null;
  } catch { state.config = null; }
  try { const response = await fetch('/api/config', { cache: 'no-store' }); state.departures = response.ok ? await response.json() : null; } catch { state.departures = null; }
  populateEvidenceDepartures();setControls();
  if (state.config?.mode === 'aws') status('operatorAccessStatus', 'AWS backend detected. Advanced recovery authorization, issuance, handoff and recovery reconciliation are disabled.', 'warning');
  else if (!state.config?.operatorConfigured) status('operatorAccessStatus', 'Local operator access is not configured. Start the server with YATRASEAL_OPERATOR_TOKEN (24 or more characters). Public advisory planning remains available.', 'warning');
  else status('operatorAccessStatus', 'Local operator access is configured. Validate your credential for this page.', 'neutral');
}
$('operatorAccessForm').addEventListener('submit', async event => {
  event.preventDefault();
  const credential = $('operatorCredential').value;
  $('operatorCredential').value = '';
  try {
    setOperatorCredential(credential);
    const response = await apiFetch('/api/operator/access', { headers: { 'cache-control': 'no-store' } });
    const body = await safeJSON(response);
    if (!response.ok || body.authenticated !== true) throw Error(responseError(body, response));
    state.authenticated = true;
    state.currentCapacity = null;
    status('operatorAccessStatus', state.config?.mode === 'aws' ? 'Operator authenticated. Passenger recovery operations are disabled on AWS.' : `Authenticated as ${body.role} for this page session. Credential remains in memory only.`, state.config?.mode === 'aws' ? 'warning' : 'success');
    setControls();
    try { await recoverPendingOperations(); } catch(error) { journalStatus.textContent=`Pending operation recovery unavailable: ${error.message}`; }
    if (['local','sqlite'].includes(state.config?.mode)) try { await refreshCapacity(); } catch (error) { status('recoveryEligibilityStatus', `Current recovery pool unavailable: ${error.message}`, 'warning'); }
  } catch (error) {
    clearOperatorCredential(); state.authenticated = false; setControls();
    status('operatorAccessStatus', `Operator access denied: ${error.message}`, 'danger');
  }
});
$('operatorLogout').addEventListener('click', () => {
  clearOperatorCredential(); state.authenticated = false; state.eligibility = null; state.eligibilityEntitlementsText = null; state.currentCapacity = null; state.proposal = null; state.authorization = null; state.issued = null; state.handoffOperationId = null;
  $('recoveryEntitlements').value = ''; $('opsAuthorizationId').value = ''; $('opsPassOutput').value = '';
  renderCapacity(null); $('recoveryEligibilityRows').replaceChildren(); $('recoveryPlanResult').textContent = 'No operational proposal prepared.'; $('recoveryAssuranceResult').textContent = 'Central recovery status is unknown until loaded.';
  evidenceRequestGeneration++; snapshotRefreshGeneration++; state.caseSnapshot = null; state.caseFreshness = null;
  journeyRequestGeneration++;state.connectedJourney=null;state.connectedJourneyFreshness=null;state.connectedScenario=null;renderConnectedJourney();
  optionsRequestGeneration++;state.recoveryOptions=null;state.optionsFreshness=null;renderRecoveryOptions();
  state.evidenceSearchId = null; state.evidenceCandidateText = null; state.evidenceEntitlementsText = null; state.evidenceInputsSnapshot = null; state.preparedEvidenceInputsSnapshot = null; state.evidenceSearchResult = null; state.evidenceVerification = null; state.authorizationCaseKey = null; state.handoffStatus = null; state.handoffCaseKey = null; state.assuranceReport = null; state.assuranceCaseKey = null; trackedCases.clear(); $('evidenceCandidate').value = ''; $('evidenceSearchResult').textContent = 'Operator access cleared. No evidence result retained in this page.';
  $('operatorRecoveryCode').value='';journalStatus.textContent='Credentials cleared. Pending operation identifiers remain in this tab until recovered, forgotten, or the tab session ends.';
  status('operatorAccessStatus', 'Operator access cleared from this page memory.', 'neutral'); status('recoveryEligibilityStatus', 'No eligibility check has run.'); status('recoveryAuthorizationStatus', 'No authorization submitted.'); status('recoveryHandoffStatus', 'No handoff status loaded.'); setControls();
});
$('checkRecoveryEligibility').addEventListener('click', async () => {
  try {
    requireLocalOperator(); state.proposal = null; state.authorization = null; state.issued = null;
    const entitlements = parseEntitlements(),requestedEntitlementsText=$('recoveryEntitlements').value,requestedRecoveryDeparture=$('evidenceRecoveryDeparture').value; if(!requestedRecoveryDeparture) throw Error('Select a configured recovery departure.'); status('recoveryEligibilityStatus', 'Checking signed original entitlement evidence and current recovery ownership…'); renderCapacity(null);
    const response = await apiFetch('/api/passenger-recovery/eligibility', { method: 'POST', headers: operatorHeaders, body: JSON.stringify({ entitlements,recoveryDepartureId:requestedRecoveryDeparture }) }); const body = await safeJSON(response);
    if (!response.ok || body.accepted !== true) throw Error(responseError(body, response));
    if (body.caseSnapshot) { snapshotRefreshGeneration++; state.caseSnapshot = body.caseSnapshot; state.caseFreshness = { status:'CHECKING', reasonCode:'REVALIDATING_ELIGIBILITY_SNAPSHOT' }; }
    if (state.caseSnapshot) { await refreshCaseSnapshot(); if (!['CURRENT','INCOMPLETE'].includes(state.caseFreshness?.status)) throw Error(`Case snapshot ${state.caseFreshness?.status ?? 'UNSUPPORTED'}; recheck evidence before planning.`); }
    if(requestedRecoveryDeparture!==$('evidenceRecoveryDeparture').value||body.recoveryDepartureId!==requestedRecoveryDeparture||requestedEntitlementsText!==$('recoveryEntitlements').value||body.caseSnapshot&&evidenceSnapshotBinding(body.caseSnapshot)!==evidenceSnapshotBinding(state.caseSnapshot))throw Error('Selected departure, signed originals or case snapshot changed during eligibility; recheck evidence.');
    state.eligibility = body; state.eligibilityEntitlementsText = requestedEntitlementsText; state.eligibilitySnapshotBinding=evidenceSnapshotBinding(body.caseSnapshot);state.currentCapacity = body.capacity; state.capacityCheckedAt=new Date().toISOString(); renderCapacity(body.capacity);
    const rows = $('recoveryEligibilityRows'); rows.replaceChildren();
    for (const row of body.entitlements || []) { const item = document.createElement('p'); item.textContent = `${row.passengerId}: ${row.status}${row.reasonCodes?.length ? ` · ${row.reasonCodes.join(', ')}` : ''}`; item.dataset.tone = row.status === 'PROVABLY_INACTIVE' ? 'success' : 'warning'; rows.append(item); }
    const selectedTarget=$('evidenceRecoveryDeparture').value,commitTarget=operationalRecoveryTarget(selectedTarget)&&(selectedTarget==='DEMO-RECOVERY-001'||$('onlineOnlyMode').checked&&!onlineModeLabel.hidden);const eligible = commitTarget&&(!state.caseSnapshot || state.caseFreshness?.status==='CURRENT') && body.capacity?.eligible === true && body.capacity.available > 0 && (body.entitlements || []).length === entitlements.length && body.entitlements.every(row => row.status === 'PROVABLY_INACTIVE');
    status('recoveryEligibilityStatus', !commitTarget?'Selected target is unsupported or requires online-only mode; no commitment is available.':eligible ? 'All submitted originals are PROVABLY_INACTIVE; confirmed recovery capacity is available. This is eligibility evidence, not a reservation.' : 'Authorization is unavailable: evidence is unresolved or confirmed recovery capacity is not sufficient.', eligible ? 'success' : 'warning');
    $('prepareRecoveryPlan').disabled = !eligible; $('authorizeRecoveryPlan').disabled = true;
  } catch (error) { state.eligibility = null; state.eligibilityEntitlementsText = null; $('prepareRecoveryPlan').disabled = true; status('recoveryEligibilityStatus', `Eligibility check failed: ${error.message}`, 'danger'); }
});
$('prepareRecoveryPlan').addEventListener('click', () => {
  try {
    if(!operationalRecoveryTarget($('evidenceRecoveryDeparture').value)||$('evidenceRecoveryDeparture').value!=='DEMO-RECOVERY-001'&&(!$('onlineOnlyMode').checked||onlineModeLabel.hidden))throw Error('Selected target is unsupported or requires online-only mode.');
    requireLocalOperator(); if (!state.eligibility?.capacity?.eligible || state.eligibilityEntitlementsText !== $('recoveryEntitlements').value || state.caseSnapshot && (state.caseFreshness?.status !== 'CURRENT'||!state.eligibilitySnapshotBinding||state.eligibilitySnapshotBinding!==evidenceSnapshotBinding(state.caseSnapshot))) throw Error('Signed originals changed, case snapshot stale, or eligibility unavailable; recheck authoritative evidence first.');
    const entitlements = parseEntitlements(), x = inputs(['opsGroupId','opsGroupPolicy','opsOrigin','opsReason','opsReadyAt','opsDepartureAt','opsDeadline','opsMaxWait','opsTravel']);
    if (!x.opsOrigin || !x.opsGroupId || [x.opsReadyAt,x.opsDepartureAt,x.opsDeadline,x.opsMaxWait,x.opsTravel].some(v => v === '' || !Number.isFinite(Number(v)) || Number(v) < 0)) throw Error('Complete the group, origin and relative timing fields.');
    const passengerNeeds = list($('opsAssistance').value), departureNeeds = list($('opsDepartureAssistance').value);
    const capacity = state.eligibility.capacity.available, dep = { id: state.eligibility.recoveryDepartureId, locationId: x.opsOrigin, departureAt: Number(x.opsDepartureAt), deadline: Number(x.opsDeadline), status: 'CONFIRMED', capacity, confirmed: capacity, reserved: 0, used: 0, assistance: departureNeeds, walkMinutes: 0, travelMinutes: Number(x.opsTravel), risk: 0 };
    const request = { id: x.opsGroupId, passengerIds: entitlements.map(row => row.passengerId), origin: x.opsOrigin, originalDepartureId: entitlements[0].envelope.payload.departureId, readyAt: Number(x.opsReadyAt), maxWait: Number(x.opsMaxWait), maxWalk: 0, maxTransferWait: Number(x.opsMaxWait), reason: x.opsReason, groupPolicy: x.opsGroupPolicy, requiredAssistance: passengerNeeds };
    const network = { departures: [dep] }, requests = [request], plan = planPassengerRecovery(network, requests, { strategy: 'constrained-recovery' }), verification = verifyRecoveryPlan(network, requests, plan);
    const assigned = Object.entries(plan.memberAssignments).filter(([, destination]) => destination === dep.id).map(([id]) => id);
    const evidence = Object.fromEntries(state.eligibility.entitlements.filter(row => assigned.includes(row.passengerId)).map(row => [row.passengerId, row.evidenceRevision]));
    state.proposal = { ...(dep.id==='DEMO-RECOVERY-001'?{}:{recoveryDepartureId:dep.id,expectedConfigurationIdentity:state.eligibility.configurationIdentity}), operationId: crypto.randomUUID(), expectedCapacityRevision: state.eligibility.capacity.revision, proposal: { network, requests, plan, evidenceRevisions: evidence }, entitlements: entitlements.filter(row => assigned.includes(row.passengerId)) }; state.proposalInputsSnapshot = journeyInputs(); state.proposalEntitlementsText = $('recoveryEntitlements').value;state.proposalSnapshotBinding=evidenceSnapshotBinding(state.caseSnapshot);state.proposalOnline=$('onlineOnlyMode').checked&&!onlineModeLabel.hidden;
    const result = { strategy: 'constrained-recovery', independentlyVerified: verification.valid, assigned, unserved: entitlements.map(row => row.passengerId).filter(id => !assigned.includes(id)), destination: dep.id, capacitySource: 'authoritative eligibility response', plannerBoundary: 'advisory proposal only until operator authorization commits' };
    showJSON('recoveryPlanResult', result); $('authorizeRecoveryPlan').disabled = !verification.valid || !assigned.length;
    status('recoveryAuthorizationStatus', verification.valid ? 'Proposal is independently plan-verified. No capacity is committed yet.' : `Proposal rejected by independent verification: ${verification.failures.join(', ')}`, verification.valid ? 'neutral' : 'danger');
  } catch (error) { state.proposal = null; $('authorizeRecoveryPlan').disabled = true; $('recoveryPlanResult').textContent = error.message; }
});
$('authorizeRecoveryPlan').addEventListener('click', async () => {
  try {
    if(!operationalRecoveryTarget($('evidenceRecoveryDeparture').value)||$('evidenceRecoveryDeparture').value!=='DEMO-RECOVERY-001'&&(!$('onlineOnlyMode').checked||onlineModeLabel.hidden))throw Error('Selected target is unsupported or requires online-only mode.');
    requireLocalOperator(); if (!state.proposal || state.proposalInputsSnapshot !== journeyInputs() || state.proposalEntitlementsText !== $('recoveryEntitlements').value || state.proposalOnline!==($('onlineOnlyMode').checked&&!onlineModeLabel.hidden)) throw Error('Declared group, mode or signed originals changed; prepare a fresh assignment first.');
    if (state.caseSnapshot) { await refreshCaseSnapshot(); if (state.caseFreshness?.status !== 'CURRENT'||!state.proposalSnapshotBinding||state.proposalSnapshotBinding!==evidenceSnapshotBinding(state.caseSnapshot)) throw Error(`Case snapshot ${state.caseFreshness?.status ?? 'UNSUPPORTED'} or proposal binding changed; recompute before authorization.`); }
    const count = state.proposal.entitlements.length; if (!confirm(`Commit ${count} confirmed recovery seat(s) for ${state.proposal.proposal.requests[0].groupPolicy}? This is an authoritative capacity commitment.${state.proposalOnline?' This new right permits admission only through an available server.':state.config?.mode==='sqlite'?' V2 activation and boarding are blocked until trusted offline time is available.':''}`)) return;
    status('recoveryAuthorizationStatus', 'Committing authorization against current evidence and capacity revisions…');
    const request=await beginOperation('authorization',state.proposal);
    const response = await apiFetch(state.proposalOnline?'/api/v3/online/authorizations':'/api/passenger-recovery/authorizations', { method: 'POST', headers: operatorHeaders, body: JSON.stringify(request) }); const body = await safeJSON(response);
    if (!response.ok || body.accepted !== true) throw Error(responseError(body, response));
    clearOperation('authorization');
    state.authorization = body; state.authorizationCaseKey = currentCaseKey(); $('opsAuthorizationId').value = body.authorizationId; $('issueRecoveryPasses').disabled = false; $('loadIssuedRecoveryPasses').disabled = false; $('loadRecoveryDevices').disabled = false; $('refreshRecoveryHandoff').disabled = false; $('refreshRecoveryAssurance').disabled = false;
    status('recoveryAuthorizationStatus', `${body.status} · ${body.passengers.length} passenger(s) · ${body.capacity.seats} committed seat(s). Pass status: ${body.passStatus}.`, 'success');
    try { await refreshCapacity(); } catch (error) { renderCapacity(null); status('recoveryAuthorizationStatus', `Authorization committed, but refreshed capacity is unavailable: ${error.message}`, 'warning'); }
  } catch (error) { status('recoveryAuthorizationStatus', `Authorization outcome unconfirmed: ${error.message}`, 'danger'); }
});
$('issueRecoveryPasses').addEventListener('click', async () => {
  try { requireLocalOperator(); const authorizationId = $('opsAuthorizationId').value.trim(); if (!authorizationId) throw Error('Committed authorization ID required.'); if (!confirm('Issue signed recovery passes for this committed authorization? Issuance is not boarding.')) return;
    const operationId = state.issueOperationId ||= crypto.randomUUID(); status('recoveryAuthorizationStatus', 'Issuing signed recovery pass…');
    const request=await beginOperation('issuance',{operationId,authorizationId});
    const response = await apiFetch('/api/passenger-recovery/passes', { method: 'POST', headers: operatorHeaders, body: JSON.stringify(request) }); const body = await safeJSON(response);
    if (!response.ok || body.accepted !== true) throw Error(responseError(body, response)); state.issued = body; state.issueOperationId = null; $('opsPassOutput').value = JSON.stringify(body.passes, null, 2); $('handoffRecoveryPasses').disabled = false;
    clearOperation('issuance');
    status('recoveryAuthorizationStatus', `${body.passes.length} signed pass(es) durably issued. Passes are NOT boardings.`, 'success');
  } catch (error) { status('recoveryAuthorizationStatus', `Pass issuance not confirmed: ${error.message}`, 'danger'); }
});
$('loadIssuedRecoveryPasses').addEventListener('click', async () => {
  try { requireLocalOperator(); const id = $('opsAuthorizationId').value.trim(); if (!id) throw Error('Committed authorization ID required.'); const response = await apiFetch(`/api/passenger-recovery/passes/${encodeURIComponent(id)}`); const body = await safeJSON(response); if (!response.ok) throw Error(responseError(body, response)); state.issued = body; $('opsPassOutput').value = JSON.stringify(body.passes || [], null, 2); $('handoffRecoveryPasses').disabled = !(body.passes || []).length; status('recoveryAuthorizationStatus', `${body.passes?.length || 0} persisted signed pass(es) retrieved.`, 'success'); }
  catch (error) { status('recoveryAuthorizationStatus', `Issued pass retrieval unavailable: ${error.message}`, 'danger'); }
});
$('loadRecoveryDevices').addEventListener('click', async () => {
  try { requireLocalOperator(); const response = await apiFetch('/api/devices'); const body = await safeJSON(response); if (!response.ok) throw Error(responseError(body, response)); const id=$('opsAuthorizationId').value.trim(),authorizationResponse=await apiFetch(`/api/passenger-recovery/authorizations/${encodeURIComponent(id)}`),authorizationBody=await safeJSON(authorizationResponse);if(!authorizationResponse.ok||!authorizationBody.accepted)throw Error(responseError(authorizationBody,authorizationResponse));const target=authorizationBody.recoveryDepartureId;const eligible = (body.devices || []).filter(d => d.departureId === target && d.gateId === 'A' && d.status === 'ACTIVE' && (!authorizationBody.configurationIdentity || JSON.stringify(d.configurationIdentity)===JSON.stringify(authorizationBody.configurationIdentity))); const select = $('opsDevice'); select.replaceChildren(); const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = eligible.length ? 'Select active Recovery Gate A device' : 'No active Recovery Gate A device'; select.append(placeholder); for (const device of eligible) { const option = document.createElement('option'); option.value = device.deviceId; option.textContent = `${device.deviceId} · epoch ${device.enrollmentRevision} · ${device.status}`; select.append(option); } status('recoveryHandoffStatus', `${eligible.length} eligible active Gate A device(s) returned by the repository.`, eligible.length ? 'success' : 'warning'); }
  catch (error) { status('recoveryHandoffStatus', `Device lookup unavailable: ${error.message}`, 'danger'); }
});
$('handoffRecoveryPasses').addEventListener('click', async () => {
  try { requireLocalOperator(); const authorizationId = $('opsAuthorizationId').value.trim(), deviceId = $('opsDevice').value; if (!authorizationId || !deviceId) throw Error('Select a committed authorization and active Gate A device.'); if (!confirm($('onlineOnlyMode').checked&&!onlineModeLabel.hidden?'Commit an online-only right to this device and epoch? Boarding requires the server and uses the server clock; offline boarding is unavailable.':state.config?.mode==='sqlite'?'Commit the signed recovery right to this device and epoch? V2 activation and boarding are blocked until trusted offline time is available. The handoff cannot be reclaimed by timeout.':'Commit the signed recovery boarding right to this exact Gate A device and epoch? It cannot be reclaimed by timeout.')) return;
    const device = $('opsDevice').selectedOptions[0].textContent; const deviceIdSelected = deviceId; status('recoveryHandoffStatus', 'Committing device-specific signed handoff…');
    const request=await beginOperation('handoff',{operationId:state.handoffOperationId ||= crypto.randomUUID(),authorizationId,gateId:'A',deviceId:deviceIdSelected});
    const response = await apiFetch($('onlineOnlyMode').checked&&!onlineModeLabel.hidden?'/api/v3/online/handoffs':'/api/passenger-recovery/handoffs', { method: 'POST', headers: operatorHeaders, body: JSON.stringify(request) }); const body = await safeJSON(response);
    if (!response.ok || body.accepted !== true) throw Error(responseError(body, response)); state.handoffOperationId = null; $('recoveryGateLink').href = state.authorization?.recoveryDepartureId && state.authorization.recoveryDepartureId!=='DEMO-RECOVERY-001'?`/recovery-online/${encodeURIComponent(state.authorization.recoveryDepartureId)}/A`:'/recovery-original/A'; $('recoveryGateLink').textContent = `Open Gate A terminal · ${device} →`;
    clearOperation('handoff');
    status('recoveryHandoffStatus', `${body.status} · ${body.handoffs?.length || 0} entitlement-specific grant(s) committed. Activation and boarding are separate device actions.`, 'success'); await refreshHandoffStatus(authorizationId);
  } catch (error) { status('recoveryHandoffStatus', `Handoff not confirmed: ${error.message}`, 'danger'); }
});
async function refreshHandoffStatus(id = $('opsAuthorizationId').value.trim()) {
  if (!id) return;
  const response = await apiFetch(`/api/passenger-recovery/handoffs/${encodeURIComponent(id)}`); const body = await safeJSON(response); if (!response.ok) throw Error(responseError(body, response));
  state.handoffStatus = body; state.handoffCheckedAt=new Date().toISOString();state.handoffCaseKey = state.authorization?.authorizationId === id ? state.authorizationCaseKey : null;
  status('recoveryHandoffStatus', `${body.status} · ${body.members?.length || 0} member right(s). Local activation is confirmed centrally only after its signed event is accepted.`, body.status === 'RECONCILED' ? 'success' : 'neutral'); showJSON('recoveryHandoffDetails', body);
}
$('refreshRecoveryHandoff').addEventListener('click', async () => { try { requireLocalOperator(); await refreshHandoffStatus(); } catch (error) { status('recoveryHandoffStatus', `Handoff status unavailable: ${error.message}`, 'danger'); } });
$('refreshRecoveryAssurance').addEventListener('click', async () => {
  try { requireLocalOperator();
    if (state.config?.mode === 'sqlite') {
      const authorizationId=$('opsAuthorizationId').value.trim();if(!authorizationId)throw Error('Committed authorization ID required.');
      const response=await apiFetch('/api/v2/recovery/assurance',{method:'POST',headers:operatorHeaders,body:JSON.stringify({authorizationId})});const report=await safeJSON(response);if(!response.ok)throw Error(responseError(report,response));
      state.assuranceReport=report;state.assuranceCheckedAt=new Date().toISOString();state.assuranceCaseKey=state.authorization?.authorizationId===authorizationId&&state.authorizationCaseKey===currentCaseKey()?currentCaseKey():null;
      showJSON('recoveryAssuranceResult',report);await refreshCapacity();status('recoveryHandoffStatus',`${report.unresolvedOfflineEvidence?'Central assurance loaded; offline evidence remains unknown.':'Central assurance loaded; see passenger states and signed evidence.'}${report.unresolvedTimeEvidence?' Device event time is unverified.':''}${report.passengers?.some(row=>row.timeTrust==='SERVER_CLOCK_ASSUMED')?' Online admission uses the server clock.':''}${state.assuranceCaseKey?'':' Assurance is shown for the requested authorization; it is not linked to this page-session case.'}`,'neutral');return;
    }
    const response = await apiFetch('/api/assurance/recovery'); const body = await safeJSON(response); if (!response.ok) throw Error(responseError(body, response)); const report = body.report; if (!report || report.departureId !== 'DEMO-RECOVERY-001') throw Error('Unexpected departure-scoped assurance response.'); const pool = await refreshCapacity();
    state.assuranceReport = report; state.assuranceCheckedAt=new Date().toISOString();state.assuranceCaseKey = state.authorizationCaseKey === currentCaseKey() ? currentCaseKey() : null;
    showJSON('recoveryAssuranceResult', { departureId: report.departureId, verdict: report.verdict, completeness: report.completeness, recovery: report.recovery, capacity: { configuredDeparture: report.capacity, ordinaryGateAllocation: report.allocated, dedicatedRecoveryPool: pool.capacity, committedRecovery: pool.committed, availableRecovery: pool.available, inTransfer: report.capacityInTransfer, conserved: pool.conserved && report.capacityBounds?.conserved }, discrepancies: report.discrepancies });
    status('recoveryHandoffStatus', `Assurance loaded from local repository · ${report.verdict} · ${report.completeness}.`, report.completeness === 'REPORTED' ? 'success' : 'warning');
  } catch (error) { $('recoveryAssuranceResult').textContent = `Assurance unavailable: ${error.message}`; }
});
$('opsAuthorizationId').addEventListener('change', () => { const has = !!$('opsAuthorizationId').value.trim(); $('issueRecoveryPasses').disabled = !state.authenticated || !has; $('loadIssuedRecoveryPasses').disabled = !state.authenticated || !has; $('loadRecoveryDevices').disabled = !state.authenticated || !has; $('refreshRecoveryAssurance').disabled = !state.authenticated; $('refreshRecoveryHandoff').disabled = !state.authenticated || !has; });
$('pinRecoveryCase').addEventListener('click', () => { const current=state.currentCaseProjection; if (!current?.caseId || !current.members.length || !current.originalDepartureId) { $('caseNextAction').textContent='Enter one named synthetic group with signed original entitlement inputs first.'; return; } if(trackedCases.has(current.caseId) && trackedCases.get(current.caseId).binding !== state.currentCaseBinding){$('caseNextAction').textContent='CASE ID CONFLICT · Use a new case ID for changed declarations or original entitlement references.';return;} trackedCases.set(current.caseId,{...current,binding:state.currentCaseBinding,observedAt:new Date().toISOString()});renderDisruptionJourney(); });
$('caseQueueSort').addEventListener('change',renderDisruptionJourney);
loadBackend();
function evidenceAssumptions() {
  const deadlineAt = Date.parse($('evidenceDeadline').value);
  const cost = id => Number($(id).value), delay = id => Number($(id).value) * 60000;
  if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now()) throw Error('Choose a future evidence deadline.');
  const gates = { A:{cost:cost('evidenceGateACost'),delayMs:delay('evidenceGateADelay')}, B:{cost:cost('evidenceGateBCost'),delayMs:delay('evidenceGateBDelay')} };
  if (Object.values(gates).some(x=>!Number.isSafeInteger(x.cost)||x.cost<0||!Number.isSafeInteger(x.delayMs)||x.delayMs<0)) throw Error('Declare nonnegative integer cost and delay assumptions.');
  return { deadlineAt, gates };
}
$('prepareEvidenceCandidate').addEventListener('click', () => {
  try {
    requireLocalOperator(); const entitlements=parseEntitlements();
    const groupId=$('opsGroupId').value.trim(), policy=$('opsGroupPolicy').value;
    const values=['opsReadyAt','opsDepartureAt','opsDeadline','opsMaxWait'].map(id=>$(id).value===''?NaN:Number($(id).value));
    if (!groupId || values.some(x=>!Number.isSafeInteger(x)||x<0) || !['KEEP_TOGETHER','SPLIT_ALLOWED'].includes(policy)) throw Error('Complete valid synthetic group and timing fields first.');
    const [readyAt,departureAt,deadline,maxWaitMs]=values, members=entitlements.map(x=>x.passengerId);
    const originalDepartureId=$('evidenceOriginalDeparture').value,recoveryDepartureId=$('evidenceRecoveryDeparture').value;if(!originalDepartureId||!recoveryDepartureId||entitlements.some(x=>x.envelope.payload.departureId!==originalDepartureId))throw Error('Select configured supported departures matching every signed original entitlement.');
    const candidate={decisionId:crypto.randomUUID(),departureId:recoveryDepartureId,assignments:entitlements.map(x=>({passengerId:x.passengerId,originalEntitlementRef:x.envelope.payload.passId,recoveryDepartureId,groupId})),groups:[{groupId,policy,members}],unassignedPassengerIds:[],constraints:members.map(passengerId=>({passengerId,readyAt,departureAt,deadline,maxWaitMs,requiredAssistance:list($('opsAssistance').value),availableAssistance:list($('opsDepartureAssistance').value)})),deviceScope:null,validUntil:Date.now()+30*60*1000};
    $('evidenceCandidate').value=JSON.stringify(candidate,null,2);
    state.preparedEvidenceInputsSnapshot = journeyInputs();
    const future=new Date(Date.now()+10*60*1000);$('evidenceDeadline').value=new Date(future.getTime()-future.getTimezoneOffset()*60000).toISOString().slice(0,16);
    status('evidenceSearchStatus','Synthetic group and accessibility constraints are DECLARED. No capacity or entitlement is authorized.','neutral');
  } catch(error){status('evidenceSearchStatus',`DEFERRED · ${error.message}`,'warning');}
});
$('searchRecoveryEvidence').addEventListener('click', async () => {
  const requestGeneration = ++evidenceRequestGeneration; snapshotRefreshGeneration++; state.caseSnapshot = null; state.caseFreshness = null;
  state.evidenceSearchId = null; state.evidenceSearchResult = null; state.evidenceVerification = null; state.evidenceLastError=null; $('verifyRecoveryEvidence').disabled = true;
  try {
    requireLocalOperator();
    if (state.preparedEvidenceInputsSnapshot !== journeyInputs()) throw Error('Declared group changed; prepare a fresh candidate first.');
    const entitlements = parseEntitlements(), candidate = JSON.parse($('evidenceCandidate').value), assumptions=evidenceAssumptions();
    const requestedCandidate=$('evidenceCandidate').value,requestedEntitlements=$('recoveryEntitlements').value,requestedInputs=journeyInputs(),requestedAssumptions=evidenceAssumptionInputs();
    status('evidenceSearchStatus','Reading accepted V3 evidence and bounded M2 snapshot…');
    const response = await apiFetch('/api/v4/evidence-search',{method:'POST',headers:operatorHeaders,body:JSON.stringify({entitlements,candidate,assumptions,originalDepartureId:$('evidenceOriginalDeparture').value,recoveryDepartureId:$('evidenceRecoveryDeparture').value})});
    const body = await safeJSON(response); if (requestGeneration !== evidenceRequestGeneration) return; if (!response.ok) throw Error(responseError(body,response));
    if(requestedCandidate!==$('evidenceCandidate').value||requestedEntitlements!==$('recoveryEntitlements').value||requestedInputs!==journeyInputs()||requestedAssumptions!==evidenceAssumptionInputs())throw Error('Case or declared evidence assumptions changed during search; run a fresh search.');
    state.caseSnapshot = body.snapshot ?? null; state.caseFreshness = { status:body.snapshot?.status ?? 'UNSUPPORTED', reasonCode:body.snapshot?.reasonCode ?? null };
    state.evidenceSearchId = body.searchId ?? null; state.evidenceCandidateText = requestedCandidate; state.evidenceEntitlementsText = requestedEntitlements; state.evidenceInputsSnapshot = requestedInputs; state.evidenceAssumptionSnapshot=requestedAssumptions; state.evidenceSearchSnapshotBinding=evidenceSnapshotBinding(body.snapshot);state.evidenceVerifiedSnapshotBinding=null;state.evidenceSearchResult = body; $('verifyRecoveryEvidence').disabled = !state.evidenceSearchId;
    const out = $('evidenceSearchResult'); out.replaceChildren();
    const paragraph = (message, className='') => { const node=document.createElement('p');node.textContent=message;if(className)node.className=className;out.append(node);return node; };
    paragraph(body.status==='COMPLETE' ? 'Blocked now: the original gates have not supplied final signed evidence for every passenger.' : `Deferred: ${body.reasonCode || body.status}.`,'evidence-result-lead');
    for (const row of body.extraction?.obligations || []) {
      const section=document.createElement('section');section.className='evidence-gate-option';
      const title=document.createElement('h4');title.textContent=`Gate ${row.gateId} · final signed history, closure and checkpoint`;section.append(title);
      const summary=document.createElement('p');summary.textContent=`Needed for ${row.passengerIds.join(', ')}. Assumed cost ${row.declaredCost} units; assumed delay ${Math.ceil(row.declaredDelayMs/60000)} minutes. A signed admission would instead make that original entitlement consumed.`;section.append(summary);
      const details=document.createElement('details'),label=document.createElement('summary');label.textContent='Exact signed source and possible outcomes';details.append(label);
      const technical=document.createElement('p');technical.textContent=`Device ${row.deviceId}; key ${row.keyId}; epoch ${row.epoch}; accepted sequence ${row.acceptedSequence}; history head ${row.acceptedHistoryHead ?? 'none'}; source revision ${row.sourceRevision}. Required facts: ${row.requiredFacts.join(', ')}. Possible outcomes: ${row.possibleOutcomes.join(', ')}.`;details.append(technical);section.append(details);out.append(section);
    }
    for (const bundle of body.search?.bundles || []) paragraph(`CONDITIONAL option · Ask ${bundle.ids.length} exact gate source(s). Total declared cost ${bundle.declaredCost}; assumed completion ${new Date(bundle.expectedCompletionAt).toLocaleString()}. Only valid no-admission facts from every required scope could permit independent verification.`,'evidence-bundle');
    paragraph('Actual evidence: not yet rechecked. Sync signed gate records through the existing gate workflow, then recheck. Missing, consumed, stale, contradictory or invalid evidence remains deferred. This option is not a certificate, authorization, reservation, boarding right or pass.','evidence-boundary');
    status('evidenceSearchStatus',body.status === 'COMPLETE' ? 'Conditional evidence options only · awaiting actual accepted facts' : `DEFERRED · ${body.reasonCode || body.status}`,body.status === 'COMPLETE'?'neutral':'warning');
  } catch (error) { if (requestGeneration !== evidenceRequestGeneration) return; $('evidenceSearchResult').textContent='No evidence recommendation established.';status('evidenceSearchStatus',`DEFERRED · ${error.message}`,'warning'); }
});
$('verifyRecoveryEvidence').addEventListener('click', async () => {
  const requestGeneration = ++evidenceRequestGeneration;
  try { requireLocalOperator(); if (!state.evidenceSearchId) throw Error('Run a supported search first.'); if ($('evidenceCandidate').value !== state.evidenceCandidateText || $('recoveryEntitlements').value !== state.evidenceEntitlementsText || state.evidenceInputsSnapshot !== journeyInputs() || state.evidenceAssumptionSnapshot !== evidenceAssumptionInputs()) { state.evidenceSearchId = null; state.evidenceVerification = null; $('verifyRecoveryEvidence').disabled = true; throw Error('Declared group, signed entitlement or evidence assumptions changed; run a fresh search.'); }
    state.evidenceVerification=null;state.evidenceLastError=null; renderDisruptionJourney();
    const response=await apiFetch('/api/v4/evidence-search/verify',{method:'POST',headers:operatorHeaders,body:JSON.stringify({searchId:state.evidenceSearchId})});const body=await safeJSON(response);if (requestGeneration !== evidenceRequestGeneration) return; if(!response.ok) throw Error(responseError(body,response));if($('evidenceCandidate').value!==state.evidenceCandidateText||$('recoveryEntitlements').value!==state.evidenceEntitlementsText||state.evidenceInputsSnapshot!==journeyInputs()||state.evidenceAssumptionSnapshot!==evidenceAssumptionInputs())throw Error('Case or evidence assumptions changed during verification; run a fresh search.');state.evidenceVerification=body;state.caseSnapshot=body.snapshot ?? null;state.evidenceVerifiedSnapshotBinding=evidenceSnapshotBinding(body.snapshot);state.caseFreshness={status:'CHECKING',reasonCode:'REVALIDATING_REPOSITORY_REVISION'};await refreshCaseSnapshot();if (requestGeneration !== evidenceRequestGeneration) return;
    const explanation=body.reasonCode==='ORIGINAL_ENTITLEMENT_CONSUMED'?'Signed admission proves the original entitlement was CONSUMED. Recovery for this passenger remains deferred; no recovery seat was created.':body.status==='VERIFIED'?'Current accepted gate evidence proves no admission for the signed originals. Independent M2 feasibility verification passed; no capacity is reserved.':body.reasonCode==='REQUIRED_SIGNED_OUTCOME_NOT_ESTABLISHED'?'The required final signed gate facts have not established a valid no-admission outcome.':'Current evidence did not establish a safe assignment.';
    const currentlyVerified=body.status==='VERIFIED' && state.caseFreshness?.status==='CURRENT';
    const headline=currentlyVerified?'VERIFIED · Signed evidence and repository revision checked':body.reasonCode==='ORIGINAL_ENTITLEMENT_CONSUMED'?'DEFERRED · Original entitlement CONSUMED':`DEFERRED · ${state.caseFreshness?.status === 'STALE' ? 'Repository changed; recompute' : body.reasonCode || state.caseFreshness?.reasonCode || 'Evidence remains incomplete'}`;
    status('evidenceSearchStatus',headline,currentlyVerified?'success':'warning');
    const out=$('evidenceSearchResult'),line=document.createElement('p');line.className='evidence-result-lead';line.textContent=`Actual accepted evidence: ${explanation} ${body.certificateDigest ? `Read-only certificate digest ${body.certificateDigest}.` : ''}`;out.prepend(line);const old=out.querySelectorAll('.evidence-result-lead');for(let i=1;i<old.length;i++)old[i].remove();
    const boundary=out.querySelector('.evidence-boundary');if(boundary)boundary.textContent='Rechecked against current accepted V3 evidence and M2 constraints. This read-only result does not reserve capacity or authorize boarding.';
  } catch(error){if (requestGeneration === evidenceRequestGeneration){state.evidenceLastError=error.message;status('evidenceSearchStatus',`DEFERRED · ${error.message}`,'warning');}}
});
window.addEventListener('focus', () => { if (state.caseSnapshot) void refreshCaseSnapshot(); });
setInterval(() => { if (state.caseSnapshot && state.authenticated && !document.hidden) void refreshCaseSnapshot(); }, 5000);
function declaredMinute(id, optional=false){const raw=$(id).value.trim();if(optional&&raw==='')return null;const value=Number(raw);if(raw===''||!Number.isSafeInteger(value)||value<0)throw Error(`${id} requires a nonnegative whole minute`);return value;}
$('analyzeConnectedJourney').addEventListener('click',async()=>{
  const generation=++journeyRequestGeneration;state.connectedJourney=null;state.connectedJourneyFreshness=null;
  try{
    requireReadOnlyJourneyOperator();const entitlements=parseEntitlements(),originals=[...new Set(entitlements.map(x=>x.envelope?.payload?.departureId))];
    if(originals.length!==1)throw Error('One signed original departure is required.');
    const origin=$('opsOrigin').value.trim().toUpperCase(),groupId=$('opsGroupId').value.trim().toUpperCase(),recoveryAt=declaredMinute('opsDepartureAt'),laterAt=declaredMinute('journeyLaterAt',true),travel=declaredMinute('opsTravel');
    const condition=$('journeyOriginalStatus').value,unknown=condition==='UNCERTAIN';
    const arrivalMin=unknown?null:declaredMinute('journeyArrivalMin',true),arrivalMax=unknown?null:declaredMinute('journeyArrivalMax',true);
    let scenario={source:'SYNTHETIC_SCENARIO',originalDepartureId:originals[0],departures:[
      {id:originals[0],origin,destination:'TRANSFER',departAt:0,arrivalMin,arrivalMax,status:condition,assistance:list($('opsDepartureAssistance').value)},
      {id:'DEMO-RECOVERY-001',origin:'TRANSFER',destination:'DESTINATION',departAt:recoveryAt,arrivalMin:recoveryAt+travel,arrivalMax:recoveryAt+travel,status:'CONFIRMED',assistance:list($('opsDepartureAssistance').value)},
      {id:'DEMO-LATER-UNCONFIGURED',origin:'TRANSFER',destination:'DESTINATION',departAt:laterAt,arrivalMin:laterAt===null?null:laterAt+travel,arrivalMax:laterAt===null?null:laterAt+travel,status:'UNCERTAIN',assistance:list($('opsDepartureAssistance').value)}],
      connections:[{from:originals[0],to:'DEMO-RECOVERY-001',minTransfer:declaredMinute('journeyTransfer')},{from:originals[0],to:'DEMO-LATER-UNCONFIGURED',minTransfer:declaredMinute('journeyTransfer')}],
      groups:[{id:groupId,passengerIds:entitlements.map(x=>x.passengerId),policy:$('opsGroupPolicy').value,requiredAssistance:list($('opsAssistance').value),readyAt:declaredMinute('opsReadyAt'),deadline:declaredMinute('opsDeadline')}]};
    if(state.config?.mode==='sqlite'){
      const cfgResponse=await apiFetch('/api/v5/config',{headers:operatorHeaders}),cfgBody=await safeJSON(cfgResponse);
      if(!cfgResponse.ok||cfgBody.status!=='CURRENT')throw Error(responseError(cfgBody,cfgResponse));
      const cfg=cfgBody.configuration;
      if(!cfg.departures.some(x=>x.id===originals[0]))throw Error('Original departure is absent from the versioned configuration.');
      scenario={...scenario,departures:cfg.departures.map(d=>({id:d.id,origin:d.origin,destination:d.destination,departAt:d.timetable.departAt,arrivalMin:d.timetable.arrivalMin,arrivalMax:d.timetable.arrivalMax,status:d.id===originals[0]?condition:'CONFIRMED',assistance:d.assistance})),connections:cfg.connections};
    }
    const binding=connectedBinding();$('journeyStatus').textContent='Reading a coherent local repository snapshot…';
    const response=await apiFetch('/api/v5/journey',{method:'POST',headers:operatorHeaders,body:JSON.stringify({scenario,entitlements})});const body=await safeJSON(response);
    if(generation!==journeyRequestGeneration||binding!==connectedBinding())return;
    if(!response.ok)throw Error(responseError(body,response));
    state.connectedJourney=body;state.connectedScenario=scenario;state.connectedJourneyBinding=binding;state.connectedJourneyFreshness={status:body.snapshot?'CHECKING':body.status,reasonCode:body.reasonCode??null};
    if(body.snapshot)await refreshConnectedJourney();else renderConnectedJourney();
  }catch(error){if(generation!==journeyRequestGeneration)return;state.connectedJourney={status:'UNSUPPORTED',reasonCode:error.message};state.connectedJourneyBinding=connectedBinding();state.connectedJourneyFreshness={status:'UNSUPPORTED',reasonCode:error.message};renderConnectedJourney();}
});
for(const id of connectedInputIds)$(id).addEventListener('input',()=>{if(state.connectedJourney)renderConnectedJourney();});
window.addEventListener('focus',()=>{if(state.connectedJourney)void refreshConnectedJourney();});
setInterval(()=>{if(state.connectedJourney&&state.authenticated&&!document.hidden)void refreshConnectedJourney();},5000);
$('compareRecoveryOptions').addEventListener('click',async()=>{
  const generation=++optionsRequestGeneration;state.recoveryOptions=null;state.optionsFreshness=null;renderRecoveryOptions();
  try{
    requireReadOnlyJourneyOperator();
    if(!state.connectedScenario||connectedBinding()!==state.connectedJourneyBinding)throw Error('Analyze the current declared journey before comparing options.');
    const delay=declaredMinute('optionDeadline'),now=Date.now();if(delay<1||!Number.isSafeInteger(now+delay))throw Error('Evidence deadline is invalid.');
    const acquisition={deadlineAt:now+delay,gates:{A:{cost:declaredMinute('optionCostA'),delayMs:declaredMinute('optionDelayA')},B:{cost:declaredMinute('optionCostB'),delayMs:declaredMinute('optionDelayB')}}};
    const binding=optionsBinding();$('optionStatus').textContent='Comparing configured local recovery rights…';
    const response=await apiFetch('/api/v5/options',{method:'POST',headers:operatorHeaders,body:JSON.stringify({scenario:state.connectedScenario,entitlements:parseEntitlements(),acquisition})}),body=await safeJSON(response);
    if(generation!==optionsRequestGeneration||binding!==optionsBinding())return;
    if(!response.ok)throw Error(responseError(body,response));
    state.recoveryOptions=body;state.optionsBinding=binding;state.optionsFreshness={status:body.caseSnapshot?'CHECKING':body.status,reasonCode:body.reasonCode??null};
    if(body.caseSnapshot)await refreshRecoveryOptions();else renderRecoveryOptions();
  }catch(error){if(generation!==optionsRequestGeneration)return;state.recoveryOptions={status:'UNSUPPORTED',reasonCode:error.message};state.optionsBinding=optionsBinding();state.optionsFreshness={status:'UNSUPPORTED',reasonCode:error.message};renderRecoveryOptions();}
});
for(const id of [...connectedInputIds,...optionInputIds])$(id).addEventListener('input',()=>{if(state.recoveryOptions)renderRecoveryOptions();});
window.addEventListener('focus',()=>{if(state.recoveryOptions)void refreshRecoveryOptions();});
setInterval(()=>{if(state.recoveryOptions&&state.authenticated&&!document.hidden)void refreshRecoveryOptions();},5000);
window.addEventListener('pagehide', () => { state.authenticated = false; state.evidenceSearchId = null; setControls(); status('operatorAccessStatus', 'Operator access cleared when this page was left.', 'neutral'); });
for (const id of ['recoveryEntitlements','evidenceCandidate','evidenceOriginalDeparture','evidenceRecoveryDeparture',...journeyInputIds,...evidenceAssumptionIds]) $(id).addEventListener('input',renderDisruptionJourney);
for(const id of ['evidenceOriginalDeparture','evidenceRecoveryDeparture'])$(id).addEventListener('change',()=>{if($(id).value)delete $(id).dataset.selectionRequired;state.proposal=null;$('prepareRecoveryPlan').disabled=true;$('authorizeRecoveryPlan').disabled=true;$('recoveryPlanResult').textContent='Departure selection changed; recheck eligibility before preparing an operational proposal.';status('recoveryAuthorizationStatus',operationalRecoveryTarget($('evidenceRecoveryDeparture').value)?'Operational target selected. Recheck eligibility and online-only mode before preparing a proposal.':'Selected evidence target is advisory only; no commitment is supported for it.','warning');});
