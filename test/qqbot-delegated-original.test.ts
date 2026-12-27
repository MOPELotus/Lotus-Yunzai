import { expect, test } from "bun:test";
import { createExecuteHereFixture } from "./helpers/qqbot-execute-here.ts";
import { createQqBotDelegatedOriginalRegistry, getQqBotDelegatedOriginal, registerQqBotDelegatedOriginal } from "../lib/adapters/qqbot-delegated-original.ts";
import type { MessageEvent } from "../lib/messages.ts";

const image = Uint8Array.of(137, 80, 78, 71);

test("same-conversation original continuation expires without extending the approved query lease", async () => {
  const stop = new AbortController(); let now = Date.now(), reads = 0, retained: MessageEvent | undefined;
  const registry = createQqBotDelegatedOriginalRegistry({ signal: stop.signal, clock: () => now });
  const f = await createExecuteHereFixture({ originals: registry, clock: () => now, query: context => ({
    type: "protocol-delivery", message: { type: "image", file: image },
    onDelivered: receipt => registerQqBotDelegatedOriginal(context, receipt,
      { game: "gs", owner: context.profileOwner!.owner, profileId: 1, uid: "100000002", region: "cn_gf01", gameBiz: "hk4e_cn" },
      async purpose => {
        retained = purpose; reads++;
        expect(getQqBotDelegatedOriginal(purpose, purpose.profileOwner!.store)).toMatchObject({ game: "gs", uid: "100000002" });
        return { type: "image", file: image };
      }, { lifetimeMs: 1_000 }),
  }) });
  try {
    await f.consent(); await f.deliver(f.sourceA, f.command, "b");
    expect(await f.requestOriginal()).toBe(true);
    expect(reads).toBe(1);
    expect(getQqBotDelegatedOriginal(retained!, retained!.profileOwner!.store)).toBeUndefined();
    now += 1_001;
    expect(await f.requestOriginal()).toBe(false);
    expect(reads).toBe(1);
    expect(f.imageSends()).toHaveLength(2);
    expect(f.networkRequests).toBe(0);
  } finally { registry.close(); stop.abort(); await f.close(); }
}, 30_000);

test("a stored original still obeys current module-feature permission and registry lifetime", async () => {
  const stop = new AbortController(), registry = createQqBotDelegatedOriginalRegistry({ signal: stop.signal });
  let allowed = true, reads = 0;
  const f = await createExecuteHereFixture({ originals: registry, allowed: names => allowed || !names.includes("fixture-original"), query: context => ({
    type: "protocol-delivery", message: { type: "image", file: image },
    onDelivered: receipt => registerQqBotDelegatedOriginal(context, receipt,
      { game: "gs", owner: context.profileOwner!.owner, profileId: 1, uid: "100000002", region: "cn_gf01", gameBiz: "hk4e_cn" },
      async () => { reads++; return { type: "image", file: image }; }, { lifetimeMs: 60_000 }),
  }) });
  try {
    await f.consent(); await f.deliver(f.sourceA, f.command, "b");
    allowed = false;
    expect(await f.requestOriginal()).toBe(false);
    expect(reads).toBe(0);
    allowed = true;
    expect(await f.requestOriginal()).toBe(true);
    expect(reads).toBe(1);
    registry.close();
    expect(await f.requestOriginal()).toBe(false);
    expect(reads).toBe(1);
    expect(f.imageSends()).toHaveLength(2);
    expect(f.networkRequests).toBe(0);
  } finally { registry.close(); stop.abort(); await f.close(); }
}, 30_000);
