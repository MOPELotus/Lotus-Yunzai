/** Parse an operator-provided result without navigating to or fetching its URL. */
export function parseSliderResult(input) {
 if(typeof input!=='string'||input.length>8192)throw Error('icqq-slider-result');
 const text=input.trim();let value;
 if(text.startsWith('{')||text.startsWith('['))value=JSON.parse(text);
 else if(/^[a-z][a-z0-9+.-]*:/i.test(text)){
  const url=new URL(text);
  const bridge=url.protocol==='jsbridge:'&&url.hostname.toLowerCase()==='onverifycaptcha';
  const official=url.protocol==='https:'&&['ti.qq.com','ssl.captcha.qq.com'].includes(url.hostname);
  if((!bridge&&!official)||url.username||url.password||url.port||url.hash)throw Error('icqq-slider-result');
  for(const name of ['ticket','randstr','sid','p'])if(url.searchParams.getAll(name).length>1)throw Error('icqq-slider-result');
  if(url.searchParams.has('p'))value=JSON.parse(url.searchParams.get('p'));
  else value=Object.fromEntries(['ticket','randstr','sid'].filter(name=>url.searchParams.has(name)).map(name=>[name,url.searchParams.get(name)]));
 }else value={ticket:text};
 if(!value||typeof value!=='object'||Array.isArray(value)||value.ret!==undefined&&value.ret!==0||
   typeof value.ticket!=='string'||!value.ticket||['ticket','randstr','sid'].some(name=>value[name]!==undefined&&
    (typeof value[name]!=='string'||!value[name]||value[name].length>2048||/[\r\n\0]/.test(value[name]))))throw Error('icqq-slider-result');
 return Object.fromEntries(['ticket','randstr','sid'].filter(name=>value[name]!==undefined).map(name=>[name,value[name]]));
}
