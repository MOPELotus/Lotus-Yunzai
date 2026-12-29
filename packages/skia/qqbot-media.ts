import { loadImage } from "skia-canvas";
import QRCode from "qrcode";
import { renderExactJpeg, renderExactPng } from "./index.ts";
const limit = 24 * 1024 * 1024;
function checked(bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > limit) throw new Error("qqbot-media-size");
}
/** Preserve an already-small image; otherwise bound both the raster and uploaded payload. */
export async function qqBotCompressImage(bytes: Uint8Array, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  checked(bytes, signal);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > limit) throw new Error("qqbot-image-budget");
  if (bytes.length <= maxBytes) return bytes;
  const image = await loadImage(Buffer.from(bytes));
  signal.throwIfAborted();
  if (!image.width || !image.height || image.width * image.height > 32_000_000) throw new Error("qqbot-image-pixels");
  let scale = Math.min(1, 4096 / Math.max(image.width, image.height));
  for (let attempt = 0; attempt < 6; attempt++, scale *= .7) {
    signal.throwIfAborted();
    const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
    const { jpeg } = await renderExactJpeg(width, height, ctx => {
      ctx.fillStyle = "white"; ctx.fillRect(0, 0, width, height);
      ctx.drawImage(image, 0, 0, width, height);
    });
    signal.throwIfAborted();
    if (jpeg.length <= maxBytes) return jpeg;
  }
  throw new Error("qqbot-image-budget");
}

export async function qqBotUrlQr(url: string, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted();
  if (url.length > 2048 || !/^https?:\/\//iu.test(url) || !URL.canParse(url)) throw new Error("qqbot-qr-url");
  const { modules } = QRCode.create(url, { errorCorrectionLevel: "M" });
  const cell = 6, margin = 4, size = (modules.size + margin * 2) * cell;
  const { png } = await renderExactPng(size, size, ctx => {
    ctx.fillStyle = "white"; ctx.fillRect(0, 0, size, size); ctx.fillStyle = "black";
    for (let y = 0; y < modules.size; y++) for (let x = 0; x < modules.size; x++)
      if (modules.get(y, x)) ctx.fillRect((x + margin) * cell, (y + margin) * cell, cell, cell);
  });
  signal.throwIfAborted();
  return png;
}
