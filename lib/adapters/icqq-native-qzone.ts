// Route/field evidence: NapNeko/NapCatQQ@9335843246e3b7a17944861f3ac8731a259732c2, data/qzone.ts and apis/qzone.ts.
// Independent protocol implementation; no upstream implementation code is copied.
import type { LocalOneBotActionResult } from "./onebot.ts";
import { createIcqqWebSession, inlineWebImage, IcqqWebError, requireWebSuccess, webRow, webText, type IcqqWebClient, type IcqqWebOptions } from "./icqq-web-session.ts";
type Row = Readonly<Record<string, unknown>>;
const fail = (): LocalOneBotActionResult => ({ status: "failed", retcode: 1404 });
const uncertain = (): LocalOneBotActionResult => ({ status: "unknown", retcode: 1500 });
const integer = (v: unknown, min = 0): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const numericValue = (value: unknown) => typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : value;
const identity = (v: unknown): v is string => webText(v, 8192) && !!v.trim() && !/[\r\n]/u.test(v);
const codes = (v: Record<string, unknown>) => { requireWebSuccess(v); return v; };
/** Existing owner Qzone actions, implemented from fixed web route/field evidence without vendor code reuse. */
export function createIcqqNativeQzone(account: number, native: IcqqWebClient, online: () => boolean, options: IcqqWebOptions = {}) {
  const web = createIcqqWebSession(account, native, online, options);
  return async (action: string, params: Row, signal: AbortSignal): Promise<LocalOneBotActionResult | undefined> => {
    if (!["get_qzone_msg_list", "send_qzone_msg", "delete_qzone_msg"].includes(action)) return;
    if (!web.active(signal)) return fail();
    const isList = action === "get_qzone_msg_list";
    let images: Awaited<ReturnType<typeof inlineWebImage>>[] = [];
    if (isList) {
      if (String(params.target_uin) !== String(account) || !integer(params.pos) || !integer(params.num, 1) || params.num > 100) return fail();
    } else if (action === "delete_qzone_msg") { if (!identity(params.tid)) return fail(); }
    else {
      if (!webText(params.content, 32_768) || params.ugc_right !== 1 || (params.images !== undefined && (!Array.isArray(params.images) || params.images.length > 9))) return fail();
      let total = 0;
      for (const input of (params.images as unknown[] | undefined) ?? []) {
        const image = await inlineWebImage(input); if (!image || !web.active(signal)) return fail(); total += image.bytes.length;
        if (total > 12 * 1024 * 1024) return fail(); images.push(image);
      }
      if (!params.content.trim() && !images.length) return fail();
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(images.length ? 85_000 : 25_000)]);
    let finalWrite = false;
    try {
      const auth = await web.auth("qzone.qq.com", deadline); web.verify(deadline);
      if (isList) {
        const query = new URLSearchParams({ g_tk: String(auth.gtk), uin: String(account), ftype: "0", sort: "0", pos: String(params.pos), num: String(params.num),
          replynum: "100", callback: "_preloadCallback", code_version: "1", format: "jsonp", need_private_comment: "1" });
        let data = await web.call("qzoneList", auth, deadline, query);
        // A known explicit denial may use the other evidenced read-only proxy. Never retry a write.
        if (data.code === -10000) { const fallback = new URLSearchParams(query); fallback.delete("callback"); fallback.set("format", "json"); data = await web.call("qzoneListFallback", auth, deadline, fallback); }
        codes(data);
        if (!Array.isArray(data.msglist) || data.msglist.length > Number(params.num) || (data.total !== undefined && !integer(numericValue(data.total)))) return uncertain();
        const msglist: Row[] = [], tids = new Set<string>();
        for (const raw of data.msglist) {
          if (!webRow(raw)) return uncertain();
          const tid = raw.tid === undefined || raw.tid === null ? "" : integer(raw.tid) ? String(raw.tid) : raw.tid;
          const content = raw.content === undefined || raw.content === null ? "" : raw.content;
          const time = raw.created_time === undefined || raw.created_time === null ? 0 : numericValue(raw.created_time);
          const comments = raw.cmtnum === undefined || raw.cmtnum === null ? 0 : numericValue(raw.cmtnum);
          const secret = raw.secret === undefined || raw.secret === null ? 0 : typeof raw.secret === "string" && /^-?\d+$/u.test(raw.secret) ? Number(raw.secret) : raw.secret;
          if (tid !== "" && !identity(tid) || !webText(content, 262_144) || !integer(time) || !integer(comments) || !integer(Math.abs(Number(secret))) || typeof secret !== "number" ||
              tid !== "" && tids.has(tid)) return uncertain();
          if (tid) tids.add(tid); msglist.push({ tid, content, time, comment_num: comments, is_private: secret !== 0 });
        }
        const total = data.total === undefined ? msglist.length : numericValue(data.total);
        if (data.total !== undefined && msglist.length && Number(total) < Number(params.pos) + msglist.length) return uncertain();
        return { status: "ok", data: { msglist, total, total_known: data.total !== undefined } };
      }
      const gtk = new URLSearchParams({ g_tk: String(auth.legacyGtk) });
      if (action === "delete_qzone_msg") {
        finalWrite = true;
        codes(await web.call("qzoneDelete", auth, deadline, gtk, new URLSearchParams({ hostuin: String(account), tid: String(params.tid), t1_source: "1", code_version: "1", format: "json", qzreferrer: `https://user.qzone.qq.com/${account}` })));
        return { status: "ok", data: null };
      }
      const rich: string[] = [];
      for (const image of images) {
        if (!image) return fail(); web.verify(deadline);
        const uploaded = codes(await web.call("qzoneUpload", auth, deadline, gtk, new URLSearchParams({ filename: "filename", uin: String(account), skey: auth.skey,
          zzpaneluin: String(account), p_uin: String(account), p_skey: auth.pskey, uploadtype: "1", albumtype: "7", exttype: "0", refer: "shuoshuo", output_type: "jsonhtml",
          charset: "utf-8", output_charset: "utf-8", upload_hd: "1", hd_width: "2048", hd_height: "10000", hd_quality: "96", base64: "1", jsonhtml_callback: "callback",
          backUrls: `http://upbak.photo.qzone.qq.com/cgi-bin/upload/cgi_upload_image,http://119.147.64.75/cgi-bin/upload/cgi_upload_image&url=https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image?g_tk=${auth.legacyGtk}`,
          picfile: Buffer.from(image.bytes).toString("base64"), qzreferrer: `https://user.qzone.qq.com/${account}/main` })));
        const info = uploaded.data;
        if (!webRow(info) || !identity(info.albumid) || !identity(info.lloc) || ![info.type, info.height, info.width].every(v => typeof v === "string" && /^\d{1,10}$/u.test(v)) ||
            [info.albumid, info.lloc].some(v => /[,\t\r\n]/u.test(String(v)))) return uncertain();
        rich.push(["", info.albumid, info.lloc, info.lloc, info.type, info.height, info.width, "", info.height, info.width].join(","));
      }
      web.verify(deadline);
      const body = new URLSearchParams({ hostuin: String(account), con: String(params.content), ugc_right: "1", syn_tweet_verson: "1", paramstr: "1", feedversion: "1", ver: "1",
        to_sign: "0", code_version: "1", format: "json", qzreferrer: `https://user.qzone.qq.com/${account}/main` });
      if (rich.length) { body.set("richtype", "1"); body.set("richval", rich.join("\t")); }
      finalWrite = true;
      const data = codes(await web.call("qzonePublish", auth, deadline, gtk, body));
      const tid = data.t1_tid ?? data.tid;
      const rawTime = data.t1_ntime ?? (typeof data.t1_time === "string" && /^\d{2}:\d{2}$/u.test(data.t1_time) ? data.now : data.t1_time ?? data.now);
      const time = rawTime === undefined || rawTime === null ? 0 : typeof rawTime === "string" && /^\d+$/u.test(rawTime) ? Number(rawTime) : rawTime;
      if (!identity(tid) || !integer(time)) return uncertain();
      return { status: "ok", data: { tid, time } };
    } catch (error) {
      return error instanceof IcqqWebError && error.kind === "rejected" && !finalWrite ? fail() : uncertain();
    }
  };
}
