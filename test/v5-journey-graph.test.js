import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeJourneyGraph } from '../v5/journey-graph.js';

const base = { source:'SYNTHETIC_SCENARIO', departures:[
  { id:'FIRST',origin:'ALPHA',destination:'BETA',departAt:0,arrivalMin:30,arrivalMax:50,status:'DELAYED',confirmedCapacity:0,uncertainCapacity:8,assistance:['ASSISTED'] },
  { id:'CONNECT',origin:'BETA',destination:'GAMMA',departAt:45,arrivalMin:80,arrivalMax:80,status:'CONFIRMED',confirmedCapacity:3,uncertainCapacity:0,assistance:['ASSISTED'] },
  { id:'LATER',origin:'BETA',destination:'GAMMA',departAt:75,arrivalMin:100,arrivalMax:100,status:'CONFIRMED',confirmedCapacity:2,uncertainCapacity:0,assistance:['ASSISTED'] }
], connections:[{from:'FIRST',to:'CONNECT',minTransfer:10},{from:'FIRST',to:'LATER',minTransfer:10}], groups:[{id:'FAMILY',passengerIds:['PAX_A','PAX_B'],policy:'KEEP_TOGETHER',requiredAssistance:['ASSISTED'],readyAt:0,deadline:90}] };

test('bounded synthetic graph exposes possible and guaranteed connections without creating seats',()=>{
  const input=structuredClone(base), result=analyzeJourneyGraph(input);
  assert.equal(result.status,'COMPLETE');
  assert.deepEqual(result.connections.map(x=>x.status),['POSSIBLE_ONLY','GUARANTEED']);
  assert.equal(result.alternatives.find(x=>x.departureId==='FIRST').status,'DEFERRED');
  assert.equal(result.alternatives.find(x=>x.departureId==='LATER').status,'SYNTHETIC_CANDIDATE');
  assert.equal(result.alternatives.find(x=>x.departureId==='FIRST').uncertainCapacityExcluded,8);
  assert.deepEqual(input,base);assert.equal(Object.isFrozen(result.connections[0]),true);
});

test('cycles, bad temporal data, missing scopes and limits fail closed',()=>{
  assert.equal(analyzeJourneyGraph({...base,source:'OPERATIONAL'}).status,'UNSUPPORTED');
  assert.equal(analyzeJourneyGraph({...base,departures:[{...base.departures[0],arrivalMin:51,arrivalMax:50},...base.departures.slice(1)]}).reasonCode,'DEPARTURE_INVALID');
  assert.equal(analyzeJourneyGraph({...base,connections:[...base.connections,{from:'LATER',to:'FIRST',minTransfer:0}]}).status,'UNSUPPORTED');
  const ring={...base,departures:[{...base.departures[0],id:'OUT',origin:'ALPHA',destination:'BETA'},{...base.departures[1],id:'BACK',origin:'BETA',destination:'ALPHA'}],connections:[{from:'OUT',to:'BACK',minTransfer:0},{from:'BACK',to:'OUT',minTransfer:0}]};
  assert.equal(analyzeJourneyGraph(ring).reasonCode,'GRAPH_CYCLE');
  assert.equal(analyzeJourneyGraph({...base,departures:Array.from({length:33},(_,i)=>({...base.departures[0],id:`NODE_${i}`}))}).reasonCode,'GRAPH_LIMIT_EXCEEDED');
});

test('cancelled source and insufficient confirmed group capacity never become candidate capacity',()=>{
  const result=analyzeJourneyGraph({...base,departures:[{...base.departures[0],status:'CANCELLED'},...base.departures.slice(1)],groups:[{...base.groups[0],passengerIds:['PAX_A','PAX_B','PAX_C','PAX_D']}]});
  assert.deepEqual(result.connections.map(x=>x.status),['MISSED','MISSED']);
  assert.equal(result.connections[0].reasonCode,'DEPARTURE_CANCELLED');
  assert.equal(result.alternatives.every(x=>x.status==='DEFERRED'),true);
});
