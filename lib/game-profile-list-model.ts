import { gameRegionDisplayName, type createProfileStore, type Game, type GameCommandProfiles } from "@lotus-yunzai/account";
import { createTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";

const $t = createTranslator("core", messageCatalog.messages);
const games = ["gs", "sr", "zzz"] as const;
const labels = { gs: "lib.own-role-selection.text_d1597c51ed", sr: "lib.own-role-selection.text_a2927891f0", zzz: "lib.own-role-selection.text_b1110352c9" } as const;
const regions: Readonly<Record<Game, ReadonlySet<string>>> = {
  gs: new Set(["cn_gf01", "cn_qd01", "os_usa", "os_euro", "os_asia", "os_cht"]),
  sr: new Set(["prod_gf_cn", "prod_qd_cn", "prod_official_usa", "prod_official_eur", "prod_official_euro", "prod_official_asia", "prod_official_cht"]),
  zzz: new Set(["prod_gf_cn", "prod_qd_cn", "prod_gf_us", "prod_gf_eu", "prod_gf_jp", "prod_gf_sg"]),
};
export const gameProfileListPageSize = 8;
export type ProfileRoleSnapshot = Awaited<ReturnType<ReturnType<typeof createProfileStore>["roleCatalog"]>>;
export interface GameProfileListCell {
  readonly uid: string;
  readonly region?: string;
  readonly selected: boolean;
}
export interface GameProfileListModel {
  readonly title: string;
  readonly columns: readonly { readonly game: Game; readonly label: string; readonly defaultProfile: string }[];
  readonly profileLabel: string;
  readonly rows: readonly { readonly profile: string; readonly continuation: boolean; readonly cells: readonly (GameProfileListCell | undefined)[] }[];
  readonly empty: string;
  readonly unbound: string;
  readonly currentRole: string;
  readonly page: number;
  readonly pages: number;
  readonly pagination: string;
  readonly privacyHint?: string;
  readonly nextPage?: string;
  readonly help: string;
}

/** Project only display fields; raw role objects and their free-form labels never reach the renderer. */
export function gameProfileListModel(profiles: readonly { readonly id: number; readonly roles: ProfileRoleSnapshot }[],
  defaults: GameCommandProfiles, options: { readonly game?: Game; readonly page?: number; readonly privateFriend?: boolean }): GameProfileListModel | undefined {
  const selectedGames = options.game ? [options.game] : games;
  const columns = selectedGames.map(game => ({ game, label: $t(labels[game]),
    defaultProfile: `${$t("lib.game-profile-list.default-profile")} · ${$t("lib.game-profile-list.profile-label", { id: defaults[game] ?? 1 })}` }));
  const rows: GameProfileListModel["rows"][number][] = [];
  for (const { id, roles } of [...profiles].sort((a, b) => a.id - b.id)) {
    if (!roles.loggedIn) continue;
    const cells = selectedGames.map(game => {
      const available = roles.catalog[game].filter(role => /^\d+$/u.test(role.uid));
      // Selection follows readRoleContext's UID match. Never mark two realms for one selected UID.
      const active = roles.active[game];
      const selected = roles.selectionPresent[game] ? available.find(role => role.uid === active) : available.find(role => role.chosen) ?? available[0];
      return available.map(role => ({ uid: options.privateFriend === true ? role.uid : role.uid.length <= 4 ? "****" : `${role.uid.slice(0, 2)}*****${role.uid.slice(-2)}`,
        ...(regions[game].has(role.region) ? { region: gameRegionDisplayName(game, role.region) } : {}), selected: role === selected }));
    });
    for (let row = 0; row < Math.max(1, ...cells.map(cell => cell.length)); row++) {
      rows.push({ profile: $t("lib.game-profile-list.profile-label", { id }), continuation: row > 0, cells: cells.map(cell => cell[row]) });
    }
  }
  const pages = Math.max(1, Math.ceil(rows.length / gameProfileListPageSize)), page = options.page ?? 1;
  if (!Number.isSafeInteger(page) || page < 1 || page > pages) return;
  const nextCommand = `${options.game === "sr" ? "#星铁" : options.game === "zzz" ? "#绝区零" : options.game === "gs" ? "#原神" : "#"}档案列表 第${page + 1}页`;
  return { title: $t("lib.game-profile-list.title"), columns, profileLabel: $t("lib.game-profile-list.profile"),
    rows: rows.slice((page - 1) * gameProfileListPageSize, page * gameProfileListPageSize),
    empty: $t("lib.game-profile-commands.no-profiles"), unbound: $t("lib.game-profile-list.unbound"), currentRole: $t("lib.game-profile-list.current-role"),
    page, pages, pagination: $t("lib.game-profile-list.page", { page, pages }),
    ...(options.privateFriend !== true && { privacyHint: $t("lib.game-profile-list.private-hint") }),
    ...(page < pages && { nextPage: $t("lib.game-profile-list.next-page", { command: nextCommand }) }),
    help: $t("lib.game-profile-commands.list-help") };
}

export function gameProfileListText(model: GameProfileListModel) {
  return [model.title, model.pagination, ...model.columns.map(column => `${column.label} · ${column.defaultProfile}`), "",
    ...(model.rows.length ? model.rows.map(row => [row.profile, ...row.cells.map((cell, index) => `${model.columns[index]!.label}：${cell
      ? [cell.uid, cell.region, cell.selected ? model.currentRole : undefined].filter(Boolean).join(" · ") : row.continuation ? "—" : model.unbound}`)].join("\n")) : [model.empty]),
    "", model.privacyHint, model.nextPage, model.help].filter(line => line !== undefined).join("\n");
}
