import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";


export interface QqBotCdnAddress { readonly address: string; readonly family: number }
const blocked = new BlockList();
for (const [address, prefix] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],
  ["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],
  ["192.168.0.0",16],["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3]] as const) blocked.addSubnet(address,prefix,"ipv4");
blocked.addSubnet("2001::",23,"ipv6");blocked.addSubnet("2001:db8::",32,"ipv6");blocked.addSubnet("2002::",16,"ipv6");
export function isPublicQqBotCdnAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address,"ipv4");
  // Only globally routed unicast IPv6 is accepted; mapped/local/special ranges fail closed.
  return family === 6 && /^[23][a-f0-9]{3}:/iu.test(address) && !blocked.check(address,"ipv6");
}
async function pinnedRequest(url: URL, address: QqBotCdnAddress, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve,reject) => {
    const request = httpsRequest(url,{method:"GET",signal,agent:false,family:address.family,servername:url.hostname,
      headers:{"Accept-Encoding":"identity"},lookup:(_hostname,_options,done) => done(null,address.address,address.family)}, response => {
      const headers = new Headers();
      for (const [name,value] of Object.entries(response.headers)) if(value !== undefined) headers.set(name,Array.isArray(value)?value.join(", "):value);
      const status=response.statusCode ?? 502;
      if([204,205,304].includes(status)){response.resume();resolve(new Response(null,{status,headers}));}
      else resolve(new Response(Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>,{status,headers}));
    });
    request.on("error",reject);request.end();
  });
}
export interface QqBotCdnReadOptions {
  readonly resolve?: (hostname: string) => Promise<readonly QqBotCdnAddress[]>;
  /** Trusted test/transport hook receives an already validated and pinned public address. */
  readonly request?: (url: URL, address: QqBotCdnAddress, signal: AbortSignal) => Promise<Response>;
}
export interface QqBotCdnPolicy {
  readonly url: (value: unknown) => URL | undefined;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly maxRedirects: number;
  readonly acceptResponse?: (response: Response) => boolean;
  readonly acceptBytes?: (bytes: Uint8Array, response: Response) => boolean;
}
/** Internal HTTPS primitive: policy is supplied by provider-specific host code, never events. */
export function createQqBotCdnReader(policy: QqBotCdnPolicy, options: QqBotCdnReadOptions = {}) {
  const resolve = options.resolve ?? (hostname => lookup(hostname,{all:true}));
  const request = options.request ?? pinnedRequest;
  return async (value: unknown, signal: AbortSignal): Promise<Uint8Array | undefined> => {
    if(signal.aborted)return;
    let url = policy.url(value);if(!url)return;
    const active = AbortSignal.any([signal,AbortSignal.timeout(policy.timeoutMs)]);
    let cancelled: (()=>void) | undefined;
    const interrupted = new Promise<never>((_done,reject) => {
      cancelled=()=>reject(new DOMException("qqbot-cdn-cancelled","AbortError"));
      active.addEventListener("abort",cancelled,{once:true});if(active.aborted)cancelled();
    });
    let response: Response | undefined;
    try {
      for(let hop=0;hop<=policy.maxRedirects;hop++) {
        const addresses = await Promise.race([resolve(url.hostname),interrupted]);
        if(active.aborted || !addresses.length || addresses.some(row => !isPublicQqBotCdnAddress(row.address) || isIP(row.address)!==row.family))return;
        response = await Promise.race([request(url,addresses.find(row=>row.family===4) ?? addresses[0]!,active),interrupted]);
        if(active.aborted)return;
        if([301,302,303,307,308].includes(response.status)) {
          const location=response.headers.get("location");void response.body?.cancel().catch(()=>{});response=undefined;
          const next=location ? URL.parse(location,url) : undefined;url=policy.url(next?.href);if(!url)return;continue;
        }
        if(!response.ok || !response.body || policy.acceptResponse?.(response) === false)return;
        const length=response.headers.get("content-length");
        if(length!==null && (!/^\d+$/u.test(length)||Number(length)>policy.maxBytes))return;
        if(response.headers.get("content-encoding") && response.headers.get("content-encoding")!=="identity")return;
        const reader=response.body.getReader();const chunks:Uint8Array[]=[];let total=0;
        try {
          while(true) {
            const part=await Promise.race([reader.read(),interrupted]);if(active.aborted)return;if(part.done)break;
            total+=part.value.byteLength;if(total>policy.maxBytes)return;chunks.push(part.value);
          }
          if(!total || (length!==null && Number(length)!==total))return;
          const bytes=Uint8Array.from(Buffer.concat(chunks,total));
          return policy.acceptBytes?.(bytes,response) === false ? undefined : bytes;
        } finally {void reader.cancel().catch(()=>{});reader.releaseLock();}
      }
    } catch {return;} finally {
      if(cancelled)active.removeEventListener("abort",cancelled);
      void response?.body?.cancel().catch(()=>{});
    }
  };
}