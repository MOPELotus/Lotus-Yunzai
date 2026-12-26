(() => {
  const numeric = /^\d{1,20}$/;
  const valueText = /^(?:[A-Za-z0-9._~!*+,:@/=-]|%[0-9a-f]{2}){1,2048}$/i;
  function parameters(search) {
    if (search.length > 4096) return;
    const values = Object.create(null);
    for (const part of search.slice(1).split('&')) {
      if (!part) continue;
      const equal = part.indexOf('=');
      const key = (equal < 0 ? part : part.slice(0, equal)).toLowerCase();
      if (!['uin', 'sid', 'aid', 'login_appid', 'cap_cd', 'fromoldpc', 'fromwx'].includes(key)) continue;
      if (Object.hasOwn(values, key) || equal < 0) return;
      const value = part.slice(equal + 1);
      if (value.length > 2048 || !valueText.test(value)) return;
      let decoded;
      try { decoded = decodeURIComponent(value); } catch { return; }
      if (/[^\x21-\x7e]|[\\<>"']/u.test(decoded)) return;
      values[key] = value;
    }
    return values;
  }
  function parse(value) {
    if (typeof value !== 'string' || value.length > 8192 || /[\\\s\u0000-\u001f\u007f]/u.test(value)) return;
    let url;
    try { url = new URL(value); } catch { return; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return;
    const nt = url.hostname === 'ti.qq.com' && url.pathname === '/safe/tools/captcha/sms-verify-login';
    const legacy = url.hostname === 'ssl.captcha.qq.com' && url.pathname === '/template/wireless_mqq_captcha.html';
    if (!nt && !legacy) return;
    const values = parameters(url.search);
    if (!values) return;
    if (legacy) return Object.freeze({ kind: 'legacy', search: url.search, ...(values.sid && { sid: values.sid }), ...(values.cap_cd && { capcd: values.cap_cd }) });
    if (!numeric.test(values.uin ?? '') || !values.sid || values.fromoldpc || values.fromwx ||
        values.aid !== undefined && !numeric.test(values.aid) || values.login_appid !== undefined && !numeric.test(values.login_appid)) return;
    return Object.freeze({ kind: 'nt', uin: values.uin, sid: values.sid, appId: values.aid ?? '2081081773',
      ...(values.login_appid && { loginAppId: values.login_appid }) });
  }
  Object.defineProperty(globalThis, 'lotusIcqqCaptchaParameters', { value: parse, configurable: true });
})();
