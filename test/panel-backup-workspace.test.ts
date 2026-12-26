import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PanelBackupWorkspace, type PanelBackupFile, type PanelBackupLimits } from "../lib/panel-backup-workspace.ts";

const temporary: string[] = [];
const text = (value: string) => new TextEncoder().encode(value);
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
afterEach(async () => { for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function fixture(limits?: Partial<PanelBackupLimits>) {
  const root = await mkdtemp(join(tmpdir(), "lotus-panel-backup-test-")); temporary.push(root);
  const directory = join(root, "backups"); await mkdir(directory, { mode: 0o700 });
  const files = new Map<string, Uint8Array>([["notes/readme.txt", text("first")], ["images/card.png", new Uint8Array([0, 1, 2, 255])]]);
  let restored: PanelBackupFile[] = [];
  let snapshots = 0;
  const recoveries = new Map<string, Map<string, Uint8Array>>();
  const access = {
    async snapshot(paths?: string[]) {
      snapshots++;
      return (paths ?? [...files.keys()]).map(path => {
        const bytes = files.get(path); if (!bytes) throw new Error("missing-fixture");
        return { path, bytes: new Uint8Array(bytes) };
      });
    },
    async restore(entries: PanelBackupFile[], active?: () => boolean) {
      if (active && !active()) throw new Error("inactive-fixture");
      const recoveryId = crypto.randomUUID();
      recoveries.set(recoveryId, new Map([...files].map(([path, bytes]) => [path, new Uint8Array(bytes)])));
      restored = entries;
      for (const entry of entries) files.set(entry.path, new Uint8Array(entry.bytes));
      return { restored: entries.length, recoveryId };
    },
  };
  const manager = new PanelBackupWorkspace({ directory, workspace: access, limits, now: () => 123456 });
  return { root, directory, manager, access, files, recoveries, restored: () => restored, snapshots: () => snapshots };
}
function packageBytes(entries: { path: string; bytes?: Uint8Array }[]) {
  return text(JSON.stringify({ format: "lotus-panel-workspace", version: 1, createdAt: 123,
    entries: entries.map(({ path, bytes = text("backup") }) => ({ path, size: bytes.byteLength, sha256: hash(bytes), base64: Buffer.from(bytes).toString("base64") })) }));
}

describe("isolated panel backup packages", () => {
  test("creates a bounded package, previews metadata, and selectively restores with a recovery receipt", async () => {
    const f = await fixture();
    const created = await f.manager.create();
    expect(created).toMatchObject({ fileCount: 2, bytes: 9, createdAt: 123456 });
    expect((await f.manager.list()).backups).toEqual([created]);
    const preview = await f.manager.preview(created.id);
    expect(preview.entries).toEqual([
      { path: "images/card.png", size: 4, sha256: hash(new Uint8Array([0, 1, 2, 255])) },
      { path: "notes/readme.txt", size: 5, sha256: hash(text("first")) },
    ]);
    expect(preview.entries.some(entry => "base64" in entry)).toBe(false);
    f.files.set("notes/readme.txt", text("changed")); f.files.set("images/card.png", text("keep"));
    const result = await f.manager.restore(created.id, ["notes/readme.txt"]);
    expect(result.restored).toBe(1); expect(result.recoveryId).toBeString();
    expect(new TextDecoder().decode(f.files.get("notes/readme.txt"))).toBe("first");
    expect(new TextDecoder().decode(f.files.get("images/card.png"))).toBe("keep");
    expect(new TextDecoder().decode(f.recoveries.get(result.recoveryId!)?.get("notes/readme.txt"))).toBe("changed");
    expect(f.restored().map(entry => entry.path)).toEqual(["notes/readme.txt"]);
    const stored = JSON.parse(new TextDecoder().decode(await f.manager.download(created.id)));
    expect(stored.format).toBe("lotus-panel-workspace"); expect(stored.entries).toHaveLength(2);
  });

  test("imports only the custom package and creates an independent canonical copy", async () => {
    const f = await fixture();
    const created = await f.manager.importPackage(packageBytes([{ path: "reports/result.csv", bytes: text("a,b") }]));
    expect(created).toMatchObject({ fileCount: 1, bytes: 3 });
    expect((await f.manager.preview(created.id)).entries[0]?.path).toBe("reports/result.csv");
    expect(f.snapshots()).toBe(0);
    await expect(f.manager.importPackage(text("PK\u0003\u0004not-a-zip"))).rejects.toMatchObject({ code: "backup-invalid-package" });
  });

  test("rejects traversal, hidden paths, credential names, duplicate paths and file ancestors before restore", async () => {
    const f = await fixture();
    for (const path of ["../outside.txt", "/etc/passwd", "notes/../file.txt", "notes/.env", "notes/credentials.json", "token.txt", "config/a.txt", "notes/a\\b.txt", "notes/a:key.txt", "notes/key.pem", "a//b.txt"]) {
      await expect(f.manager.importPackage(packageBytes([{ path }]))).rejects.toMatchObject({ code: "backup-invalid-package" });
    }
    await expect(f.manager.importPackage(packageBytes([{ path: "same.txt" }, { path: "same.txt" }]))).rejects.toMatchObject({ code: "backup-invalid-package" });
    await expect(f.manager.importPackage(packageBytes([{ path: "a" }, { path: "a/b.txt" }]))).rejects.toMatchObject({ code: "backup-invalid-package" });
    await expect(f.manager.importPackage(packageBytes([{ path: "A.txt" }, { path: "a.txt" }]))).rejects.toMatchObject({ code: "backup-invalid-package" });
    await expect(f.manager.importPackage(packageBytes([{ path: "Folder" }, { path: "folder/a.txt" }]))).rejects.toMatchObject({ code: "backup-invalid-package" });
    expect(f.restored()).toEqual([]); expect((await f.manager.list()).backups).toEqual([]);
  });

  test("rejects recognized credentials inside a benign filename", async () => {
    const f = await fixture();
    for (const value of [
      "-----BEGIN PRIVATE KEY-----\nsynthetic-test-only\n-----END PRIVATE KEY-----",
      '{"api_key":"synthetic-test-only"}',
      "ACCESS_TOKEN=synthetic-test-only",
      "ltoken_v2=synthetic-test-only",
    ]) await expect(f.manager.importPackage(packageBytes([{ path: "notes/readme.txt", bytes: text(value) }]))).rejects.toMatchObject({ code: "backup-invalid-package" });
    expect((await f.manager.list()).backups).toHaveLength(0);
  });

  test("rejects malformed base64, size mismatch and modified integrity hashes", async () => {
    const f = await fixture();
    const parsed = JSON.parse(new TextDecoder().decode(packageBytes([{ path: "file.txt" }])));
    for (const mutate of [
      (value: typeof parsed) => { value.entries[0].base64 = "YmFj\na3Vw"; },
      (value: typeof parsed) => { value.entries[0].size++; },
      (value: typeof parsed) => { value.entries[0].sha256 = "0".repeat(64); },
      (value: typeof parsed) => { value.entries[0].base64 = "YmFja3V="; },
    ]) {
      const changed = structuredClone(parsed); mutate(changed);
      await expect(f.manager.importPackage(text(JSON.stringify(changed)))).rejects.toMatchObject({ code: "backup-invalid-package" });
    }
    expect((await f.manager.list()).backups).toHaveLength(0);
  });

  test("enforces file, total, package, package count and stored-byte limits", async () => {
    const f = await fixture({ fileBytes: 8, totalBytes: 10, files: 2, packageBytes: 1000, packages: 1, storedBytes: 1000 });
    await expect(f.manager.importPackage(packageBytes([{ path: "large.txt", bytes: text("012345678") }]))).rejects.toMatchObject({ code: "backup-invalid-package" });
    await expect(f.manager.importPackage(packageBytes([{ path: "a.txt" }, { path: "b.txt" }]))).rejects.toMatchObject({ code: "backup-limit" });
    await expect(f.manager.importPackage(packageBytes([{ path: "a.txt" }, { path: "b.txt" }, { path: "c.txt" }]))).rejects.toMatchObject({ code: "backup-invalid-package" });
    await expect(f.manager.importPackage(new Uint8Array(1001))).rejects.toMatchObject({ code: "backup-limit" });
    await f.manager.importPackage(packageBytes([{ path: "a.txt" }]));
    await expect(f.manager.importPackage(packageBytes([{ path: "b.txt" }]))).rejects.toMatchObject({ code: "backup-limit" });
    const tiny = await fixture({ storedBytes: 80 });
    await expect(tiny.manager.importPackage(packageBytes([{ path: "a.txt" }]))).rejects.toMatchObject({ code: "backup-limit" });
  });

  test("requires an explicit unique selection wholly present in the package", async () => {
    const f = await fixture(); const backup = await f.manager.create(["notes/readme.txt"]);
    for (const selection of [[], ["missing.txt"], ["notes/readme.txt", "notes/readme.txt"], ["../outside"]]) {
      await expect(f.manager.restore(backup.id, selection)).rejects.toMatchObject({ code: "backup-invalid-selection" });
    }
    await expect(f.manager.create(["notes/readme.txt", "notes/readme.txt"])).rejects.toMatchObject({ code: "backup-invalid-selection" });
    expect(f.restored()).toEqual([]);
  });

  test("uses the same portable path keys for package validation and restore selection", async () => {
    const f = await fixture();
    const created = await f.manager.importPackage(packageBytes([{ path: "Reports/A.txt" }]));
    await f.manager.restore(created.id, ["reports/a.TXT"]);
    expect(f.restored().map(entry => entry.path)).toEqual(["Reports/A.txt"]);
    await expect(f.manager.restore(created.id, ["Reports/A.txt", "reports/a.TXT"])).rejects.toMatchObject({ code: "backup-invalid-selection" });
    await expect(f.manager.create(["notes/readme.txt", "NOTES/README.TXT"])).rejects.toMatchObject({ code: "backup-invalid-selection" });
  });

  test("rejects cancelled creation and restore before writing workspace data", async () => {
    const f = await fixture(); const backup = await f.manager.create(["notes/readme.txt"]);
    await expect(f.manager.restore(backup.id, ["notes/readme.txt"], () => false)).rejects.toMatchObject({ code: "backup-cancelled" });
    await expect(f.manager.create(["notes/readme.txt"], () => false)).rejects.toMatchObject({ code: "backup-cancelled" });
    expect(f.restored()).toEqual([]); expect((await f.manager.list()).backups).toHaveLength(1);
    const access = { ...f.access, async snapshot(paths?: string[]) { const result = await f.access.snapshot(paths); active = false; return result; } };
    let active = true;
    const manager = new PanelBackupWorkspace({ directory: f.directory, workspace: access });
    await expect(manager.create(undefined, () => active)).rejects.toMatchObject({ code: "backup-cancelled" });
    expect((await f.manager.list()).backups).toHaveLength(1);
  });

  test("rejects symlink directories, symlink packages, hardlinks and public package permissions", async () => {
    const f = await fixture();
    const outside = join(f.root, "outside"); await mkdir(outside, { mode: 0o700 });
    const linked = join(f.root, "linked"); await symlink(outside, linked, "dir");
    await expect(new PanelBackupWorkspace({ directory: linked, workspace: f.access }).list()).rejects.toMatchObject({ code: "backup-permission" });
    const id = crypto.randomUUID(), path = join(f.directory, id + ".lotus-backup.json"), target = join(outside, "source.json");
    await writeFile(target, packageBytes([{ path: "safe.txt" }]), { mode: 0o600 });
    await symlink(target, path);
    await expect(f.manager.download(id)).rejects.toMatchObject({ code: "backup-permission" });
    await rm(path); await link(target, path);
    await expect(f.manager.download(id)).rejects.toMatchObject({ code: "backup-permission" });
    await rm(path); await copyFile(target, path); await chmod(path, 0o644);
    await expect(f.manager.download(id)).rejects.toMatchObject({ code: "backup-permission" });
    expect(await readFile(target)).toEqual(Buffer.from(packageBytes([{ path: "safe.txt" }])));
  });

  test("rejects symlink lock and does not modify its target", async () => {
    const f = await fixture(); const target = join(f.root, "target"); await writeFile(target, "sentinel", { mode: 0o600 });
    await symlink(target, join(f.directory, "backup.lock.sqlite3"));
    await expect(f.manager.list()).rejects.toMatchObject({ code: "backup-permission" });
    expect(await readFile(target, "utf8")).toBe("sentinel");
  });

  test("recovers unpublished stages and the package publication hardlink after interruption", async () => {
    const f = await fixture(), created = await f.manager.create(["notes/readme.txt"]);
    const published = join(f.directory, created.id + ".lotus-backup.json");
    await link(published, published + "." + crypto.randomUUID());
    const partial = join(f.directory, crypto.randomUUID() + ".lotus-backup.json." + crypto.randomUUID());
    await writeFile(partial, "partial-test-only", { mode: 0o600 });
    const restarted = new PanelBackupWorkspace({ directory: f.directory, workspace: f.access });
    expect((await restarted.list()).backups).toEqual([created]);
    expect(await restarted.download(created.id)).toEqual(await readFile(published));
    await expect(readFile(partial)).rejects.toBeDefined();
  });

  test("serializes package quota across independently constructed instances", async () => {
    const f = await fixture({ packages: 1 });
    const other = new PanelBackupWorkspace({ directory: f.directory, workspace: f.access, limits: { packages: 1 } });
    const results = await Promise.allSettled([f.manager.create(["notes/readme.txt"]), other.create(["images/card.png"])]);
    expect(results.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(item => item.status === "rejected")).toHaveLength(1);
    expect((await f.manager.list()).backups).toHaveLength(1);
  });
});
