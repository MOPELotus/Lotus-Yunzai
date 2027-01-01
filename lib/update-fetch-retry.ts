import { setTimeout as pause } from "node:timers/promises";
import { runUpdateProcess } from "./update-build.ts";
import { getOutboundProxyAddress } from "../packages/http/outbound-proxy.ts";

export { retryableGitFetchFailure } from "./git-network-errors.ts";
import { gitHttp1RetryRequired, retryableGitFetchFailure } from "./git-network-errors.ts";

export interface UpdateFetchDiagnostic {
  readonly stage: "fetch";
  readonly attempt: number;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly retryable: boolean;
  readonly failureKind: string;
  readonly httpStatus?: number;
  readonly httpVersion?: "HTTP/1.1";
}
export function updateFetchDiagnostic(stderr: string, attempt: number, code: number | null, timedOut: boolean): UpdateFetchDiagnostic {
  const status = /(?:HTTP(?:\/[\d.]+)?|returned error:|status(?: code)?)[^\r\n]*?\b([45]\d{2})\b/i.exec(stderr)?.[1];
  const failureKind = /authentication failed|permission denied/i.test(stderr) ? "auth"
    : /repository not found|couldn't find remote ref|invalid refspec|not (?:a )?git repository|corrupt object|bad object/i.test(stderr) ? "repository"
    : timedOut ? "timeout" : /TLS|SSL|gnutls/i.test(stderr) ? "tls"
    : /could not resolve|ENOTFOUND|EAI_AGAIN/i.test(stderr) ? "dns" : status ? "http"
    : /ECONNRESET|connection|early EOF|remote end hung up/i.test(stderr) ? "network" : code === null ? "process" : "unknown";
  return {stage:"fetch",attempt,exitCode:code,timedOut,retryable:retryableGitFetchFailure(stderr,timedOut),failureKind,
    ...(status && {httpStatus:Number(status)})};
}

export async function runUpdateFetch(
  directory: string,
  env: NodeJS.ProcessEnv,
  command: string[],
  signal?: AbortSignal,
  options?: {
    run?: typeof runUpdateProcess;
    pause?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
    diagnostic?: (result: UpdateFetchDiagnostic) => void;
  },
): Promise<boolean> {
  signal?.throwIfAborted();
  const run = options?.run ?? runUpdateProcess;
  const diagnosticLog = options?.diagnostic ?? ((result: UpdateFetchDiagnostic) => console.warn("[update-fetch]", result));
  const proxy = getOutboundProxyAddress();
  const networkEnv = proxy ? { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy } : env;
  let useHttp1 = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    let rejectAbort!: (reason?: unknown) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      signal?.throwIfAborted();
      let diagnostic: { code: number; timedOut: boolean; stderr: string } | undefined;
      let success: boolean;
      try {
        success = await Promise.race([
          run(directory, networkEnv, useHttp1 ? [command[0]!, "-c", "http.version=HTTP/1.1", ...command.slice(1)] : command,
            15000, signal, result => { diagnostic = result; }),
          aborted,
        ]);
      } catch {
        signal?.throwIfAborted();
        diagnosticLog(updateFetchDiagnostic("",attempt+1,null,false));
        return false;
      }
      signal?.throwIfAborted();
      if (success) return true;
      diagnosticLog({ ...updateFetchDiagnostic(diagnostic?.stderr ?? "",attempt+1,diagnostic?.code ?? null,diagnostic?.timedOut ?? false),
        ...(useHttp1 && { httpVersion: "HTTP/1.1" as const }) });
      if (attempt === 2 || !diagnostic ||
          !retryableGitFetchFailure(diagnostic.stderr, diagnostic.timedOut)) return false;
      if (gitHttp1RetryRequired(diagnostic.stderr)) useHttp1 = true;
      const ms = attempt === 0 ? 400 : 1000;
      await Promise.race([
        options?.pause ? options.pause(ms, signal) : pause(ms, undefined, { signal }),
        aborted,
      ]);
      signal?.throwIfAborted();
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
  return false;
}
