import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGuobaForm } from "../lib/panel-guoba.ts";

test("旧锅巴表单筛选字段、兼容带括号的路径并保留未修改密码", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-form-"));
  try {
    await writeFile(join(directory, "guoba.support.js"), `
      const lastSaved = new URL("saved.json", import.meta.url);
      const submittedFields = new URL("submitted-fields.json", import.meta.url);
      let config = {
        settings: { count: 0, enabled: false, note: null, password: "fixture-private-password" },
        "settings.count": 5,
        permissions: { scopes: { "checkin.refresh": { policy: "master_only" } } },
        hidden: "fixture-private-extra"
      };
      export function supportGuoba() {
        return { configInfo: {
          schemas: [
            { component: "Divider", label: "设置" },
            { component: "Input", field: "settings.note", label: "备注", bottomHelpMessage: "可留空" },
            { component: "InputNumber", field: "settings.count", label: "数量",
              componentProps: { min: 0, max: 10, step: 1, onClick: "ignored" } },
            { component: "Switch", field: "settings.enabled", label: "启用" },
            { component: "InputPassword", field: "settings.password", label: "凭据",
              defaultValue: "fixture-private-default", componentProps: { value: "fixture-private-prop" } },
            { component: "Select", field: 'permissions.scopes["checkin.refresh"].policy', label: "策略",
              componentProps: { options: [
                { label: "仅主人", value: "master_only" },
                { label: "继承", value: "inherit" },
                { label: "允许", value: "allow" }
              ] } },
            { component: "CustomControl", field: "hidden", label: "未适配字段" }
          ],
          getConfigData() { return config; },
          async setConfigData(data, { Result, changedFields }) {
            if (data["settings.note"] === "error-result") return Result.error("fixture-private-rejection", 422);
            if (data["settings.note"] === "throw") throw new Error("fixture-private-write");
            await Bun.write(lastSaved, JSON.stringify(data));
            await Bun.write(submittedFields, JSON.stringify({ changedFields, frozen: Object.isFrozen(changedFields) }));
            config = data;
            return Result.ok("fixture-private-result", "fixture-private-message");
          }
        } };
      }
    `);

    const form = await loadGuobaForm(directory);
    expect(form).toBeDefined();
    if (!form) throw new Error("表单未加载。");
    const policy = 'permissions.scopes["checkin.refresh"].policy';
    expect(form.schemas.map(({ component }) => component)).toEqual([
      "Divider", "Input", "InputNumber", "Switch", "InputPassword", "Select",
    ]);
    expect(form.schemas[2]?.componentProps).toEqual({ min: 0, max: 10, step: 1 });
    expect(form.schemas[5]?.componentProps?.options).toEqual([
      { label: "仅主人", value: "master_only" }, { label: "继承", value: "inherit" }, { label: "允许", value: "allow" },
    ]);
    expect(await form.read()).toEqual({
      values: { "settings.note": null, "settings.count": 5, "settings.enabled": false, [policy]: "master_only" },
      configuredPasswords: ["settings.password"],
    });
    expect(JSON.stringify(form.schemas)).not.toContain("fixture-private");
    expect(JSON.stringify(await form.read())).not.toContain("fixture-private");

    for (const data of [
      { "settings.unlisted": 1 },
      { settings: { unlisted: 1 }, "settings.count": 2 },
      JSON.parse('{"settings":{"constructor":{"prototype":{"bad":true}}}}'),
      { settings: { count: {} } },
      { "settings.count": -1 },
      { "settings.count": "11" },
      { "settings.count": "many" },
      { "settings.password": false },
      { [policy]: "unknown" },
      { [policy]: ["allow"] },
      { hidden: "不能更新" },
    ]) {
      expect(await form.save(data)).toMatchObject({ ok: false, status: 400 });
    }
    expect(await Bun.file(join(directory, "saved.json")).exists()).toBe(false);

    expect(await form.save({
      settings: { count: 99, enabled: false, note: null, password: "" },
      "settings.count": 0,
      permissions: { scopes: { "checkin.refresh": { policy: "allow" } } },
      [policy]: "inherit",
    })).toEqual({ ok: true, status: 200, message: "配置已保存。" });
    expect(JSON.parse(await readFile(join(directory, "saved.json"), "utf8"))).toEqual({
      "settings.count": 0, "settings.note": null, "settings.enabled": false,
      [policy]: "inherit", "settings.password": "fixture-private-password",
    });

    const fromSecondLoad = await loadGuobaForm(directory);
    if (!fromSecondLoad) throw new Error("表单未加载。");
    const saves = await Promise.all([
      form.save({ settings: { password: "new-fixture-password", count: 1 } }),
      fromSecondLoad.save({ settings: { count: 2 } }),
    ]);
    expect(saves.every((item) => item.ok)).toBe(true);
    expect(JSON.parse(await readFile(join(directory, "saved.json"), "utf8"))).toEqual({
      "settings.count": 2, "settings.password": "new-fixture-password", "settings.note": null,
      "settings.enabled": false, [policy]: "inherit",
    });
    expect(JSON.parse(await readFile(join(directory, "submitted-fields.json"), "utf8"))).toEqual({
      changedFields: ["settings.count"], frozen: true,
    });
    expect(await form.save({ "settings.password": null })).toMatchObject({ ok: true });
    expect((await form.read()).configuredPasswords).toEqual([]);
    expect(JSON.parse(await readFile(join(directory, "saved.json"), "utf8"))).toEqual({
      "settings.password": null, "settings.count": 2, "settings.note": null, "settings.enabled": false,
      [policy]: "inherit",
    });
    expect(await form.save({ "settings.note": "error-result" })).toEqual({
      ok: false, status: 422, message: "插件拒绝保存配置。",
    });
    expect(await form.save({ "settings.note": "throw" })).toEqual({
      ok: false, status: 500, message: "无法保存插件配置。",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("锅巴 Next 分组标题沿用原顺序且不加入可写字段", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-group-"));
  try {
    await writeFile(join(directory, "guoba.support.js"), `
      let settings = { enabled: false, account: { retries: 2 } };
      export const supportGuoba = () => ({ configInfo: {
        schemas: [
          { component: "SOFT_GROUP_BEGIN", label: "基础配置", field: "heading" },
          { component: "Switch", label: "启用", field: "enabled" },
          { component: "SOFT_GROUP_BEGIN", label: "多账号配置" },
          { component: "InputNumber", label: "重试次数", field: "account.retries", componentProps: { min: 0 } },
          { component: "SOFT_GROUP_BEGIN" }
        ],
        getConfigData: () => settings,
        setConfigData(data, { Result }) { settings = data; return Result.ok(); }
      } });
    `);
    const form = await loadGuobaForm(directory);
    if (!form) throw new Error("表单未加载。");
    expect(form.schemas).toEqual([
      { component: "Divider", label: "基础配置" },
      { component: "Switch", label: "启用", field: "enabled" },
      { component: "Divider", label: "多账号配置" },
      { component: "InputNumber", label: "重试次数", field: "account.retries", componentProps: { min: 0 } },
    ]);
    expect(await form.save({ heading: "伪造分组" })).toMatchObject({ ok: false, status: 400 });
    expect(await form.save({ account: { retries: 0 } })).toMatchObject({ ok: true });
    expect(await (await loadGuobaForm(directory))?.read()).toEqual({
      values: { enabled: false, "account.retries": 0 }, configuredPasswords: [],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GCollapse fields keep the same value paths and password preservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-collapse-"));
  try {
    await writeFile(join(directory, "guoba.support.js"), `
      let config = { settings: { note: "before", enabled: true, password: "fixture-private-password" }, outside: "sibling" };
      export const supportGuoba = () => ({ configInfo: {
        schemas: [{ component: "GCollapse", label: "Outer", field: "not-a-value", componentProps: { schemas: [
          { component: "Input", field: "settings.note", label: "Note" },
          { component: "GCollapse", label: "Inner", componentProps: { schemas: [
            { component: "InputPassword", field: "settings.password", label: "Password" },
            { component: "Switch", field: "settings.enabled", label: "Enabled" }
          ] } },
          { component: "GCollapse", ifShow: false, componentProps: { schemas: [
            { component: "Input", field: "hidden", label: "Hidden" }
          ] } }
        ] } }, { component: "Input", field: "outside", label: "Outside" }],
        getConfigData() { return config; },
        setConfigData(data, { Result }) { config = data; return Result.ok(); }
      } });
    `);
    const form = await loadGuobaForm(directory);
    if (!form) throw new Error("Missing collapse form");
    expect(form.schemas.map(({ component, field, label }) => ({ component, field, label }))).toEqual([
      { component: "Divider", field: undefined, label: "Outer" },
      { component: "Input", field: "settings.note", label: "Note" },
      { component: "Divider", field: undefined, label: "Inner" },
      { component: "InputPassword", field: "settings.password", label: "Password" },
      { component: "Switch", field: "settings.enabled", label: "Enabled" },
      { component: "Input", field: "outside", label: "Outside" },
    ]);
    expect(await form.read()).toEqual({
      values: { "settings.note": "before", "settings.enabled": true, outside: "sibling" },
      configuredPasswords: ["settings.password"],
    });
    expect(JSON.stringify([form.schemas, await form.read()])).not.toContain("fixture-private");
    for (const data of [{ "not-a-value": "forged" }, { hidden: "forged" }, { "settings.enabled": {} }]) {
      expect(await form.save(data)).toMatchObject({ status: 400 });
    }
    expect(await form.save({ settings: { note: "after", enabled: false, password: "" } })).toMatchObject({ status: 200 });
    expect(await form.read()).toEqual({
      values: { "settings.note": "after", "settings.enabled": false, outside: "sibling" },
      configuredPasswords: ["settings.password"],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GCollapse inside subforms and action groups preserves validation and authorization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-collapse-actions-"));
  try {
    await writeFile(join(directory, "guoba.support.js"), `
      let config = { count: 2, key: "fixture-private-key", bots: [{ id: "42", token: "fixture-private-token" }] };
      export const supportGuoba = () => ({ configInfo: {
        schemas: [{ component: "GCollapse", label: "Actions", componentProps: { schemas: [
          { component: "InputNumber", field: "count", label: "Count", componentProps: { min: 0, max: 3 } },
          { component: "InputPassword", field: "key", label: "Key" },
          { component: "GButtons", label: "Operations", componentProps: { buttons: [
            { label: "Inspect", action: "inspect", args: ["#{count}"] },
            { label: "Private", action: "inspect", args: ["#{key}"] }
          ] } },
          { component: "GSubForm", field: "bots", label: "Accounts", componentProps: { multiple: true, schemas: [
            { component: "GCollapse", label: "Account", componentProps: { schemas: [
              { component: "Input", field: "id", label: "ID", required: true },
              { component: "InputPassword", field: "token", label: "Token" },
              { component: "Input", field: "disallowed.path", label: "Not a row field" }
            ] } }
          ] } }
        ] } }],
        getConfigData() { return config; },
        setConfigData(data, { Result }) { config = data; return Result.ok(); },
        actions: { async inspect(args, { Result }) {
          await Bun.write(new URL("action.json", import.meta.url), JSON.stringify(args));
          return Result.ok();
        } }
      } });
    `);
    const form = await loadGuobaForm(directory);
    if (!form) throw new Error("Missing collapse action form");
    const first = await form.read();
    const buttons = form.schemas.find(schema => schema.component === "GButtons")?.componentProps?.buttons;
    expect(buttons).toHaveLength(1);
    const button = buttons![0]!;
    expect(button.fields).toEqual(["count"]);
    const request = { button: button.id, revision: first.actionRevision, fields: { count: 3 } };
    const signal = new AbortController().signal;
    expect(await form.action(request, () => false, () => true, signal)).toMatchObject({ status: 401 });
    expect(await form.action(request, () => true, () => false, signal)).toMatchObject({ status: 409 });
    const aborted = new AbortController(); aborted.abort();
    expect(await form.action(request, () => true, () => true, aborted.signal)).toMatchObject({ status: 401 });
    for (const fields of [{ key: "forged" }, { count: 4 }, { count: "invalid" }]) {
      expect(await form.action({ ...request, fields }, () => true, () => true, signal)).toMatchObject({ status: 400 });
    }
    expect(await Bun.file(join(directory, "action.json")).exists()).toBe(false);
    expect(await form.action(request, () => true, () => true, signal)).toMatchObject({ status: 200 });
    expect(await Bun.file(join(directory, "action.json")).json()).toEqual(["3"]);

    const snapshot = first.subforms?.bots;
    expect(snapshot?.rows).toEqual([{ values: { id: "42" }, configuredPasswords: ["token"] }]);
    expect(JSON.stringify([form.schemas, first])).not.toContain("fixture-private");
    if (!snapshot) throw new Error("Missing wrapped row snapshot");
    const change = (values: unknown) => ({ bots: { revision: snapshot.revision, rows: [{ index: 0, values }] } });
    expect(await form.save(change({ "disallowed.path": "forged" }))).toMatchObject({ status: 400 });
    expect(await form.save(change({ id: "43", token: "" }))).toMatchObject({ status: 200 });
    expect((await form.read()).subforms?.bots?.rows).toEqual([{ values: { id: "43" }, configuredPasswords: ["token"] }]);
    expect(await form.save({ count: 1 })).toMatchObject({ status: 200 });
    expect(await form.action(request, () => true, () => true, signal)).toMatchObject({ status: 409 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GCollapse rejects cycles, excessive nesting and conflicting paths without invoking props", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-collapse-invalid-"));
  try {
    const invalidSchemas = [
      `(() => { const group = { component: "GCollapse", componentProps: { schemas: [] } }; group.componentProps.schemas.push(group); return [group]; })()`,
      `(() => { let child = { component: "Input", field: "note", label: "Note" }; for (let i = 0; i < 34; i++) child = { component: "GCollapse", componentProps: { schemas: [child] } }; return [child]; })()`,
      `[{ component: "GCollapse", componentProps: { schemas: [null] } }]`,
      `[{ component: "Input", field: "note", label: "Note" }, { component: "GCollapse", componentProps: { schemas: [{ component: "Input", field: "note", label: "Duplicate" }] } }]`,
      `[{ component: "Input", field: "settings", label: "Settings" }, { component: "GCollapse", componentProps: { schemas: [{ component: "Input", field: "settings.note", label: "Note" }] } }]`,
    ];
    for (const [index, schemas] of invalidSchemas.entries()) {
      const provider = join(directory, String(index));
      await mkdir(provider);
      await writeFile(join(provider, "guoba.support.js"), `export const supportGuoba = () => ({ configInfo: {
        schemas: ${schemas}, getConfigData() { return { note: "before" }; }
      } });`);
      await expect(loadGuobaForm(provider)).rejects.toThrow("无法加载插件表单。");
    }
    const provider = join(directory, "unsupported");
    await mkdir(provider);
    await writeFile(join(provider, "guoba.support.js"), `export const supportGuoba = () => ({ configInfo: {
      schemas: [
        { component: "GCollapse", componentProps() { throw new Error("must not execute"); } },
        { component: "GCollapse", componentProps: { schemas: "invalid" } },
        { component: "Input", field: "note", label: "Note" }
      ], getConfigData() { return { note: "before" }; }
    } });`);
    const form = await loadGuobaForm(provider);
    expect(await form?.read()).toEqual({ values: { note: "before" }, configuredPasswords: [] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("锅巴适配拒绝目录外文件并屏蔽导入和读取异常", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-boundary-"));
  try {
    const linked = join(directory, "linked");
    const external = join(directory, "external.js");
    await mkdir(linked);
    expect(await loadGuobaForm(linked)).toBeUndefined();
    await writeFile(external, `await Bun.write(new URL("executed", import.meta.url), "bad");`);
    await symlink(external, join(linked, "guoba.support.js"));
    await expect(loadGuobaForm(linked)).rejects.toThrow("无法加载插件表单。");
    expect(await Bun.file(join(directory, "executed")).exists()).toBe(false);

    const broken = join(directory, "broken");
    await mkdir(broken);
    await writeFile(join(broken, "guoba.support.js"), 'throw new Error("fixture-private-import");');
    await expect(loadGuobaForm(broken)).rejects.toThrow(/^无法加载插件表单。$/u);

    const reader = join(directory, "reader");
    await mkdir(reader);
    await writeFile(join(reader, "guoba.support.js"), `
      export const supportGuoba = () => ({
        configInfo: {
          schemas: [{ component: "Input", field: "note", label: "备注" }],
          getConfigData() { throw new Error("fixture-private-read"); }
        }
      });
    `);
    const form = await loadGuobaForm(reader);
    if (!form) throw new Error("表单未加载。");
    await expect(form.read()).rejects.toThrow(/^无法读取插件配置。$/u);
    expect(await form.save({ note: "无写入入口" })).toMatchObject({ ok: false, status: 405 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("重复子表单保存按旧行合并，屏蔽密码并拒绝陈旧或歧义的行引用", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-rows-"));
  try {
    await writeFile(join(directory, "guoba.support.js"), `
      const saved = new URL("saved.json", import.meta.url);
      let config = {
        bots: [
          { id: "42", token: "fixture-password-first", enabled: true, unlisted: "fixture-row-first" },
          { id: "43", token: "fixture-password-second", enabled: true, unlisted: "fixture-row-second" }
        ],
        unrelated: true
      };
      export function supportGuoba() {
        return { configInfo: {
          schemas: [
            { component: "Switch", field: "unrelated", label: "其他设置" },
            { component: "GSubForm", field: "bots", label: "账号", componentProps: {
              multiple: true, modalProps: { title: "账号连接" }, lengthMax: 3, schemas: [
                { component: "Input", field: "id", label: "QQ", required: true },
                { component: "Switch", field: "enabled", label: "启用", componentProps: { defaultValue: true } },
                { component: "InputPassword", field: "token", label: "凭据", componentProps: { defaultValue: "fixture-prop" } }
              ]
            } }
          ],
          getConfigData() { return config; },
          async setConfigData(data, { Result }) {
            config = data;
            await Bun.write(saved, JSON.stringify(data));
            return Result.ok();
          }
        } };
      }
    `);
    const form = await loadGuobaForm(directory);
    if (!form) throw new Error("子表单未加载。");
    const first = await form.read();
    const snapshot = first.subforms?.bots;
    if (!snapshot) throw new Error("子表单快照无效。");
    expect(snapshot.rows).toEqual([
      { values: { id: "42", enabled: true }, configuredPasswords: ["token"] },
      { values: { id: "43", enabled: true }, configuredPasswords: ["token"] },
    ]);
    expect(form.schemas[1]?.componentProps).toMatchObject({ title: "账号连接", lengthMax: 3 });
    expect(JSON.stringify([first, form.schemas])).not.toContain("fixture-");
    const update = (rows: unknown, revision = snapshot.revision) => form.save({ bots: { revision, rows } });
    for (const rows of [
      [{ index: 0, values: {} }, { index: 0, values: {} }],
      [{ index: 3, values: {} }],
      [{ index: 1, values: { unlisted: "无权设置" } }],
      [{ index: null, values: { enabled: false } }],
      [{ index: null, values: { id: "44", token: false } }],
    ]) expect(await update(rows)).toMatchObject({ status: 400 });
    expect(await Bun.file(join(directory, "saved.json")).exists()).toBe(false);

    expect(await update([{ index: 1, values: { enabled: false } }, { index: null, values: { id: "44" } }]))
      .toMatchObject({ status: 200 });
    expect(JSON.parse(await readFile(join(directory, "saved.json"), "utf8"))).toEqual({
      bots: [
        { id: "43", token: "fixture-password-second", enabled: false, unlisted: "fixture-row-second" },
        { id: "44" }
      ],
      unrelated: true,
    });
    expect(await update([])).toMatchObject({ status: 409 });
    const next = await form.read();
    expect(JSON.stringify(next)).not.toContain("fixture-");
    expect(await update([{ index: 0, values: { token: null } }, { index: 1, values: {} }], next.subforms!.bots!.revision))
      .toMatchObject({ status: 200 });
    expect((await form.read()).subforms?.bots?.rows[0]?.configuredPasswords).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("单对象子表单保留缺值与原对象形状，只保存当前版本的声明字段", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-object-"));
  try {
    await writeFile(join(directory, "guoba.support.js"), `
      const saved = new URL("saved.json", import.meta.url);
      let values = { active: false, existing: { host: "old", password: "secret-test-value", extra: "keep" }, empty: null };
      const schemas = [
        { component: "Input", field: "host", label: "地址", required: true },
        { component: "InputPassword", field: "password", label: "密码", defaultValue: "secret-test-default" },
        { component: "InputNumber", field: "port", label: "端口", defaultValue: 8000 }
      ];
      export function supportGuoba() { return { configInfo: {
        schemas: [
          { component: "Switch", field: "active", label: "启用" },
          { component: "GSubForm", field: "existing", label: "现有对象", componentProps: { multiple: false, schemas } },
          { component: "GSubForm", field: "missing", label: "缺失对象", componentProps: { schemas } },
          { component: "GSubForm", field: "empty", label: "空对象值", componentProps: { schemas } }
        ],
        getConfigData() { return values; },
        async setConfigData(data, { Result }) { values = data; await Bun.write(saved, JSON.stringify(data)); return Result.ok(); }
      } }; }
    `);
    const form = await loadGuobaForm(directory);
    if (!form) throw new Error("子表单未加载。");
    const fields = (await form.read()).subforms!;
    expect(fields.existing?.rows).toEqual([{ values: { host: "old" }, configuredPasswords: ["password"] }]);
    expect(fields.missing?.rows).toEqual([]);
    expect(fields.empty?.rows).toEqual([]);
    expect(JSON.stringify([fields, form.schemas])).not.toContain("secret-test-");
    const save = (field: string, index: number | null, values: unknown) => form.save({
      [field]: { revision: fields[field]!.revision, rows: [{ index, values }] },
    });
    const read = async () => JSON.parse(await readFile(join(directory, "saved.json"), "utf8"));

    expect(await form.save({ active: true })).toMatchObject({ status: 200 });
    expect(await read()).toEqual({
      active: true, existing: { host: "old", password: "secret-test-value", extra: "keep" }, empty: null,
    });
    expect(await save("existing", null, { host: "wrong identity" })).toMatchObject({ status: 400 });
    expect(await save("missing", null, { port: 9000 })).toMatchObject({ status: 400 });
    expect(await form.save({ existing: { revision: fields.existing!.revision, rows: [] } })).toMatchObject({ status: 400 });
    expect(await save("existing", 0, { host: "updated", password: "" })).toMatchObject({ status: 200 });
    expect(await save("existing", 0, { host: "stale" })).toMatchObject({ status: 409 });
    expect(await save("missing", null, { host: "new" })).toMatchObject({ status: 200 });
    expect(await read()).toEqual({
      active: true, existing: { host: "updated", password: "secret-test-value", extra: "keep", port: 8000 },
      missing: { host: "new", port: 8000 }, empty: null,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("锅巴 Next 的专用字段与多层子表单沿用值类型和保留约束", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-nested-"));
  try {
    await writeFile(join(directory, "guoba.support.js"), `
      const schema = (component, field, componentProps) => ({ component, field, label: field, componentProps });
      let config = {
        tags: [12], groups: ["123456"], friend: 87543, color: "#56bfaa", date: "2026/11/22", time: "14:25",
        tree: ["leaf"], singleTree: { value: "leaf", label: "原标签", extra: "保留" },
        strictTree: [{ value: "leaf", label: "叶子" }, { value: "root", label: "根", halfChecked: true }],
        outer: [{ label: "existing", inner: [{ url: "original", password: "never-return-this", hidden: true,
          nestedTree: { value: "root", label: "根" }, flags: ["read"] }] }]
      };
      const treeData = [{ title: "根", value: "root", children: [{ title: "叶子", value: "leaf" }, { title: "另一条", value: "other" }] }];
      export const supportGuoba = () => ({ configInfo: {
        schemas: [
          schema("GTags", "tags", { numeric: true }),
          schema("GSelectGroup", "groups"),
          schema("GSelectFriend", "friend", { single: true }),
          schema("GColorPicker", "color"),
          schema("DatePicker", "date", { valueFormat: "YYYY/MM/DD" }),
          schema("TimePicker", "time", { valueFormat: "HH:mm" }),
          schema("TreeSelect", "tree", { treeCheckable: true,
            fieldNames: { label: "name", value: "id", children: "items" },
            treeData: [{ name: "root", id: "root", items: [{ name: "leaf", id: "leaf" }, { name: "blocked", id: "blocked", disabled: true }] }]
          }),
          schema("TreeSelect", "singleTree", { labelInValue: true, treeData }),
          schema("TreeSelect", "strictTree", { treeCheckStrictly: true, treeData }),
          schema("GSubForm", "outer", { multiple: true, schemas: [
            schema("Input", "label"),
            schema("GSubForm", "inner", { multiple: true, schemas: [
              schema("Input", "url"), schema("InputPassword", "password"), schema("TreeSelect", "nestedTree", { labelInValue: true, treeData }),
              schema("CheckboxGroup", "flags", { options: ["read", "write"] }),
            ] }),
          ] })
        ],
        getConfigData() { return config; },
        async setConfigData(data) {
          config = data;
          await Bun.write(new URL("saved.json", import.meta.url), JSON.stringify(config));
        },
      } });
    `);
    const form = await loadGuobaForm(directory);
    if (!form) throw new Error("表单未加载");
    expect(form.schemas.map(item => item.component)).toEqual([
      "GTags", "GSelectGroup", "GSelectFriend", "GColorPicker", "DatePicker", "TimePicker", "TreeSelect", "TreeSelect", "TreeSelect", "GSubForm",
    ]);
    expect(form.schemas[6]?.componentProps?.treeData?.[0]?.children?.[0]).toEqual({ label: "leaf", value: "leaf" });
    const snapshot = await form.read();
    expect(snapshot.values).toMatchObject({ tags: [12], groups: ["123456"], friend: 87543, tree: ["leaf"], singleTree: "leaf", strictTree: ["leaf"] });
    expect(JSON.stringify(snapshot)).not.toContain("never-return-this");
    const outer = snapshot.subforms?.outer;
    const inner = outer?.rows[0]?.subforms?.inner;
    if (!outer || !inner || !outer.emptySubforms?.inner) throw new Error("子表单未加载");
    expect(inner.rows[0]?.configuredPasswords).toEqual(["password"]);
    expect(inner.rows[0]?.values.nestedTree).toBe("root");
    expect(inner.rows[0]?.values.flags).toEqual(["read"]);
    for (const data of [
      { groups: ["not-an-id"] },
      { friend: [87543] },
      { tree: ["blocked"] },
      { singleTree: { value: "root", label: "浏览器不得覆盖原标签" } },
      { strictTree: "root" },
      { tags: [true] },
      { outer: { revision: outer.revision, rows: [{ index: 0, values: {
        inner: { revision: inner.revision, rows: [{ index: 0, values: { hidden: false } }] },
      } }] } },
    ]) expect(await form.save(data)).toMatchObject({ ok: false, status: 400 });
    expect(await form.save({ color: "#112233", date: "2026/12/14", time: "16:10", strictTree: ["leaf", "other"], outer: {
      revision: outer.revision, rows: [
        { index: 0, values: { inner: { revision: inner.revision, rows: [{ index: 0,
          values: { url: "new", nestedTree: "leaf", flags: ["read", "write"] } }] } } },
        { index: null, values: { label: "new parent", inner: {
          revision: outer.emptySubforms.inner.revision, rows: [{ index: null, values: { url: "new child" } }],
        } } },
      ],
    } })).toMatchObject({ ok: true, status: 200 });
    expect(await Bun.file(join(directory, "saved.json")).json()).toMatchObject({
      color: "#112233", date: "2026/12/14", time: "16:10",
      singleTree: { value: "leaf", label: "原标签", extra: "保留" },
      strictTree: [{ value: "leaf", label: "叶子" }, { value: "other", label: "另一条" }, { value: "root", label: "根", halfChecked: true }],
      outer: [
        { label: "existing", inner: [{ url: "new", password: "never-return-this", hidden: true,
          nestedTree: { value: "leaf", label: "叶子" }, flags: ["read", "write"] }] },
        { label: "new parent", inner: [{ url: "new child" }] },
      ],
    });
    expect(await form.save({ outer: { revision: outer.revision, rows: [] } })).toMatchObject({ ok: false, status: 409 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("锅巴区间、评分、自动补全和级联选择保留原值类型", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-guoba-controls-"));
  try {
    await writeFile(join(directory, "guoba.support.js"), `
      let values = { range: [3, 12], marks: 8, rating: 3.5, note: "原文本", region: ["other", 1],
        regions: [["other", 1]], cron: "0 0 8 * * ?" };
      const regionalOptions = [
        { id: "main", name: "本区", nodes: [{ id: 1, name: "一号" }] },
        { id: "other", name: "外区", nodes: [{ id: 1, name: "外区一号" }] },
        { id: "closed", name: "关闭区", disabled: true, nodes: [{ id: 9, name: "隐藏" }] },
      ];
      const fieldNames = { label: "name", value: "id", children: "nodes" };
      export const supportGuoba = () => ({ configInfo: {
        schemas: [
          { field: "range", label: "区间", component: "Slider", componentProps: { range: true, min: 2, max: 20 } },
          { field: "marks", label: "指定档位", component: "Slider", componentProps: { step: null, marks: { 2:"低", 8:"中", 19:{ label:"高" } } } },
          { field: "rating", label: "评分", component: "Rate", componentProps: { count: 6, allowHalf: true } },
          { field: "note", label: "建议标签", component: "AutoComplete", componentProps: { options: ["预设"] } },
          { field: "region", label: "地区", component: "Cascader", componentProps: {
            fieldNames, options: regionalOptions,
          } },
          { field: "regions", label: "多选地区", component: "Cascader", componentProps: {
            fieldNames, options: regionalOptions, multiple: true, changeOnSelect: true,
          } },
          { field: "cron", label: "计划", component: "EasyCron" },
        ],
        getConfigData() { return values; },
        setConfigData(next) { values = next; },
      } });
    `);
    const form = await loadGuobaForm(directory);
    if (!form) throw new Error("表单未加载");
    expect(form.schemas.map(item => item.component)).toEqual(["Slider", "Slider", "Rate", "AutoComplete", "Cascader", "Cascader", "EasyCron"]);
    expect((await form.read()).values).toEqual({
      range: [3, 12], marks: 8, rating: 3.5, note: "原文本", region: ["other", 1], regions: [["other", 1]], cron: "0 0 8 * * ?",
    });
    for (const data of [
      { range: [21, 22] }, { range: [12, 3] }, { range: 3 }, { rating: 1.25 }, { rating: 6.5 },
      { marks: 7 }, { note: false }, { region: ["main"] }, { region: ["closed", 9] }, { region: ["main", "1"] },
      { regions: ["main", 1] }, { regions: [["closed"]] },
    ]) expect(await form.save(data)).toMatchObject({ status: 400 });
    const changed = {
      range: [2, 17], marks: 19, rating: 5.5, note: "输入新文字",
      region: ["main", 1], regions: [["main"], ["other", 1]], cron: "0 2 6 * * ?",
    };
    expect(await form.save(changed)).toMatchObject({ status: 200 });
    expect((await form.read()).values).toEqual(changed);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
