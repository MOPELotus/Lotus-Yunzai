import { PanelFileWorkspace, FileWorkspaceError, fileWorkspaceLimits, checkedWorkspacePath } from "./panel-file-workspace.ts";
import { PanelBackupWorkspace, PanelBackupError, panelBackupLimits } from "./panel-backup-workspace.ts";
import { readPanelJson } from "./panel.ts";

type Endpoint = (request: Request, authorized: () => boolean) => Promise<Response>;
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function fields(value: Record<string, unknown>, keys: string[]) { if (Object.keys(value).some(key => !keys.includes(key))) throw new FileWorkspaceError("invalid"); }
function string(value: unknown) { if (typeof value !== "string") throw new FileWorkspaceError("invalid"); return value; }
function paths(value: unknown): string[] { if (!Array.isArray(value) || value.length > fileWorkspaceLimits.files || !value.every(path => typeof path === "string")) throw new FileWorkspaceError("invalid"); return value; }
function errorResponse(error: unknown) {
  if (error instanceof PanelBackupError) return Response.json({ code: error.code }, { status: error.status });
  if (error instanceof FileWorkspaceError) return Response.json({ code: error.code }, { status: ({ path: 400, unsafe: 403, limit: 413, conflict: 409, missing: 404, permission: 401, invalid: 400, integrity: 422 })[error.code] });
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return Response.json({ code: "missing" }, { status: 404 });
  if (code === "EEXIST" || (error instanceof Error && error.message === "file-workspace-conflict")) return Response.json({ code: "conflict" }, { status: 409 });
  return Response.json({ code: "unavailable" }, { status: 503 });
}
function attachment(bytes: Uint8Array, name: string) {
  return new Response(Buffer.from(bytes), { headers: {
    "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Content-Security-Policy": "sandbox; default-src 'none'",
  } });
}
async function readBackupUpload(request: Request, active: () => boolean) {
  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim() !== "application/octet-stream" || !request.body) throw new FileWorkspaceError("invalid");
  const declared = request.headers.get("Content-Length");
  if (declared && (!/^\d+$/u.test(declared) || Number(declared) > panelBackupLimits.packageBytes)) throw new FileWorkspaceError("limit");
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      if (!active()) throw new FileWorkspaceError("permission");
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > panelBackupLimits.packageBytes) throw new FileWorkspaceError("limit");
      chunks.push(part.value);
    }
    if (!active()) throw new FileWorkspaceError("permission");
    return Buffer.concat(chunks, size);
  } finally { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

/** Registered behind the existing owner-session/bearer panel authorization boundary. */
export function panelFileRoutes(root: URL | string) {
  const workspace = new PanelFileWorkspace(root);
  let backups: Promise<PanelBackupWorkspace> | undefined;
  const getBackups = () => backups ??= workspace.storageDirectory("backups").then(directory => new PanelBackupWorkspace({ directory, workspace }))
    .catch(error => { backups = undefined; throw error; });
  const files: Endpoint = async (request, authorized) => {
    const active = () => !request.signal.aborted && authorized();
    if (!active()) return new Response(null, { status: 401 });
    if (!["GET", "POST"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    try {
      const query = new URL(request.url).searchParams;
      let result: unknown;
      if (request.method === "GET") {
        const action = query.get("action") ?? "list";
        if (action === "list") result = await workspace.list(query.get("path") ?? "");
        else if (action === "trash") result = await workspace.trashList();
        else if (action === "uploads") result = await workspace.uploadList();
        else if (action === "upload-status") result = await workspace.uploadStatus(query.get("id") ?? "");
        else if (action === "download") {
          const path = checkedWorkspacePath(query.get("path"));
          const bytes = await workspace.read(path);
          return active() ? attachment(bytes, path.split("/").at(-1)!) : new Response(null, { status: 401 });
        } else throw new FileWorkspaceError("invalid");
      } else {
        const body = await readPanelJson(request, 1_450_000);
        if (!object(body)) throw new FileWorkspaceError("invalid");
        if (body.action === "mkdir") { fields(body, ["action", "path"]); await workspace.mkdir(string(body.path), active); result = { ok: true }; }
        else if (body.action === "upload-begin") {
          fields(body, ["action", "path", "size", "sha256"]);
          if (typeof body.size !== "number") throw new FileWorkspaceError("invalid");
          result = await workspace.beginUpload(string(body.path), body.size, string(body.sha256), active);
        } else if (body.action === "upload-chunk") {
          fields(body, ["action", "id", "offset", "base64"]);
          const base64 = string(body.base64);
          if (typeof body.offset !== "number" || base64.length > Math.ceil(fileWorkspaceLimits.chunkBytes / 3) * 4 || /[^A-Za-z0-9+/=]/u.test(base64)) throw new FileWorkspaceError("invalid");
          const bytes = Buffer.from(base64, "base64");
          if (bytes.toString("base64") !== base64) throw new FileWorkspaceError("invalid");
          result = await workspace.appendUpload(string(body.id), body.offset, bytes, active);
        } else if (body.action === "upload-finish") { fields(body, ["action", "id"]); result = await workspace.finishUpload(string(body.id), active); }
        else if (body.action === "upload-cancel") { fields(body, ["action", "id"]); await workspace.cancelUpload(string(body.id), active); result = { ok: true }; }
        else if (body.action === "trash") { fields(body, ["action", "path", "confirm"]); if (body.confirm !== true) throw new FileWorkspaceError("invalid"); result = await workspace.trash(string(body.path), active); }
        else if (body.action === "trash-restore") { fields(body, ["action", "id", "confirm"]); if (body.confirm !== true) throw new FileWorkspaceError("invalid"); result = await workspace.restoreTrash(string(body.id), active); }
        else if (body.action === "restore-undo") { fields(body, ["action", "id", "confirm"]); if (body.confirm !== true) throw new FileWorkspaceError("invalid"); result = await workspace.undoRestore(string(body.id), active); }
        else if (body.action === "trash-purge") { fields(body, ["action", "confirm"]); if (body.confirm !== true) throw new FileWorkspaceError("invalid"); result = await workspace.purgeExpired(active); }
        else throw new FileWorkspaceError("invalid");
      }
      return active() ? Response.json(result) : new Response(null, { status: 401 });
    } catch (error) { return active() ? errorResponse(error) : new Response(null, { status: 401 }); }
  };
  const backup: Endpoint = async (request, authorized) => {
    const active = () => !request.signal.aborted && authorized();
    if (!active()) return new Response(null, { status: 401 });
    if (!["GET", "POST"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    try {
      const service = await getBackups(), query = new URL(request.url).searchParams;
      let result: unknown;
      if (request.method === "GET") {
        const action = query.get("action") ?? "list";
        if (action === "list") result = await service.list();
        else if (action === "preview") result = await service.preview(query.get("id") ?? "");
        else if (action === "download") {
          const id = query.get("id") ?? "", bytes = await service.download(id);
          return active() ? attachment(bytes, `${id}.lotus-backup.json`) : new Response(null, { status: 401 });
        } else throw new FileWorkspaceError("invalid");
      } else {
        if (query.get("action") === "import-upload") {
          const summary = await service.importPackage(await readBackupUpload(request, active), active);
          return active() ? Response.json(summary) : new Response(null, { status: 401 });
        }
        const body = await readPanelJson(request);
        if (!object(body)) throw new FileWorkspaceError("invalid");
        if (body.action === "create") { fields(body, ["action", "paths"]); result = await service.create(paths(body.paths), active); }
        else if (body.action === "restore") { fields(body, ["action", "id", "paths", "confirm"]); if (body.confirm !== true) throw new FileWorkspaceError("invalid"); result = await service.restore(string(body.id), paths(body.paths), active); }
        else if (body.action === "import") { fields(body, ["action", "path"]); result = await service.importPackage(await workspace.read(string(body.path)), active); }
        else throw new FileWorkspaceError("invalid");
      }
      return active() ? Response.json(result) : new Response(null, { status: 401 });
    } catch (error) { return active() ? errorResponse(error) : new Response(null, { status: 401 }); }
  };
  return (path: string): Endpoint | undefined => path === "/panel/api/files" ? files : path === "/panel/api/backups" ? backup : undefined;
}
