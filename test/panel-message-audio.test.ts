import { expect, test } from "bun:test";
import { convertPanelMessageAudio, panelMessageAudioLimits } from "../lib/panel-message-audio.ts";

const signal = () => new AbortController().signal;
// Generated locally with FFmpeg Flite ("one", slt), then libopencore-amrnb / silk-wasm. No external media.
const speechAmr = Buffer.from("IyFBTVIKPAL2q7Ru+cXAw8cP4TIQZIAAf/0WFeYoAAW/19K120A8BpMkkeYZkEAW48W+qOIDi1SH6vsqAC3ZvqLmeeJZsDwCcpn8pxhIAQ6i2kBBGYCDUxAVwBNq/+eFo8SN63eAPAiKgP33CZgBLW0agJgOF/w7wptnBK09nVDImILeGlA8Ansk/e9AEAAXzdqsFXVY2ApwMw8Ryn98fnFMl3HiEDwI2IM97rQiYDwHz9Ca4TONxTvyW78lJkTEzo84l2GgPAJ7I7v65QBAF6aqNwXOcA82cFv26ZwEVcRbfkraoYA84Hcdj7n7AkBbx3rxJ05I4SPHjU47CYNp16ZNBGAMgDwOeIS1ZtgGAA79X6qt3oWCV5IZYkVn71kDb7dX3G0gPAR5IIvjtxpAF0U63AXzn/hIwkqCnzABcjIOw+QsO+A8CNkkvw7EigCwL5pBZp2cxgsJxkxkLel0L2eBs4YGwDwEA8To01Dv5JOPe3U3A25fQVoerZbJGDkPsJxG1RiQPAQRn5GGv/XFsT46p2TXvPvI1UH0/iXIp1Fm22izv3A8BAY8SZhJ+ag21XrjTPISyGI9DjqdE9BTAGQMNCtoMDwEEjpJkrv4ofuBWqPzWNnxb5TUAtr5BIavaHp3rPLwPAYHt0GH/fOD2SraI2VpoNklwLI/mxDihz/4j/ziUDA84EQC6YfX+fSjgYr3eVOAaFGKkWtD+bdXPnhiKQbo8DwUR7Hph+3/lokuWsq32ODavqYePFAJ2rcTa55A39CQPAhLuumH93r+ASjabDJN1IVAfecXLhhR5iLgkmz/IZA8GkAV6Yf9+HaJgGpPJ9p53AAo5QpSB9w1ZByhhKCEsDzgUhNRh//5fgGASHJFW7TraVsu8u+/F+spFBFFnnfwPAZHgemYJW4cIy7nJWjifLiRNAwIpEjBJLhnaANx+EA8BXmIUZgyeRwjgRn06u8Ps9iMs0Uhx2XhZ2l8koqKcDwECifpmYvKGGeEB4tJupGShIXHs09EkYgXgdj0AqowPAIVppGZn0qh/4LawTvtB+aSMyQB1/U6/bxLI30n0vA8BAemSZ4HtClllFspEFOSQ3eB9w7pI/VRfGB5g5T0sDwCBcuZnn+vAfMoiv0bc8zFO4nyqvI//GnypEop6XhwPAQU2UG1T/nh+4f621JM8ehAVZWXoggqASi6C40oWvA8AgRZkeBbnkHrJiplWoW13os6PpLNj1bH5qGPQZc6kDwEIX1B5Mfa4fDRWkT62y7v0gWIwhGI3PD+oXBuBA6wPAIFy4nk74QhXnnqVK/UqetQsR4D2wD3mVV+/8+klvA8BKagscS4CRDpB1k1K4y1r7qek6IAb6gNbTZPq3VvADwMfmftcmQMAeDyGiorTgpJgUhwS54VHkw+vYoT42xAPAajWpEg6A8Bpfg6E9Cq34NVP9Ayiv2XWCinP/GVPPA8Btp7j/m+AcAeCtk/4lBim/SrAvsAFZQyebaAE1sJkDwCe2nN+NgAgFCUKgWL+rP4umNOHxuhMYLV+D+EhGjQPET3Gjv2pQVBC/L/FpA0fqN27z2TGOYjfk0Wx58JSwA8AG9nua7yHSAf0isgofBbeBjfvgF7SR3cf6Tdvi26MDxSkJiTuXIBABy1erFV79CSPB3EQNdiNZB3ePTC4+5APAJcf5NnABlBDaaPGk6xhp/eGVVyahiGjp6AqKybfkA=", "base64");
const speechSilk = Buffer.from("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", "base64");

function verifyWave(result: Awaited<ReturnType<typeof convertPanelMessageAudio>>) {
  const bytes = Buffer.from(result.bytes);
  expect(result.mimeType).toBe("audio/wav");
  expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
  expect(bytes.readUInt32LE(4)).toBe(bytes.byteLength - 8);
  expect(bytes.toString("ascii", 8, 16)).toBe("WAVEfmt ");
  expect(bytes.readUInt32LE(24)).toBe(16_000);
  expect(bytes.readUInt32LE(40)).toBe(bytes.byteLength - 44);
  expect(result.durationMs).toBe(800);
  let energy = 0;
  for (let offset = 44; offset < bytes.byteLength; offset += 2) energy += Math.abs(bytes.readInt16LE(offset));
  expect(energy).toBeGreaterThan(100_000);
}

test("message voice converts owned SILK speech to a complete seekable WAV", async () => {
  verifyWave(await convertPanelMessageAudio(speechSilk, signal()));
});

test.skipIf(!Bun.which("ffmpeg"))("message voice converts owned AMR speech and accepts the resulting WAV", async () => {
  const result = await convertPanelMessageAudio(speechAmr, signal());
  verifyWave(result);
  verifyWave(await convertPanelMessageAudio(result.bytes, signal()));
});

test("message voice rejects paths, URLs, playlist data, oversized and malformed input", async () => {
  for (const input of ["file:///etc/passwd", "https://example.invalid/private.amr",
    Buffer.from("#EXTM3U\nfile:///etc/passwd"), Buffer.from("#!SILK_V3\u0001"), new Uint8Array(),
    new Uint8Array(panelMessageAudioLimits.inputBytes + 1)]) {
    await expect(convertPanelMessageAudio(input as Uint8Array, signal())).rejects.toThrow(/panel-message-audio-(size|format)/);
  }
  await expect(convertPanelMessageAudio(speechSilk, AbortSignal.abort())).rejects.toThrow();
});

test("message voice bounds SILK packet count before decoding", async () => {
  const packets = panelMessageAudioLimits.seconds * 50 + 1;
  const input = Buffer.alloc(9 + packets * 3);
  input.write("#!SILK_V3");
  for (let offset = 9; offset < input.length; offset += 3) { input.writeUInt16LE(1, offset); input[offset + 2] = 1; }
  await expect(convertPanelMessageAudio(input, signal())).rejects.toThrow("panel-message-audio-duration");
});

test("message voice bounds parallel decoders and releases slots after cancellation", async () => {
  const first = new AbortController(), second = new AbortController();
  const pending = [convertPanelMessageAudio(speechSilk, first.signal), convertPanelMessageAudio(speechSilk, second.signal)];
  await expect(convertPanelMessageAudio(speechSilk, signal())).rejects.toThrow("panel-message-audio-busy");
  first.abort(); second.abort();
  expect((await Promise.allSettled(pending)).every(result => result.status === "rejected")).toBe(true);
  verifyWave(await convertPanelMessageAudio(speechSilk, signal()));
});

test.skipIf(!Bun.which("ffmpeg"))("message voice rejects audio beyond its duration limit", async () => {
  const result = await convertPanelMessageAudio(speechAmr, signal());
  const speech = result.bytes.subarray(44);
  const pcmBytes = (panelMessageAudioLimits.seconds + 1) * 16_000 * 2;
  const input = Buffer.alloc(44 + pcmBytes);
  input.set(result.bytes.subarray(0, 44));
  input.writeUInt32LE(input.byteLength - 8, 4); input.writeUInt32LE(pcmBytes, 40);
  for (let offset = 44; offset < input.byteLength; offset += speech.byteLength) {
    input.set(speech.subarray(0, Math.min(speech.byteLength, input.byteLength - offset)), offset);
  }
  await expect(convertPanelMessageAudio(input, signal())).rejects.toThrow("panel-message-audio-duration");
});
