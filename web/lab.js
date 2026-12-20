const $ = id => document.getElementById(id);
const scenarios = [
  ['outage','Complete network outage','Both gates disconnect, fill their own allocations, refuse more admissions, then reconnect.','Physical admissions remain bounded by the configured allocations.'],
  ['cross_gate','Cross-gate duplicate','A pass explicitly authorized for both gates is accepted once at each disconnected gate.','Both physical events remain; one unique pass claim and one conflict are recorded.'],
  ['lost_ack','Lost acknowledgement','The server commits an event, but its response is lost before the gate marks it synchronized.','Retrying the stable event ID does not increase central counts.'],
  ['assurance_one_gate_offline','Missing gate checkpoint','Gate A remains disconnected while Gate B synchronizes.','Central accounting stays incomplete without Gate A evidence.'],
  ['assurance_workflow_failure','Conflict workflow recovery','A durable conflict survives a simulated Step Functions start failure.','A bounded recovery attempt starts the workflow without deleting either admission.'],
  ['assurance_evidence_tamper','Evidence modification detection','A field in an exported synthetic evidence bundle is changed after digest generation.','Verification against the original digest fails.'],
  ['recovery_temporary_disconnect','Temporary device disconnection','The central view opens a case without treating a quiet gate as destroyed.','Its allocation remains uncertain and cannot be reclaimed.'],
  ['recovery_unknown_offline_admission','Unreported admission bounds','A gate may hold offline physical events beyond the accepted central count.','The possible physical count remains an interval.'],
  ['recovery_missing_key','Lost signing key','A recovery case receives key-loss evidence.','The affected allocation remains stranded.'],
  ['recovery_intact_history','Intact original history','A final accepted checkpoint supports a review authorization.','Review releases zero capacity without a separate surrender.'],
  ['recovery_pending_transfer','Failure during transfer','A committed grant awaits destination activation while a device case opens.','In-transit capacity is reserved and not spendable elsewhere.'],
  ['recovery_lost_ack','Lost recovery acknowledgement','An authorized recovery action is delivered twice.','The stable operation ID is idempotent.'],
  ['recovery_late_evidence','Late physical evidence','A recovery case exists before another central admission becomes known.','The minimum possible physical count rises; capacity is not restored.'],
  ['recovery_seeded_mixed','Seeded recovery bounds','Deterministic admission evidence arrives under an open recovery case.','Conservation and physical bounds hold after each step.'],
  ['replacement_zero_enrollment','Zero-capacity replacement enrollment','An operator-approved recovery case binds a new device key and epoch.','Enrollment alone leaves the replacement with no spendable seats.'],
  ['replacement_reserve_recovery_end_to_end','Reserve-funded replacement continuity','The original recovery Gate A records one signed admission, becomes unavailable, and a separate epoch receives three independent reserve units.','The replacement activates its signed grant, admits only three physical boardings, and original uncertainty keeps assurance incomplete.'],
  ['replacement_unallocated_reserved','Independent capacity reservation','A synthetic 22-seat configuration reserves two previously unallocated seats for a device-bound grant.','The reserved grant remains unactivated and cannot be used for boarding.'],
  ['replacement_default_no_capacity','Fully allocated departure','The normal 20-seat departure has all seats already assigned to Gate A and Gate B.','A replacement request cannot claim uncertain original-device capacity.'],
  ['replacement_signature_tamper','Replacement grant signature','A version-2 domain-separated grant is verified and then modified.','The modified amount fails signature verification.'],
  ['normal','Normal boarding','Distinct authorized passes are admitted and synchronized.','Local physical records and central unique claims agree.'],
  ['local_duplicate','Local duplicate after reconstruction','A pass is scanned repeatedly at one gate, including after runtime reconstruction.','No extra admission or seat use occurs.'],
  ['manual','Manual accounting','A manual physical admission and an unreadable observation are recorded.','Only the physical admission consumes capacity.'],
  ['wrong_gate','Wrong-gate pass','A Gate A-only pass is presented at Gate B.','Gate B rejects it without consuming a seat.'],
  ['recovery','Failed synchronization recovery','Multiple admissions remain queued after a failed upload and later synchronize.','Pending events survive failure and reconcile after retry.'],
  ['independent_partition','Independent gate partition','Gate A disconnects while Gate B continues and synchronizes.','Only Gate B is centrally visible until Gate A reconnects.'],
  ['custom_partition','Custom gate partition','Choose which simulated gate disconnects, then run and recover.','Each gate keeps separate pending state and both eventually reconcile.'],
  ['mixed','Seeded mixed sequence','Deterministic admission, rejection, observation, manual and network operations run in sequence.','Capacity and persistence checks are evaluated after each operation.'],
  ['assurance_stale_checkpoint','Checkpoint superseded by activity','A gate reports an open checkpoint, then admits another pass.','The older open report never establishes final accounting.'],
  ['assurance_retry','Assurance retry','A committed event is retried after a lost acknowledgement.','Central physical and unique counts stay unchanged.'],
  ['assurance_review','Conflict acknowledgement','An operator acknowledges a recorded cross-gate conflict.','Both original physical admissions remain in the repository.'],
  ['assurance_event_mismatch','Event identifier mismatch','A distinct immutable event body reuses an existing event ID.','The changed submission is rejected and the first record remains.'],
  ['assurance_version_mismatch','Allocation version mismatch','A deliberately inconsistent central fixture has the wrong allocation version.','The assurance analyzer reports a configuration mismatch.'],
  ['transfer_success','Successful capacity transfer','Gate A surrenders three unused seats; Gate B verifies and activates a signed grant.','Capacity remains conserved through every transition.'],
  ['transfer_source_offline','Disconnected source','Gate A disconnects before surrender.','No destination grant is created.'],
  ['transfer_exhausted','Exhausted source','Gate A fills its allocation before a surrender request.','The request cannot release used seats.'],
  ['transfer_admission_race','Admission and surrender','Gate A admits 11, then surrenders one seat before another scan.','The next physical admission is refused.'],
  ['transfer_lost_surrender_ack','Lost surrender acknowledgement','Gate A retries after central grant commit.','The same transfer stays surrendered only once.'],
  ['transfer_lost_grant_ack','Lost activation acknowledgement','Gate B activates locally but its central acknowledgement is lost.','Retry does not add capacity again.'],
  ['transfer_duplicate_activation','Duplicate grant delivery','Gate B receives the signed grant twice.','Only one local activation changes capacity.'],
  ['transfer_repository_failure','Central write unavailable','The central grant write is simulated as unavailable after source surrender.','Surrendered seats remain unavailable until recovery.'],
  ['transfer_target_offline','Disconnected destination','Gate B cannot activate a committed grant while disconnected.','Capacity stays in transit.'],
  ['transfer_refresh','Refresh during transfer','Gate runtimes are reconstructed from their synthetic persisted state.','Surrender and activation are retained.'],
  ['transfer_conflicting_requests','Conflicting transfer requests','Two requests compete for Gate A unused allocation.','The second surrender is refused.'],
  ['transfer_gate_closure','Gate closure during transfer','Source and destination closure are tested around transfer steps.','Closed gates cannot surrender or activate.'],
  ['transfer_partial_recovery','Partial transfer recovery','The source surrenders, disconnects, then resumes grant delivery.','Capacity remains conserved and transfer completes.'],
  ['transfer_mixed','Seeded admissions and transfers','A deterministic sequence mixes admissions, manual events, partitions and transfers.','Conservation checks pass after each operation.'],
  ['device_enrollment','Device enrollment','Operator-authorized challenge and key possession are checked.','One active device identity is recorded.'],
  ['signed_offline_admission','Signed offline admission','A gate signs an admission while simulated offline, then uploads it.','The central history accepts the signed event.'],
  ['signed_exact_retry','Signed exact retry','The same signed event is delivered twice.','Central physical count changes once.'],
  ['signed_invalid_signature','Invalid device signature','A damaged event signature is submitted.','History and admissions remain unchanged.'],
  ['signed_payload_change','Modified signed payload','Signed event content changes after signing.','The digest check rejects it.'],
  ['signed_unknown_device','Unknown device','A record names an unregistered device.','Central history rejects it.'],
  ['signed_gate_scope','Gate scope mismatch','A Gate A device signs a Gate B event.','Central history rejects the scope mismatch.'],
  ['signed_sequence_gap','Missing sequence','Sequence two arrives without sequence one.','The event is deferred without counting.'],
  ['signed_history_divergence','Divergent history','A record names the wrong previous digest.','Central history rejects the fork.'],
  ['signed_concurrent_creation','Concurrent event candidates','Two candidates compete for the same history position.','Only the first advances; the next must re-sign.'],
  ['signed_lost_ack','Lost signed acknowledgement','An accepted signed event is retried after response loss.','It does not count twice.'],
  ['signed_source_surrender','Signed surrender reference','A synthetic source surrender creates signed history evidence.','The source allocation remains reduced.'],
  ['signed_target_activation','Signed activation reference','A destination records a signed activation reference.','The device history revision advances.'],
  ['signed_invalid_checkpoint','Invalid signed checkpoint','A signed record contains a malformed checkpoint.','The anchor is rejected.'],
  ['signed_enrollment_revision','Enrollment mismatch','An event names another enrollment revision.','The event is rejected.'],
  ['signed_retirement_history','Retired device history','A device retires after one accepted admission.','History remains; new central events are blocked.'],
  ['signed_quarantine_offline','Quarantine during partition','A gate is centrally quarantined while disconnected.','Central upload is blocked; offline actions remain uncertain.'],
  ['signed_mixed_seeded','Seeded signed history','A deterministic sequence mixes valid events and gaps.','Accepted history stays continuous.']
];
const category = id => id.startsWith('transfer_') ? 'Capacity transfer' : id.startsWith('signed_') || id==='device_enrollment' ? 'Device identity and signed history' : id.startsWith('replacement_') ? 'Replacement ownership' : id.startsWith('recovery_') ? 'Device recovery' : id.startsWith('assurance_') ? 'Reconciliation and assurance' : ['outage','independent_partition','custom_partition'].includes(id) ? 'Network partitions' : 'Boarding and admission';
const groups=new Map();for(const [id,title] of scenarios){const name=category(id);if(!groups.has(name)){const group=document.createElement('optgroup');group.label=name;groups.set(name,group);$('scenario').append(group);}const option=document.createElement('option');option.value=id;option.textContent=title;groups.get(name).append(option);}
const explain = () => { const [,title,summary,expected] = scenarios.find(x => x[0] === $('scenario').value); $('scenarioTitle').textContent=title; $('scenarioSummary').textContent=summary; $('scenarioExpected').textContent=`Expected check: ${expected}`; };
$('scenario').addEventListener('change',explain); explain();
fetch('/api/config').then(r => { if (!r.ok) throw Error(); return r.json(); }).then(c => { const d=c.departures[0]; $('config').textContent=`${d.id} · ${d.capacity} seats · ${d.gates.map(g => `Gate ${g.id}: ${g.allocation}`).join(' / ')} · allocation v${d.allocationVersion}`; }).catch(() => { $('config').textContent='Local scenario API unavailable. Run the Node server to use this lab.'; });
const emptyRow=(holder,text,columns=7)=>{holder.replaceChildren(); const tr=document.createElement('tr'),td=document.createElement('td'); td.colSpan=columns; td.textContent=text; tr.append(td); holder.append(tr);};
const reset=()=>{ $('labSelectedEvent').textContent='Run a scenario, then select an event in the timeline.'; $('status').textContent='NOT RUN'; $('status').dataset.tone='neutral'; $('figures').replaceChildren(); const span=document.createElement('span'); span.textContent='NOT RUN'; $('figures').append(span); $('checks').replaceChildren(); const li=document.createElement('li'); li.textContent='NOT RUN'; $('checks').append(li); emptyRow($('timeline'),'NOT RUN'); for (const gate of ['A','B']) { $('gate'+gate+'State').textContent='NOT RUN'; $('gate'+gate+'Figures').textContent=''; $('gate'+gate+'Panel').removeAttribute('data-connected'); } };
$('reset').onclick=reset;
const metric=(label,value)=>{ const span=document.createElement('span'),strong=document.createElement('b'); span.textContent=`${label}: `; strong.textContent=value; span.append(strong); return span; };
const cell=(tr,value)=>{ const td=document.createElement('td'); td.textContent=value; tr.append(td); };
$('run').onclick=async()=>{
  $('run').disabled=true; $('status').textContent='Running deterministic simulation…'; $('status').dataset.tone='neutral';
  try {
    const r=await fetch(`/api/lab?scenario=${encodeURIComponent($('scenario').value)}&offlineA=${$('offlineA').checked}&offlineB=${$('offlineB').checked}`);
    if(!r.ok) throw Error(`Scenario API returned HTTP ${r.status}`);
    const x=await r.json(),d=x.report;
    $('status').textContent=`${x.status} · ${scenarios.find(s=>s[0]===x.scenario)?.[1]||x.scenario} · seed ${x.seed} · measured ${x.durationMs} ms`;
    $('status').dataset.tone=x.status==='PASS'?'success':'danger';
    $('figures').replaceChildren();
    for(const [label,value] of [['Capacity',d.capacity],['Allocated',d.allocated],['Local physical',d.localPhysical],['Central physical',d.centralPhysical??'Unknown'],['Central unique verified',d.centralUniqueVerified??'Unknown'],['Manual physical',d.localManual],['Observations',d.observations],['Pending',d.pending],['Conflicts',d.conflicts??'Unknown'],['Capacity in transfer',d.inTransfer??'Not applicable']]) $('figures').append(metric(label,value));
    for(const [i,g] of x.gates.entries()){ const id=i?'B':'A'; $('gate'+id+'Panel').dataset.connected=String(g.connected); $('gate'+id+'State').textContent=`${g.connected?'Connected':'Partitioned'} · ${g.state}`; $('gate'+id+'Figures').textContent=`${g.physical}/${g.assigned} physical · ${g.remaining} remaining · ${g.pending} pending · last sync ${g.lastSync||'never'}`; }
    $('checks').replaceChildren(); for(const c of x.checks){ const li=document.createElement('li'); li.textContent=`${c.status} · ${c.id}${c.detail?` — ${c.detail}`:''}`;li.dataset.status=c.status; $('checks').append(li); }
    const holder=$('timeline'); holder.replaceChildren(); for(const e of x.timeline){ const tr=document.createElement('tr');tr.tabIndex=0;tr.title='Inspect event evidence'; const inspect=()=>{$('labSelectedEvent').textContent=`Event ${e.sequence} · ${e.at??'time not recorded'} · ${e.type} · gate ${e.gateId??'central'} · state ${e.state??'Not recorded'} · physical ${e.accounting?.physical??'Unknown'} · pending ${e.accounting?.pending??'Unknown'}${e.reason?` · ${e.reason}`:''}.`;};tr.addEventListener('click',inspect);tr.addEventListener('keydown',key=>{if(key.key==='Enter'||key.key===' '){key.preventDefault();inspect();}}); for(const value of [e.sequence,e.at??'Not recorded',e.gateId??'Central',e.reason?`${e.type} · ${e.reason}`:e.type,e.state??'Not recorded',e.accounting?.physical??'Unknown',e.accounting?.pending??'Unknown']) cell(tr,value); holder.append(tr); } if(!x.timeline.length)emptyRow(holder,'Scenario produced no timeline events.');
  } catch(error){$('status').textContent=`FAIL · ${error.message}`; $('status').dataset.tone='danger';}
  finally{$('run').disabled=false;}
};
