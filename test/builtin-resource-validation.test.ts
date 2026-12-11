import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyBuiltinResources } from "../lib/builtin-resource-validation.ts";

test("actual Git autocrlf WebP checkout restores exact binary bytes",async()=>{
  const original=Buffer.from(await Bun.file(new URL("../resources/builtin/games/miao/meta-gs/weapon/catalyst/图莱杜拉的回忆/awaken.webp",import.meta.url)).arrayBuffer());
  const path=await mkdtemp(join(tmpdir(),"lotus-git-webp-"));
  const entry={path:"resources/builtin/awaken.webp",bytes:original.length,sha256:new Bun.CryptoHasher("sha256").update(original).digest("hex")};
  const git=async(args:string[])=>{const child=Bun.spawn(["git",...args],{cwd:path,stdout:"ignore",stderr:"ignore"});expect(await child.exited).toBe(0);};
  try {
    await mkdir(join(path,"resources/builtin"),{recursive:true});
    await writeFile(join(path,entry.path),original);
    await git(["init","-q"]);
    await git(["-c","core.autocrlf=false","add",entry.path]);
    await git(["-c","core.autocrlf=true","-c","core.attributesFile=/dev/null","checkout-index","--all","--force","--prefix=checkout/"]);
    await writeFile(join(path,entry.path),await readFile(join(path,"checkout",entry.path)));
    expect((await readFile(join(path,entry.path))).length).toBeGreaterThan(original.length);
    await writeFile(join(path,"resources/builtin/manifest.json"),JSON.stringify({format:1,files:[entry]}));
    expect(await verifyBuiltinResources(Bun.pathToFileURL(path+"/"),undefined,undefined,{restoreCheckoutLineEndings:true})).toEqual({checked:1,bytes:original.length});
    expect(await readFile(join(path,entry.path))).toEqual(original);
  }finally{await rm(path,{recursive:true,force:true});}
});

test("Windows CRLF checkout repair requires the original exact size and digest", async () => {
  const path = await mkdtemp(join(tmpdir(), "lotus-builtin-crlf-"));
  const root = Bun.pathToFileURL(path + "/");
  const content = "license\nsecond line\n", file = join(path,"resources/builtin/license.txt");
  const entry = {path:"resources/builtin/license.txt",bytes:Buffer.byteLength(content),
    sha256:new Bun.CryptoHasher("sha256").update(content).digest("hex")};
  try {
    await mkdir(join(path,"resources/builtin"),{recursive:true});
    await writeFile(join(path,"resources/builtin/manifest.json"),JSON.stringify({format:1,files:[entry]}));
    const crlf = content.replaceAll("\n","\r\n");
    await writeFile(file, crlf);
    await expect(verifyBuiltinResources(root)).rejects.toThrow();
    expect(await readFile(file,"utf8")).toBe(crlf);
    expect(await verifyBuiltinResources(root,undefined,undefined,{restoreCheckoutLineEndings:true})).toEqual({checked:1,bytes:entry.bytes});
    expect(await readFile(file,"utf8")).toBe(content);
    for (const extension of ["less","scss","js","html","css","json","svg","yaml","ts","md"]) {
      const textEntry={...entry,path:`resources/builtin/template.${extension}`};
      await writeFile(join(path,"resources/builtin/manifest.json"),JSON.stringify({format:1,files:[textEntry]}));
      await writeFile(join(path,textEntry.path),crlf);
      expect(await verifyBuiltinResources(root,undefined,undefined,{restoreCheckoutLineEndings:true})).toEqual({checked:1,bytes:entry.bytes});
    }
    await writeFile(join(path,"resources/builtin/manifest.json"),JSON.stringify({format:1,files:[entry]}));
    const changed = crlf.replace("license","changed");
    await writeFile(file, changed);
    await expect(verifyBuiltinResources(root,undefined,undefined,{restoreCheckoutLineEndings:true})).rejects.toThrow();
    expect(await readFile(file,"utf8")).toBe(changed);
    // Git can also classify compressed images as text; restoration still needs exact bytes.
    entry.path="resources/builtin/image.png";
    await writeFile(join(path,"resources/builtin/manifest.json"),JSON.stringify({format:1,files:[entry]}));
    await writeFile(join(path,entry.path),crlf);
    expect(await verifyBuiltinResources(root,undefined,undefined,{restoreCheckoutLineEndings:true})).toEqual({checked:1,bytes:entry.bytes});
    await writeFile(join(path,entry.path),changed);
    await expect(verifyBuiltinResources(root,undefined,undefined,{restoreCheckoutLineEndings:true})).rejects.toThrow();
  } finally {await rm(path,{recursive:true,force:true});}
});

test("初始化逐件核对内置资源，缺失、篡改和目录越界均失败", async () => {
  const path = await mkdtemp(join(tmpdir(), "lotus-builtin-check-"));
  const root = Bun.pathToFileURL(path + "/");
  const asset = join(path, "resources/builtin/image.txt");
  try {
    await mkdir(join(path, "resources/builtin"), { recursive: true });
    const entry = { path: "resources/builtin/image.txt", bytes: 5,
      sha256: new Bun.CryptoHasher("sha256").update("asset").digest("hex") };
    const save = (value = entry) => writeFile(join(path, "resources/builtin/manifest.json"), JSON.stringify({ format: 1, files: [value] }));
    await save();
    await expect(verifyBuiltinResources(root)).rejects.toThrow("缺失");
    await writeFile(asset, "asset");
    expect(await verifyBuiltinResources(root)).toEqual({ checked: 1, bytes: 5 });
    await writeFile(asset, "alter");
    await expect(verifyBuiltinResources(root)).rejects.toThrow("校验失败");
    await save({ ...entry, path: "resources/builtin/../../private" });
    await expect(verifyBuiltinResources(root)).rejects.toThrow("条目无效");
  } finally { await rm(path, { recursive: true, force: true }); }
});

test("离线初始化补齐普通不完整主题，并保留已有自定义文件", async () => {
  const { prepareFixedTheme } = await import("../lib/fixed-theme.ts");
  const path = await mkdtemp(join(tmpdir(), "lotus-theme-repair-"));
  const root = Bun.pathToFileURL(path + "/");
  const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
  try {
    await mkdir(join(path, "data/theme"), { recursive: true });
    await mkdir(join(path, "resources/builtin/test"), { recursive: true });
    await writeFile(join(path, "data/theme/a.txt"), "custom");
    await writeFile(join(path, "resources/builtin/test/a.txt"), "a");
    await writeFile(join(path, "resources/builtin/test/b.txt"), "b");
    expect(await prepareFixedTheme(root, { resourcePath: "data/theme", sourceRoots: ["resources/builtin/test"],
      raw: "https://fixture.invalid/", assets: [["a.txt", 1, digest("a")], ["b.txt", 1, digest("b")]],
    })).toBe("installed");
    expect(await Bun.file(join(path, "data/theme/a.txt")).text()).toBe("custom");
    expect(await Bun.file(join(path, "data/theme/b.txt")).text()).toBe("b");
  } finally { await rm(path, { recursive: true, force: true }); }
});
