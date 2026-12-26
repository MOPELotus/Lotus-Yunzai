import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { panelApi } from "../lib/panel.ts";
import { panelFileRoutes } from "../lib/panel-file-routes.ts";
import { PanelFileWorkspace, fileWorkspaceLimits } from "../lib/panel-file-workspace.ts";
const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lotus-panel-file-routes-")); directories.push(root);
  const handler = panelApi("fixture-owner", [], panelFileRoutes(root));
  const call = async (resource: string, input?: unknown, auth = true) => {
    const result = await handler(new Request(`http://localhost/panel/api/${resource}`, {
      method: input === undefined ? "GET" : "POST", headers: { ...(auth ? { Authorization: "Bearer fixture-owner" } : {}), ...(input === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    }));
    expect(result).toBeDefined(); return result!;
  };
  return { root, handler, call };
}
describe("panel file route integration", () => {
  test("reuses panel authorization for listings, writes and downloads", async () => {
    const { call } = await fixture();
    expect((await call("files", undefined, false)).status).toBe(401);
    expect((await call("files", { action: "mkdir", path: "docs" }, false)).status).toBe(401);
    expect((await call("backups", undefined, false)).status).toBe(401);
    const concurrent = await Promise.all([call("files"), call("files?action=uploads"), call("files?action=trash")]);
    expect(concurrent.map(response => response.status)).toEqual([200, 200, 200]);
    expect((await call("files")).status).toBe(200);
    expect((await call("files", { action: "mkdir", path: "docs" })).status).toBe(200);
    expect((await (await call("files")).json()).entries[0].path).toBe("docs");
  });
  test("durably resumes acknowledged chunks, handles retransmission and completes with integrity", async () => {
    const { root, call } = await fixture();
    const content = Buffer.alloc(fileWorkspaceLimits.chunkBytes + 5, 65);
    const first = await (await call("files", { action: "upload-begin", path: "note.txt", size: content.length, sha256: hash(content) })).json();
    expect(first.received).toBe(0);
    const post = { action: "upload-chunk", id: first.id, offset: 0, base64: content.subarray(0, fileWorkspaceLimits.chunkBytes).toString("base64") };
    expect((await (await call("files", post)).json()).received).toBe(fileWorkspaceLimits.chunkBytes);
    const pending = await (await call("files?action=uploads")).json();
    expect(pending.entries[0].id).toBe(first.id); expect(pending.entries[0].received).toBe(fileWorkspaceLimits.chunkBytes);
    expect(pending.entries[0].base64).toBeUndefined();
    expect((await (await call("files", post)).json()).received).toBe(fileWorkspaceLimits.chunkBytes);
    const restarted = new PanelFileWorkspace(root);
    const resumed = await restarted.beginUpload("note.txt", content.length, hash(content));
    expect(resumed.id).toBe(first.id); expect(resumed.received).toBe(fileWorkspaceLimits.chunkBytes);
    expect((await call("files", { action: "upload-chunk", id: first.id, offset: fileWorkspaceLimits.chunkBytes, base64: content.subarray(fileWorkspaceLimits.chunkBytes).toString("base64") })).status).toBe(200);
    expect((await call("files", { action: "upload-finish", id: first.id })).status).toBe(200);
    const download = await call("files?action=download&path=note.txt");
    expect(download.headers.get("Content-Disposition")).toStartWith("attachment;");
    expect(download.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(Buffer.from(await download.arrayBuffer())).toEqual(content);
    expect((await (await call("files?action=uploads")).json()).entries).toEqual([]);
  });
  test("lets the owner cancel abandoned chunks while preserving published files", async () => {
    const { call } = await fixture(), content = Buffer.from("pending");
    const pending = await (await call("files", { action: "upload-begin", path: "pending.txt", size: content.length, sha256: hash(content) })).json();
    await call("files", { action: "upload-chunk", id: pending.id, offset: 0, base64: content.toString("base64") });
    expect((await call("files", { action: "upload-cancel", id: pending.id })).status).toBe(200);
    expect((await (await call("files?action=uploads")).json()).entries).toEqual([]);
    expect((await call("files", { action: "upload-finish", id: pending.id })).status).toBe(404);
    const empty = await (await call("files", { action: "upload-begin", path: "empty.txt", size: 0, sha256: hash(Buffer.alloc(0)) })).json();
    expect((await call("files", { action: "upload-finish", id: empty.id })).status).toBe(200);
    expect((await (await call("files")).json()).entries.map((entry: { path: string }) => entry.path)).toEqual(["empty.txt"]);
  });
  test("requires explicit confirmation for delete and restores from recycle bin", async () => {
    const { root, call } = await fixture(), workspace = new PanelFileWorkspace(root);
    await workspace.restore([{ path: "note.txt", bytes: Buffer.from("note") }]);
    expect((await call("files", { action: "trash", path: "note.txt" })).status).toBe(400);
    const removed = await (await call("files", { action: "trash", path: "note.txt", confirm: true })).json();
    expect((await call("files?action=download&path=note.txt")).status).toBe(404);
    expect((await call("files", { action: "trash-restore", id: removed.id, confirm: true })).status).toBe(200);
    expect(new TextDecoder().decode(await workspace.read("note.txt"))).toBe("note");
  });
  test("previews and selectively restores backups with an explicit reversible action", async () => {
    const { root, call } = await fixture(), workspace = new PanelFileWorkspace(root);
    await workspace.restore([{ path: "a.txt", bytes: Buffer.from("old-a") }, { path: "b.txt", bytes: Buffer.from("old-b") }]);
    const backup = await (await call("backups", { action: "create", paths: ["a.txt", "b.txt"] })).json();
    const preview = await (await call(`backups?action=preview&id=${backup.id}`)).json();
    expect(preview.entries.map((entry: { path: string }) => entry.path)).toEqual(["a.txt", "b.txt"]);
    expect(preview.entries[0].sha256).toBe(hash(Buffer.from("old-a")));
    await workspace.restore([{ path: "a.txt", bytes: Buffer.from("new-a") }, { path: "b.txt", bytes: Buffer.from("new-b") }]);
    expect((await call("backups", { action: "restore", id: backup.id, paths: ["a.txt"] })).status).toBe(400);
    const restored = await (await call("backups", { action: "restore", id: backup.id, paths: ["a.txt"], confirm: true })).json();
    expect(restored.restored).toBe(1); expect(new TextDecoder().decode(await workspace.read("b.txt"))).toBe("new-b");
    expect((await call("files", { action: "restore-undo", id: restored.recoveryId, confirm: true })).status).toBe(200);
    expect(new TextDecoder().decode(await workspace.read("a.txt"))).toBe("new-a");
  });
  test("imports its own exported backup larger than the workspace single-file limit", async () => {
    const { root, handler, call } = await fixture(), workspace = new PanelFileWorkspace(root);
    await workspace.restore([{ path: "large.txt", bytes: Buffer.alloc(25 * 1024 ** 2, 65) }]);
    const backup = await (await call("backups", { action: "create", paths: ["large.txt"] })).json();
    const exported = Buffer.from(await (await call(`backups?action=download&id=${backup.id}`)).arrayBuffer());
    expect(exported.length).toBeGreaterThan(fileWorkspaceLimits.fileBytes);
    const imported = await handler(new Request("http://localhost/panel/api/backups?action=import-upload", { method: "POST", headers: { Authorization: "Bearer fixture-owner", "Content-Type": "application/octet-stream" }, body: exported }));
    expect(imported?.status).toBe(200); expect((await imported!.json()).fileCount).toBe(1);
  }, 15000);
  test("rejects path escapes, secret contents, malformed chunks, oversized and foreign packages", async () => {
    const { handler, call } = await fixture();
    expect((await call("files", { action: "mkdir", path: "../outside" })).status).toBe(400);
    expect((await call("files", { action: "upload-chunk", id: crypto.randomUUID(), offset: 0, base64: "!" })).status).toBe(400);
    const content = Buffer.from("-----BEGIN PRIVATE KEY-----\nsynthetic-test-only");
    const upload = await (await call("files", { action: "upload-begin", path: "ordinary.txt", size: content.length, sha256: hash(content) })).json();
    await call("files", { action: "upload-chunk", id: upload.id, offset: 0, base64: content.toString("base64") });
    expect((await call("files", { action: "upload-finish", id: upload.id })).status).toBe(403);
    for (const [body, headers] of [["PK foreign archive", {}], ["x", { "Content-Length": String(91 * 1024 ** 2) }]] as const) {
      const result = await handler(new Request("http://localhost/panel/api/backups?action=import-upload", { method: "POST", headers: { Authorization: "Bearer fixture-owner", "Content-Type": "application/octet-stream", ...headers }, body }));
      expect(result?.status).toBe(body === "x" ? 413 : 400);
    }
  });
});
