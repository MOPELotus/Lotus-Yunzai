import { expect, test } from "bun:test";
import { qqBotEncodeAudio, qqBotCompressImage, qqBotUrlQr } from "../lib/adapters/qqbot-media-tools.ts";
import { hasSilkVoicePackets } from "../lib/qq-voice.ts";
import { decode } from "silk-wasm";
import { renderPngWithoutFooter } from "@lotus-yunzai/skia";

const signal = new AbortController().signal;
test.skipIf(!Bun.which("ffmpeg"))("QQBot converts local WAV to decodable SILK and preserves existing voice (requires FFmpeg)", async () => {
  const samples = 2400, wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin(i * Math.PI * 440 / 12000) * 5000), 44 + i * 2);
  const silk = await qqBotEncodeAudio(wav, signal);
  expect(hasSilkVoicePackets(silk)).toBe(true);
  expect((await decode(silk, 24000)).duration).toBeGreaterThanOrEqual(80);
  expect(await qqBotEncodeAudio(silk, signal)).toBe(silk);
  await expect(qqBotEncodeAudio(wav, AbortSignal.abort())).rejects.toThrow();
});
test.skipIf(Bun.env.LOTUS_QQBOT_GPU_TEST !== "1")("QQBot QR and compression use the physical GPU", async () => {
  const qr = await qqBotUrlQr("https://www.lotusshared.cn/yunzai/", signal);
  expect(Buffer.from(qr).readUInt32BE(16)).toBeGreaterThan(100);
  const source = await renderPngWithoutFooter(900, 500, ctx => {
    for (let y = 0; y < 500; y += 5) for (let x = 0; x < 900; x += 5) {
      ctx.fillStyle = `rgb(${x % 256},${y % 256},${(x * y) % 256})`; ctx.fillRect(x, y, 5, 5);
    }
  }, "gpu");
  expect(source.engine.renderer).toBe("GPU");
  expect(source.engine.device).toMatch(/RTX A4000/);
  const png = source.png, budget = Math.floor(png.length / 2);
  const jpeg = await qqBotCompressImage(png, budget, signal);
  expect(jpeg.length).toBeLessThanOrEqual(budget);
  expect(jpeg[0]).toBe(255); expect(jpeg[1]).toBe(216);
  expect(await qqBotCompressImage(qr, qr.length, signal)).toBe(qr);
  if (Bun.env.LOTUS_QQBOT_GPU_EVIDENCE) {
    await Bun.write(`${Bun.env.LOTUS_QQBOT_GPU_EVIDENCE}/qr.png`, qr);
    await Bun.write(`${Bun.env.LOTUS_QQBOT_GPU_EVIDENCE}/compressed.jpg`, jpeg);
    await Bun.write(`${Bun.env.LOTUS_QQBOT_GPU_EVIDENCE}/engine.json`, JSON.stringify(source.engine));
  }
});
