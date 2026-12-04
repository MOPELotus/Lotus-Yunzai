import { createTranslator as createTextTranslator } from "../../i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("hoyo-client", messageCatalog.messages);
import https from "node:https"
import { HttpsProxyAgent } from "https-proxy-agent"
import { getOutboundProxyAddress, parseOutboundProxyAddress } from "@lotus-yunzai/http/outbound-proxy"

const proxyAgents = new Map<string, HttpsProxyAgent<string>>()
function officialProxyAgent() {
  const address = getOutboundProxyAddress() ?? parseOutboundProxyAddress(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy || process.env.HTTP_PROXY || process.env.http_proxy)
  if (!address) return undefined
  let agent = proxyAgents.get(address)
  if (!agent) { agent = new HttpsProxyAgent(address); proxyAgents.set(address, agent) }
  return agent
}

export const officialJsonByteLimit = 4 * 1024 * 1024

const BBS_PATHS = ["/apihub/api/home/new", "/post/wapi/userPost", "/post/wapi/searchPosts", "/post/wapi/getPostFull"]
const OFFICIAL_ROUTES = new Map([
  ["bbs-api.mihoyo.com", BBS_PATHS],
  ["bbs-api.miyoushe.com", BBS_PATHS],
  ["bbs-api-os.hoyolab.com", ["/community/painter/wapi/circle/channel/guide/material"]],
  ["api-takumi.mihoyo.com", ["/event/miyolive/index"]],
  ["api-takumi-static.mihoyo.com", ["/event/miyolive/refreshCode"]],
])

export function officialReadTarget(url: string | URL) {
  const target = new URL(url)
  if (target.protocol !== "https:" || target.username || target.password || target.port
      || !OFFICIAL_ROUTES.get(target.hostname)?.includes(target.pathname)) {
    throw new Error($t("redeem-preview.http.text_a5c7a696a8"))
  }
  return target
}

export interface OfficialJsonOptions {
  readonly headers?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

// The alternate TLS transport obeys the same bot proxy policy as fetch.
export function requestOfficialJson(url: string | URL, { headers = {}, timeoutMs = 10000, signal }: OfficialJsonOptions = {}): Promise<unknown> {
  const target = officialReadTarget(url)
  const timeout = AbortSignal.timeout(timeoutMs)
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
  return new Promise((resolve, reject) => {
    const request = https.request(target, { method: "GET", agent: officialProxyAgent(), headers: { ...headers, "accept-encoding": "identity" }, signal: deadline }, response => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error($t("redeem-preview.http.text_a7934a720b", { "statusCode": response.statusCode })))
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > officialJsonByteLimit) response.destroy(new Error($t("redeem-preview.http.text_131ede9f29")))
        else chunks.push(chunk)
      })
      response.on("error", reject)
      response.on("aborted", () => reject(new Error($t("redeem-preview.http.text_8f7fb7b501"))))
      response.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))) }
        catch (error) { reject(error) }
      })
    })
    request.on("error", reject)
    request.end()
  })
}
