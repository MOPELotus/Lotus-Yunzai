// Protocol evidence: SnowLuma commit 6f6ce1144b (group notice web API), nodejs/undici#3624.
// Images are inline validated bytes; fixed routes only, no upstream implementation code reuse.
import { randomBytes } from "node:crypto";
import type { LocalOneBotActionResult } from "./onebot.ts";
import { createIcqqWebSession, inlineWebImage, requireWebSuccess, webText, IcqqWebError, type IcqqWebClient, type IcqqWebOptions } from "./icqq-web-session.ts";
/** The existing image-announcement command: upload bytes, then submit once, with no fallback/replay. */
export function createIcqqNativeAnnouncementImage(account: number, native: IcqqWebClient, online: () => boolean, options: IcqqWebOptions = {}) {
  const web = createIcqqWebSession(account, native, online, options);
  return async (action: string, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<LocalOneBotActionResult | undefined> => {
    if (action !== "_send_group_notice" || params.image === undefined) return;
    const fail: LocalOneBotActionResult = { status: "failed", retcode: 1404 }, unknown: LocalOneBotActionResult = { status: "unknown", retcode: 1500 };
    const group = typeof params.group_id === "string" && /^[1-9]\d{0,15}$/u.test(params.group_id) ? Number(params.group_id) : params.group_id;
    if (!web.active(signal) || typeof group !== "number" || !Number.isSafeInteger(group) || group < 1 || !webText(params.content, 16_384) ||
        [params.pinned, params.type, params.is_show_edit_card, params.tip_window_type, params.confirm_required].some((v, index) => v !== undefined && v !== (index === 0 ? 0 : 1))) return fail;
    const image = await inlineWebImage(params.image); if (!image || !web.active(signal)) return fail;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(28_000)]); let submitted = false;
    try {
      const auth = await web.auth("qun.qq.com", deadline);
      // Explicit CRLF closing boundary is required by the upload CGI; no URL or filesystem input is accepted.
      const boundary = "lotusnotice" + randomBytes(16).toString("hex");
      const fields = new Map([ ["bkn", String(auth.legacyGtk)], ["source", "troopNotice"], ["m", "0"], ["qid", String(group)] ]);
      const chunks: Uint8Array[] = [];
      for (const [name, value] of fields) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="pic_up"; filename="notice.${image.mime.split("/")[1]}"\r\nContent-Type: ${image.mime}\r\n\r\n`), image.bytes, Buffer.from(`\r\n--${boundary}--\r\n`));
      const uploaded = await web.call("noticeUpload", auth, deadline, new URLSearchParams(), Buffer.concat(chunks), `multipart/form-data; boundary=${boundary}`);
      requireWebSuccess(uploaded);
      if (!webText(uploaded.id, 2048) || !uploaded.id.trim() || /[\r\n]/u.test(uploaded.id)) return unknown;
      web.verify(deadline); submitted = true;
      const data = await web.call("noticePublish", auth, deadline, new URLSearchParams({ bkn: String(auth.gtk) }), new URLSearchParams({ qid: String(group), bkn: String(auth.legacyGtk),
        text: params.content, pinned: "0", type: "1", settings: JSON.stringify({ is_show_edit_card: 1, tip_window_type: 1, confirm_required: 1 }),
        pic: uploaded.id, imgWidth: String(image.width), imgHeight: String(image.height) }));
      requireWebSuccess(data); return { status: "ok", data: null };
    } catch (error) { return !submitted && error instanceof IcqqWebError && error.kind === "rejected" ? fail : unknown; }
  };
}
