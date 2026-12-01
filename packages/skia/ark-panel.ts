import { createHash } from "node:crypto";
import { createTranslator } from "../i18n/index.ts";
import catalog from "./i18n/zh-CN.json";
import { postArkQuery, readArkRank, readRankStatsPayload, rankPercentiles, type DamageRankStats, type RankStatsTransport } from "../../lib/rank-statistics.ts";
import type { CanvasRenderingContext2D as Context } from "skia-canvas";
import { builtinFontFallback } from "./builtin-fonts.ts";
const t = createTranslator("skia", catalog.messages);
// Native adaptation of Ark/Miao's MIT damageChart and artisChart panel section.
// Protocol/license reference: lib/rank-statistics.LICENSE.
export type ArkPosition = { rank: string; percent: number; score: number; raw?: number };
type Distribution = DamageRankStats & { readonly top1?: number };
export type ArkPanelStats = { readonly artifact?: Distribution; readonly artifactSimulated?: boolean; readonly damage?: Distribution; readonly positions?: { damage?: ArkPosition; artifact?: ArkPosition } };
export const arkPanelHeight = 310;
export function readArkPanelStats(payload: unknown): ArkPanelStats | undefined {
  const pair = Array.isArray(payload) ? payload : [undefined, payload];
  const artifact = readRankStatsPayload(pair[0]);
  const damage = readRankStatsPayload(pair[1]);
  const top = (value: unknown) => {
    const n = Number((value as { data?: { top1?: unknown } } | undefined)?.data?.top1);
    return Number.isFinite(n) && n > 0 ? { top1: n } : {};
  };
  const result = { artifact: "stats" in artifact ? { ...artifact.stats, ...top(pair[0]) } : undefined, damage: "stats" in damage ? { ...damage.stats, ...top(pair[1]) } : undefined };
  return result.artifact || result.damage ? result : undefined;
}
export function createArkPanelStatsReader(transport: RankStatsTransport = fetch, now = Date.now) {
  const cache = new Map<string, { until: number; task: Promise<ArkPanelStats | undefined> }>();
  return (game: "gs" | "sr", id: number) => {
    if (!Number.isSafeInteger(id) || (game === "gs" ? id < 10000001 || id > 10000999 : id < 1000 || id > 9999)) return Promise.resolve(undefined);
    const key = `${game}:${id}`, hit = cache.get(key);
    if (hit && hit.until > now()) return hit.task;
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    const entry = { until: now() + 300_000, task: Promise.resolve(undefined) as Promise<ArkPanelStats | undefined> };
    entry.task = postArkQuery("rank/specific", { id, percent: 0 }, AbortSignal.timeout(3_000), transport)
      .then(result => "payload" in result ? readArkPanelStats(result.payload) : undefined)
      .catch(() => undefined).then(result => { if (!result) entry.until = now() + 30_000; return result; });
    cache.set(key, entry);
    return entry.task;
  };
}
export const readPublicArkPanelStats = createArkPanelStatsReader();

export function readArkPosition(value: unknown): ArkPosition | undefined {
  if (!value || typeof value !== "object") return;
  const row = value as Record<string, unknown>;
  const rank = readArkRank(row.rank);
  const validNumber = (value: unknown) => typeof value === "number" ? Number.isFinite(value) : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value);
  if (!validNumber(row.percent) || !validNumber(row.score)) return;
  const percent = Number(row.percent), score = Number(row.score);
  if (row.retcode !== 100 || !rank || row.percent === undefined || row.score === undefined || !Number.isFinite(percent) || percent < 0 || percent > 100 || !Number.isFinite(score) || score < 0) return;
  const raw = Number(row.score_raw);
  return { rank: String(rank), percent, score, ...(validNumber(row.score_raw) && raw >= 0 ? { raw } : {}) };
}
export function arkPanelPoint(row: Distribution, position: ArkPosition | undefined, damage: boolean) {
  if (!position) return;
  const score = row.top1 ? (damage ? position.score : position.raw ?? position.score * row.top1 / 100) : position.raw;
  return score === undefined ? undefined : { percentile: 100 - position.percent, score };
}
const positionCache = new Map<string, { until: number; task: Promise<ArkPanelStats["positions"]> }>();
export function arkCalculationSnapshot(profile: Record<string, unknown>) {
  const allowed = new Set(["id", "name", "level", "promote", "cons", "talent", "weapon", "artis", "star", "mainId", "attrIds", "affix", "trees", "set", "a", "e", "q", "t", "z", "me", "mt", "xe"]);
  const clean = (value: unknown, depth: number): unknown => {
    if (depth > 5) return undefined;
    if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
    if (typeof value === "string") return value.length <= 120 ? value : undefined;
    if (Array.isArray(value)) return value.slice(0, 32).map(item => clean(item, depth + 1));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => allowed.has(key) || /^[1-6]$/.test(key)).map(([key, item]) => [key, clean(item, depth + 1)]));
  };
  return clean(profile, 0) as Record<string, unknown>;
}
export function arkRankCalculationSnapshot(game: "gs" | "sr", id: number, profile: Record<string, unknown>) {
  const data = arkCalculationSnapshot(profile);
  if (game === "sr" && id === 1511 && Number(data.id) === id && data.artis && typeof data.artis === "object") {
    const artis = data.artis as Record<string, { mainId?: unknown }>;
    // Request-only approximation authorized by the user; never change saved gear.
    if (artis[5]) artis[5].mainId = 3;
    if (artis[6]) artis[6].mainId = 5;
  }
  return data;
}
export async function readLocalArkPanelPosition(stats: ArkPanelStats, game: "gs" | "sr", id: number, profile: Record<string, unknown>, transport: RankStatsTransport = fetch): Promise<ArkPanelStats> {
  const data = arkCalculationSnapshot(profile);
  if (Number(data.id) !== id || !data.weapon || !data.artis) return stats;
  const key = createHash("sha256").update(JSON.stringify([game, id, data])).digest("hex");
  let entry = positionCache.get(key);
  if (!entry || entry.until < Date.now()) {
    if (positionCache.size >= 128) positionCache.delete(positionCache.keys().next().value!);
    entry = { until: Date.now() + 60_000, task: postArkQuery("rank/data", { id, uid: "999999999", update: 0, query: "all", data }, AbortSignal.timeout(4_000), transport).then(async result => {
      if (!("payload" in result)) return;
      const rows = Array.isArray(result.payload) ? result.payload : [result.payload];
      let artifact = readArkPosition(rows[1]);
      if (game === "sr" && id === 1511) {
        // Keep the actual equipment damage result; replace only the gear ranking.
        const simulated = await postArkQuery("rank/data", { id, uid: "999999999", update: 0, query: "all", data: arkRankCalculationSnapshot(game, id, profile) }, AbortSignal.timeout(4_000), transport);
        artifact = "payload" in simulated && Array.isArray(simulated.payload) ? readArkPosition(simulated.payload[1]) : undefined;
      }
      return { damage: readArkPosition(rows[0]), artifact };
    }).catch(() => undefined) };
    positionCache.set(key, entry);
  }
  return { ...stats, ...(game === "sr" && id === 1511 ? { artifactSimulated: true } : {}), positions: await entry.task };
}

export function drawArkPanelStats(c: Context, stats: ArkPanelStats, game: "gs" | "sr", x: number, y: number, width: number) {
  c.save();
  const label = (value: string, left: number, top: number, size = 12, color = "#ddd", maxWidth = width - 20) => {
    c.font = `${size}px ${builtinFontFallback}`; c.fillStyle = color; c.textAlign = "left"; c.textBaseline = "alphabetic";
    c.fillText(value, left, top, maxWidth);
  };
  c.fillStyle = "rgba(10,12,20,.72)"; c.beginPath(); c.roundRect(x, y, width, arkPanelHeight - 8, 10); c.fill();
  label(t("ark-panel.title"), x + 14, y + 24, 16, "#d3bc8e");
  const half = width / 2;
  for (const [i, [row, title]] of ([[stats.damage, t("ark-panel.damage")], [stats.artifact, t(game === "gs" ? "ark-panel.artifacts" : "ark-panel.relics")]] as const).entries()) {
    const left = x + i * half;
    label(title, left + 14, y + 47, 13, "#d3bc8e");
    if (!row) continue;
    label(i === 1 ? t("ark-panel.artifact-score") : row.title, left + 14, y + 61, 9, "#aaa", half - 28);
    const chart = { x: left + 42, y: y + 73, w: half - 60, h: 105 };
    const position = i === 0 ? stats.positions?.damage : stats.positions?.artifact;
    const top1 = row.top1;
    // Match the original: damage uses top-one=100, artifacts retain raw points.
    const normalize = i === 0 && top1 ? (value: number) => value / top1 * 100 : (value: number) => value;
    const values = row.scores.map(normalize);
    const max = i === 0 && top1 ? 100 : Math.max(top1 ?? Math.max(1, ...values), position?.raw ?? 0);
    const point = arkPanelPoint(row, position, i === 0);
    const pointScore = point?.score;
    c.strokeStyle = "#ffffff30"; c.lineWidth = 1;
    for (const tick of [0, .5, 1]) {
      const yy = chart.y + chart.h * (1 - tick);
      c.beginPath(); c.moveTo(chart.x, yy); c.lineTo(chart.x + chart.w, yy); c.stroke();
      label((max * tick).toLocaleString("zh-CN", { maximumFractionDigits: 0, notation: "compact" }), left + 6, yy + 4, 9, "#aaa");
    }
    const points = values.map((score, index) => [chart.x + (100 - rankPercentiles[index]!) / 100 * chart.w, chart.y + chart.h * (1 - score / max)] as const).reverse();
    c.beginPath(); c.moveTo(chart.x, chart.y + chart.h);
    for (const [xx, yy] of points) c.lineTo(xx, yy);
    c.lineTo(chart.x + chart.w, chart.y + chart.h); c.closePath(); c.fillStyle = "#67e8f922"; c.fill();
    c.beginPath(); points.forEach(([xx, yy], index) => index ? c.lineTo(xx, yy) : c.moveTo(xx, yy));
    c.strokeStyle = "#67e8f9"; c.lineWidth = 1.6; c.stroke();
    if (position && pointScore !== undefined) {
      const px = chart.x + point!.percentile / 100 * chart.w;
      const py = chart.y + chart.h * (1 - Math.min(max, pointScore) / max);
      c.fillStyle = "#ff596455"; c.fillRect(px - 3, chart.y, 6, chart.h);
      c.strokeStyle = "#ff5964"; c.setLineDash([3, 3]); c.beginPath(); c.moveTo(px, chart.y); c.lineTo(px, chart.y + chart.h); c.stroke(); c.setLineDash([]);
      c.fillStyle = "#ff5964"; c.beginPath(); c.arc(px, py, 3, 0, Math.PI * 2); c.fill();
      label(pointScore.toFixed(2), Math.max(chart.x, Math.min(px - 18, chart.x + chart.w - 45)), Math.max(chart.y + 10, py - 7), 11, "#fff");
      label(t("ark-panel.position", { rank: position.rank, percent: position.percent.toFixed(2) }), left + 14, y + 246, 11, "#ffb3b9", half - 28);
    } else label(t("ark-panel.unranked"), left + 14, y + 246, 11, "#aaa", half - 28);
    if (i === 1 && stats.artifactSimulated) {
      c.font = `9px ${builtinFontFallback}`;
      let line = "", lineIndex = 0;
      for (const character of t("ark-panel.artifact-simulated-note")) {
        if (line && c.measureText(line + character).width > half - 28) {
          label(line, left + 14, y + 263 + lineIndex++ * 12, 9, "#bbb", half - 28); line = "";
        }
        line += character;
      }
      if (line) label(line, left + 14, y + 263 + lineIndex * 12, 9, "#bbb", half - 28);
    }
    for (const tick of [0, 50, 100]) label(String(tick), chart.x + tick / 100 * chart.w - 5, y + 192, 10, "#bbb");
    label(t("ark-panel.percentile"), left + half - 58, y + 206, 10, "#aaa");
    label(t("ark-panel.samples", { count: row.total.toLocaleString("zh-CN") }), left + 14, y + 224, 11, "#bbb");
  }
  c.restore();
}
