import {expect, test} from 'bun:test'
import {V4Adapter} from '../packages/captcha/src/protocols/v4/adapter.ts'
import type {HttpClient} from '../packages/captcha/src/infrastructure/http.ts'

function adapter(options = {}) {
 const urls: URL[] = []
 const http = {jsonp: async (url: URL) => { urls.push(url); return {} }, bytes: async (url: URL) => { urls.push(url); return Buffer.from('fixture') }} as unknown as HttpClient
 return {urls, client: new V4Adapter(http, options) as unknown as {api(route: string, params: object, signal: AbortSignal): Promise<unknown>; resource(path: string, signal: AbortSignal): Promise<Buffer>}}
}
const signal = new AbortController().signal

test('V4 uses configured vendor hosts for load, verify and relative resources', async () => {
 const {client, urls} = adapter({apiUrl: 'https://gcaptcha4.geevisit.com/', staticUrl: 'https://static.geetest.net/'})
 await client.api('/load', {captcha_id:'fixture'}, signal)
 await client.api('/verify', {}, signal)
 await client.resource('/v4/picture.png', signal)
 expect(urls.map(url => url.origin + url.pathname)).toEqual(['https://gcaptcha4.geevisit.com/load', 'https://gcaptcha4.geevisit.com/verify', 'https://static.geetest.net/v4/picture.png'])
 expect(urls[0]!.searchParams.get('captcha_id')).toBe('fixture')
})
test('V4 endpoint options preserve resource trust boundaries and avoid IO on rejection', async () => {
 for(const bad of ['http://static.geetest.com/', 'https://geetest.com.attacker.invalid/', 'https://user:secret@static.geetest.com/', 'https://127.0.0.1/', 'https://static.geetest.com:444/']) {
  const {client,urls}=adapter({apiUrl:bad,staticUrl:bad})
  expect(() => client.api('/load',{},signal)).toThrow()
  expect(() => client.resource('pic.png',signal)).toThrow()
  expect(urls).toEqual([])
 }
 const {client,urls}=adapter()
 expect(() => client.resource('//evil.invalid/image.png',signal)).toThrow()
 expect(urls).toEqual([])
 await client.resource('https://static.geevisit.com/image.png',signal)
 expect(urls[0]!.hostname).toBe('static.geevisit.com')
})
