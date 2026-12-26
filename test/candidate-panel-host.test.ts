import {expect,test} from 'bun:test';
import {withDualGatewayFixture} from './host-dual-gateway-fixture.ts';
const token='candidate-panel-host-fixture';
test('actual host registers all candidate panel APIs and captures only explicitly enabled nonsecret inbound messages',async()=>{
 await withDualGatewayFixture('candidate-panel-gateways','disablePrivate: false\n',async({httpOrigin,sendOneBot})=>{
  const call=(path:string,body?:unknown,authorized=true)=>fetch(new URL('/panel/api/'+path,httpOrigin),{method:body===undefined?'GET':'POST',headers:{...(authorized?{Authorization:'Bearer '+token}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(4000)});
  for(const path of ['plugin-git','plugin-install','files','backups','messages']){
   expect((await call(path,undefined,false)).status).toBe(401);
   const response=await call(path);expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('no-store');
  }
  const current=await(await call('messages')).json();expect(current.enabled).toBe(false);
  expect((await call('messages/recording',{enabled:true,includePrivate:false,previous:current.revision})).status).toBe(200);
  const group={message_type:'group',sub_type:'normal',group_id:701,sender:{user_id:42,nickname:'fixture',role:'member'}};
  sendOneBot('candidate-safe-incoming',group);
  let result:any;
  for(let i=0;i<30;i++){result=await(await call('messages')).json();if(result.count===1)break;await Bun.sleep(25)}
  expect(result.count).toBe(1);expect(JSON.stringify(result.rows)).toContain('candidate-safe-incoming');
  sendOneBot('#原神胡桃云回调 fixture-oauth-secret',group);
  sendOneBot('井确认清理凭据 '+'a'.repeat(32),group);
  sendOneBot('https://registered.example/?code=fixture-code&state=fixture-state',group);
  await Bun.sleep(100);result=await(await call('messages')).json();expect(result.count).toBe(1);
  expect(JSON.stringify(result)).not.toMatch(/fixture-oauth-secret|fixture-code|fixture-state|a{32}/);
  expect((await call('messages/recording',{enabled:false,includePrivate:false,previous:result.revision})).status).toBe(200);
  expect((await(await call('messages')).json()).count).toBe(0);
 },4000,undefined,undefined,{LOTUS_PANEL_TOKEN:token});
},20000);
