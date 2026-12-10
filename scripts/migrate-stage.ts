import { installOptionalAdapterDependencies } from "../lib/optional-adapter-install.ts";
import { stageLegacyOptionalAdapters } from "../lib/migration-optional-adapters.ts";
import "../lib/i18n-preload.ts";
import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readOptionalLocalConfig } from "../lib/config.ts";
import { prepareZzzTuningTheme } from "../plugins/zzz/tuning-theme.ts";
import { prepareDailyNoteTheme } from "../lib/daily-note-theme.ts";
import { stageLegacyAtlasState } from "../lib/migration-atlas-state.ts";
import { stageLegacyCheckinSchedules } from "../lib/migration-checkin-schedules.ts";
import { stageLegacyCoreConfig } from "../lib/migration-core-config.ts";
import { stageLegacyDailyNoteReminders } from "../lib/migration-daily-note-reminders.ts";
import { stageLegacyGameData } from "../lib/migration-game-data.ts";
import { stageLegacyGlobalConfig } from "../lib/migration-global-config.ts";
import { stageLegacyGroupConfig } from "../lib/migration-group-config.ts";
import { stageLegacyKeywords } from "../lib/migration-keywords.ts";
import { stageLegacyLolomiConfig } from "../lib/migration-lolomi-config.ts";
import { stageLegacyMemeState } from "../lib/migration-meme-state.ts";
import { stageLegacyMediaState } from "../lib/migration-media-state.ts";
import { stageLegacyNetworkConfig } from "../lib/migration-network-config.ts";
import { stageLegacyOfficialBindings } from "../lib/migration-official-bindings.ts";
import { stageLegacyPanelRankConfig } from "../lib/migration-panel-rank.ts";
import { stageLegacyGachaDisplayConfig } from "../lib/migration-gacha-display.ts";
import { stageLegacyGenshinWishConfig } from "../lib/migration-genshin-wish.ts";
import { stageLegacyStarRailIndependentWarp } from "../lib/migration-starrail-independent-warp.ts";
import { stageLegacyStarRailPersonalPools, stageLegacyStarRailWarpSettings } from "../lib/migration-starrail-warp-settings.ts";
import { stageMigrationSourceSnapshot } from "../lib/migration-source-snapshot.ts";
import { applyMigrationDefaultSchedule } from "../lib/migration-default-schedule.ts";
import { stageLegacyProfiles } from "../lib/migration-profiles.ts";
import { stageLegacyRedeemState } from "../lib/migration-redeem-state.ts";
import { stageLegacySharedGameHistory } from "../lib/migration-shared-game-history.ts";
import { stageLegacyShopAudit } from "../lib/migration-shop-audit.ts";
import { stageLegacyState } from "../lib/migration-state.ts";
import { migrateTrssWishSnapshot, migrationArguments, type MigrationInputs } from "../lib/migration-trss-wish.ts";
import { stageLegacyZzzChallengeReminder } from "../lib/migration-zzz-challenge-reminder.ts";
import { stageLegacyZzzRecallConfig } from "../lib/migration-zzz-recall.ts";
import { readLegacyZzzUpdateNotice } from "../lib/migration-zzz-update-notice.ts";
import { stageLegacyPluginBackup } from "../lib/plugins/legacy-backup-stage.ts";
import { stageRetainedLegacyPlugins } from "../lib/plugins/legacy-retained-stage.ts";
import { planMigration } from "../lib/plugins/migration-plan.ts";
import { prepareStarRailChallengeTheme } from "../plugins/starrail/challenge-theme.ts";
import { prepareStarRailReincarnationTheme } from "../plugins/starrail/simulation/reincarnation-theme.ts";

export async function stageMigration(source: string, target: string, signal?: AbortSignal, inputs: MigrationInputs = {}) {
  signal?.throwIfAborted();
  const plan = await planMigration(source, target);
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(dirname(plan.target), `.${basename(plan.target)}.lotus-migration-`));
  try {
    const archiveRoot = join(directory, "plugin-archive");
    await mkdir(archiveRoot, { mode: 0o700 });
    const backup = await stageLegacyPluginBackup(plan, archiveRoot, signal, inputs.adapters);
    const retained = await stageRetainedLegacyPlugins(plan, archiveRoot, signal);
    const state = await stageLegacyState(plan.source, directory, signal);
    const profiles = await stageLegacyProfiles(plan.source, state.directory, signal);
    const officialBindings = await stageLegacyOfficialBindings(plan.source, state.directory, signal);
    const stagedReminders = await stageLegacyDailyNoteReminders(plan.source, state.directory, signal);
    const shopAudit = await stageLegacyShopAudit(plan.source, state.directory, signal);
    const redeem = await stageLegacyRedeemState(plan.source, state.directory, signal);
    const schedules = await stageLegacyCheckinSchedules(plan.source, state.directory, signal);
    const gameData = await stageLegacyGameData(plan.source, state.directory, signal, plan.plugins);
    const sharedGameHistory = await stageLegacySharedGameHistory(plan.source, state.directory, signal);
    const updateNotice = await readLegacyZzzUpdateNotice(backup.status === "empty" ? undefined : backup.directory,
      plan.plugins, signal);
    const optionalAdapters = await stageLegacyOptionalAdapters(plan.source, state.directory, inputs.adapters ?? [], signal);
    await installOptionalAdapterDependencies(plan.target, inputs.adapters ?? [], signal);
    const coreConfig = await stageLegacyCoreConfig(plan.source, state.directory, signal, updateNotice.settings);
    const groupConfig = await stageLegacyGroupConfig(plan.source, state.directory, signal, plan.plugins);
    const panelRank = await stageLegacyPanelRankConfig(backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const gachaDisplay = await stageLegacyGachaDisplayConfig(backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const genshinWish = await stageLegacyGenshinWishConfig(plan.source, backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const trssWish = await migrateTrssWishSnapshot(plan, inputs, state.directory, signal);
    const starRailWarp = await stageLegacyStarRailWarpSettings(backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const starRailIndependentWarp = await stageLegacyStarRailIndependentWarp(backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const starRailPersonalPools = await stageLegacyStarRailPersonalPools(backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const zzzRecall = await stageLegacyZzzRecallConfig(backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const zzzChallengeReminder = await stageLegacyZzzChallengeReminder(plan.source,
      backup.status === "empty" ? undefined : backup.directory, state.directory, plan.plugins, signal);
    const memeState = await stageLegacyMemeState(backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const lolomi = await stageLegacyLolomiConfig(backup.status === "empty" ? undefined : backup.directory,
      state.directory, plan.plugins, signal);
    const keywords = await stageLegacyKeywords(plan.source, state.directory, signal);
    const networkConfig = await stageLegacyNetworkConfig(plan.source, state.directory, signal);
    const globalConfig = await stageLegacyGlobalConfig(plan.source, state.directory, signal, stagedReminders.settings,
      backup.status === "empty" ? undefined : { directory: backup.directory, plugins: plan.plugins });
    const tuneweave = (await readOptionalLocalConfig(Bun.pathToFileURL(`${state.directory}/`), "global"))?.tuneweave;
    const apiUrl = tuneweave && typeof tuneweave === "object" && "api_url" in tuneweave ? tuneweave.api_url : undefined;
    const mediaState = await stageLegacyMediaState(plan.source, state.directory, {
      tuneweaveUrl: typeof apiUrl === "string" ? apiUrl : undefined, signal,
    });
    const atlas = await stageLegacyAtlasState(plan.source, state.directory, signal,
      backup.status === "empty" ? undefined : { directory: backup.directory, plugins: plan.plugins });
    await prepareDailyNoteTheme(Bun.pathToFileURL(`${state.directory}/`), {
      source: Bun.pathToFileURL(`${plan.source}/`), signal,
    });
    await prepareZzzTuningTheme(Bun.pathToFileURL(`${state.directory}/`), {
      source: Bun.pathToFileURL(`${plan.source}/`), signal,
    });
    const starRailTheme = await prepareStarRailChallengeTheme(Bun.pathToFileURL(`${state.directory}/`), {
      source: Bun.pathToFileURL(`${plan.source}/`), signal,
    });
    const starRailReincarnationTheme = await prepareStarRailReincarnationTheme(Bun.pathToFileURL(`${state.directory}/`), {
      source: Bun.pathToFileURL(`${plan.source}/`), signal,
    });
    signal?.throwIfAborted();
    const sourceSnapshot = await stageMigrationSourceSnapshot(plan.source, state.directory, signal);
    const schedulePolicy = await applyMigrationDefaultSchedule(state.directory, signal, { atlasInitialized: atlas.dataset.status === "staged" });
    const deferredPlugins = plan.plugins.filter(entry =>
      entry.status === "review" || entry.status === "scan-error" || entry.status === "protocol-candidate" && !inputs.adapters?.includes(entry.protocol as "qqbot" | "icqq"));
    return { version: 1, mode: "staged", directory, backup, retained, state, profiles, schedules, schedulePolicy, sourceSnapshot, gameData,
      sharedGameHistory, optionalAdapters, coreConfig, groupConfig, panelRank, gachaDisplay, genshinWish, trssWish, starRailWarp, starRailIndependentWarp, starRailPersonalPools,
      zzzRecall, zzzChallengeReminder, updateNotice, lolomi, keywords, networkConfig, globalConfig, mediaState, memeState, atlas,
      starRailTheme, starRailReincarnationTheme,
      shopAudit, redeem, officialBindings, dailyNoteReminders: stagedReminders.counts, deferredPlugins } as const;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const selected = migrationArguments(Bun.argv.slice(2), Bun.env.LOTUS_GENSHIN_TRSS_WISH_SNAPSHOT_URL);
  if (!selected) {
    console.error($t("scripts.migrate-stage.text_1a94bcad5b"));
    process.exitCode = 2;
  } else {
    const controller = new AbortController();
    const interrupt = () => controller.abort(new Error($t("scripts.migrate-stage.text_e86f0eca13")));
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    try {
      const result = await stageMigration(selected.source, fileURLToPath(new URL("../", import.meta.url)), controller.signal, selected.inputs);
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      if (error instanceof Error && !("code" in error)) console.error(error.message);
      else console.error($t("scripts.migrate-stage.text_bcfefe06aa"));
      process.exitCode = 1;
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
}
