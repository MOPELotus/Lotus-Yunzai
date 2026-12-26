import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { icqqLoginAndroidUserAgent, openIcqqLoginBrowser } from "../lib/adapters/icqq-login-browser.ts";

const id = "1".repeat(32), ticket = "A".repeat(43);
const link = `https://login.example/icqq-login/${id}/#ticket=${ticket}`;

async function fixture(use: (root: string, binary: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "lotus-icqq-browser-"));
  const binary = join(root, "fixture-browser");
  await writeFile(binary, "fixture", { mode: 0o700 });
  try { await use(root, binary); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("Android browser startup isolates profiles and keeps grant tickets out of argv", () => fixture(async (root, binary) => {
  const base = join(root, "private browser data");
  const launched: { executable: string; args: readonly string[] }[] = [];
  const options = { findBrowser: () => binary, startBrowser(executable: string, args: readonly string[]) { launched.push({ executable, args }); } };
  for (const url of [link, `http://127.0.0.1:2536/icqq-login/${id}/#ticket=${ticket}`, `http://[::1]:2536/icqq-login/${id}/#ticket=${ticket}`]) {
    await expect(openIcqqLoginBrowser(url, base, options)).resolves.toBeUndefined();
    const call = launched.at(-1)!;
    expect(call.executable).toBe(binary);
    expect(call.args).toContain(`--user-agent=${icqqLoginAndroidUserAgent}`);
    expect(icqqLoginAndroidUserAgent).toMatch(/Linux; Android \d+;/u);
    expect(icqqLoginAndroidUserAgent).toContain(" Mobile Safari/");
    expect(call.args).toContain("--new-window");
    expect(call.args).toContain("--no-first-run");
    expect(call.args).toContain("--no-default-browser-check");
    expect(call.args).toContain("--disable-sync");
    expect(call.args.some(arg => /(?:no-sandbox|disable-web-security|ignore-certificate-errors|remote-debugging)/u.test(arg))).toBe(false);
    expect(call.args.join(" ")).not.toContain(ticket);
    expect(call.args.join(" ")).not.toContain("#ticket=");
    const profile = call.args.find(arg => arg.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    expect(relative(base, profile).split(/[\\/]/u)).toHaveLength(2);
    expect((await lstat(profile)).isDirectory()).toBe(true);
    const bootstrap = fileURLToPath(call.args.at(-1)!);
    expect(dirname(bootstrap)).toBe(dirname(profile));
    const html = await readFile(bootstrap, "utf8");
    expect(html).toContain('name="referrer" content="no-referrer"');
    expect(html).toContain(`content="0;url=${url}"`);
    if (process.platform !== "win32") {
      expect((await lstat(bootstrap)).mode & 0o777).toBe(0o600);
      expect((await lstat(profile)).mode & 0o777).toBe(0o700);
    }
  }
  expect(new Set(launched.map(call => call.args.find(arg => arg.startsWith("--user-data-dir=")))).size).toBe(3);
}));

test("only canonical one-time host login links can reach the browser finder", () => fixture(async (root, binary) => {
  let calls = 0;
  const options = { findBrowser() { calls++; return binary; }, startBrowser() { throw new Error("unexpected-start"); } };
  for (const value of ["file:///tmp/login.html", "javascript:alert(1)", "data:text/html,fixture", link.replace("https:", "http:"),
    link.replace("login.example", "u:p@login.example"), link.replace("/icqq-login/", "/other/"), link.replace("/icqq-login/", "/other/../icqq-login/"),
    link.replace("/#ticket=", "/?unexpected=1#ticket="), link.replace("/#ticket=", "/?#ticket="), link + "&x=1", link + "\n", " " + link,
    link.replace(ticket, "short"), link.replace(id, "g".repeat(32)), link.replace("/icqq-login/", "/icqq%2Dlogin/"),
    link.replace("https://login.example", "http://localhost.evil.example"), link.replace("https://login.example", "http://127.0.0.2")]) {
    await expect(openIcqqLoginBrowser(value, join(root, "private"), options)).rejects.toThrow("icqq-login-browser-url");
  }
  expect(calls).toBe(0);
}));

test("missing or failing browser lookup returns fixed codes without saving tickets", () => fixture(async (root) => {
  const base = join(root, "private");
  for (const findBrowser of [() => undefined, () => join(root, "missing"), () => { throw new Error(link); }]) {
    await expect(openIcqqLoginBrowser(link, base, { findBrowser })).rejects.toThrow("icqq-login-browser-unavailable");
  }
  await expect(lstat(base)).rejects.toMatchObject({ code: "ENOENT" });
}));

test("failed launch removes its private bootstrap and never exposes the underlying error", () => fixture(async (root, binary) => {
  const base = join(root, "private");
  let failure: unknown;
  try {
    await openIcqqLoginBrowser(link, base, { findBrowser: () => binary, startBrowser() { throw new Error(`fixture-secret ${link}`); } });
  } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toBe("icqq-login-browser-start");
  expect(String(failure)).not.toContain(ticket);
  expect(await readdir(base)).toEqual([]);
}));

test("private root rejects non-directory or relative targets before a launch", () => fixture(async (root, binary) => {
  let calls = 0;
  const options = { findBrowser: () => binary, startBrowser() { calls++; } };
  await expect(openIcqqLoginBrowser(link, "relative/path", options)).rejects.toThrow("icqq-login-browser-path");
  await expect(openIcqqLoginBrowser(link, binary, options)).rejects.toThrow("icqq-login-browser-path");
  expect(calls).toBe(0);
}));

test.skipIf(process.platform === "win32")("POSIX private root remains owner-only and refuses symlink parents", () => fixture(async (root, binary) => {
  const options = { findBrowser: () => binary, startBrowser() { throw new Error("unexpected-start"); } };
  const publicRoot = join(root, "public");
  await mkdir(publicRoot, { mode: 0o700 });
  await chmod(publicRoot, 0o755);
  await expect(openIcqqLoginBrowser(link, publicRoot, options)).rejects.toThrow("icqq-login-browser-path");
  const actual = join(root, "actual"), alias = join(root, "alias");
  await mkdir(actual, { mode: 0o700 });
  await symlink(actual, alias, "dir");
  await expect(openIcqqLoginBrowser(link, join(alias, "private"), options)).rejects.toThrow("icqq-login-browser-path");
  await expect(lstat(join(actual, "private"))).rejects.toMatchObject({ code: "ENOENT" });
}));
