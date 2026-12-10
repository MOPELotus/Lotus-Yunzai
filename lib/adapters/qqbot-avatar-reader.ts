import { createQqBotCdnReader, type QqBotCdnReadOptions } from "./qqbot-cdn-reader.ts";

export type QqBotAvatarReadOptions = QqBotCdnReadOptions;
// Only provider-supplied author/avatar metadata enters this reader. Never derive a numeric QQ ID or construct avatar URLs.
const hosts = new Set(["thirdqq.qlogo.cn", "q.qlogo.cn", "q1.qlogo.cn", "q2.qlogo.cn", "q3.qlogo.cn", "q4.qlogo.cn",
  "qqchannel-profile-1251316161.file.myqcloud.com"]);
const types = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export function qqBotAvatarUrl(value: unknown): URL | undefined {
  if(typeof value !== "string" || !value.length || value.length>8192 || /[\s\\\p{Cc}\p{Cf}]/u.test(value))return;
  const url=URL.parse(value);
  if(url?.protocol !== "https:" || !hosts.has(url.hostname) || url.port || url.username || url.password || url.hash)return;
  return url;
}
const mime=(response:Response)=>(response.headers.get("content-type")??"").split(";",1)[0]!.trim().toLowerCase();
function matchesRaster(bytes:Uint8Array,response:Response):boolean {
  const data=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength),type=mime(response);
  if(type==="image/png")return data.length>=33 && data.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")) &&
    data.subarray(-12).equals(Buffer.from("0000000049454e44ae426082","hex"));
  if(type==="image/jpeg")return data.length>=5 && data[0]===255 && data[1]===216 && data[2]===255 && data.at(-2)===255 && data.at(-1)===217;
  if(type==="image/gif")return data.length>=14 && ["GIF87a","GIF89a"].includes(data.subarray(0,6).toString("ascii")) && data.at(-1)===59;
  return type==="image/webp" && data.length>=20 && data.subarray(0,4).toString("ascii")==="RIFF" &&
    data.readUInt32LE(4)+8===data.length && data.subarray(8,12).toString("ascii")==="WEBP" &&
    ["VP8 ","VP8L","VP8X"].includes(data.subarray(12,16).toString("ascii"));
}
/** Receives only the verified provider metadata URL selected by the host avatar hook. */
export function createQqBotAvatarReader(options:QqBotAvatarReadOptions={}) {
  return createQqBotCdnReader({url:qqBotAvatarUrl,timeoutMs:10_000,maxBytes:2*1024*1024,maxRedirects:2,
    acceptResponse:response=>types.has(mime(response)),acceptBytes:matchesRaster},options);
}
export const readQqBotAvatar=createQqBotAvatarReader();
