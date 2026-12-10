import { hasSilkVoicePackets } from "../qq-voice.ts";
export {qqBotCompressImage,qqBotUrlQr} from "@lotus-yunzai/skia/qqbot-media";
const limit = 24 * 1024 * 1024;
function checked(bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > limit) throw new Error("qqbot-media-size");
}
/** The public Bot API accepts SILK voice; ffmpeg only sees caller-owned local bytes. */
export async function qqBotEncodeAudio(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  checked(bytes, signal);
  if (hasSilkVoicePackets(bytes)) return bytes;
  const active = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const child = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0",
    "-t", "120", "-vn", "-ac", "1", "-ar", "24000", "-f", "s16le", "pipe:1"],
    { stdin: bytes, stdout: "pipe", stderr: "ignore" });
  const stop = () => child.kill();
  active.addEventListener("abort", stop, { once: true });
  try {
    const [pcm, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
    active.throwIfAborted();
    if (code !== 0 || pcm.byteLength === 0 || pcm.byteLength > 120 * 24_000 * 2) throw new Error("qqbot-audio-convert");
    const { encode } = await import("silk-wasm");
    const encoded = await encode(pcm, 24_000);
    active.throwIfAborted();
    if (!hasSilkVoicePackets(encoded.data)) throw new Error("qqbot-audio-encode");
    return encoded.data;
  } finally { active.removeEventListener("abort", stop); child.kill(); }
}
