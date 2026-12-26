import {test,expect} from 'bun:test';
import {parseSliderResult} from '../web/icqq-login/slider-result.js';
test('operator slider answers accept ticket, JSON and captured QQ callbacks without network access',()=>{
 expect(parseSliderResult('fixture-ticket')).toEqual({ticket:'fixture-ticket'});
 const answer={ticket:'fixture+ticket',randstr:'fixture/random',sid:'fixture-sid'};
 expect(parseSliderResult(JSON.stringify(answer))).toEqual(answer);
 const params=new URLSearchParams(answer);
 expect(parseSliderResult('jsbridge://onVerifyCAPTCHA?'+params)).toEqual(answer);
 expect(parseSliderResult('https://ti.qq.com/onVerifyCAPTCHA?'+params)).toEqual(answer);
 expect(parseSliderResult('jsbridge://onVerifyCAPTCHA?p='+encodeURIComponent(JSON.stringify({ret:0,...answer})))).toEqual(answer);
});
test('operator slider answer parsing rejects unrelated origins, duplicate fields and failed or oversized results',()=>{
 for(const value of ['','https://evil.example/?ticket=fixture','jsbridge://other?ticket=fixture',
  'https://ti.qq.com/?ticket=a&ticket=b','https://ti.qq.com/?ticket=a#secret',
  'https://user@ti.qq.com/?ticket=a','https://ti.qq.com:8443/?ticket=a',
  '{"ret":1,"ticket":"fixture"}','{"ticket":""}','{"ticket":"x","sid":"a\\nb"}',
  JSON.stringify({ticket:'x'.repeat(2049)}),'x'.repeat(8193),'[]']){
  expect(()=>parseSliderResult(value)).toThrow();
 }
});
