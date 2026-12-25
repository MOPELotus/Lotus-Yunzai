import { isVerifiedRaster } from "./file-to-url.ts";

type Metadata = Record<string, unknown>;

function label(value: unknown, limit = 32) {
  if (typeof value !== "string" || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)) return;
  const text = value.trim();
  if (text && text.length <= limit) return text;
}

function versioned(name: string | undefined, value: unknown) {
  const version = label(value, 24);
  return name && version && /^v?\d[\w.+-]*$/iu.test(version) ? name + " " + version : name;
}

export function statusLabels(info: Metadata | undefined) {
  const app = label(info?.app_name ?? info?.impl_name, 20);
  const name = /^napcat(?:\.onebot)?$/iu.test(app ?? "") ? "NapCat" : app;
  const version = info?.qq_version ?? info?.im_version;
  const client = label(info?.im_name ?? info?.platform, 16) ?? (version ? "QQ" : undefined);
  return { implementation: versioned(name, info?.app_version ?? info?.impl_version), client: versioned(client, version) };
}

// Only numeric accounts bound by the transport. Never accept a URL from an event.
export async function statusAvatar(id: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(id) || id <= 0 || signal.aborted) return;
  const response = await fetch(`https://q.qlogo.cn/g?b=qq&nk=${id}&s=100`, { signal, redirect: "error" });
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const limit = 512 * 1024;
    if (!response.ok || Number(response.headers.get("content-length")) > limit) return;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) return;
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    if (await isVerifiedRaster(bytes, 1024 * 1024, 1024)) return bytes;
  } finally { await reader.cancel().catch(() => {}); }
}

export function statusNickname(value: unknown) {
  return label(value, 128);
}
