(() => {
  const status = document.getElementById('status');
  let input;
  try { input = JSON.parse(decodeURIComponent(location.hash.slice(1))); }
  catch { status.textContent = '验证参数已失效。'; return; }
  try { history.replaceState(null, '', location.pathname); } catch { /* The wrapper uses its real page origin for the official SDK. */ }
  let parent, parameters;
  try {
    parent = typeof input.parentOrigin === 'string' ? new URL(input.parentOrigin) : null;
    parameters = typeof globalThis.lotusIcqqCaptchaParameters === 'function' ? globalThis.lotusIcqqCaptchaParameters(input.url) : undefined;
  } catch { status.textContent = '验证参数已失效。'; return; }
  if (!parameters || !parent || !['https:', 'http:'].includes(parent.protocol) || parent.origin !== input.parentOrigin ||
      typeof input.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(input.nonce)) {
    status.textContent = '验证参数已失效。'; return;
  }
  let submitted = false;
  const report = (reason, code) => {
    if (submitted) return;
    window.parent.postMessage({ type: 'lotus.icqq.captcha-status', nonce: input.nonce, reason,
      ...(Number.isSafeInteger(code) && Math.abs(code) <= 2147483647 && { code }) }, parent.origin);
  };
  const failure = () => { status.textContent = 'QQ 官方验证码未能加载，请返回重试或使用手动验证。'; report('load'); };
  addEventListener('securitypolicyviolation', () => report('policy'));
  addEventListener('error', event => {
    try { if (['https://captcha.gtimg.com', 'https://ssl.captcha.qq.com', 'https://t.captcha.qq.com'].includes(new URL(event.filename).origin)) report('script'); }
    catch { /* Do not forward script URLs or error payloads. */ }
  });
  // Apply the QQ mobile-widget compatibility UA only inside this isolated frame.
  // This changes the SDK's JavaScript-visible UA, not the parent page or HTTP headers.
  try {
    const original = navigator.userAgent;
    if (!/Android/i.test(original)) {
      const chrome = /(?:HeadlessChrome|Chrome|Chromium|CriOS)\/([\d.]+)/.exec(original)?.[1] ?? '131.0.0.0';
      const android = `Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Mobile Safari/537.36`;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => android });
    }
  } catch { failure(); return; }
  const callback = result => {
    if (submitted) return;
    if (result?.ret === 2) { report('closed'); return; }
    if (result?.errorCode) { report('error', result.errorCode); return; }
    if (!result || result.ret !== 0 || typeof result.ticket !== 'string' ||
        !result.ticket || result.ticket.length > 2048 || /^(?:terror|trerror)_/i.test(result.ticket) || /[\s\u0000-\u001f\u007f]/u.test(result.ticket) ||
        typeof result.randstr !== 'string' || result.randstr.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(result.randstr) ||
        parameters.kind === 'nt' && !result.randstr) { report('invalid'); return; }
    submitted = true;
    window.parent.postMessage({ type: 'lotus.icqq.captcha', nonce: input.nonce, ticket: result.ticket, randstr: result.randstr,
      ...(parameters.sid && { sid: parameters.sid }) }, parent.origin);
    status.textContent = '验证完成，正在提交。';
  };
  function load(urls, ready, available) {
    const script = document.createElement('script');
    script.src = urls[0];
    const retry = () => { if (submitted) return; if (urls.length > 1) load(urls.slice(1), ready, available); else failure(); };
    script.onerror = retry;
    script.onload = () => {
      if (submitted) return;
      if (!available()) { retry(); return; }
      status.textContent = '请亲自完成下方验证。';
      try { ready(); } catch { failure(); }
    };
    document.head.append(script);
  }
  if (parameters.kind === 'nt') {
    load(['https://captcha.gtimg.com/TCaptcha.js', 'https://ssl.captcha.qq.com/TCaptcha.js'], () => {
      const captcha = new window.TencentCaptcha(parameters.appId, callback, {
        type: 'full', showHeader: false, login_appid: parameters.loginAppId ?? null,
        uin: parameters.uin, sid: parameters.sid, enableAged: true,
        ready: () => report('ready'),
      });
      captcha.show();
    }, () => typeof window.TencentCaptcha === 'function');
  } else {
    load(['https://ssl.captcha.qq.com/template/TCapIframeApi.js' + parameters.search], () => {
      window.capInit(document.getElementById('captcha'), { showHeader: true, callback,
        ...(parameters.capcd && { capcd: parameters.capcd }) });
    }, () => typeof window.capInit === 'function');
  }
})();
