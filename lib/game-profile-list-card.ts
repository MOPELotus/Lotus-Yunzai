import { nativeImageRasterScale } from "@lotus-yunzai/skia";
import { drawInfoText, infoCardColors, measureInfoText, renderInfoCard, type InfoCardOptions } from "@lotus-yunzai/skia/info-card";
import type { GameProfileListModel } from "./game-profile-list-model.ts";

export function renderGameProfileListCard(model: GameProfileListModel, options: Pick<InfoCardOptions, "scale" | "themeDirectory"> = {}) {
  return renderInfoCard({ title: model.title, metadata: model.pagination, width: model.columns.length === 1 ? 720 : 1140 }, ({ x, y, width, measure }) => {
    const profileWidth = 112, columnWidth = (width - profileWidth) / model.columns.length;
    const headerLines = model.columns.map(column => measureInfoText(measure, column.defaultProfile, columnWidth - 28, 17));
    const headerHeight = 60 + Math.max(...headerLines.map(lines => lines.length)) * 25;
    const rows = model.rows.map(row => {
      const profile = measureInfoText(measure, row.profile, profileWidth - 24, 19);
      const cells = row.cells.map(cell => cell ? [cell.uid, ...(cell.region ? [cell.region] : []), ...(cell.selected ? [model.currentRole] : [])]
        .flatMap(line => measureInfoText(measure, line, columnWidth - 28, 20)) : [row.continuation ? "—" : model.unbound]);
      return { profile, cells, height: 24 + Math.max(profile.length, ...cells.map(lines => lines.length)) * 29 };
    });
    const empty = model.rows.length ? [] : measureInfoText(measure, model.empty, width - 32, 20);
    const notes = [model.privacyHint, model.nextPage, model.help].filter((line): line is string => !!line)
      .flatMap(line => measureInfoText(measure, line, width - 32, 17));
    const tableHeight = headerHeight + rows.reduce((height, row) => height + row.height, 0) + empty.length * 31;
    return { height: tableHeight + 28 + notes.length * 26, draw(ctx) {
      ctx.fillStyle = infoCardColors.tile;
      ctx.fillRect(x, y, width, tableHeight);
      drawInfoText(ctx, [model.profileLabel], x + 12, y + 18, { size: 21, color: infoCardColors.gold });
      model.columns.forEach((column, index) => {
        const left = x + profileWidth + columnWidth * index + 14;
        drawInfoText(ctx, [column.label], left, y + 14, { size: 25, color: infoCardColors.gold });
        drawInfoText(ctx, headerLines[index]!, left, y + 53, { size: 17, leading: 25, color: infoCardColors.muted });
      });
      let top = y + headerHeight;
      const rule = (at: number) => { ctx.fillStyle = infoCardColors.rule; ctx.fillRect(x, at, width, 1); };
      rule(top);
      for (const row of rows) {
        drawInfoText(ctx, row.profile, x + 12, top + 12, { size: 19, leading: 29, color: infoCardColors.gold });
        row.cells.forEach((cell, index) => drawInfoText(ctx, cell, x + profileWidth + columnWidth * index + 14, top + 12, { size: 20, leading: 29 }));
        top += row.height; rule(top);
      }
      if (empty.length) drawInfoText(ctx, empty, x + 16, top, { size: 20, leading: 31 });
      for (let index = 0; index < model.columns.length; index++) {
        ctx.fillStyle = infoCardColors.rule; ctx.fillRect(x + profileWidth + columnWidth * index, y, 1, tableHeight);
      }
      drawInfoText(ctx, notes, x + 16, y + tableHeight + 22, { size: 17, leading: 26, color: infoCardColors.muted });
    } };
  }, { mode: "auto", scale: nativeImageRasterScale(), ...options });
}
