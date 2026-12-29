import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("exact JPEG shares backend selection and only retries native backend failures", async () => {
  // Backend contracts are mocked; this test never initializes a CPU or software renderer.
  const source = `
    import assert from 'node:assert/strict';
    import {mock} from 'bun:test';
    const fixture=Buffer.from([255,216,255,217]);
    const constructed=[],encodings=[];let unavailable=false,failEncoding='',changeAfterEncode=false,warnings=0;
    console.warn=()=>{warnings++};
    class Canvas {
      gpu=false;changed=false;
      constructor(width,height){this.width=width;this.height=height;constructed.push(this)}
      get engine(){return this.gpu
        ? unavailable||this.changed?{renderer:'CPU',error:'fixture unavailable'}:{renderer:'GPU',device:'fixture hardware backend'}
        :{renderer:'CPU'};}
      getContext(){return {fillRect(){}}}
      async toBuffer(format,options){
        encodings.push({backend:this.gpu?'gpu':'cpu',format,options,width:this.width,height:this.height});
        if(failEncoding===(this.gpu?'gpu':'cpu')||failEncoding==='both')throw Error('fixture encode failure');
        if(this.gpu&&changeAfterEncode)this.changed=true;
        return fixture;
      }
    }
    mock.module('skia-canvas',()=>({Canvas,loadImage(){throw Error('unexpected image load')},FontLibrary:{load(){}}}));
    mock.module(${JSON.stringify(fileURLToPath(new URL("./builtin-fonts.ts", import.meta.url)))},()=>({
      prepareBuiltinFonts(){},builtinFontFallback:'fixture font',builtinFooterFontFallback:'fixture footer font'
    }));
    const {renderExactJpeg,imageRenderFailureCategory,ImageSizeLimitError}=await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)});
    const reset=()=>{constructed.length=0;encodings.length=0;unavailable=false;failEncoding='';changeAfterEncode=false;warnings=0};
    let draws=0;
    unavailable=true;
    const automatic=await renderExactJpeg(64,32,()=>{draws++});
    assert.equal(automatic.engine.renderer,'CPU');assert.ok(automatic.fallbackReason);assert.equal(automatic.jpeg,fixture);
    assert.deepEqual(constructed.map(canvas=>canvas.gpu),[true,false]);assert.equal(draws,1);assert.equal(warnings,1);
    assert.deepEqual(encodings,[{backend:'cpu',format:'jpg',options:{quality:.8},width:64,height:32}]);
    reset();unavailable=true;
    await assert.rejects(renderExactJpeg(64,32,()=>{},'gpu'),error=>imageRenderFailureCategory(error)==='backend');
    assert.deepEqual(constructed.map(canvas=>canvas.gpu),[true]);assert.equal(encodings.length,0);assert.equal(warnings,0);
    reset();
    const explicitCpu=await renderExactJpeg(64,32,()=>{},'cpu');
    assert.equal(explicitCpu.engine.renderer,'CPU');assert.equal(explicitCpu.fallbackReason,undefined);
    assert.deepEqual(constructed.map(canvas=>canvas.gpu),[false]);assert.equal(warnings,0);
    reset();failEncoding='gpu';draws=0;
    const encoded=await renderExactJpeg(64,32,()=>{draws++});
    assert.equal(encoded.jpeg,fixture);assert.equal(encoded.engine.renderer,'CPU');assert.equal(draws,2);
    assert.deepEqual(encodings.map(encoding=>encoding.backend),['gpu','cpu']);
    assert.ok(encodings.every(encoding=>encoding.format==='jpg'&&encoding.options.quality===.8));
    reset();failEncoding='both';
    await assert.rejects(renderExactJpeg(64,32,()=>{}),error=>imageRenderFailureCategory(error)==='backend');
    assert.deepEqual(encodings.map(encoding=>encoding.backend),['gpu','cpu']);
    reset();changeAfterEncode=true;
    const checked=await renderExactJpeg(64,32,()=>{});
    assert.equal(checked.engine.renderer,'CPU');assert.ok(checked.fallbackReason);
    assert.deepEqual(encodings.map(encoding=>encoding.backend),['gpu','cpu']);
    reset();draws=0;
    const businessError=Error('fixture business failure');
    await assert.rejects(renderExactJpeg(64,32,()=>{draws++;throw businessError}),error=>error===businessError);
    assert.equal(draws,1);assert.equal(constructed.length,1);assert.equal(encodings.length,0);assert.equal(warnings,0);
    const controller=new AbortController();controller.abort();draws=0;
    await assert.rejects(renderExactJpeg(64,32,()=>{draws++;controller.signal.throwIfAborted()}),error=>error===controller.signal.reason);
    assert.equal(draws,1);assert.equal(imageRenderFailureCategory(controller.signal.reason),'aborted');
    reset();
    for(const [width,height] of [[0,1],[1,-1],[1.5,1],[Number.MAX_SAFE_INTEGER+1,1]])
      assert.throws(()=>renderExactJpeg(width,height,()=>{}),RangeError);
    for(const [width,height] of [[32769,1],[1,32769],[16001,16000]])
      assert.throws(()=>renderExactJpeg(width,height,()=>{}),ImageSizeLimitError);
    assert.equal(constructed.length,0);
    await renderExactJpeg(32768,1,()=>{},'gpu');assert.equal(encodings[0].width,32768);
    console.log('exact-jpeg-backend-contracts-ok');
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", source], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toContain("exact-jpeg-backend-contracts-ok");
}, 15_000);
