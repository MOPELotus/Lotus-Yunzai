import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { panelGameSettings } from "../lib/panel-game-settings.ts";
import { readGenshinShowcaseSettings } from "../plugins/genshin/panel/showcase-config.ts";
import { readShowcaseSettings } from "../plugins/starrail/panel-showcase-config.ts";

type Values = Record<string, unknown>;
const endpoint = "http://localhost/panel/api/settings/business/games";
const update = (previous: Values, values: Values) => new Request(endpoint, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ previous, values }) });

test("owner configuration atomically binds custom selectors to public URLs and names without executing quoted values", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-panel-custom-showcase-"));
  const root = pathToFileURL(directory + "/");
  const keys = ["LOTUS_GENSHIN_SHOWCASE_SERVER", "LOTUS_STAR_RAIL_SHOWCASE_SERVER", "LOTUS_GENSHIN_SHOWCASE_URL", "LOTUS_GENSHIN_SHOWCASE_NAME", "LOTUS_STAR_RAIL_SHOWCASE_URL", "LOTUS_STAR_RAIL_SHOWCASE_NAME"] as const;
  const original = keys.map(key => Bun.env[key]); keys.forEach(key => delete Bun.env[key]);
  try {
    const route = panelGameSettings(root, "showcase");
    const before = await (await route(new Request(endpoint), () => true)).json() as { values: Values };
    expect((await route(update(before.values, { ...before.values, genshinSource: "5" }), () => true)).status).toBe(400);
    const next = { ...before.values, genshinSource: "552", starrailSource: "5",
      genshinShowcaseUrl: "https://profiles.example/gs/{uid}?label='x'", genshinShowcaseName: "O'Neil \"Provider\"",
      starrailShowcaseUrl: "https://profiles.example/sr?uid=", starrailShowcaseName: "My SR" };
    expect((await route(update(before.values, next), () => false)).status).toBe(401);
    expect((await route(update(before.values, next), () => true)).status).toBe(200);
    expect(await readGenshinShowcaseSettings(root)).toEqual({ selector: "552", url: next.genshinShowcaseUrl, name: next.genshinShowcaseName });
    expect(await readShowcaseSettings(root)).toEqual({ selector: "5", url: next.starrailShowcaseUrl, name: next.starrailShowcaseName });
    const contents = await readFile(join(directory, "config/global.yaml"), "utf8");
    for (const bad of ["https://name:password@profiles.example/", "file:///tmp/", "https://profiles.example/#x", "https://profiles.example/?wrong=uid"]) {
      expect((await route(update(next, { ...next, genshinShowcaseUrl: bad }), () => true)).status).toBe(400);
      expect(await readFile(join(directory, "config/global.yaml"), "utf8")).toBe(contents);
    }
    const cleared = { ...next, genshinShowcaseName: "", starrailShowcaseName: "" };
    expect((await route(update(next, cleared), () => true)).status).toBe(200);
    const current = await (await route(new Request(endpoint), () => true)).json() as { values: Values };
    expect(current.values).toEqual(cleared);
    expect((await route(update(next, cleared), () => true)).status).toBe(409);
    Bun.env.LOTUS_GENSHIN_SHOWCASE_URL = "https://env.example/{uid}";
    const overridden = await (await route(new Request(endpoint), () => true)).json() as { values: Values; fields: { key: string; readonly?: boolean }[] };
    expect(overridden.fields.find(field => field.key === "genshinShowcaseUrl")?.readonly).toBe(true);
    expect((await route(update(overridden.values, { ...overridden.values, genshinShowcaseUrl: next.genshinShowcaseUrl }), () => true)).status).toBe(400);
  } finally {
    keys.forEach((key, index) => { if (original[index] === undefined) delete Bun.env[key]; else Bun.env[key] = original[index]; });
    await rm(directory, { recursive: true, force: true });
  }
});

test("explicit built-in environment selectors retain their old precedence over malformed local YAML", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-showcase-env-priority-"));
  const root = pathToFileURL(directory + "/");
  const keys = ["LOTUS_GENSHIN_SHOWCASE_SERVER", "LOTUS_STAR_RAIL_SHOWCASE_SERVER", "LOTUS_GENSHIN_SHOWCASE_URL", "LOTUS_GENSHIN_SHOWCASE_NAME", "LOTUS_STAR_RAIL_SHOWCASE_URL", "LOTUS_STAR_RAIL_SHOWCASE_NAME"] as const;
  const original = keys.map(key => Bun.env[key]); keys.forEach(key => delete Bun.env[key]);
  try {
    await mkdir(join(directory, "config"));
    await writeFile(join(directory, "config/global.yaml"), "[malformed\n");
    Bun.env.LOTUS_GENSHIN_SHOWCASE_SERVER = "2";
    Bun.env.LOTUS_STAR_RAIL_SHOWCASE_SERVER = "4";
    expect(await readGenshinShowcaseSettings(root)).toEqual({ selector: "2", url: "", name: "" });
    expect(await readShowcaseSettings(root)).toEqual({ selector: "4", url: "", name: "" });
  } finally {
    keys.forEach((key, index) => { if (original[index] === undefined) delete Bun.env[key]; else Bun.env[key] = original[index]; });
    await rm(directory, { recursive: true, force: true });
  }
});
