import { normalizeProfileRoleArtworkUrl, type GameRole, type ProfileAccountContext } from '@lotus-yunzai/account';
import { withReadRetries } from '@lotus-yunzai/http';
import { createTranslator } from '../i18n/index.ts';
import catalog from './i18n/zh-CN.json';
import type { HoyoTransport } from './credentials.ts';
import { HoyoRequestError } from './errors.ts';
import { readGameRecordPayload } from './game-record.ts';
import { captchaManualAllowed, getDefaultCaptchaSolver } from './captcha.ts';
const $t = createTranslator('hoyo-client', catalog.messages);
type Json = Record<string, unknown>;
export type PlanetSource = ProfileAccountContext & { readonly role: GameRole };
export interface PlanetRecord {
  readonly uid: string;
  readonly nickname: string;
  readonly avatar?: string;
  readonly planet: string;
  readonly galaxy: string;
  readonly treeLevel: number;
  readonly loginDays: number;
  readonly online: boolean;
  readonly codex: { readonly score: number; readonly current: number; readonly total: number; readonly percent: number;
    readonly items: readonly { readonly name: string; readonly current: number; readonly total: number }[] };
  readonly recentAchievement: number;
  readonly residents: readonly { readonly id: number; readonly name: string; readonly level: number; readonly icon?: string }[];
}
const object = (v: unknown): Json | undefined => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : undefined;
const field = (v: unknown, max = 2048): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && /^[!-~]+$/u.test(v);
function invalid(code: 'invalid-input' | 'response' | 'transport' = 'response'): never {
  throw new HoyoRequestError(code, $t(`planet.${code === 'invalid-input' ? 'invalid' : code}`));
}
function count(v: unknown) {
  const n = typeof v === 'string' && /^\d{1,12}$/u.test(v) ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) invalid();
  return n;
}
function text(v: unknown) { if (typeof v !== 'string' || v.length > 256 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(v)) invalid(); return v; }
function rows(v: unknown) { if (!Array.isArray(v) || v.length > 1000 || v.some(x => !object(x))) invalid(); return v as Json[]; }
export function normalizePlanetRecord(uid: string, index: Json, basic: Json, residents: Json): PlanetRecord {
  if (basic.region !== 'prod_gf_cn') invalid();
  for (const data of [index, basic, residents]) {
    for (const key of ['uid', 'game_uid', 'role_id']) if (data[key] !== undefined && String(data[key]) !== uid) invalid();
    for (const key of ['region', 'server']) if (data[key] !== undefined && data[key] !== 'prod_gf_cn') invalid();
    if (data.game_biz !== undefined && data.game_biz !== 'hyg_cn') invalid();
  }
  const codex = object(index.codex), progress = object(codex?.total_progress), achievement = object(index.achievement);
  if (!codex || !progress || !achievement) invalid();
  const percent = progress.percent;
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) invalid();
  if (typeof basic.is_online !== 'boolean') invalid();
  return { uid, nickname: text(basic.nickname), avatar: normalizeProfileRoleArtworkUrl(basic.avatar), planet: text(basic.main_land_name), galaxy: text(basic.galaxy_name),
    treeLevel: count(basic.planet_tree_level), loginDays: count(basic.cumulative_login_days), online: basic.is_online,
    codex: { score: count(codex.codex_score), current: count(progress.cur), total: count(progress.total), percent,
      items: rows(codex.list).map(x => ({ name: text(x.name), current: count(x.cur), total: count(x.total) })) },
    recentAchievement: count(achievement.most_recent_score), residents: rows(residents.nap_list).map(x => ({ id: count(x.id), name: text(x.name_mi18n), level: count(x.favor_level), icon: normalizeProfileRoleArtworkUrl(x.icon) })) };
}

/** Read the three official planet-card endpoints; background mutation is deliberately separate. */
export async function readPlanetRecord(source: PlanetSource, transport: HoyoTransport,
  options: { readonly signal: AbortSignal; readonly verify?: () => Promise<void>; readonly allowManual?: boolean }) {
  const { role, account, device } = source;
  if (role.gameBiz !== 'hyg_cn' || role.region !== 'prod_gf_cn' || !/^[1-9]\d{0,19}$/u.test(role.uid) ||
      !account.cookie || /[\r\n\0]/u.test(account.cookie)) invalid('invalid-input');
  const signal = options.signal;
  const guard = async () => { signal.throwIfAborted(); await options.verify?.(); signal.throwIfAborted(); };
  const headers = new Headers({ Cookie: account.cookie, Accept: 'application/json', Origin: 'https://act.mihoyo.com',
    Referer: 'https://act.mihoyo.com/app/hyg-game-record/index.html', 'x-rpc-platform': '4', 'x-rpc-lang': 'zh-cn', 'x-rpc-language': 'zh-cn' });
  if (device.id) headers.set('x-rpc-device_id', device.id);
  if (device.fp) headers.set('x-rpc-device_fp', device.fp);
  const request = withReadRetries(transport);
  let challengeTrace: string | undefined;
  async function api(url: URL, requestHeaders: Headers, body?: Json) {
    await guard();
    let response: Response;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    try { response = await request(url, { method: body ? 'POST' : 'GET', headers: requestHeaders,
      ...(body && { body: JSON.stringify(body) }), signal: deadline, redirect: 'error', proxy: false }); }
    catch (error) { await guard(); if (deadline.aborted) throw error; invalid('transport'); }
    await guard();
    if (!response.ok || response.redirected || (response.url && response.url !== url.href)) {
      await response.body?.cancel().catch(() => undefined);
      throw new HoyoRequestError('http', $t('planet.response'), response.status);
    }
    const payload = await readGameRecordPayload(response, 512 * 1024, deadline);
    await guard();
    if (!payload || typeof payload.retcode !== 'number' || !Number.isSafeInteger(payload.retcode)) invalid();
    if (url.pathname.startsWith('/event/game_record_hyg/') && [1034,10035].includes(Number(payload.retcode))) {
      const trace = response.headers.get('x-trace-id');
      challengeTrace = trace && /^[A-Za-z0-9:_.-]{1,128}$/u.test(trace) ? trace : undefined;
    }
    return payload;
  }
  function data(payload: Json) {
    if (payload.retcode !== 0) throw new HoyoRequestError('api', $t(`planet.${[-100,10001,10101,10102,10103].includes(Number(payload.retcode)) ? 'expired' : payload.retcode === 429 ? 'rate' : [1034,10035].includes(Number(payload.retcode)) ? 'risk' : 'response'}`), 200, Number(payload.retcode));
    const value = object(payload.data); if (!value) invalid(); return value;
  }
  async function read(part: string) {
    const url = new URL('https://api-takumi.mihoyo.com/event/game_record_hyg/api/hyg/' + part);
    url.search = new URLSearchParams({ uid: role.uid, region: role.region }).toString();
    let payload = await api(url, headers);
    if ([1034,10035].includes(Number(payload.retcode))) {
      const solver = getDefaultCaptchaSolver();
      if (solver) {
        const verificationHeaders = new Headers(headers);
        verificationHeaders.set('x-rpc-challenge_game', '10');
        verificationHeaders.set('x-rpc-challenge_path', '/api/hyg/' + part);
        verificationHeaders.set('Content-Type', 'application/json');
        if (challengeTrace) verificationHeaders.set('x-rpc-challenge_trace', challengeTrace);
        const result = await solver.run<Json>({ signal, verify: guard, context: { qq: source.qq, profileId: source.profileId }, allowManual: captchaManualAllowed(options.allowManual),
          async challenge() {
            const u = new URL('https://api-takumi.mihoyo.com/event/toolcomsrv/risk/createGeetest');
            u.search = new URLSearchParams({ app_key: 'game_record_hyg', is_high: 'true', gt_version: 'v4' }).toString();
            const created = data(await api(u, verificationHeaders)), v4 = object(created.v4);
            if (created.gt_version !== 'v4' || !field(v4?.captcha_id,256)) invalid();
            return { captchaVersion: 4, captchaId: v4.captcha_id, ...(field(v4.risk_type,8192) && { riskType: v4.risk_type }) };
          },
          async accept(proof, challenge) {
            if (challenge.captchaVersion !== 4 || !('captchaId' in proof) || proof.captchaId !== challenge.captchaId) return { accepted: false };
            const verified = await api(new URL('https://api-takumi.mihoyo.com/event/toolcomsrv/risk/verifyGeetest'), verificationHeaders,
              { app_key: 'game_record_hyg', gt_version: 'v4', v4: { captcha_id: proof.captchaId, lot_number: proof.lotNumber,
                captcha_output: proof.captchaOutput, pass_token: proof.passToken, gen_time: proof.genTime } });
            if (verified.retcode !== 0) { if ([-100,10001,10101,10102,10103,429].includes(Number(verified.retcode))) data(verified); return { accepted: false }; }
            const token = object(verified.data)?.challenge; if (!field(token)) invalid();
            const retryHeaders = new Headers(headers); retryHeaders.set('x-rpc-challenge', token);
            const retried = await api(url, retryHeaders);
            if ([1034,10035].includes(Number(retried.retcode))) return { accepted: false };
            data(retried); return { accepted: true, value: retried };
          } });
        if (result.ok) payload = result.value;
      }
    }
    return data(payload);
  }
  const index = await read('index'), basic = await read('role/basicInfo'), residents = await read('npc/basic');
  await guard();
  return normalizePlanetRecord(role.uid, index, basic, residents);
}
