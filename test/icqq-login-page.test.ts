import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync(new URL('../web/icqq-login/app.js',import.meta.url),'utf8').replace("import {parseSliderResult} from './slider-result.js';",'');
async function fixture(hangAction=false){
 const nodes=new Map<string,any>(),handlers=new Map<string,(event:any)=>void>(),calls:{path:string;body?:any}[]=[],timers:number[]=[];
 const node=(id:string)=>{if(!nodes.has(id))nodes.set(id,{textContent:'',dataset:{},hidden:false,disabled:false,value:'',children:[],querySelector(){return node(id+'-button')},replaceChildren(...children:unknown[]){this.children=children},removeAttribute(){}});return nodes.get(id)};
 let frame:any;
 const state={state:'challenge',kind:'slider',generation:'fixture-generation',csrf:'fixture-csrf',url:'https://ti.qq.com/safe/tools/captcha/sms-verify-login?aid=123&uin=123&sid=fixture',availableActions:['submitSlider','cancelLogin']};
 const context={URL,Map,Set,JSON,Object,Number,Error,parseSliderResult:()=>{},crypto:{randomUUID:()=> '12345678-1234-4234-a234-123456789abc'},location:{pathname:'/icqq-login/11111111111111111111111111111111/',origin:'https://bot.example',hash:''},history:{replaceState(){}},document:{getElementById:node,createElement(){frame={contentWindow:{}};return frame}},addEventListener:(name:string,handler:(event:any)=>void)=>handlers.set(name,handler),setTimeout:()=>1,clearTimeout(){},AbortSignal:{timeout(ms:number){timers.push(ms);return globalThis.AbortSignal.timeout(hangAction?1:ms)}},
 fetch:async(path:string,init:any)=>{calls.push({path,body:init?.body?JSON.parse(init.body):undefined});if(hangAction&&path.endsWith('/action'))return await new Promise<never>((_,reject)=>{init.signal.addEventListener('abort',()=>reject(new Error('fixture-timeout')),{once:true})});return new Response(JSON.stringify(path.endsWith('/action')?{state:'transitioning'}:state),{status:200})}};
 runInNewContext(source,context);await Bun.sleep(1);
 const send=(data:any,patch:Record<string,unknown>={})=>handlers.get('message')!({source:frame.contentWindow,origin:'https://bot.example',data:{nonce:'12345678-1234-4234-a234-123456789abc',...data},...patch});
 return{node,send,calls,timers,frame};
}
test('captcha failure feedback stays bound to its real-origin frame and nonce without submitting a login action',async()=>{
 const f=await fixture();const original=f.node('status').textContent;expect(f.frame.sandbox).toBe('allow-scripts allow-same-origin');
 f.send({type:'lotus.icqq.captcha-status',reason:'error',code:1001},{origin:'https://evil.example'});expect(f.node('status').textContent).toBe(original);
 f.send({type:'lotus.icqq.captcha-status',reason:'error',code:1001},{origin:'null'});expect(f.node('status').textContent).toBe(original);
 f.send({type:'lotus.icqq.captcha-status',reason:'error',code:1001},{source:{}});expect(f.node('status').textContent).toBe(original);
 f.send({type:'lotus.icqq.captcha-status',reason:'error',nonce:'stale',code:1001});expect(f.node('status').textContent).toBe(original);
 f.send({type:'lotus.icqq.captcha-status',reason:'error',code:1001,ticket:'private-ticket'});expect(f.node('status').textContent).toContain('(1001)');expect(f.node('status').dataset.tone).toBe('error');expect(f.node('status').textContent).not.toContain('private-ticket');
 f.send({type:'lotus.icqq.captcha-status',reason:'ready'});expect(f.node('status').dataset.tone).toBe('info');
 f.send({type:'lotus.icqq.captcha-status',reason:'invented',code:'secret'});expect(f.node('status').textContent).not.toContain('secret');
 expect(f.calls.filter(c=>c.path.endsWith('/action'))).toHaveLength(0);
});
test('a lost host response is bounded, stops waiting and never automatically replays a verification ticket',async()=>{
 const f=await fixture(true);
 f.send({type:'lotus.icqq.captcha',ticket:'fixture-ticket',randstr:'fixture-random'});await Bun.sleep(10);
 expect(f.calls.filter(c=>c.path.endsWith('/action'))).toHaveLength(1);
 expect(f.calls.at(-1)!.body).toMatchObject({action:'submitSlider',ticket:'fixture-ticket'});
 expect(f.timers.every(ms=>ms===20000)).toBe(true);
 expect(f.node('status').textContent).toContain('未收到提交结果');expect(f.node('status').textContent).not.toContain('fixture-ticket');
 f.send({type:'lotus.icqq.captcha',ticket:'fixture-ticket',randstr:'fixture-random'});await Bun.sleep(2);
 expect(f.calls.filter(c=>c.path.endsWith('/action'))).toHaveLength(1);
});
