import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(new URL("../packages/skia/", import.meta.url));
const backendModule = fileURLToPath(new URL("../packages/skia/index.ts", import.meta.url));
const mediaModule = new URL("../packages/skia/qqbot-media.ts", import.meta.url).href;
const canvasModule = Bun.resolveSync("skia-canvas", packageDirectory);
const qrModule = Bun.resolveSync("qrcode", packageDirectory);

async function isolated(assertions: string) {
  // Only record drawing calls and return mock bytes. No GPU or CPU renderer is initialized.
  const source = `
import assert from 'node:assert/strict';
import {mock} from 'bun:test';
const state={
  image:{width:1000,height:500},decoded:0,canvasConstructions:0,preset:'standard',
  jpegCalls:[],pngCalls:[],qrCalls:[],jpegQueue:[],pngResult:Buffer.from('mock-png'),
  decodeAction:undefined,jpegAction:undefined,pngAction:undefined,
};
function context(){
  return {fillStyle:'',calls:[],fillRect(...args){this.calls.push({kind:'fill',color:this.fillStyle,args})},
    drawImage(...args){this.calls.push({kind:'image',args})}};
}
mock.module(${JSON.stringify(canvasModule)},()=>({
  Canvas:class{constructor(){state.canvasConstructions++;throw Error('media must use the shared backend')}},
  loadImage:async()=>{state.decoded++;state.decodeAction?.();return state.image},
}));
mock.module(${JSON.stringify(backendModule)},()=>({
  setImageRenderPreset(value){state.preset=value},
  nativeImageRasterScale(){return state.preset==='low'?1:4},
  async renderExactJpeg(width,height,draw,mode='auto'){
    assert.equal(mode,'auto');const ctx=context();await draw(ctx);
    state.jpegCalls.push({width,height,mode,calls:ctx.calls});state.jpegAction?.();
    return {jpeg:state.jpegQueue.shift()??Buffer.alloc(1025),engine:{renderer:'mock'}};
  },
  async renderExactPng(width,height,draw,mode='auto'){
    assert.equal(mode,'auto');const ctx=context();await draw(ctx);
    state.pngCalls.push({width,height,mode,calls:ctx.calls});state.pngAction?.();
    return {png:state.pngResult,engine:{renderer:'mock'}};
  },
}));
mock.module(${JSON.stringify(qrModule)},()=>({default:{create(url,options){
  state.qrCalls.push({url,options});return {modules:{size:21,get(y,x){
    assert.ok(y>=0&&y<21&&x>=0&&x<21);
    return y===0&&x===0||y===9&&x===4||y===20&&x===20;
  }}};
}}}));
const {qqBotCompressImage,qqBotUrlQr}=await import(${JSON.stringify(mediaModule)});
const shared=await import(${JSON.stringify(new URL("../packages/skia/index.ts", import.meta.url).href)});
const input=new Uint8Array(2048),signal=new AbortController().signal;
${assertions}
assert.equal(state.canvasConstructions,0);
console.log('qqbot-shared-backend-contract-ok');
`;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", source], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toContain("qqbot-shared-backend-contract-ok");
}

test("QQBot QR uses shared automatic rendering with fixed cells and quiet zone in both presets", () => isolated(`
for(const preset of ['standard','low']){
  shared.setImageRenderPreset(preset);
  const url='https://example.com/qqbot';
  assert.equal(await qqBotUrlQr(url,signal),state.pngResult);
  const call=state.pngCalls.at(-1);
  assert.deepEqual([call.width,call.height,call.mode],[174,174,'auto']);
  assert.deepEqual(call.calls,[
    {kind:'fill',color:'white',args:[0,0,174,174]},
    {kind:'fill',color:'black',args:[24,24,6,6]},
    {kind:'fill',color:'black',args:[48,78,6,6]},
    {kind:'fill',color:'black',args:[144,144,6,6]},
  ]);
  assert.deepEqual(state.qrCalls.at(-1),{url,options:{errorCorrectionLevel:'M'}});
}
const before=state.qrCalls.length;
for(const url of ['ftp://example.com/a','https://','https://example.com/'+ 'a'.repeat(2048)]){
  await assert.rejects(qqBotUrlQr(url,signal),/qqbot-qr-url/);
}
assert.equal(state.qrCalls.length,before);
assert.equal(state.pngCalls.length,2);
`));

test("QQBot compression preserves input guards, JPEG budget, white background and bounded automatic retries", () => isolated(`
const small=new Uint8Array(1024);
assert.equal(await qqBotCompressImage(small,1024,signal),small);
assert.equal(state.decoded,0);assert.equal(state.jpegCalls.length,0);
for(const budget of [0,1023,1024.5,Infinity,24*1024*1024+1]){
  await assert.rejects(qqBotCompressImage(input,budget,signal),/qqbot-image-budget/);
}
await assert.rejects(qqBotCompressImage(new Uint8Array(),1024,signal),/qqbot-media-size/);
await assert.rejects(qqBotCompressImage(new Uint8Array(24*1024*1024+1),1024,signal),/qqbot-media-size/);
assert.equal(state.decoded,0);
for(const dimensions of [[0,100],[100,0],[8000,4001]]){
  state.image={width:dimensions[0],height:dimensions[1]};
  await assert.rejects(qqBotCompressImage(input,1024,signal),/qqbot-image-pixels/);
}
assert.equal(state.jpegCalls.length,0);
state.image={width:8000,height:4000};
const boundary=Buffer.from([255,216,255,217]);state.jpegQueue=[boundary];
assert.equal(await qqBotCompressImage(input,1024,signal),boundary);
assert.deepEqual(state.jpegCalls.map(c=>[c.width,c.height]),[[4096,2048]]);
state.jpegCalls=[];
state.image={width:10000,height:2000};
const decodedBefore=state.decoded;
await assert.rejects(qqBotCompressImage(input,1024,signal),/qqbot-image-budget/);
assert.equal(state.decoded,decodedBefore+1);
assert.deepEqual(state.jpegCalls.map(c=>[c.width,c.height]),[
  [4096,819],[2867,573],[2007,401],[1405,281],[983,197],[688,138],
]);
for(const call of state.jpegCalls){
  assert.equal(call.mode,'auto');
  assert.deepEqual(call.calls,[
    {kind:'fill',color:'white',args:[0,0,call.width,call.height]},
    {kind:'image',args:[state.image,0,0,call.width,call.height]},
  ]);
}
state.jpegCalls=[];state.image={width:1000,height:500};
const final=Buffer.from([255,216,255,217]);
state.jpegQueue=[Buffer.alloc(1025),Buffer.alloc(1025),final];
assert.equal(await qqBotCompressImage(input,1024,signal),final);
assert.deepEqual(state.jpegCalls.map(c=>[c.width,c.height]),[[1000,500],[700,350],[490,245]]);
`));

test("QQBot automatic media work honors cancellation before decode and after asynchronous rendering", () => isolated(`
const aborted=AbortSignal.abort();
await assert.rejects(qqBotCompressImage(input,1024,aborted),{name:'AbortError'});
await assert.rejects(qqBotUrlQr('https://example.com/',aborted),{name:'AbortError'});
assert.equal(state.decoded,0);assert.equal(state.qrCalls.length,0);
const decoding=new AbortController();state.decodeAction=()=>decoding.abort();
await assert.rejects(qqBotCompressImage(input,1024,decoding.signal),{name:'AbortError'});
assert.equal(state.jpegCalls.length,0);state.decodeAction=undefined;
const encoding=new AbortController();state.jpegQueue=[Buffer.from([255,216,255,217])];
state.jpegAction=()=>encoding.abort();
await assert.rejects(qqBotCompressImage(input,1024,encoding.signal),{name:'AbortError'});
assert.equal(state.jpegCalls.length,1);state.jpegAction=undefined;
const qr=new AbortController();state.pngAction=()=>qr.abort();
await assert.rejects(qqBotUrlQr('https://example.com/',qr.signal),{name:'AbortError'});
assert.equal(state.pngCalls.length,1);
`));
