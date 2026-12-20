import { createPublicKey, timingSafeEqual } from 'node:crypto';

const matches=(actual,expected)=>{if(typeof actual!=='string'||typeof expected!=='string'||expected.length<24)return false;const a=Buffer.from(actual),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);};
export { configuredOnlineRecoveryCapabilities } from './online-support.js';

// Authenticated local SQLite adapter; non-default production admission is gated.
export function createOnlineRecoveryApi({repository,privateKey,operatorToken,gateToken,now=Date.now}){
  const issuerPublicKey=createPublicKey(privateKey).export({type:'spki',format:'pem'});
  return async ({method,path,headers={},body=''})=>{
    const operator=path==='/api/v3/online/authorizations'||path==='/api/v3/online/handoffs';
    const gate=path==='/api/v3/online/challenge'||path==='/api/v3/online/admissions'||path==='/api/v3/online/gate-scope';
    if(method!=='POST'||!operator&&!gate)return null;
    if(!matches(headers[operator?'x-demo-operator-token':'x-demo-gate-token'],operator?operatorToken:gateToken))return {status:403,body:{errorCode:operator?'OPERATOR_AUTHORIZATION_REQUIRED':'GATE_AUTHORIZATION_REQUIRED'}};
    if(typeof body!=='string'||Buffer.byteLength(body)>32768)return {status:413,body:{errorCode:'ONLINE_REQUEST_TOO_LARGE'}};
    let input;try{input=JSON.parse(body);}catch{return {status:400,body:{errorCode:'ONLINE_REQUEST_MALFORMED'}};}
    if(!input||typeof input!=='object'||Array.isArray(input))return {status:400,body:{errorCode:'ONLINE_REQUEST_MALFORMED'}};
    if(path==='/api/v3/online/authorizations' && Object.hasOwn(input,'allowConfiguredDeparture'))return {status:400,body:{errorCode:'CLIENT_CAPABILITY_FLAG_UNSUPPORTED'}};
    try{
      const at=now();if(!Number.isSafeInteger(at))return {status:503,body:{errorCode:'ONLINE_SERVER_TIME_UNAVAILABLE'}};
      const result=path.endsWith('/gate-scope')?await repository.getOnlineGateScope(input)
        :path.endsWith('/authorizations')?await repository.authorizeOnlinePassengerRecovery(input,issuerPublicKey,()=>new Date(now()).toISOString(),{allowConfiguredDeparture:true})
        :path.endsWith('/handoffs')?await repository.commitOnlineRecoveryHandoff(input,privateKey,issuerPublicKey,now)
        :path.endsWith('/challenge')?await repository.createOnlineRecoveryAdmissionChallenge(input,now)
        :await repository.commitOnlineRecoveryAdmission(input,privateKey,issuerPublicKey,now);
      return {status:result.accepted?200:409,body:result};
    }catch{return {status:503,body:{errorCode:'ONLINE_RECOVERY_UNAVAILABLE'}};}
  };
}
