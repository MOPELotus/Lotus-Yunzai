/** Credential guards remain available when the optional game module is disabled. */
export const containsHutaoDesktopCommand = (text: string) => /胡桃云\s*(?:回调|授权|下载|上传|退出)/u.test(text);
export const isHutaoDesktopCallbackInput = (text: string) => /^\s*[#＃]?\s*(?:原神\s*)?胡桃云\s*回调/u.test(text);
const urls = /\b[a-z][a-z0-9+.-]*:(?:\/\/|\/)[^\s<>"']+/giu;
function callbackUrl(value: string) {
  try {
    const parsed = new URL(value);
    const fragment = new URLSearchParams(parsed.hash.slice(1));
    return parsed.searchParams.has('code') && parsed.searchParams.has('state') || fragment.has('code') && fragment.has('state') ? parsed : undefined;
  } catch { return; }
}
export function hasOAuthCallbackInput(text: string) {
  return [...text.matchAll(urls)].some(match => callbackUrl(match[0]) !== undefined);
}
export function hasHutaoDesktopSecret(text: string) {
  return /胡桃云\s*回调/u.test(text) || hasOAuthCallbackInput(text);
}
export function redactHutaoDesktopSecrets(text: string, hidden: string) {
  return text.replace(/(胡桃云\s*回调)[\s\S]*/u, `$1 ${hidden}`).replace(urls, value => {
    const parsed = callbackUrl(value);
    if (!parsed) return value;
    for (const key of ['code', 'state', 'session_state']) if (parsed.searchParams.has(key)) parsed.searchParams.set(key, hidden);
    const fragment = new URLSearchParams(parsed.hash.slice(1));
    if (fragment.has('code') && fragment.has('state')) {
      for (const key of ['code', 'state', 'session_state']) if (fragment.has(key)) fragment.set(key, hidden);
      parsed.hash = fragment.toString();
    }
    return parsed.href;
  });
}
