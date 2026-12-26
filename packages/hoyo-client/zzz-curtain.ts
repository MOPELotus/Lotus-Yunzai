import type { ProfileRequestContext } from "@lotus-yunzai/account";
import type { HoyoTransport } from "./credentials.ts";
import { readCnGameRecord } from "./game-record.ts";

// ZZZure/ZZZ-Plugin 232dc9373ab7ad110baee67aee35e0ebf80772bf,
// dist/lib/mysapi/tool.js. The game module owns the record model and presentation.
export async function readZzzCurtain(source: ProfileRequestContext, transport: HoyoTransport,
  { scheduleType, signal }: { readonly scheduleType: 1 | 2; readonly signal?: AbortSignal },
  verifyProfile?: () => Promise<void>) {
  const { data, region } = await readCnGameRecord(source, transport,
    { kind: "zzz-curtain", scheduleType, signal }, verifyProfile);
  return { data, uid: source.role.uid, region, scheduleType };
}
