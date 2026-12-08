import type { HoyoTransport } from "./credentials.ts";

export const planetSignPage = "https://act.mihoyo.com/planet/community/signin/index.html";
const maxPageBytes = 256 * 1024;
const cacheTtl = 60 * 60_000;

function activityFromPage(page: string): string {
  const assignment = /window\.__SIGNIN_CONFIG_CACHE__\s*=\s*/gu;
  const match = assignment.exec(page);
  if (!match || assignment.exec(page)) throw Error("planet-sign-config-assignment");
  const start = match.index + match[0].length;
  if (page[start] !== "{") throw Error("planet-sign-config-object");
  let depth = 0, quoted = false, escaped = false, end = start;
  for (; end < page.length; end++) {
    const char = page[end];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) break;
  }
  const config: unknown = JSON.parse(page.slice(start, end + 1));
  if (!config || typeof config !== "object" || Array.isArray(config)) throw Error("planet-sign-config-shape");
  const entries = Object.entries(config);
  if (entries.length !== 1) throw Error("planet-sign-config-ambiguous");
  const [id, entry] = entries[0]!;
  if (!/^e\d{15}$/u.test(id) || !entry || typeof entry !== "object" || Array.isArray(entry) ||
      (entry as Record<string, unknown>).biz !== "hyg") throw Error("planet-sign-config-identity");
  return id;
}

async function loadActivity(transport: HoyoTransport) {
  const signal = AbortSignal.timeout(15_000);
  const response = await transport(new URL(planetSignPage), {
    method: "GET", headers: { Accept: "text/html" }, credentials: "omit", redirect: "error",
    referrerPolicy: "no-referrer", signal, keepalive: false,
  });
  if (!response.ok || response.redirected || Number(response.headers.get("Content-Length")) > maxPageBytes || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw Error("planet-sign-config-http");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxPageBytes) throw Error("planet-sign-config-size");
      chunks.push(part.value);
    }
    return activityFromPage(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export function createPlanetSignActivityReader(now = Date.now) {
  const states = new WeakMap<HoyoTransport, { activity?: string; expires: number; pending?: Promise<string> }>();
  return async (transport: HoyoTransport, signal?: AbortSignal): Promise<string> => {
    signal?.throwIfAborted();
    let state = states.get(transport);
    if (!state) { state = { expires: 0 }; states.set(transport, state); }
    if (state.activity && state.expires > now()) return state.activity;
    const current = state;
    const pending = current.pending ??= loadActivity(transport).then(activity => {
      current.activity = activity; current.expires = now() + cacheTtl; current.pending = undefined;
      return activity;
    }, error => { current.pending = undefined; throw error; });
    if (!signal) return pending;
    return new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
    });
  };
}

export const readPlanetSignActivity = createPlanetSignActivityReader();
