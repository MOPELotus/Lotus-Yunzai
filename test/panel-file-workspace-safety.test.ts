import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PanelBackupWorkspace } from "../lib/panel-backup-workspace.ts";
import { checkedWorkspaceContent, checkedWorkspacePath, PanelFileWorkspace } from "../lib/panel-file-workspace.ts";

const directories: string[] = [];
const bytes = (value: string) => new TextEncoder().encode(value);
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lotus-panel-files-safety-")); directories.push(root);
  const workspace = new PanelFileWorkspace(root); await workspace.list();
  return { root, workspace, files: join(root, "internal", "panel-files", "workspace"), storage: join(root, "internal", "panel-files") };
}
async function upload(workspace: PanelFileWorkspace, path: string, value: string) {
  const content = bytes(value), record = await workspace.beginUpload(path, content.byteLength, hash(content));
  if (content.byteLength) await workspace.appendUpload(record.id, 0, content);
  return workspace.finishUpload(record.id);
}

describe("panel file workspace safety and recovery", () => {
  test("rejects unsafe paths and recognized credential payloads", () => {
    for (const path of ["../x.txt", "/etc/passwd", "a/../b", "a/.env", "a//b", "a\\b", "a/%2e%2e/b", "a:file", "config/harmless.txt", "my-cookie.txt", "key.pem", "a/end.", "a/ b"])
      expect(() => checkedWorkspacePath(path)).toThrow();
    for (const text of ["-----BEGIN PRIVATE KEY-----\nsynthetic-test-only", '{"access_token":"synthetic-test-only"}', "PASSWORD=synthetic-test-only", "SESSDATA=synthetic-test-only"])
      expect(() => checkedWorkspaceContent("plain.txt", bytes(text))).toThrow();
    expect(checkedWorkspacePath("资料/说明.txt")).toBe("资料/说明.txt");
    expect(() => checkedWorkspaceContent("plain.txt", bytes("ordinary workspace note"))).not.toThrow();
  });

  test("keeps outside sentinel files untouched when a directory or file is symlinked", async () => {
    const f = await fixture(), outside = join(f.root, "outside"); await mkdir(outside, { mode: 0o700 });
    const sentinel = join(outside, "sentinel.txt"); await writeFile(sentinel, "outside-sentinel", { mode: 0o600 });
    await symlink(outside, join(f.files, "linked"), "dir");
    await expect(f.workspace.read("linked/sentinel.txt")).rejects.toBeDefined();
    await expect(f.workspace.restore([{ path: "linked/sentinel.txt", bytes: bytes("new") }])).rejects.toBeDefined();
    await rm(join(f.files, "linked")); await symlink(sentinel, join(f.files, "file.txt"));
    await expect(f.workspace.read("file.txt")).rejects.toBeDefined();
    await expect(f.workspace.trash("file.txt")).rejects.toBeDefined();
    expect(await readFile(sentinel, "utf8")).toBe("outside-sentinel");
  });

  test("rejects hardlinked files and a symlinked private storage directory", async () => {
    const f = await fixture(), target = join(f.root, "target.txt"); await writeFile(target, "sentinel", { mode: 0o600 });
    await link(target, join(f.files, "hard.txt"));
    await expect(f.workspace.read("hard.txt")).rejects.toBeDefined();
    expect(await readFile(target, "utf8")).toBe("sentinel");
    const other = await fixture(); await rm(other.storage, { recursive: true });
    await symlink(f.storage, other.storage, "dir");
    await expect(other.workspace.list()).rejects.toBeDefined();
  });

  test("revalidates file credentials before exposing an externally modified file", async () => {
    const f = await fixture(); await upload(f.workspace, "plain.txt", "safe");
    await writeFile(join(f.files, "plain.txt"), "-----BEGIN PRIVATE KEY-----\nsynthetic-test-only", { mode: 0o600 });
    await expect(f.workspace.read("plain.txt")).rejects.toBeDefined();
    await expect(f.workspace.snapshot(["plain.txt"])).rejects.toBeDefined();
  });

  test("restores selected backup files and retains a verified recovery point for explicit undo", async () => {
    const f = await fixture(); await upload(f.workspace, "a.txt", "original-a"); await upload(f.workspace, "b.txt", "original-b");
    const backups = new PanelBackupWorkspace({ directory: await f.workspace.storageDirectory("backups"), workspace: f.workspace });
    const backup = await backups.create(["a.txt", "b.txt"]);
    const change = await f.workspace.restore([{ path: "a.txt", bytes: bytes("new-a") }, { path: "b.txt", bytes: bytes("new-b") }]);
    expect(change.recoveryId).toBeString();
    const selected = await backups.restore(backup.id, ["a.txt"]);
    expect(await readFile(join(f.files, "a.txt"), "utf8")).toBe("original-a");
    expect(await readFile(join(f.files, "b.txt"), "utf8")).toBe("new-b");
    expect((await f.workspace.trashList()).entries.some(entry => entry.id === selected.recoveryId && entry.kind === "restore")).toBe(true);
    await f.workspace.undoRestore(selected.recoveryId!);
    expect(await readFile(join(f.files, "a.txt"), "utf8")).toBe("new-a");
    expect(await readFile(join(f.files, "b.txt"), "utf8")).toBe("new-b");
  });

  test("rolls back an entire batch when authorization expires after its first write", async () => {
    const f = await fixture(); await upload(f.workspace, "a.txt", "old-a"); await upload(f.workspace, "b.txt", "old-b");
    const active = () => readFileSync(join(f.files, "a.txt"), "utf8") !== "new-a";
    await expect(f.workspace.restore([{ path: "a.txt", bytes: bytes("new-a") }, { path: "b.txt", bytes: bytes("new-b") }], active)).rejects.toBeDefined();
    expect(await readFile(join(f.files, "a.txt"), "utf8")).toBe("old-a");
    expect(await readFile(join(f.files, "b.txt"), "utf8")).toBe("old-b");
    expect((await f.workspace.trashList()).entries).toHaveLength(0);
  });

  test("preserves later user edits and every other target when explicit undo conflicts", async () => {
    const f = await fixture(); await upload(f.workspace, "a.txt", "old-a"); await upload(f.workspace, "b.txt", "old-b");
    const result = await f.workspace.restore([{ path: "a.txt", bytes: bytes("new-a") }, { path: "b.txt", bytes: bytes("new-b") }]);
    await writeFile(join(f.files, "b.txt"), "user-edited-b", { mode: 0o600 });
    await expect(f.workspace.undoRestore(result.recoveryId!)).rejects.toBeDefined();
    expect(await readFile(join(f.files, "a.txt"), "utf8")).toBe("new-a");
    expect(await readFile(join(f.files, "b.txt"), "utf8")).toBe("user-edited-b");
  });

  test("validates every retained original before any explicit undo mutation", async () => {
    const f = await fixture(); await upload(f.workspace, "a.txt", "old-a"); await upload(f.workspace, "b.txt", "old-b");
    const result = await f.workspace.restore([{ path: "a.txt", bytes: bytes("new-a") }, { path: "b.txt", bytes: bytes("new-b") }]);
    await writeFile(join(f.storage, "trash", result.recoveryId!, "before-1"), "damaged-test-original", { mode: 0o600 });
    await expect(f.workspace.undoRestore(result.recoveryId!)).rejects.toBeDefined();
    expect(await readFile(join(f.files, "a.txt"), "utf8")).toBe("new-a");
    expect(await readFile(join(f.files, "b.txt"), "utf8")).toBe("new-b");
  });

  test("recovers an interrupted new-file restore that still has its staging hardlink", async () => {
    const f = await fixture(), content = bytes("new-file");
    const result = await f.workspace.restore([{ path: "new.txt", bytes: content }]);
    const recordDirectory = join(f.storage, "trash", result.recoveryId!);
    // Reproduce the durable state between linking the prepared file and unlinking its stage.
    await link(join(f.files, "new.txt"), join(recordDirectory, "after-0"));
    const metaPath = join(recordDirectory, "meta.json"), meta = JSON.parse(await readFile(metaPath, "utf8"));
    meta.state = "applying"; await writeFile(metaPath, JSON.stringify(meta), { mode: 0o600 });
    const restarted = new PanelFileWorkspace(f.root);
    expect((await restarted.list()).entries).toHaveLength(0);
    expect((await restarted.trashList()).entries).toHaveLength(0);
  });

  test("finishes an interrupted upload publication without leaving a two-link file", async () => {
    const f = await fixture(), content = bytes("upload-content");
    const record = await f.workspace.beginUpload("new.txt", content.byteLength, hash(content));
    await f.workspace.appendUpload(record.id, 0, content);
    await link(join(f.storage, "uploads", record.id, "content"), join(f.files, "new.txt"));
    const restarted = new PanelFileWorkspace(f.root);
    await restarted.finishUpload(record.id);
    expect(new TextDecoder().decode(await restarted.read("new.txt"))).toBe("upload-content");
    expect((await lstat(join(f.files, "new.txt"))).nlink).toBe(1);
  });

  test("recovers a published upload metadata journal left with its temporary hardlink", async () => {
    const f = await fixture(), content = bytes("upload-content");
    const record = await f.workspace.beginUpload("new.txt", content.byteLength, hash(content));
    await f.workspace.appendUpload(record.id, 0, content);
    const metadata = join(f.storage, "uploads", record.id, "meta.json");
    await link(metadata, metadata + "." + crypto.randomUUID());
    const restarted = new PanelFileWorkspace(f.root);
    await restarted.finishUpload(record.id);
    expect(new TextDecoder().decode(await restarted.read("new.txt"))).toBe("upload-content");
  });

  test("recovers a published trash metadata journal without losing the deleted file", async () => {
    const f = await fixture(); await upload(f.workspace, "plain.txt", "original");
    const deleted = await f.workspace.trash("plain.txt");
    const metadata = join(f.storage, "trash", deleted.id, "meta.json");
    await link(metadata, metadata + "." + crypto.randomUUID());
    const restarted = new PanelFileWorkspace(f.root);
    expect((await restarted.list()).entries).toHaveLength(0);
    await restarted.restoreTrash(deleted.id);
    expect(new TextDecoder().decode(await restarted.read("plain.txt"))).toBe("original");
  });

  test("cleans unpublished upload and restore preparation records before accepting later work", async () => {
    const f = await fixture(); await upload(f.workspace, "plain.txt", "original");
    const uploadDirectory = join(f.storage, "uploads", crypto.randomUUID());
    await mkdir(uploadDirectory, { mode: 0o700 }); await writeFile(join(uploadDirectory, "content"), "unpublished", { mode: 0o600 });
    await writeFile(join(uploadDirectory, "meta.json." + crypto.randomUUID()), "partial-test-journal", { mode: 0o600 });
    const restoreDirectory = join(f.storage, "trash", crypto.randomUUID());
    await mkdir(restoreDirectory, { mode: 0o700 });
    await writeFile(join(restoreDirectory, "before-0"), "original", { mode: 0o600 });
    await writeFile(join(restoreDirectory, "after-0"), "unpublished-change", { mode: 0o600 });
    const restarted = new PanelFileWorkspace(f.root);
    expect((await restarted.list()).entries.map(entry => entry.path)).toEqual(["plain.txt"]);
    const record = await restarted.beginUpload("new.txt", 0, hash(new Uint8Array()));
    expect(record.path).toBe("new.txt");
    expect(await readFile(join(f.files, "plain.txt"), "utf8")).toBe("original");
    await expect(lstat(restoreDirectory)).rejects.toBeDefined();
    await expect(lstat(uploadDirectory)).rejects.toBeDefined();
  });

  test("preserves a modified published upload and its stage when restart integrity validation conflicts", async () => {
    const f = await fixture(), content = bytes("upload-content");
    const record = await f.workspace.beginUpload("new.txt", content.byteLength, hash(content));
    await f.workspace.appendUpload(record.id, 0, content);
    const stage = join(f.storage, "uploads", record.id, "content"), published = join(f.files, "new.txt");
    await link(stage, published); await writeFile(published, "later-user-edit", { mode: 0o600 });
    await expect(new PanelFileWorkspace(f.root).finishUpload(record.id)).rejects.toBeDefined();
    expect(await readFile(published, "utf8")).toBe("later-user-edit");
    expect(await readFile(stage, "utf8")).toBe("later-user-edit");
    expect((await lstat(published)).nlink).toBe(2);
  });

  test("preserves a modified restore publication and its stage on restart conflict", async () => {
    const f = await fixture(), result = await f.workspace.restore([{ path: "new.txt", bytes: bytes("new-file") }]);
    const directory = join(f.storage, "trash", result.recoveryId!), published = join(f.files, "new.txt"), stage = join(directory, "after-0");
    await link(published, stage); await writeFile(published, "later-user-edit", { mode: 0o600 });
    const metaPath = join(directory, "meta.json"), meta = JSON.parse(await readFile(metaPath, "utf8"));
    meta.state = "applying"; await writeFile(metaPath, JSON.stringify(meta), { mode: 0o600 });
    await expect(new PanelFileWorkspace(f.root).list()).rejects.toBeDefined();
    expect(await readFile(published, "utf8")).toBe("later-user-edit");
    expect(await readFile(stage, "utf8")).toBe("later-user-edit");
  });

  test("rechecks explicit undo authorization after asynchronous preflight before any target mutation", async () => {
    const f = await fixture(); await upload(f.workspace, "a.txt", "old-a");
    const restored = await f.workspace.restore([{ path: "a.txt", bytes: bytes("new-a") }]);
    let active = true;
    const permitted = () => { if (active) queueMicrotask(() => { active = false; }); return active; };
    await expect(f.workspace.undoRestore(restored.recoveryId!, permitted)).rejects.toBeDefined();
    expect(await readFile(join(f.files, "a.txt"), "utf8")).toBe("new-a");
    expect((await f.workspace.trashList()).entries.some(entry => entry.id === restored.recoveryId)).toBe(true);
    await f.workspace.undoRestore(restored.recoveryId!);
    expect(await readFile(join(f.files, "a.txt"), "utf8")).toBe("old-a");
  });

  test("preflights the directory limit and case-folded aliases before staging a restore", async () => {
    const f = await fixture();
    await expect(f.workspace.restore(Array.from({ length: 257 }, (_, index) => ({ path: "folder-" + index + "/note.txt", bytes: bytes("x") })))).rejects.toMatchObject({ code: "limit" });
    expect((await f.workspace.list()).entries).toEqual([]);
    await expect(f.workspace.restore([{ path: "A.txt", bytes: bytes("a") }, { path: "a.txt", bytes: bytes("b") }])).rejects.toBeDefined();
    await expect(f.workspace.restore([{ path: "Folder", bytes: bytes("a") }, { path: "folder/a.txt", bytes: bytes("b") }])).rejects.toBeDefined();
    await expect(f.workspace.restore([{ path: "ς.txt", bytes: bytes("a") }, { path: "σ.txt", bytes: bytes("b") }])).rejects.toBeDefined();
    expect((await f.workspace.list()).entries).toEqual([]);
    expect((await f.workspace.trashList()).entries).toEqual([]);
    for (const path of ["CON", "aux.txt", "LPT1.txt", "COM¹.txt", "CONOUT$"]) expect(() => checkedWorkspacePath(path)).toThrow();
  });

  test("reserves declared upload storage against a fixed private-area budget", async () => {
    const f = await fixture(); await upload(f.workspace, "sentinel.txt", "keep");
    for (let index = 0; index < 7; index++) await f.workspace.beginUpload("file-" + index + ".bin", 32 * 1024 ** 2, hash(new Uint8Array()));
    await expect(f.workspace.beginUpload("last.bin", 32 * 1024 ** 2, hash(new Uint8Array()))).rejects.toMatchObject({ code: "limit" });
    expect(await readFile(join(f.files, "sentinel.txt"), "utf8")).toBe("keep");
  });

  test("validates all recycled directory contents before moving any back into the workspace", async () => {
    const f = await fixture(); await f.workspace.mkdir("folder"); await upload(f.workspace, "folder/plain.txt", "original");
    const deleted = await f.workspace.trash("folder"), content = join(f.storage, "trash", deleted.id, "content");
    const outside = join(f.root, "outside.txt"); await writeFile(outside, "outside-sentinel", { mode: 0o600 });
    await symlink(outside, join(content, "linked.txt"));
    await expect(f.workspace.restoreTrash(deleted.id)).rejects.toBeDefined();
    await expect(lstat(join(f.files, "folder"))).rejects.toBeDefined();
    expect(await readFile(join(content, "plain.txt"), "utf8")).toBe("original");
    expect(await readFile(outside, "utf8")).toBe("outside-sentinel");
  });

  test("returns to the acknowledged offset after an interrupted chunk journal", async () => {
    const f = await fixture(), content = bytes("upload-content");
    const record = await f.workspace.beginUpload("new.txt", content.byteLength, hash(content));
    let calls = 0;
    await expect(f.workspace.appendUpload(record.id, 0, content, () => ++calls === 1)).rejects.toBeDefined();
    expect((await f.workspace.uploadStatus(record.id)).received).toBe(0);
    expect((await readFile(join(f.storage, "uploads", record.id, "content"))).byteLength).toBe(0);
    await f.workspace.appendUpload(record.id, 0, content); await f.workspace.finishUpload(record.id);
    expect(new TextDecoder().decode(await f.workspace.read("new.txt"))).toBe("upload-content");
  });

  test("rejects public permissions without changing private external targets", async () => {
    const f = await fixture(); await upload(f.workspace, "plain.txt", "sentinel");
    await chmod(join(f.files, "plain.txt"), 0o644);
    await expect(f.workspace.read("plain.txt")).rejects.toBeDefined();
    expect(await readFile(join(f.files, "plain.txt"), "utf8")).toBe("sentinel");
  });
});
