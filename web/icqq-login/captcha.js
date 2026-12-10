(()=>{const status=document.getElementById('status');let input;try{input=JSON.parse(decodeURIComponent(location.hash.slice(1)));}catch{status.textContent='验证参数已失效。';return;}
 try{history.replaceState(null,'',location.pathname);}catch{/* Opaque sandbox origins cannot change their history URL. */}
 let url,parent;try{url=typeof input.url==='string'?new URL(input.url):null;parent=typeof input.parentOrigin==='string'?new URL(input.parentOrigin):null;}catch{status.textContent='验证参数已失效。';return;}
 if(!url||url.origin!=='https://ssl.captcha.qq.com'||url.pathname!=='/template/wireless_mqq_captcha.html'||url.username||url.password||url.hash||!parent||!['https:','http:'].includes(parent.protocol)||parent.origin!==input.parentOrigin||typeof input.nonce!=='string'||!/^[a-f0-9-]{36}$/.test(input.nonce)){status.textContent='验证参数已失效。';return;}
 const script=document.createElement('script');script.src='https://ssl.captcha.qq.com/template/TCapIframeApi.js'+url.search;
 script.onerror=()=>{status.textContent='QQ 官方验证码未能加载，请返回重试或使用手动验证。';};
 script.onload=()=>{if(typeof capInit!=='function'){script.onerror();return;}status.textContent='请亲自完成下方验证。';
 capInit(document.getElementById('captcha'),{showHeader:true,callback(result){if(!result||result.ret!==0||result.errorCode||typeof result.ticket!=='string'||!result.ticket||result.ticket.length>2048||typeof result.randstr!=='string'||result.randstr.length>2048)return;
 window.parent.postMessage({type:'lotus.icqq.captcha',nonce:input.nonce,ticket:result.ticket,randstr:result.randstr,...(typeof result.sid==='string'?{sid:result.sid}:{})},parent.origin);status.textContent='验证完成，正在提交。';}});};
 document.head.append(script);
})();
