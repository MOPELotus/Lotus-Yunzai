import { expect, test } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("due summary uses complete scheduler results, prioritizes failures and distinguishes busy from empty", async () => {
  // An isolated child exercises text fallback without initializing a renderer.
  const source = `
    import assert from 'node:assert/strict';
    import { mock } from 'bun:test';
    mock.module(${JSON.stringify(fileURLToPath(new URL("../packages/skia/status-card.ts", import.meta.url)))}, () => ({
      async renderStatusCard() { throw Error('fixture text fallback'); }
    }));
    const { checkinPlanCommands } = await import(${JSON.stringify(new URL("../lib/checkin-plan-commands.ts", import.meta.url).href)});
    const { createCheckinScheduler } = await import(${JSON.stringify(new URL("../lib/checkin-scheduler.ts", import.meta.url).href)});
    async function scan(count, outcome) {
      let plan;
      const profiles = Array.from({length:count}, (_,index) => ({qq:'1001', profileId:index+1, enabled:true}));
      const scheduler = createCheckinScheduler({
        store:{async update(_date, change){ const next=await change(plan); if(next.plan) plan=next.plan; return next.result; },
          async withExecutionLock(_date, run){return {acquired:true,value:await run()};}},
        config:{mode:'fixed',fixed_time:'06:00'}, now:()=>Date.parse('2026-11-19T07:00:00+08:00'),
        listProfiles:async()=>profiles, runProfile:async entry=>outcome(entry.profileId)
      });
      const result = await scheduler.tick();
      const command = checkinPlanCommands({}, {enabled:true,runDue:async()=>result}, new AbortController().signal,
        {canGenerate:()=>true,canRunDue:()=>true});
      const reply = await command.commands['#执行到期签到']('',{user_id:1,reply:()=>true});
      assert.equal(typeof reply,'string'); return {result,reply};
    }
    const mixed=await scan(9,id=>({status:'complete',ok:id!==9,stage:'checkin'}));
    assert.equal(mixed.result.entries.length,9);
    assert.match(mixed.reply,/总计 9/); assert.match(mixed.reply,/成功 8/); assert.match(mixed.reply,/失败 1/);
    assert.match(mixed.reply,/P9：.*失败/); assert.ok(mixed.reply.indexOf('P9：')<mixed.reply.indexOf('P1：'));
    assert.equal((mixed.reply.match(/QQ 1001/g)||[]).length,8); assert.match(mixed.reply,/另有 1 条结果未展示/);
    const allBusy=await scan(1,()=>({status:'busy'}));
    assert.equal(allBusy.result.entries.length,0); assert.equal(allBusy.result.deferred,1);
    assert.doesNotMatch(allBusy.reply,/当前没有到期且未完成/); assert.match(allBusy.reply,/繁忙延后 1/);
    const empty=await scan(0,()=>({status:'busy'})); assert.match(empty.reply,/当前没有到期且未完成/);
    const retry=await scan(2,id=>id===2?{status:'busy'}:{status:'complete',ok:false,stage:'checkin',
      retryCommunity:{forums:['2'],otherFailure:false,accountKey:'fixture'}});
    assert.equal(retry.result.deferred,2); assert.equal(retry.result.entries.length,1);
    assert.match(retry.reply,/总计 2/); assert.match(retry.reply,/待补跑 1/); assert.match(retry.reply,/繁忙延后 1/);
    console.log('due-summary-fixtures-ok');
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", source], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toContain("due-summary-fixtures-ok");
});
