import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";
import { hasSilkVoicePackets } from "./qq-voice.ts";

export const panelMessageAudioLimits = Object.freeze({ inputBytes: 8 * 1024 * 1024, seconds: 120, concurrency: 2 });
const sampleRate = 16_000;
const pcmLimit = panelMessageAudioLimits.seconds * sampleRate * 2;
const workerKind = "lotus-panel-message-audio-v1";
let running = 0;

export interface PanelMessageAudio {
  bytes: Uint8Array;
  mimeType: "audio/wav";
  durationMs: number;
}

function invalid(code: string): never { throw new Error(`panel-message-audio-${code}`); }

function wave(pcm: Uint8Array): PanelMessageAudio {
  if (!pcm.byteLength || pcm.byteLength % 2) invalid("decode");
  if (pcm.byteLength > pcmLimit) invalid("duration");
  const bytes = Buffer.alloc(44 + pcm.byteLength);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(pcm.byteLength, 40); bytes.set(pcm, 44);
  return { bytes, mimeType: "audio/wav", durationMs: pcm.byteLength / (sampleRate * 2) * 1000 };
}

function inputFormat(bytes: Uint8Array): string {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 16));
  const ascii = header.toString("ascii");
  if (ascii.startsWith("#!AMR\n") || ascii.startsWith("#!AMR-WB\n")) return "amr";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WAVE") return "wav";
  if (ascii.startsWith("OggS")) return "ogg";
  if (ascii.startsWith("fLaC")) return "flac";
  if (ascii.slice(4, 8) === "ftyp") return "mov";
  if (ascii.startsWith("ID3")) return "mp3";
  if (header[0] === 255 && ((header[1] ?? 0) & 0xf6) === 0xf0) return "aac";
  if (header[0] === 255 && ((header[1] ?? 0) & 0xe0) === 0xe0) return "mp3";
  return invalid("format");
}

function silkPacketLimit(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = bytes[0] === 2 ? 10 : 9, packets = 0;
  while (offset + 2 <= bytes.byteLength) {
    const size = view.getInt16(offset, true); offset += 2;
    if (size === -1) break;
    offset += size;
    if (++packets > panelMessageAudioLimits.seconds * 50) invalid("duration");
  }
}

async function decodeSilk(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  silkPacketLimit(bytes);
  const worker = new Worker(new URL(import.meta.url), { workerData: { kind: workerKind, bytes } });
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      const stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      worker.once("message", (data: unknown) => {
        signal.removeEventListener("abort", stop);
        if (!data || typeof data !== "object" || !("pcm" in data) || !(data.pcm instanceof Uint8Array)) {
          reject(new Error("panel-message-audio-decode")); return;
        }
        resolve(data.pcm);
      });
      worker.once("error", () => { signal.removeEventListener("abort", stop); reject(new Error("panel-message-audio-decode")); });
      worker.once("exit", code => {
        signal.removeEventListener("abort", stop);
        if (code !== 0) reject(new Error("panel-message-audio-decode"));
      });
      if (signal.aborted) stop();
    });
  } finally { await worker.terminate(); }
}

async function decodeFfmpeg(bytes: Uint8Array, format: string, signal: AbortSignal): Promise<Uint8Array> {
  if (!Bun.which("ffmpeg")) invalid("unavailable");
  const child = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-max_alloc", "16777216", "-threads", "1",
    "-filter_threads", "1", "-protocol_whitelist", "pipe", "-format_whitelist", format, "-f", format,
    "-probesize", "1048576", "-analyzeduration", "2000000", "-i", "pipe:0", "-map", "0:a:0",
    "-t", String(panelMessageAudioLimits.seconds + 1 / sampleRate), "-vn", "-sn", "-dn", "-ac", "1", "-ar", String(sampleRate),
    "-f", "s16le", "pipe:1"], { stdin: bytes, stdout: "pipe", stderr: "ignore" });
  const stop = () => child.kill();
  signal.addEventListener("abort", stop, { once: true });
  const reader = child.stdout.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > pcmLimit) invalid("duration");
      chunks.push(next.value);
    }
    const code = await child.exited;
    signal.throwIfAborted();
    if (code !== 0 || !length) invalid("decode");
    return Buffer.concat(chunks, length);
  } finally {
    signal.removeEventListener("abort", stop); child.kill();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function convertPanelMessageAudio(bytes: Uint8Array, signal: AbortSignal): Promise<PanelMessageAudio> {
  signal.throwIfAborted();
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > panelMessageAudioLimits.inputBytes) invalid("size");
  if (running >= panelMessageAudioLimits.concurrency) invalid("busy");
  const silk = hasSilkVoicePackets(bytes), format = silk ? undefined : inputFormat(bytes);
  const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  running++;
  try {
    const pcm = silk ? await decodeSilk(bytes, active) : await decodeFfmpeg(bytes, format!, active);
    active.throwIfAborted();
    return wave(pcm);
  } finally { running--; }
}

if (!isMainThread && workerData?.kind === workerKind && workerData.bytes instanceof Uint8Array) {
  void (async () => {
    const { decode } = await import("silk-wasm");
    const result = await decode(workerData.bytes, sampleRate);
    if (result.duration > panelMessageAudioLimits.seconds * 1000 || result.data.byteLength > pcmLimit) invalid("duration");
    parentPort!.postMessage({ pcm: result.data });
    parentPort!.close();
  })();
}
