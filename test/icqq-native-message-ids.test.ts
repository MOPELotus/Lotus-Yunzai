import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync, symlinkSync, linkSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIcqqMessageIdAllocator, nextProcessIcqqMessageId } from "../lib/adapters/icqq-native-message-ids.ts";

function fixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "lotus-icqq-message-ids-"));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test("durable blocks stay disjoint after reconnect, independent allocators and simulated process restart", () => fixture(root => {
  const first = createIcqqMessageIdAllocator(root, 10001);
  expect(first()).toBe(1); expect(first()).toBe(2);
  const restart = createIcqqMessageIdAllocator(root, 10001);
  expect(restart()).toBe(4097);
  expect(first()).toBe(3);
  const secondRestart = createIcqqMessageIdAllocator(root, 10001);
  expect(secondRestart()).toBe(8193);
  expect(createIcqqMessageIdAllocator(root, 10002)()).toBe(1);
  expect(JSON.parse(readFileSync(join(root, "10001.json"), "utf8")).next).toBe(12289);
  expect(existsSync(join(root, "10001.lock"))).toBe(false);
}));

test("bounded block refill and 32bit exhaustion never wrap or reuse", () => fixture(root => {
  const next = createIcqqMessageIdAllocator(root,10001,2);
  expect([next(),next(),next()]).toEqual([1,2,3]);
  writeFileSync(join(root,"10002.json"),JSON.stringify({version:1,account:"10002",next:2147483646}),{mode:0o600});
  const final = createIcqqMessageIdAllocator(root,10002);
  expect(final()).toBe(2147483646); expect(final()).toBe(2147483647);
  expect(() => final()).toThrow("icqq-message-id:exhausted");
  expect(() => createIcqqMessageIdAllocator(root,10002)()).toThrow("icqq-message-id:exhausted");
  expect(existsSync(join(root,"10002.lock"))).toBe(false);
}));

test("unknown lock remains untouched and unrelated account allocation still works", () => fixture(root => {
  writeFileSync(join(root,"10001.lock"),"foreign-lock",{mode:0o600});
  expect(() => createIcqqMessageIdAllocator(root,10001)()).toThrow("icqq-message-id:locked");
  expect(readFileSync(join(root,"10001.lock"),"utf8")).toBe("foreign-lock");
  expect(createIcqqMessageIdAllocator(root,10002)()).toBe(1);
}));

test("allocator refuses symlink ancestors, state symlinks and insecure leaf permissions", () => fixture(root => {
  const actual=join(root,"actual"); mkdirSync(actual,{mode:0o700});
  symlinkSync(actual,join(root,"alias"),process.platform === "win32" ? "junction" : "dir");
  expect(() => createIcqqMessageIdAllocator(join(root,"alias","state"),10001)).toThrow("icqq-message-id:unsafe-path");
  expect(existsSync(join(actual,"state"))).toBe(false);
  writeFileSync(join(root,"real.json"),"preserve",{mode:0o600});
  if (process.platform === "win32") linkSync(join(root,"real.json"),join(root,"10001.json"));
  else symlinkSync(join(root,"real.json"),join(root,"10001.json"));
  expect(() => createIcqqMessageIdAllocator(root,10001)()).toThrow("icqq-message-id:unsafe-file");
  expect(readFileSync(join(root,"real.json"),"utf8")).toBe("preserve");
  if (process.platform !== "win32") {
    chmodSync(actual,0o755);
    expect(() => createIcqqMessageIdAllocator(actual,10001)).toThrow("icqq-message-id:unsafe-directory");
  }
}));

test("invalid state cannot reset sequence and pure process IDs survive bridge recreation", () => fixture(root => {
  writeFileSync(join(root,"10001.json"),JSON.stringify({version:1,account:"10002",next:1}),{mode:0o600});
  expect(() => createIcqqMessageIdAllocator(root,10001)()).toThrow("icqq-message-id:state");
  expect(existsSync(join(root,"10001.lock"))).toBe(false);
  const first=nextProcessIcqqMessageId(987654321);
  expect(nextProcessIcqqMessageId(987654321)).toBe(first+1);
}));

test("separate Bun processes reserve persistent disjoint blocks", async () => {
  const root=mkdtempSync(join(tmpdir(),"lotus-icqq-ids-process-"));
  try {
    const module=new URL("../lib/adapters/icqq-native-message-ids.ts",import.meta.url).href;
    const run=async()=>{
      const process=Bun.spawn([Bun.which("bun")!,"--no-env-file","-e",`const {createIcqqMessageIdAllocator}=await import(${JSON.stringify(module)});console.log(createIcqqMessageIdAllocator(${JSON.stringify(root)},10001)());`],{stdout:"pipe",stderr:"pipe"});
      const [out,err]=await Promise.all([new Response(process.stdout).text(),new Response(process.stderr).text()]);
      expect(await process.exited).toBe(0); expect(err).toBe("");
      return Number(out.trim());
    };
    expect(await run()).toBe(1);
    expect(await run()).toBe(4097);
    expect(createIcqqMessageIdAllocator(root,10001)()).toBe(8193);
  } finally {rmSync(root,{recursive:true,force:true});}
});
