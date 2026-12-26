import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hasPublicMode, samePath } from "../private-path.ts";

export const icqqLoginAndroidUserAgent = "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

export interface IcqqLoginBrowserOptions {
  readonly findBrowser?: () => string | undefined | Promise<string | undefined>;
  readonly startBrowser?: (executable: string, args: readonly string[]) => void | Promise<void>;
}

function loginUrl(value: string): URL | undefined {
  if (typeof value !== "string" || value.length > 4096 || /[\\\s\u0000-\u001f\u007f]/u.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.href !== value || url.username || url.password || url.search || value.includes("?") ||
      !/^\/icqq-login\/[a-f0-9]{32}\/$/u.test(url.pathname) || !/^#ticket=[A-Za-z0-9_-]{43}$/u.test(url.hash) ||
      url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return;
  return url;
}

async function findBrowser(): Promise<string | undefined> {
  const candidates: (string | undefined)[] = [];
  if (process.platform === "win32") {
    for (const root of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
      if (root && isAbsolute(root)) candidates.push(join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium");
  }
  for (const name of ["msedge", "chrome", "google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) candidates.push(Bun.which(name) ?? undefined);
  for (const path of candidates) {
    if (path && await stat(path).then(info => info.isFile(), () => false)) return path;
  }
}

function startBrowser(executable: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], { detached: true, stdio: "ignore", shell: false, windowsHide: false });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

async function privateDirectory(directory: string) {
  const parents: string[] = [];
  let cursor = directory;
  for (;;) {
    parents.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const path of parents.reverse()) {
    let info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    if (!info) {
      await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      info = await lstat(path);
    }
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(path), path)) throw new Error("icqq-login-browser-path");
    if (path === directory && (hasPublicMode(info) || typeof process.getuid === "function" && info.uid !== process.getuid())) throw new Error("icqq-login-browser-path");
  }
}

export async function openIcqqLoginBrowser(value: string, privateRoot: string, options: IcqqLoginBrowserOptions = {}): Promise<void> {
  const url = loginUrl(value);
  if (!url) throw new Error("icqq-login-browser-url");
  if (typeof privateRoot !== "string" || !isAbsolute(privateRoot) || privateRoot.length > 4096 || /[\u0000-\u001f\u007f]/u.test(privateRoot)) throw new Error("icqq-login-browser-path");
  let browser: string | undefined;
  try { browser = await (options.findBrowser ?? findBrowser)(); }
  catch { throw new Error("icqq-login-browser-unavailable"); }
  if (!browser || !isAbsolute(browser) || /[\u0000-\u001f\u007f]/u.test(browser) || !await stat(browser).then(info => info.isFile(), () => false)) throw new Error("icqq-login-browser-unavailable");
  let directory: string | undefined;
  let profile: string;
  let bootstrap: string;
  try {
    const root = resolve(privateRoot);
    await privateDirectory(root);
    directory = await mkdtemp(join(root, "browser-"));
    await privateDirectory(directory);
    profile = join(directory, "profile");
    await mkdir(profile, { mode: 0o700 });
    bootstrap = join(directory, "bootstrap.html");
    const escaped = url.href.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
    const file = await open(bootstrap, "wx", 0o600);
    try {
      await file.writeFile(`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${escaped}"><title>Lotus-Yunzai</title>`, "utf8");
      await file.sync();
    } finally { await file.close(); }
  } catch {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw new Error("icqq-login-browser-path");
  }
  if (!directory) throw new Error("icqq-login-browser-path");
  try {
    await (options.startBrowser ?? startBrowser)(browser, ["--new-window", "--no-first-run", "--no-default-browser-check", "--disable-sync",
      `--user-data-dir=${profile}`, `--user-agent=${icqqLoginAndroidUserAgent}`, pathToFileURL(bootstrap).href]);
  } catch {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw new Error("icqq-login-browser-start");
  }
}
