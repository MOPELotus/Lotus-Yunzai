import { panelFetch, type PanelAuth } from "./api.ts";
import { fileText } from "./file-workspace-text.ts";

export class WorkspaceRequestError extends Error { constructor(readonly status: number) { super(fileText(status === 409 ? "files.conflict" : "files.error")); } }
export async function workspaceRequest<T>(auth: PanelAuth, resource: "files" | "backups", input: Record<string, unknown> = {}, options: { method?: "GET" | "POST"; signal?: AbortSignal; blob?: boolean } = {}): Promise<T> {
  const method = options.method ?? "GET", query = method === "GET" ? new URLSearchParams(Object.entries(input).map(([key, value]) => [key, String(value)])) : undefined;
  const response = await panelFetch(`${import.meta.env.BASE_URL}api/${resource}${query?.size ? `?${query}` : ""}`, auth, {
    method, ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) } : {}),
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new WorkspaceRequestError(response.status);
  return (options.blob ? response.blob() : response.json()) as Promise<T>;
}
export function workspaceSize(bytes: number) {
  const unit = bytes >= 1024 ** 2 ? "MiB" : bytes >= 1024 ? "KiB" : "B";
  return `${new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(bytes / (unit === "MiB" ? 1024 ** 2 : unit === "KiB" ? 1024 : 1))} ${unit}`;
}
export function workspaceDate(value: number) { return new Date(value).toLocaleString("zh-CN", { hour12: false }); }
export function workspaceDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  link.href = url; link.download = name; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
export async function workspaceUploadBackup<T>(auth: PanelAuth, file: File, signal: AbortSignal): Promise<T> {
  const response = await panelFetch(`${import.meta.env.BASE_URL}api/backups?action=import-upload`, auth, {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  });
  if (!response.ok) throw new WorkspaceRequestError(response.status);
  return response.json() as Promise<T>;
}
