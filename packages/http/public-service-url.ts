const uidPlaceholder = /\{uid\}/giu;
const controls = /[\p{Cc}\p{Cf}]/u;

/** Build an administrator-configured public UID endpoint without URL credentials. */
export function buildPublicServiceUrl(raw: unknown, uid: string): URL | undefined {
  if (typeof raw !== "string" || !raw.isWellFormed() || !/^\d{9,10}$/u.test(uid)) return;
  const value = raw.trim();
  if (!value || value.length > 2048 || controls.test(value) || value.includes("#")) return;
  const encoded = encodeURIComponent(uid);
  const hasPlaceholder = /\{uid\}/iu.test(value);
  const built = hasPlaceholder ? value.replace(uidPlaceholder, encoded) : value.includes("?")
    ? value.endsWith("=") ? value + encoded : undefined
    : value.replace(/\/+$/u, "") + "/" + encoded;
  if (!built) return;
  try {
    const url = new URL(built);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) return;
    return url;
  } catch { return; }
}

export function normalizePublicServiceUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const value = raw.trim();
  if (!value) return "";
  return buildPublicServiceUrl(value, "100000006") ? value : undefined;
}

export function normalizePublicServiceName(raw: unknown, fallback = "Custom"): string {
  if (typeof raw !== "string" || !raw.isWellFormed()) return fallback;
  return [...raw.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim()].slice(0, 60).join("") || fallback;
}
