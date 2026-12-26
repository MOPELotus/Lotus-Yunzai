<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElButton } from "element-plus";
import type { PanelAuth } from "./api.ts";
import { fileText as t } from "./file-workspace-text.ts";
import { WorkspaceRequestError, workspaceDate, workspaceDownload, workspaceRequest, workspaceSize, workspaceUploadBackup } from "./file-workspace-api.ts";
import "./file-workspace.css";

const props = withDefaults(defineProps<{ auth: PanelAuth; selected?: string[]; refreshKey?: number }>(), { selected: () => [], refreshKey: 0 });
const emit = defineEmits<{ unauthorized: []; updated: []; "dirty-change": [dirty: boolean] }>();
type Summary = { id: string; createdAt: number; fileCount: number; bytes: number; packageBytes: number };
type Preview = Summary & { entries: { path: string; size: number; sha256: string }[] };
const backups = ref<Summary[]>([]), preview = ref<Preview>(), selection = ref<string[]>([]);
const busy = ref(false), error = ref(""), notice = ref(""), confirmRestore = ref(false), importPath = ref("");
const packageFile = ref<File>(), packageInput = ref<HTMLInputElement>();
const controller = new AbortController();
const canRestore = computed(() => !!preview.value && selection.value.length > 0 && !busy.value);
async function run(operation: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true; error.value = ""; notice.value = "";
  try { await operation(); }
  catch (reason) { if (!controller.signal.aborted) { if (reason instanceof WorkspaceRequestError && reason.status === 401) emit("unauthorized"); else error.value = reason instanceof WorkspaceRequestError ? reason.message : t("files.error"); } }
  finally { busy.value = false; }
}
const request = <T,>(input: Record<string, unknown>, method: "GET" | "POST" = "GET", blob = false) => workspaceRequest<T>(props.auth, "backups", input, { method, signal: controller.signal, blob });
async function refresh() { const result = await request<{ backups: Summary[] }>({}); backups.value = result.backups; }
async function openPreview(id: string) { preview.value = await request<Preview>({ action: "preview", id }); selection.value = []; confirmRestore.value = false; }
function create() { return run(async () => { const item = await request<Summary>({ action: "create", paths: props.selected }, "POST"); await refresh(); await openPreview(item.id); notice.value = t("backups.createdDone"); }); }
function restore() { return run(async () => { if (!preview.value || !selection.value.length) return; const result = await request<{ restored: number }>({ action: "restore", id: preview.value.id, paths: selection.value, confirm: true }, "POST"); confirmRestore.value = false; notice.value = t("backups.restoredDone", { count: result.restored }); emit("updated"); }); }
function importPackage() { return run(async () => { const item = await request<Summary>({ action: "import", path: importPath.value }, "POST"); await refresh(); await openPreview(item.id); notice.value = t("backups.importDone"); }); }
function importUpload() { return run(async () => {
  if (!packageFile.value || packageFile.value.size > 90 * 1024 ** 2) { error.value = t("backups.invalidPackage"); return; }
  const item = await workspaceUploadBackup<Summary>(props.auth, packageFile.value, controller.signal);
  packageFile.value = undefined; if (packageInput.value) packageInput.value.value = "";
  await refresh(); await openPreview(item.id); notice.value = t("backups.importDone");
}); }
function download(id: string) { return run(async () => workspaceDownload(await request<Blob>({ action: "download", id }, "GET", true), `${id}.lotus-backup.json`)); }
watch(() => props.refreshKey, () => { void run(refresh); });
watch(selection, () => { confirmRestore.value = false; });
watch(() => busy.value || !!packageFile.value || !!importPath.value, value => emit("dirty-change", value));
onMounted(() => { void run(refresh); });
onBeforeUnmount(() => { controller.abort(); emit("dirty-change", false); });
</script>

<template>
  <section class="backup-workspace workspace-card" aria-labelledby="workspace-backup-title" :aria-busy="busy">
    <div class="workspace-heading"><div><h2 id="workspace-backup-title">{{ t("backups.title") }}</h2><p>{{ t("backups.description") }}</p></div><ElButton :disabled="busy" @click="run(refresh)">{{ t("files.refresh") }}</ElButton></div>
    <p class="workspace-muted">{{ t("backups.format") }}</p>
    <div class="workspace-actions"><ElButton type="primary" :disabled="busy || !selected.length" data-action="backup-create" @click="create">{{ t("files.backupSelected") }} ({{ selected.length }})</ElButton></div>
    <form class="workspace-import" @submit.prevent="importUpload"><label for="workspace-backup-upload">{{ t("backups.choose") }}</label><input id="workspace-backup-upload" ref="packageInput" type="file" accept=".json,application/json" :disabled="busy" @change="packageFile = ($event.target as HTMLInputElement).files?.[0]"><ElButton native-type="submit" :disabled="busy || !packageFile" data-action="backup-import-upload">{{ t("backups.importUpload") }}</ElButton><p class="workspace-muted">{{ t("backups.importLimit") }}</p></form>
    <details class="workspace-import-path"><summary>{{ t("backups.importLabel") }}</summary><form class="workspace-import" @submit.prevent="importPackage"><label class="workspace-sr-only" for="workspace-backup-import">{{ t("backups.importLabel") }}</label><input id="workspace-backup-import" v-model="importPath" autocomplete="off" :disabled="busy" placeholder="example.lotus-backup.json"><ElButton native-type="submit" :disabled="busy || !importPath">{{ t("backups.import") }}</ElButton></form></details>
    <p v-if="error" class="error" role="alert">{{ error }}</p><p v-if="notice" class="success" role="status">{{ notice }}</p>
    <p v-if="!backups.length && !busy" class="workspace-empty">{{ t("backups.empty") }}</p>
    <div v-else class="workspace-table"><table><thead><tr><th>{{ t("backups.created") }}</th><th>{{ t("backups.count") }}</th><th>{{ t("files.size") }}</th><th>{{ t("files.actions") }}</th></tr></thead><tbody><tr v-for="item in backups" :key="item.id"><td>{{ workspaceDate(item.createdAt) }}<small>{{ item.id.slice(0, 8) }}</small></td><td>{{ item.fileCount }}</td><td>{{ workspaceSize(item.bytes) }}</td><td class="workspace-actions"><ElButton :disabled="busy" data-action="backup-preview" @click="run(() => openPreview(item.id))">{{ t("backups.preview") }}</ElButton><ElButton :disabled="busy" @click="download(item.id)">{{ t("backups.download") }}</ElButton></td></tr></tbody></table></div>
    <div v-if="preview" class="workspace-preview"><h3>{{ t("backups.previewTitle") }}</h3><div class="workspace-actions"><ElButton :disabled="busy" @click="selection = preview.entries.map(entry => entry.path)">{{ t("backups.selectAll") }}</ElButton><ElButton :disabled="busy" @click="selection = []">{{ t("backups.clear") }}</ElButton><ElButton type="primary" :disabled="!canRestore" data-action="backup-restore" @click="confirmRestore = true">{{ t("backups.restore") }} ({{ selection.length }})</ElButton></div>
      <ul class="workspace-preview-list"><li v-for="entry in preview.entries" :key="entry.path"><label><input v-model="selection" type="checkbox" :value="entry.path" :disabled="busy" :aria-label="`${t('files.select')} ${entry.path}`"><span>{{ entry.path }}<small>{{ workspaceSize(entry.size) }}</small></span></label><details><summary>{{ t("backups.sha") }}</summary><code>{{ entry.sha256 }}</code></details></li></ul>
      <div v-if="confirmRestore" class="workspace-confirm" role="alertdialog" :aria-label="t('backups.restore')"><p>{{ t("backups.confirmRestore", { count: selection.length }) }}</p><div class="workspace-actions"><ElButton :disabled="busy" @click="confirmRestore = false">{{ t("files.cancel") }}</ElButton><ElButton type="danger" :loading="busy" data-action="backup-restore-confirm" @click="restore">{{ t("files.confirm") }}</ElButton></div></div>
    </div>
  </section>
</template>

<style scoped>
.workspace-import { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 16px 0; }
.workspace-import label { width: 100%; font-size: 13px; color: var(--muted); }
.workspace-import input { flex: 1; min-width: 150px; }
.workspace-import p { margin: 0; width: 100%; }
.workspace-import-path { margin: 8px 0; font-size: 13px; }
.workspace-preview { border-top: 1px solid var(--line); margin-top: 20px; padding-top: 4px; }
.workspace-preview-list { padding: 0; list-style: none; }
.workspace-preview-list li { border-top: 1px solid var(--line); padding: 10px 0; }
.workspace-preview-list label { display: flex; gap: 9px; align-items: flex-start; overflow-wrap: anywhere; }
.workspace-preview-list input { margin-top: 4px; }
.workspace-preview-list small { display: block; color: var(--muted); margin-top: 4px; }
details { margin: 4px 0 0 25px; font-size: 12px; color: var(--muted); }
code { display: block; overflow-wrap: anywhere; margin-top: 5px; }
</style>
