import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileHoyoClient, CaptchaResourceBusyError, HoyoRequestError } from "@lotus-yunzai/hoyo-client";
import { createCheckinScheduleStore } from "../lib/checkin-schedule-store.ts";
import { checkinScheduleClock } from "../lib/checkin-schedule-plan.ts";
import { gameCheckinCommands } from "../lib/game-checkin-commands.ts";

const qq = "42";
const ok = (data: object) => Response.json({ retcode: 0, data });

async function fixture(run: (input: {
  module: ReturnType<typeof gameCheckinCommands>; controller: AbortController;
  store: ReturnType<typeof createCheckinScheduleStore>; posts: string[]; readCount: () => number; rawReadCount: () => number;
}) => Promise<void>, read: () => Response | never, fixtureOptions: { rejectedForum?: string; genericReaderFailure?: Error } = {}) {
  const root = await mkdtemp(join(tmpdir(), "lotus-community-points-"));
  const controller = new AbortController();
  const posts: string[] = [];
  let reads = 0;
  let pointReads = 0;
  try {
    await writeFile(join(root, qq + ".yaml"), Bun.YAML.stringify({
      enabled: true, user: { qq }, profile: { id: 1 },
      account: { stuid: "67890", ltuid: "67890", mid: "fixture-mid", stoken: "v2_fixture-login",
        cookie: "ltuid_v2=67890; ltmid_v2=fixture-mid; ltoken_v2=fixture; cookie_token_v2=fixture" },
      device: { bound: true, id: "fixture-device", fp: "fixture-fp" },
      games: { cn: { enable: false } }, mihoyobbs: { enable: true, tasks: { checkin: true }, checkin_list: [2, 6] },
    }));
    const store = createCheckinScheduleStore(join(root, "plans"));
    const module = gameCheckinCommands(root, controller.signal, {
      scheduleStore: store, async waitForReadRetry() {},
      makeClient(profiles, transport) {
        const client = createProfileHoyoClient(profiles, transport);
        return { ...client, async fetchBbsMissionState(source: Parameters<typeof client.fetchBbsMissionState>[0],
          options: NonNullable<Parameters<typeof client.fetchBbsMissionState>[1]> = {}) {
          pointReads++;
          expect(options?.allowPointsOnly).toBe(true);
          await options?.verifyBinding?.();
          options?.signal?.throwIfAborted();
          if (fixtureOptions.genericReaderFailure) throw fixtureOptions.genericReaderFailure;
          return client.fetchBbsMissionState(source, { ...options, recoverCookie: false });
        } };
      },
      async renderReceipt() { throw Error("fixture uses text"); },
      async transport(url, init) {
        if (url.pathname.endsWith("/getUserMissionsState")) { reads++; return read(); }
        if (url.pathname.endsWith("/signIn") && init.method === "POST") {
          const { gids } = JSON.parse(String(init.body));
          posts.push(gids);
          return gids === fixtureOptions.rejectedForum ? Response.json({ retcode: -900 }) : ok({ gids });
        }
        throw Error("unexpected outbound route");
      },
    });
    await run({ module, controller, store, posts, readCount: () => pointReads, rawReadCount: () => reads });
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
}

for (const error of [new HoyoRequestError("transport", "verification fixture"), new CaptchaResourceBusyError()]) {
  test(`unclassified reader ${error.name} cannot authorize a community write`, () => fixture(async ({ module, controller, posts }) => {
    expect(await module.runScheduled(qq, 1, { date: checkinScheduleClock().date, signal: controller.signal, verifyDay() {} }))
      .toMatchObject({ status: "complete", ok: false });
    expect(posts).toEqual([]);
  }, () => ok({}), { genericReaderFailure: error }));
}

for (const [name, read] of [
  ["zero balance", () => ok({ states: [], total_points: 0, can_get_points: 0 })],
  ["points without task list", () => ok({ total_points: 12 })],
  ["unavailable task projection", () => ok({ states: "unknown" })],
  ["temporary HTTP failure", () => new Response(null, { status: 503 })],
  ["retired points route", () => new Response(null, { status: 410 })],
  ["network failure", () => { throw Error("fixture network failure"); }],
] as const) {
  test(`community completion uses forum outcomes when points have ${name}`, () => fixture(async ({ module, controller, posts, readCount, rawReadCount }) => {
    expect(await module.runScheduled(qq, 1, { date: checkinScheduleClock().date, signal: controller.signal, verifyDay() {} }))
      .toMatchObject({ status: "complete", ok: true });
    expect(posts).toEqual(["2", "6"]);
    expect(readCount()).toBeLessThanOrEqual(4);
    expect(rawReadCount()).toBeLessThanOrEqual(6);
  }, read));
}

for (const [name, read] of [
  ["identity mismatch", () => ok({ uid: "99999", total_points: 0 })],
  ["MID mismatch", () => ok({ mid: "other-mid", states: [] })],
  ["expired session", () => Response.json({ retcode: -100 })],
  ["risk", () => Response.json({ retcode: 1034 })],
  ["HTTP authentication failure", () => new Response(null, { status: 401 })],
  ["HTTP forbidden", () => new Response(null, { status: 403 })],
  ["rate limit", () => new Response(null, { status: 429 })],
  ["unrecognized business rejection", () => Response.json({ retcode: -900 }, { status: 503 })],
  ["malformed business code", () => Response.json({ retcode: "unknown" }, { status: 503 })],
  ["identity mismatch with unavailable HTTP", () => Response.json({ data: { uid: "99999" } }, { status: 503 })],
  ["risk with unavailable HTTP", () => Response.json({ data: { is_risk: true } }, { status: 503 })],
  ["typed transport control error", () => { throw new HoyoRequestError("invalid-input", "fixture binding error"); }],
  ["captcha capacity failure", () => { throw new CaptchaResourceBusyError(); }],
] as const) {
  test(`community writes stay blocked by ${name}`, () => fixture(async ({ module, controller, posts }) => {
    expect(await module.runScheduled(qq, 1, { date: checkinScheduleClock().date, signal: controller.signal, verifyDay() {} }))
      .toMatchObject({ status: "complete", ok: false });
    expect(posts).toEqual([]);
  }, read));
}

test("points unavailability does not turn a rejected forum into completion", () => fixture(async ({ module, controller, posts }) => {
  expect(await module.runScheduled(qq, 1, { date: checkinScheduleClock().date, signal: controller.signal, verifyDay() {} }))
    .toMatchObject({ status: "complete", ok: false });
  expect(posts).toEqual(["2", "6"]);
}, () => ok({ states: "unknown" }), { rejectedForum: "6" }));

test("named forum and all-forum commands share the same daily write journal without points", () => fixture(async ({ module, controller, store, posts }) => {
  const input = { signal: controller.signal, verifySession: async () => {} };
  await module.runNamed(qq, { profileId: 1, target: { kind: "community", forum: "2" } }, input);
  expect(posts).toEqual(["2"]);
  expect(await module.runWeb(qq, 1, input)).toMatchObject({ status: "completed" });
  expect(posts).toEqual(["2", "6"]);
  expect(await module.runWeb(qq, 1, input)).toMatchObject({ status: "completed" });
  expect(posts).toEqual(["2", "6"]);
  expect((await store.read(checkinScheduleClock().date))?.entries[0]?.communityWrites)
    .toEqual({ "2": "accepted", "6": "accepted" });
}, () => ok({ states: "unknown" })));
