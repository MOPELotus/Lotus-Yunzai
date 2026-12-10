import { expect, test } from "bun:test";
import { sendCommandReply } from "../lib/commands.ts";

test("合并转发只在全部批次收到确切回执后通知调用者", async () => {
  for (const outcome of ["confirmed", "rejected", "unknown"] as const) {
    const events: string[] = [];
    await sendCommandReply({
      async forward(nodes) {
        events.push("forward:" + nodes.join(""));
        if (nodes[0] === "甲") return true;
        if (outcome === "unknown") throw Error("回执丢失");
        return outcome === "confirmed";
      },
      async reply() {
        events.push("fallback");
        return true;
      },
    }, {
      type: "forward", nodes: ["甲", "乙"], batchSize: 1,
      onDelivered() { events.push("delivered"); },
    });
    expect(events).toEqual(["forward:甲", "forward:乙", ...(outcome === "unknown" ? [] : [outcome === "confirmed" ? "delivered" : "fallback"])]);
  }
});

test("optional transports receive the whole forward before provider pagination stops delivery", async () => {
  const batches: unknown[] = []; let fallback = 0;
  const event = {
    protocolMessage: { scope: { adapter: "qqbot", instance: "fixture", account: "app" }, conversation: { kind: "group" as const, id: "group" }, actor: "actor", messageId: "trigger", parts: [] },
    async forward(nodes: readonly unknown[]) { batches.push(nodes); throw Error("provider-pagination-handled"); },
    async reply() { fallback++; return true; },
  };
  await sendCommandReply(event, { type: "forward", nodes: ["one", "two", "three"], batchSize: 1 });
  expect(batches).toEqual([["one", "two", "three"]]); expect(fallback).toBe(0);
});

test("optional image batches preserve all pages for provider continuation", async () => {
  const batches: unknown[] = [];
  await sendCommandReply({
    protocolMessage: { scope: { adapter: "qqbot", instance: "fixture", account: "app" }, conversation: { kind: "private", id: "actor" }, actor: "actor", messageId: "trigger", parts: [] },
    async forward(nodes) { batches.push(nodes); return true; }, async reply() { throw Error("unexpected fallback"); },
  }, { type: "forward-image-batches", batches: [["one"], ["two"]] });
  expect(batches).toEqual([["one", "two"]]);
});
