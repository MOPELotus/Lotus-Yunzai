import { CredentialsError, panelFetch, type PanelAuth } from "./api.ts";
import { messageHistoryText as t } from "./message-history-text.ts";
export interface HistoryPart { type: string; text?: string; name?: string; mediaId?: string; details?: string; children?: HistoryPart[] }
export interface HistoryRow { id: string; timestamp: number; account: string; adapter: string; conversation: string;
  kind: "private" | "group" | "channel" | "temporary"; sender: string; senderName?: string; messageId: string;
  parts: HistoryPart[]; repeatable: boolean }
export interface HistorySnapshot { enabled: boolean; includePrivate: boolean; expiresAt: number; revision: number;
  count: number; page: number; pages: number; rows: HistoryRow[];
  conversations: { key: string; account: string; adapter: string; kind: HistoryRow["kind"]; id: string }[] }
export async function historyRequest(auth: PanelAuth, suffix = "", options: { body?: unknown; query?: URLSearchParams; signal?: AbortSignal } = {}) {
  const response = await panelFetch(`${import.meta.env.BASE_URL}api/messages${suffix}${options.query?.size ? `?${options.query}` : ""}`, auth, {
    method: options.body === undefined ? "GET" : "POST", signal: options.signal,
    ...(options.body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) }),
  });
  if (response.status === 401 || response.status === 403) throw new CredentialsError(t("unauthorized"));
  if (!response.ok) { const data = await response.json().catch(() => ({})) as { code?: string };
    throw new Error(t(data.code === "media-unavailable" ? "mediaError" : ["busy", "changed", "invalid", "rejected"].includes(data.code ?? "") ? data.code! : "requestFailed")); }
  return response;
}
export async function readMessageHistory(auth: PanelAuth, query?: URLSearchParams, signal?: AbortSignal): Promise<HistorySnapshot> {
  const data = await (await historyRequest(auth, "", { query, signal })).json();
  if (!data || !Array.isArray(data.rows) || !Array.isArray(data.conversations) || typeof data.revision !== "number") throw new Error(t("requestFailed"));
  return data as HistorySnapshot;
}
