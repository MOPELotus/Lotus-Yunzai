import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HoyoRequestError } from "@lotus-yunzai/hoyo-client";
import { createPreviewRedeemRunner, type PreviewGame, type PreviewProfile } from "../lib/redeem-code-runner.ts";

const profile = { qq: "42", profileId: 2, games: ["gs"], allowNewJournal: true } as const;
const oldProfile = { qq: "42", profileId: 3, games: ["gs"] } as const;
const stamp = 1_793_000_000_000;
const role = { uid: "100000042", region: "cn_gf01" };
const codes = ["CODEABC", "星际列车", "CODEDEF"];
const activity = { game: "gs", status: "available", actId: "e202610010000", version: "7.2",
  expiry: { ms: stamp + 10 * 60_000 }, codes: codes.map(code => ({ code })) };
const withoutExpiry = { ...activity, startAt: stamp, expiry: null };
const confirmed = { status: "succeeded" } as const;
const key = (accountId: string, uid: string) => createHash("sha256")
  .update(JSON.stringify([accountId, "gs", "7.2", uid])).digest("hex");

async function fixture(use: (paths: { journal: string; legacyJournal: string; wait: (milliseconds: number, signal: AbortSignal) => Promise<void> }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "lotus-preview-redeem-"));
  try { await use({ journal: join(root, "auto.json"), legacyJournal: join(root, "legacy.json"), wait: async () => {} }); }
  finally { await rm(root, { force: true, recursive: true }); }
}

test("前瞻错误日志只输出已知游戏、版本及可信接口状态，失败后继续其余档案", async () => {
  await fixture(async paths => {
    const privateText = "Cookie=fake-secret account=123456789 code=FIXTURE-SECRET";
    const failures = [
      new HoyoRequestError("http", privateText, 503, -100),
      new HoyoRequestError("api", privateText, 200, -100),
      new HoyoRequestError("refresh", privateText),
      Object.assign(new Error(privateText), { name: privateText, status: 404, retcode: -202, code: privateText }),
    ];
    const posted: string[] = [];
    const warnings: string[] = [];
    const runner = createPreviewRedeemRunner({ ...paths, now: () => stamp,
      async listProfiles() {
        return [...failures.map((_, index) => ({ ...profile, profileId: index + 2 })),
          { ...profile, profileId: 6, games: ["gs", "sr"] }];
      },
      async lookup(game) {
        if (game === "sr") throw new HoyoRequestError("transport", privateText);
        return activity;
      },
      async readRoles({ profileId }) {
        const failure = failures[profileId - 2];
        if (failure) throw failure;
        return { accountId: "10", roles: [role], selectedUid: role.uid,
          async submit(code) { posted.push(code); return confirmed; } };
      },
    });
    await runner.scan(undefined, warning => warnings.push(warning));
    expect(warnings).toEqual([
      "原神 7.2 前瞻自动兑换未完成（HTTP 503）。",
      "原神 7.2 前瞻自动兑换未完成（米游社返回 -100）。",
      "原神 7.2 前瞻自动兑换未完成（登录续期失败）。",
      "原神 7.2 前瞻自动兑换未完成（原因未知）。",
      "星穹铁道前瞻查询未完成（连接失败）。",
    ]);
    expect(posted).toEqual(codes);
  });
});

test("旧 journal 两个路径的 started、finished 与隐式角色键均阻止重复执行", async () => {
  await fixture(async paths => {
    const primary = { [key("100", role.uid)]: { time: 1, status: "finished" } };
    const historical = { [key("101", role.uid)]: { time: 2, status: "started" },
      [key("102", "implicit")]: { time: 3, status: "finished" } };
    const historicalBytes = JSON.stringify(historical, null, 2) + "\n";
    await writeFile(paths.journal, JSON.stringify(primary));
    await writeFile(paths.legacyJournal, historicalBytes);
    const posted: string[] = [];
    const requestedRoles: string[] = [];
    const process = createPreviewRedeemRunner({ ...paths, now: () => stamp, lookup: async () => activity,
      listProfiles: async () => [100, 101, 102, 103].map(id => ({ ...oldProfile, qq: String(id) })),
      async readBinding({ qq }) { return { accountId: qq, selectedUid: qq === "102" ? "" : role.uid }; },
      async readRoles({ qq }) {
        requestedRoles.push(qq);
        return { accountId: qq, roles: [role], selectedUid: role.uid,
          async submit(code) { posted.push(qq + ":" + code); return confirmed; } };
      },
    });
    expect(await process.hasHistory()).toBe(true);
    await process.scan();
    await process.scan();
    expect(requestedRoles).toEqual(["103"]);
    expect(posted).toEqual(codes.map(code => "103:" + code));
    expect(await readFile(paths.legacyJournal, "utf8")).toBe(historicalBytes);
    const updated = JSON.parse(await readFile(paths.journal, "utf8"));
    expect(updated).toMatchObject({ ...primary, [key("103", role.uid)]: { time: stamp, status: "finished" } });
  });
});

test("两个旧安装目录的前瞻账本共同去重，并保持原记录只读", async () => {
  await fixture(async paths => {
    const renamedJournal = join(dirname(paths.journal), "renamed.json");
    const old = JSON.stringify({ [key("101", role.uid)]: { time: 1, status: "finished" } }) + "\n";
    const renamed = JSON.stringify({ [key("102", role.uid)]: { time: 2, status: "started" } }) + "\r\n";
    await writeFile(paths.legacyJournal, old);
    await writeFile(renamedJournal, renamed);
    const submitted: string[] = [];
    const runner = createPreviewRedeemRunner({ ...paths, legacyJournal: [paths.legacyJournal, renamedJournal],
      now: () => stamp, lookup: async () => activity,
      listProfiles: async () => [1, 2, 3].map(profileId => ({ ...oldProfile, profileId })),
      async readRoles({ profileId }) {
        const accountId = String(100 + profileId);
        return { accountId, roles: [role], selectedUid: role.uid,
          async submit(code) { submitted.push(`${accountId}:${code}`); return confirmed; } };
      },
    });
    await runner.scan();
    expect(submitted).toEqual(codes.map(code => `103:${code}`));
    expect(await readFile(paths.legacyJournal, "utf8")).toBe(old);
    expect(await readFile(renamedJournal, "utf8")).toBe(renamed);
  });
});

test("旧档案缺失历史保持暂停，新登记档案新建 journal 后也不会误放行旧档", async () => {
  await fixture(async paths => {
    const entered: string[] = [];
    const options = { ...paths, now: () => stamp, lookup: async () => activity,
      listProfiles: async () => [oldProfile, profile],
      async readRoles(snapshot: PreviewProfile) {
        entered.push(String(snapshot.profileId));
        return { accountId: "110", roles: [role], selectedUid: role.uid, async submit() { return confirmed; } };
      },
    };
    const first = createPreviewRedeemRunner(options);
    expect(await first.hasHistory()).toBe(false);
    await first.scan();
    expect(await first.hasHistory()).toBe(false);
    await createPreviewRedeemRunner(options).scan();
    expect(entered).toEqual(["2", "2"]);
    expect(JSON.parse(await readFile(paths.journal, "utf8"))).toMatchObject({
      __lotusPreviewJournalVersion: 1, [key("110", role.uid)]: { time: stamp, status: "finished" },
    });
    expect((await stat(paths.journal)).mode & 0o777).toBe(0o600);
  });
});

test("仅有旧路径时保留只读来源，后来旧路径丢失仍暂停既有订阅", async () => {
  await fixture(async paths => {
    const bytes = JSON.stringify({ [key("998", role.uid)]: { time: 1, status: "finished" } });
    await writeFile(paths.legacyJournal, bytes);
    let profileReads = 0;
    const runner = createPreviewRedeemRunner({ ...paths, now: () => stamp, lookup: async () => activity,
      listProfiles: async () => [oldProfile],
      async readRoles() {
        profileReads++;
        return { accountId: "111", roles: [role], selectedUid: role.uid, async submit() { return confirmed; } };
      },
    });
    expect(await runner.hasHistory()).toBe(true);
    await runner.scan();
    expect(profileReads).toBe(1);
    expect(await readFile(paths.legacyJournal, "utf8")).toBe(bytes);
    expect(JSON.parse(await readFile(paths.journal, "utf8"))[key("111", role.uid)]).toMatchObject({ time: stamp, status: "finished" });
    await rm(paths.legacyJournal);
    expect(await runner.hasHistory()).toBe(false);
    await runner.scan();
    expect(profileReads).toBe(1);
  });
});

test("多个实例的批次争用只认同一份持久 started，结果不明停止后续且仅留内部记录", async () => {
  await fixture(async paths => {
    const competing = Promise.withResolvers<void>();
    const sending = Promise.withResolvers<void>();
    let calls = 0;
    const notices: string[] = [];
    const options = { ...paths, now: () => stamp, lookup: async () => activity, listProfiles: async () => [profile],
      async readRoles() {
        return { accountId: "120", selectedUid: "", roles: [role], async submit() {
          calls++;
          const record = JSON.parse(await readFile(paths.journal, "utf8"));
          expect(record[key("120", "implicit")]).toMatchObject({ time: stamp, status: "started" });
          expect(record[key("120", role.uid)]).toMatchObject({ time: stamp, status: "started" });
          sending.resolve();
          await competing.promise;
          throw Error("fixture connection closed");
        }, async notify(reply: string) { notices.push(reply); } };
      },
    };
    const first = createPreviewRedeemRunner(options).scan();
    await sending.promise;
    try {
      await createPreviewRedeemRunner(options).scan();
      expect(calls).toBe(1);
    } finally {
      competing.resolve();
      await first;
    }
    await createPreviewRedeemRunner(options).scan();
    expect(calls).toBe(1);
    expect(notices).toEqual([]);
    expect(await readFile(paths.journal, "utf8")).not.toContain(codes[0]!);
  });
});

test("进程在首个请求期间被杀，重启保留 started 并跳过同一批次", async () => {
  await fixture(async paths => {
    const modulePath = new URL("../lib/redeem-code-runner.ts", import.meta.url).href;
    const child = Bun.spawn([process.execPath, "-e", `
      import { createPreviewRedeemRunner } from ${JSON.stringify(modulePath)};
      const runner = createPreviewRedeemRunner({
        ...${JSON.stringify(paths)}, now: () => ${stamp}, lookup: async () => (${JSON.stringify(activity)}),
        listProfiles: async () => [${JSON.stringify(profile)}],
        async readRoles() { return { accountId: "130", selectedUid: "", roles: [${JSON.stringify(role)}],
          async submit() { console.log("started"); await new Promise(() => setInterval(() => {}, 1000)); } }; },
      });
      await runner.scan();
    `], { stdout: "pipe", stderr: "inherit" });
    const output = child.stdout.getReader();
    try {
      const ready = await output.read();
      expect(new TextDecoder().decode(ready.value).trim()).toBe("started");
      const saved = JSON.parse(await readFile(paths.journal, "utf8"));
      expect(saved[key("130", "implicit")]).toMatchObject({ time: stamp, status: "started" });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      output.releaseLock();
    }
    let replay = false;
    await createPreviewRedeemRunner({ ...paths, now: () => stamp, lookup: async () => activity,
      listProfiles: async () => [profile], async readRoles() { return { accountId: "130", roles: [role], selectedUid: role.uid,
        async submit() { replay = true; return confirmed; } }; },
    }).scan();
    expect(replay).toBe(false);
  });
});

test("只处理当期已发布的完整兑换码，拒绝错误有效期、重复、错误游戏和歧义角色", async () => {
  await fixture(async paths => {
    let lookups = 0, profiles = 0, posted = 0;
    let preview: unknown;
    const options = { ...paths, now: () => stamp, async lookup() { lookups++; return preview; },
      listProfiles: async () => [profile],
      async readRoles() { profiles++; return { accountId: "121", selectedUid: "",
        roles: [role, { ...role, uid: "100000043" }], async submit() { posted++; return confirmed; } }; },
    };
    const rejected = [{ ...activity, codes: activity.codes.slice(0, 2) }, { ...activity, game: "sr" },
      { ...activity, expiry: { ms: stamp } }, { ...activity, status: "unreleased" },
      { ...activity, startAt: stamp + 60_000 },
      { ...activity, startAt: stamp + 60_000, codesPublished: false },
      { ...activity, startAt: stamp + 60_000, codesPublished: "true" },
      { ...activity, startAt: stamp + 60_000, codesPublished: true, expiry: { ms: stamp } },
      { ...activity, codes: ["DUP", "dup", "other"].map(code => ({ code })) },
      { ...withoutExpiry, codes: withoutExpiry.codes.slice(0, 2) }, { ...withoutExpiry, status: "unreleased" },
      { ...withoutExpiry, status: "expired" }, { ...withoutExpiry, startAt: stamp + 1 },
      { ...withoutExpiry, startAt: undefined }, { ...withoutExpiry, startAt: 0 }, { ...withoutExpiry, startAt: String(stamp) },
      { ...withoutExpiry, expiry: undefined }, { ...withoutExpiry, expiry: {} },
      { ...withoutExpiry, expiry: { ms: NaN } }, { ...withoutExpiry, expiry: { ms: String(stamp + 30_000) } },
    ];
    for (const value of [...rejected, activity]) {
      preview = value;
      await createPreviewRedeemRunner(options).scan();
    }
    expect(lookups).toBe(rejected.length + 1);
    expect(profiles).toBe(1);
    expect(posted).toBe(0);
  });
});

test("官宣已开播且官方发齐后，无明确截止也按旧账本键提交完整批次一次", async () => {
  await fixture(async paths => {
    const mailed: string[] = [];
    const posted: string[] = [];
    const options = { ...paths, now: () => stamp, lookup: async () => withoutExpiry,
      listProfiles: async () => [profile],
      async readRoles() { return { accountId: "143", selectedUid: role.uid, roles: [role],
        async submit(code: string, actual: typeof role, request?: AbortSignal) {
          expect(actual).toEqual(role);
          expect(request?.aborted).toBe(false);
          const saved = JSON.parse(await readFile(paths.journal, "utf8"));
          expect(saved[key("143", role.uid)]).toMatchObject({ time: stamp, status: "started" });
          posted.push(code);
          return confirmed;
        },
        async notify(reply: string) { mailed.push(reply); },
      }; },
    };
    await createPreviewRedeemRunner(options).scan();
    await createPreviewRedeemRunner(options).scan();
    expect(posted).toEqual(codes);
    expect(mailed).toHaveLength(1);
    expect(mailed[0]).toContain("CODEDEF：使用成功");
    const saved = JSON.parse(await readFile(paths.journal, "utf8"));
    expect(saved[key("143", role.uid)]).toMatchObject({ time: stamp, status: "finished" });
  });
});

test("无明确截止的活动也会在提交结果未知或任务取消时停止，并保留账本去重", async () => {
  for (const abort of [false, true]) {
    await fixture(async paths => {
      const controller = new AbortController();
      let sent = 0;
      let requestAborted = false;
      const options = { ...paths, now: () => stamp, lookup: async () => withoutExpiry, listProfiles: async () => [profile],
        async readRoles() { return { accountId: "144", selectedUid: role.uid, roles: [role],
          async submit(_code: string, _role: typeof role, request?: AbortSignal) {
            sent++;
            if (abort) {
              controller.abort();
              requestAborted = request?.aborted === true;
            }
            return { status: "unknown" } as const;
          },
        }; },
      };
      await createPreviewRedeemRunner(options).scan(controller.signal);
      await createPreviewRedeemRunner(options).scan();
      expect(sent).toBe(1);
      expect(requestAborted).toBe(abort);
      const saved = JSON.parse(await readFile(paths.journal, "utf8"));
      expect(saved[key("144", role.uid)]).toMatchObject({ time: stamp, status: abort ? "started" : "finished" });
    });
  }
});

test("选择同档国服角色，明确失败可继续，活动到期后停止剩余请求", async () => {
  await fixture(async paths => {
    const calls: string[] = [];
    let now = stamp;
    let notice = "";
    const service = createPreviewRedeemRunner({ ...paths, now: () => now, lookup: async () => activity,
      listProfiles: async () => [profile], async readRoles() { return { accountId: "122", selectedUid: role.uid,
        roles: [role, { uid: "100000044", region: "os_usa" }, { ...role, uid: "100000043" }],
        async submit(code, actual) {
          expect(actual).toEqual(role);
          calls.push(code);
          if (calls.length === 2) now = activity.expiry.ms;
          return { status: "invalid" };
        },
      }; }, async notify(_, reply) { notice = reply; },
    });
    await service.scan();
    expect(calls).toEqual(codes.slice(0, 2));
    expect(notice).toBe("");
    const batch = Object.values(JSON.parse(await readFile(paths.journal, "utf8"))).find((entry: any) => entry?.results) as any;
    expect(batch.results.some((result: any) => result.status === "invalid")).toBe(true);
  });
});

test("官宣开播前等待，过期和无活动回查均按旧节流", async () => {
  await fixture(async paths => {
    let now = stamp;
    const calls: PreviewGame[] = [];
    const profiles = [{ ...profile, games: ["gs", "sr", "zzz"] }] as const;
    const service = createPreviewRedeemRunner({ ...paths, now: () => now, listProfiles: async () => profiles,
      async lookup(game) {
        calls.push(game);
        if (game === "gs") return { status: "unreleased", startAt: stamp + 90 * 60_000 };
        return { status: game === "sr" ? "expired" : "unavailable" };
      },
      async readRoles() { throw Error("Unexpected role query"); },
    });
    await service.scan();
    await service.scan();
    expect(calls).toEqual(["gs", "sr", "zzz"]);
    now += 30 * 60_000;
    await service.scan();
    expect(calls).toEqual(["gs", "sr", "zzz", "gs", "sr", "zzz"]);
    now += 30 * 60_000;
    await service.scan();
    expect(calls).toEqual(["gs", "sr", "zzz", "gs", "sr", "zzz", "gs", "sr", "zzz"]);
  });
});

test("异常旧 journal 无法解析时直接阻断扫描且保留原件", async () => {
  await fixture(async paths => {
    await writeFile(paths.legacyJournal, "corrupt fixture");
    let looked = false;
    const runner = createPreviewRedeemRunner({ ...paths, now: () => stamp, listProfiles: async () => [profile],
      async lookup() { looked = true; return activity; },
      async readRoles() { throw Error("Unexpected role query"); },
    });
    await expect(runner.scan()).rejects.toThrow();
    expect(looked).toBe(false);
    expect(await readFile(paths.legacyJournal, "utf8")).toBe("corrupt fixture");
  });
});

test('前瞻兑换逐码间隔六秒，冷却只原地重试同一码，成功后继续', async () => {
 await fixture(async paths => {
  let now=stamp,first=0;const sent:{code:string;at:number}[]=[],pauses:number[]=[];
  const runner=createPreviewRedeemRunner({...paths,now:()=>now,wait:async(ms,signal)=>{signal.throwIfAborted();pauses.push(ms);now+=ms;},lookup:async()=>activity,listProfiles:async()=>[profile],
   readRoles:async()=>({accountId:'200',roles:[role],selectedUid:role.uid,submit:async(code)=>{sent.push({code,at:now});return {status:code===codes[0]&&first++===0?'rate-limited':'succeeded'};}})});
  await runner.scan();
  expect(sent).toEqual([{code:codes[0]!,at:stamp},{code:codes[0]!,at:stamp+6000},{code:codes[1]!,at:stamp+12000},{code:codes[2]!,at:stamp+18000}]);
  expect(pauses).toEqual([6000,6000,6000]);await runner.scan();expect(sent).toHaveLength(4);
 });
});
test('前瞻兑换冷却三次耗尽持久保留批次，有限退避后仍可重试', async () => {
 await fixture(async paths => {
  let now=stamp,cooling=true;const sent:string[]=[];
  const runner=createPreviewRedeemRunner({...paths,now:()=>now,wait:async(ms)=>{now+=ms;},lookup:async()=>({...activity,expiry:{ms:stamp+60*60_000}}),listProfiles:async()=>[profile],
   readRoles:async()=>({accountId:'201',roles:[role],selectedUid:role.uid,submit:async(code)=>{sent.push(code);return {status:cooling?'rate-limited':'succeeded'};}})});
  await runner.scan();await runner.scan();expect(sent).toEqual([codes[0]!,codes[0]!,codes[0]!]);
  const saved=JSON.parse(await readFile(paths.journal,'utf8'));expect(saved[key('201',role.uid)]).toMatchObject({status:'retry-rate-limit'});
  now+=30*60_000;cooling=false;
  await runner.scan();expect(sent).toEqual([codes[0]!,codes[0]!,codes[0]!,...codes]);
 });
});
test('前瞻兑换等待期间中止不会提交下一个码，未知结果不会重试', async () => {
 await fixture(async paths => {
  const controller=new AbortController();const sent:string[]=[];
  const runner=createPreviewRedeemRunner({...paths,now:()=>stamp,wait:async(_ms,signal)=>{controller.abort();signal.throwIfAborted();},lookup:async()=>activity,listProfiles:async()=>[profile],readRoles:async()=>({accountId:'202',roles:[role],selectedUid:role.uid,submit:async(code)=>{sent.push(code);return confirmed;}})});
  await runner.scan(controller.signal);expect(sent).toEqual([codes[0]!]);
  let attempts=0;
  const unknown=createPreviewRedeemRunner({...paths,now:()=>stamp,lookup:async()=>activity,listProfiles:async()=>[profile],readRoles:async()=>({accountId:'203',roles:[role],selectedUid:role.uid,submit:async()=>{attempts++;return {status:'unknown'};}})});
  await unknown.scan();await unknown.scan();expect(attempts).toBe(1);
 });
});

test('新批次账本逐码记录成功、结果未知和未提交，代码仅保存哈希', async () => {
 for (const uncertain of [false,true]) await fixture(async paths => {
  let writes=0;
  const runner=createPreviewRedeemRunner({...paths,now:()=>stamp,lookup:async()=>activity,listProfiles:async()=>[profile],readRoles:async()=>({accountId:'220',roles:[role],selectedUid:role.uid,submit:async()=>{writes++;return {status:uncertain&&writes===2?'unknown':'succeeded'};}})});
  await runner.scan();
  const raw=await readFile(paths.journal,'utf8'),saved=JSON.parse(raw)[key('220',role.uid)];
  expect(saved.status).toBe('finished');
  expect(saved.results).toEqual(codes.map((code,index)=>({codeHash:createHash('sha256').update(code.toLowerCase()).digest('hex'),status:uncertain?(index===0?'succeeded':index===1?'unknown':'not-submitted'):'succeeded'})));
  for(const code of codes)expect(raw).not.toContain(code);
  expect(writes).toBe(uncertain?2:3);
 });
});

test('all-rejected background redemption batches retain results without notifying groups; mixed confirmations remain visible',async()=>{
 for(const succeededFirst of [false,true])await fixture(async paths=>{
 let writes=0,notices:string[]=[];
 const runner=createPreviewRedeemRunner({...paths,now:()=>stamp,lookup:async()=>activity,listProfiles:async()=>[profile],readRoles:async()=>({accountId:'250',roles:[role],selectedUid:role.uid,submit:async()=>({status:succeededFirst&&++writes===1?'succeeded':'blocked'} as const)}),notify:async(_p,text)=>{notices.push(text);}});
 await runner.scan();await runner.scan();
 const entries=Object.values(JSON.parse(await readFile(paths.journal,'utf8'))).filter((value:any)=>typeof value==='object') as any[];
 expect(entries.some(entry=>entry.results?.some((result:any)=>result.status==='blocked'))).toBe(true);
 expect(entries.some(entry=>entry.results?.some((result:any)=>result.status==='not-submitted'))).toBe(true);
 expect(notices.length).toBe(succeededFirst?1:0);if(succeededFirst)expect(notices[0]).toContain('CODEABC');
 });
});

test('explicit login rejection resumes after relogin without replaying confirmed earlier codes, including a restarted runner',async()=>{
 await fixture(async paths=>{
 let now=stamp,loggedIn=false;const sent:string[]=[];
 const options={...paths,now:()=>now,wait:async(ms:number)=>{now+=ms;},lookup:async()=>({...activity,expiry:{ms:stamp+60*60_000}}),listProfiles:async()=>[profile],readRoles:async()=>({accountId:'260',roles:[role],selectedUid:role.uid,submit:async(code:string)=>{sent.push(code);return code===codes[1]&&!loggedIn?{status:'blocked' as const,retryAfterLogin:true}:confirmed;}})};
 const runner=createPreviewRedeemRunner(options);await runner.scan();await runner.scan();expect(sent).toEqual(codes.slice(0,2));
 const pending=JSON.parse(await readFile(paths.journal,'utf8'))[key('260',role.uid)];expect(pending.status).toBe('retry-login');expect(pending.results[0].status).toBe('succeeded');
 loggedIn=true;now+=30*60_000;await createPreviewRedeemRunner(options).scan();expect(sent).toEqual([codes[0]!,codes[1]!,codes[1]!,codes[2]!]);
 const done=JSON.parse(await readFile(paths.journal,'utf8'))[key('260',role.uid)];expect(done.status).toBe('finished');expect(done.results.map((item:any)=>item.status)).toEqual(['succeeded','succeeded','succeeded']);
 });
});

test('HTTP 429 defers the game without hammering the next account and preserves confirmed codes across restart',async()=>{
 await fixture(async paths=>{
  let now=stamp,limited=true;const sent:string[]=[];
  const options={...paths,now:()=>now,wait:async(ms:number)=>{now+=ms;},lookup:async()=>({...activity,expiry:{ms:stamp+2*60*60_000}}),
   listProfiles:async()=>[profile,{...profile,qq:'43'}],readRoles:async(p:PreviewProfile)=>({accountId:p.qq==='42'?'270':'271',roles:[role],selectedUid:role.uid,
    submit:async(code:string)=>{sent.push(p.qq+':'+code);return limited&&code===codes[1]?{status:'rate-limited' as const,serviceRateLimited:true}:confirmed;}})};
  await createPreviewRedeemRunner(options).scan();
  expect(sent).toEqual(['42:'+codes[0],'42:'+codes[1]]);
  const pending=JSON.parse(await readFile(paths.journal,'utf8'))[key('270',role.uid)];
  expect(pending.status).toBe('retry-rate-limit');expect(pending.results[0].status).toBe('succeeded');
  limited=false;now+=30*60_000;
  await createPreviewRedeemRunner(options).scan();
  expect(sent).toEqual(['42:'+codes[0],'42:'+codes[1],'42:'+codes[1],'42:'+codes[2],...codes.map(c=>'43:'+c)]);
 });
});

test('historical confirmed codes do not cause repeated auth-failure notifications on later scans',async()=>{
 await fixture(async paths=>{
 let now=stamp;const notices:string[]=[],sent:string[]=[];
 const runner=createPreviewRedeemRunner({...paths,now:()=>now,wait:async(ms)=>{now+=ms;},lookup:async()=>({...activity,expiry:{ms:stamp+2*60*60_000}}),listProfiles:async()=>[profile],readRoles:async()=>({accountId:'261',roles:[role],selectedUid:role.uid,submit:async(code)=>{sent.push(code);return code===codes[0]?confirmed:{status:'blocked',retryAfterLogin:true};}}),notify:async(_profile,text)=>{notices.push(text);}});
 await runner.scan();expect(notices).toHaveLength(1);now+=30*60_000;await runner.scan();expect(notices).toHaveLength(1);now+=30*60_000;await runner.scan();expect(notices).toHaveLength(1);expect(sent).toEqual([codes[0]!,codes[1]!,codes[1]!,codes[1]!]);
 });
});


test("published official codes bypass future start metadata and are discovered on the next scheduled scan", async () => {
  await fixture(async paths => {
    let now = stamp, lookups = 0;
    const sent: string[] = [];
    const future = stamp + 90 * 60_000;
    const runner = createPreviewRedeemRunner({ ...paths, now: () => now,
      listProfiles: async () => [profile], async lookup() {
        lookups++;
        if (lookups === 1) return { status: "unreleased", startAt: future };
        return { ...activity, startAt: future, codesPublished: true };
      }, async readRoles() { return { accountId: "290", roles: [role], selectedUid: role.uid,
        async submit(code) { sent.push(code); return confirmed; } }; },
    });
    await runner.scan();
    expect(sent).toEqual([]);
    now += 5 * 60_000;
    await runner.scan();
    expect(lookups).toBe(2);
    expect(sent).toEqual(codes);
    await runner.scan();
    expect(sent).toEqual(codes);
  });
});

test('duplicate spelling variants do not block a complete unique preview batch', async () => {
  await fixture(async paths => {
    const posted: string[] = [];
    await createPreviewRedeemRunner({ ...paths, now: () => stamp,
      lookup: async () => ({ ...activity, codes: [...activity.codes, {code:'codeabc'}, {code:' CODEDEF '}] }),
      listProfiles: async () => [profile], async readRoles() { return { accountId: '7001', roles: [role], selectedUid: role.uid,
        async submit(code: string) { posted.push(code); return confirmed; } }; },
    }).scan();
    expect(posted).toEqual(codes);
  });
});
