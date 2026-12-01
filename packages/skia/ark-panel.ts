import { createTranslator } from "../i18n/index.ts";
import catalog from "./i18n/zh-CN.json";
import { postArkQuery, readRankStatsPayload, rankPercentiles, type DamageRankStats, type RankStatsTransport } from "../../lib/rank-statistics.ts";
import type { CanvasRenderingContext2D as Context } from "skia-canvas";
import { builtinFontFallback } from "./builtin-fonts.ts";
const t = createTranslator("skia", catalog.messages);
// Native adaptation of Ark/Miao's MIT damageChart and artisChart panel section.
// Protocol/license reference: lib/rank-statistics.LICENSE.
export type ArkPanelStats = { readonly artifact?: DamageRankStats; readonly damage?: DamageRankStats };
export const arkPanelHeight = 242;
export function readArkPanelStats(payload: unknown): ArkPanelStats | undefined {
  const pair = Array.isArray(payload) ? payload : [undefined, payload];
  const artifact = readRankStatsPayload(pair[0]);
  const damage = readRankStatsPayload(pair[1]);
  const result = { artifact: "stats" in artifact ? artifact.stats : undefined, damage: "stats" in damage ? damage.stats : undefined };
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
    label(row.title, left + 14, y + 61, 9, "#aaa", half - 28);
    const chart = { x: left + 42, y: y + 73, w: half - 60, h: 105 };
    const max = Math.max(1, ...row.scores) * 1.08;
    c.strokeStyle = "#ffffff30"; c.lineWidth = 1;
    for (const tick of [0, .5, 1]) {
      const yy = chart.y + chart.h * (1 - tick);
      c.beginPath(); c.moveTo(chart.x, yy); c.lineTo(chart.x + chart.w, yy); c.stroke();
      label((max * tick).toLocaleString("zh-CN", { maximumFractionDigits: 0, notation: "compact" }), left + 6, yy + 4, 9, "#aaa");
    }
    const points = row.scores.map((score, index) => [chart.x + (100 - rankPercentiles[index]!) / 100 * chart.w, chart.y + chart.h * (1 - score / max)] as const).reverse();
    c.beginPath(); c.moveTo(chart.x, chart.y + chart.h);
    for (const [xx, yy] of points) c.lineTo(xx, yy);
    c.lineTo(chart.x + chart.w, chart.y + chart.h); c.closePath(); c.fillStyle = "#67e8f922"; c.fill();
    c.beginPath(); points.forEach(([xx, yy], index) => index ? c.lineTo(xx, yy) : c.moveTo(xx, yy));
    c.strokeStyle = "#67e8f9"; c.lineWidth = 1.6; c.stroke();
    for (const tick of [0, 50, 100]) label(String(tick), chart.x + tick / 100 * chart.w - 5, y + 192, 10, "#bbb");
    label(t("ark-panel.percentile"), left + half - 58, y + 206, 10, "#aaa");
    label(t("ark-panel.samples", { count: row.total.toLocaleString("zh-CN") }), left + 14, y + 224, 11, "#bbb");
  }
  c.restore();
}
