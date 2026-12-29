import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("QQBot login QR card uses the shared automatic backend", async () => {
  const source = `
    import assert from 'node:assert/strict';
    import {mock} from 'bun:test';
    const png=Buffer.from([137,80,78,71]),fixture={png,engine:{renderer:'CPU'},fallbackReason:'fixture backend unavailable'};
    let qrOptions,cardModel,cardOptions;
    mock.module('qrcode',()=>({default:{async toBuffer(url,options){assert.equal(url,'https://example.test/authorized-login');qrOptions=options;return png}}}));
    mock.module(${JSON.stringify(fileURLToPath(new URL("../packages/skia/passport-qr-card.ts", import.meta.url)))},()=>({
      async renderPassportQrCard(model,options){cardModel=model;cardOptions=options;return fixture;}
    }));
    const {renderQqBotLoginQr}=await import(${JSON.stringify(new URL("../lib/adapters/qqbot-profiles.ts", import.meta.url).href)});
    const result=await renderQqBotLoginQr('https://example.test/authorized-login',42,'fixture-time');
    assert.equal(result,fixture);assert.deepEqual(qrOptions,{margin:1,scale:10,errorCorrectionLevel:'M'});
    assert.deepEqual(cardModel,{profileId:42,qrPng:png,generatedAt:'fixture-time'});assert.deepEqual(cardOptions,{mode:'auto'});
    console.log('qqbot-login-qr-backend-ok');
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", source], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toContain("qqbot-login-qr-backend-ok");
}, 15_000);
