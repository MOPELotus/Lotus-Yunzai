import {parseSliderResult} from './slider-result.js';
const byId=id=>document.getElementById(id),root=location.pathname,sections=['qr','slider','device','auth'];
let state,csrf='',pending=false,poll,frame,nonce='',lastGeneration='',actionError='';const claimed=new Map();
const message=(text,tone='info')=>{byId('status').textContent=text;byId('status').dataset.tone=tone;};
const terminal=status=>{clearTimeout(poll);byId('challenge').hidden=true;byId('captcha-frame').replaceChildren();state=undefined;csrf='';message(status==='complete'?'登录已完成，此链接已失效。':status==='cancelled'?'本次登录已取消，此链接已失效。':'验证已结束或链接已失效，请重新获取登录链接。',status==='complete'?'success':'error');};
function render(value){
 if(['complete','cancelled','failed'].includes(value.state)){terminal(value.state);return;}
 state=value;csrf=value.csrf||csrf;
 if(value.state==='transitioning'){byId('challenge').hidden=true;message('验证已提交，正在等待下一步…');return;}
 if(value.state!=='challenge'){terminal('failed');return;}
 byId('challenge').hidden=false;
 for(const name of sections)byId(name+'-section').hidden=value.kind!==(name==='qr'?'qrcode':name);
 byId('verification-qr-section').hidden=!value.url||!['device','auth'].includes(value.kind);
 const available=value.availableActions||[],used=[...(value.usedActions||[]),...(claimed.get(value.generation)||[])];
 for(const [id,action]of[['confirm-qr','confirmQrCode'],['send-sms','sendSmsCode'],['resume-auth','resumeAuth'],['cancel','cancelLogin'],['submit-slider','submitSlider']]){
  byId(id).hidden=!available.includes(action);byId(id).disabled=pending||used.includes(action);
 }
 byId('start-slider').disabled=pending||used.includes('submitSlider');byId('sms-code').disabled=pending||used.includes('submitSmsCode');byId('sms-form').querySelector('button').disabled=byId('sms-code').disabled;
 byId('phone').textContent=value.phone||'由 QQ 官方验证页面确认';
 const link=byId('official-link');link.hidden=!value.url;if(value.url)link.href=value.url;else link.removeAttribute('href');
 byId('device-info').hidden=!value.device;byId('device-json').value=value.device?JSON.stringify(value.device,null,2):'';
 if(lastGeneration!==value.generation){
  lastGeneration=value.generation;actionError='';byId('slider-result').value='';byId('sms-code').value='';byId('captcha-frame').replaceChildren();frame=undefined;nonce='';
  if(value.url&&['device','auth'].includes(value.kind)){const img=byId('verification-qr');img.removeAttribute('src');img.src=root+'verification-qr';}
  if(value.hasImage&&value.kind==='qrcode'){const img=byId('qr');img.removeAttribute('src');img.src=root+'image';}
  if(value.kind==='slider'&&value.url&&available.includes('submitSlider'))openSlider();
 }
 if(actionError){message(actionError,'error');return;}
 message(value.kind==='qrcode'?'请使用手机 QQ 扫码并确认。':value.kind==='slider'?'需要完成滑块验证。':value.kind==='device'?"请使用手机 QQ 扫描下方二维码完成官方设备验证，完成后返回本页点击“已完成验证，继续登录”。":'需要完成 QQ 官方身份验证。');
}
async function request(path,init){const response=await fetch(root+path,{credentials:'same-origin',cache:'no-store',redirect:'error',...init,signal:AbortSignal.timeout(20000)});let result;try{result=await response.json();}catch{throw Error('network');}return{response,result};}
async function refresh(){
 clearTimeout(poll);if(pending)return;
 try{const{response,result}=await request('state');if(!response.ok){terminal('failed');return;}render(result);}
 catch{message('暂时无法读取状态，请检查网络后刷新页面。','error');}
 if(state)poll=setTimeout(refresh,2000);
}
async function perform(action,data={}){
 if(pending||!state?.generation)return;const used=claimed.get(state.generation)||new Set();used.add(action);claimed.set(state.generation,used);pending=true;actionError='';clearTimeout(poll);render(state);message('请求已提交，正在等待结果…');
 try{
  const{response,result}=await request('action',{method:'POST',headers:{'Content-Type':'application/json','X-Lotus-CSRF':csrf},body:JSON.stringify({...data,action,generation:state.generation})});
  if(response.status===401||response.status===410){terminal('failed');return;}
  render(result);if(!response.ok)actionError=response.status===409?'验证阶段已变化，或该操作已提交；请查看当前提示。':'本次提交未确认成功，请查看当前状态。';
 }catch{actionError='未收到提交结果，请勿重复提交；稍后刷新状态。';}
 finally{pending=false;if(state){render(state);poll=setTimeout(refresh,1500);}}
}
byId('confirm-qr').onclick=()=>perform('confirmQrCode');byId('send-sms').onclick=()=>perform('sendSmsCode');byId('resume-auth').onclick=()=>perform('resumeAuth');byId('cancel').onclick=()=>perform('cancelLogin');
byId('sms-form').onsubmit=event=>{event.preventDefault();const code=byId('sms-code').value.trim();if(/^\d{4,8}$/.test(code))void perform('submitSmsCode',{code});};
byId('submit-slider').onclick=()=>{const input=byId('slider-result').value.trim();let data;try{data=parseSliderResult(input);}catch{message('请输入有效的 ticket、JSON 或 onVerifyCAPTCHA 回调链接','error');return;}
 if(!data||typeof data.ticket!=='string'||!data.ticket||data.ticket.length>2048||['ticket','randstr','sid'].some(key=>data[key]!==undefined&&(typeof data[key]!=='string'||data[key].length>2048))){message('验证结果格式不正确。','error');return;}void perform('submitSlider',Object.fromEntries(['ticket','randstr','sid'].filter(key=>data[key]!==undefined).map(key=>[key,data[key]])));};
byId('copy-device').onclick=async()=>{try{await navigator.clipboard.writeText(byId('device-json').value);message('设备资料已复制。');}catch{byId('device-json').select();message('请手动复制已选中的设备资料。');}};
function openSlider(){
 if(!state?.url)return;actionError='';const url=new URL(state.url);if(!((url.origin==='https://ssl.captcha.qq.com'&&url.pathname==='/template/wireless_mqq_captcha.html')||(url.origin==='https://ti.qq.com'&&url.pathname==='/safe/tools/captcha/sms-verify-login'))){message('当前验证地址不支持内嵌，请打开 QQ 官方页面并手动填写验证结果。','error');return;}
 nonce=crypto.randomUUID();frame=document.createElement('iframe');frame.title='QQ 官方滑块验证';frame.sandbox='allow-scripts allow-same-origin';
 frame.src='/icqq-login/captcha/#'+encodeURIComponent(JSON.stringify({url:state.url,nonce,parentOrigin:location.origin}));byId('captcha-frame').replaceChildren(frame);
}
byId('start-slider').onclick=openSlider;
addEventListener('message',event=>{if(!frame||event.source!==frame.contentWindow||event.origin!==location.origin||!event.data||event.data.nonce!==nonce)return;
 const data=event.data;
 if(data.type==='lotus.icqq.captcha-status'){
  const texts={load:'官方验证组件加载失败，可稍后重试。',closed:'你已关闭本次验证，如需继续请点击“打开验证”。',invalid:'验证组件回调格式异常，未向 QQ 提交。',policy:'当前页面策略阻止了验证资源加载，请向维护者提供脱敏后的错误码。',script:'官方验证脚本运行异常，未收到验证结果。',error:"验证返回错误，请稍后重试",ready:'验证组件已显示，请由本人完成验证。'};
  if(!Object.hasOwn(texts,data.reason))return;
  const code=Number.isSafeInteger(data.code)&&Math.abs(data.code)<=2147483647?` (${data.code})`:'';
  actionError=data.reason==='ready'?'':texts[data.reason]+code;
  if(actionError)message(actionError,'error');else message(texts.ready);
  return;
 }
 if(data.type!=='lotus.icqq.captcha')return;
 if(typeof data.ticket!=='string'||!data.ticket||data.ticket.length>2048||typeof data.randstr!=='string'||data.randstr.length>2048)return;
 byId('captcha-frame').replaceChildren();frame=undefined;nonce='';void perform('submitSlider',{ticket:data.ticket,randstr:data.randstr,...(typeof data.sid==='string'&&data.sid.length<=2048?{sid:data.sid}:{})});});
const fragment=location.hash;history.replaceState(null,'',root);
const ticket=/^#ticket=([A-Za-z0-9_-]{43})$/.exec(fragment)?.[1];
if(ticket){request('redeem',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket})}).then(({response,result})=>{if(!response.ok){terminal('failed');return;}render(result);if(state)poll=setTimeout(refresh,1500);}).catch(()=>terminal('failed'));}else void refresh();
