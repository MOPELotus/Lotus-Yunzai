// A process-wide policy: protocol clients may not bypass the configured bot proxy.
const policyKey = Symbol.for('lotus-yunzai.outbound-proxy');
const proxyVariables = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] as const;
type State = { address?: string; base?: typeof fetch; wrapper?: typeof fetch; environment?: Record<string, string | undefined> };
const registry = globalThis as typeof globalThis & { [policyKey]?: State };
const state = registry[policyKey] ??= {};

export function getOutboundProxyAddress() { return state.address; }
export function parseOutboundProxyAddress(value: unknown): string | undefined {
  if (value == null || value === false || value === '') return;
  if (typeof value !== 'string') throw new TypeError('Invalid proxyAddress');
  if (!value.trim()) return;
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash) throw new TypeError('Invalid proxyAddress');
  return url.href;
}
export function isInternalEndpoint(input: string | URL | Request) {
  const url = input instanceof Request ? new URL(input.url) : new URL(input);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!['http:', 'https:'].includes(url.protocol)) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::' || host === '0.0.0.0') return true;
  if (/^(?:fc|fd)[a-f\d]{2}:/u.test(host) || /^fe[89ab][a-f\d]:/u.test(host)) return true;
  const mapped = /^::ffff:([a-f\d]{1,4}):([a-f\d]{1,4})$/u.exec(host);
  const ip = mapped ? [parseInt(mapped[1]!, 16) >> 8, parseInt(mapped[1]!, 16) & 255, parseInt(mapped[2]!, 16) >> 8, parseInt(mapped[2]!, 16) & 255] : host.replace(/^::ffff:/u, '').split('.').map(Number);
  return ip.length === 4 && ip.every(part => Number.isInteger(part) && part >= 0 && part <= 255) &&
    (ip[0] === 127 || ip[0] === 10 || (ip[0] === 172 && ip[1]! >= 16 && ip[1]! <= 31) || (ip[0] === 192 && ip[1] === 168));
}
export function proxyFetch(request: typeof fetch, address: string): typeof fetch {
  const wrapper = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => request(input, {
    ...init, proxy: isInternalEndpoint(input) ? false : { url: address, headers: {}, respectNoProxy: false },
  })) as typeof fetch;
  return Object.assign(wrapper, request);
}
export function configureOutboundProxy(value: unknown) {
  const address = parseOutboundProxyAddress(value);
  state.address = address;
  if (state.environment) {
    for (const key of proxyVariables) {
      const value = state.environment[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    state.environment = undefined;
  }
  if (address) {
    state.environment = Object.fromEntries(proxyVariables.map(key => [key, process.env[key]]));
    for (const key of proxyVariables) process.env[key] = address;
  }
  if (globalThis.fetch === state.wrapper && state.base) globalThis.fetch = state.base;
  state.wrapper = undefined;
  state.base = undefined;
  if (!address) return;
  state.base = globalThis.fetch;
  state.wrapper = proxyFetch(state.base, address);
  globalThis.fetch = state.wrapper;
}
