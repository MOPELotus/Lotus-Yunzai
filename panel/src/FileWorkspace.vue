<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElButton } from "element-plus";
import type { PanelAuth } from "./api.ts";
import BackupRestore from "./BackupRestore.vue";
import { fileText as t } from "./file-workspace-text.ts";
import { WorkspaceRequestError, workspaceDate, workspaceDownload, workspaceRequest, workspaceSize } from "./file-workspace-api.ts";
import "./file-workspace.css";

const props = defineProps<{ auth: PanelAuth }>();
const emit = defineEmits<{ unauthorized: []; "dirty-change": [dirty: boolean] }>();
type Entry = { path: string; name: string; directory: boolean; size: number; modifiedAt: number };
type Inventory = { path: string; entries: Entry[]; usage: { files: number; bytes: number } };
type Trash = { id: string; kind: "deleted" | "restore"; path: string; createdAt: number; expiresAt: number; files?: number };
type Upload = { id: string; path: string; size: number; received: number };
const inventory = ref<Inventory>(), trash = ref<Trash[]>([]), path = ref(""), folderName = ref("");
const selected = ref<string[]>([]), chosen = ref<File>(), fileInput = ref<HTMLInputElement>();
const busy = ref(false), uploading = ref(false), backupBusy = ref(false), error = ref(""), notice = ref("");
const received = ref(0), total = ref(0), backupRefresh = ref(0);
const pendingUploads = ref<Upload[]>([]);
const confirmation = ref<{ message: string; operation: () => Promise<void> }>();
const controller = new AbortController();
let uploadController: AbortController | undefined;
const parentPath = computed(() => path.value.includes("/") ? path.value.slice(0, path.value.lastIndexOf("/")) : "");
const percent = computed(() => total.value ? Math.min(100, Math.floor(received.value * 100 / total.value)) : 0);
const request = <T,>(input: Record<string, unknown>, method: "GET" | "POST" = "GET", signal = controller.signal, blob = false) => workspaceRequest<T>(props.auth, "files", input, { method, signal, blob });
watch(() => busy.value || backupBusy.value || !!folderName.value || !!chosen.value, value => emit("dirty-change", value));
async function refresh() {
  const [files, recycle, uploads] = await Promise.all([request<Inventory>({ path: path.value }), request<{ entries: Trash[] }>({ action: "trash" }), request<{ entries: Upload[] }>({ action: "uploads" })]);
  inventory.value = files; trash.value = recycle.entries; pendingUploads.value = uploads.entries;
}
async function run(operation: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true; error.value = ""; notice.value = "";
  try { await operation(); }
  catch (reason) {
    if (!controller.signal.aborted) {
      if (reason instanceof WorkspaceRequestError && reason.status === 401) emit("unauthorized");
      else error.value = reason instanceof WorkspaceRequestError ? reason.message : t("files.error");
    }
  } finally { busy.value = false; }
}
function browse(next: string) { return run(async () => { path.value = next; confirmation.value = undefined; await refresh(); }); }
function mkdir() { return run(async () => { const target = path.value ? `${path.value}/${folderName.value}` : folderName.value; await request({ action: "mkdir", path: target }, "POST"); folderName.value = ""; await refresh(); notice.value = t("files.mkdirDone"); }); }
function choose(event: Event) { chosen.value = (event.target as HTMLInputElement).files?.[0]; received.value = 0; total.value = chosen.value?.size ?? 0; error.value = ""; notice.value = ""; }
async function upload() {
  if (!chosen.value || busy.value) return;
  const file = chosen.value;
  if (file.size > 32 * 1024 ** 2) { error.value = t("files.invalidFile"); return; }
  const target = path.value ? `${path.value}/${file.name}` : file.name;
  const transfer = new AbortController(); uploadController = transfer; uploading.value = true;
  await run(async () => {
    try {
      const bytes = await file.arrayBuffer();
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
      let state = await request<Upload>({ action: "upload-begin", path: target, size: file.size, sha256: hash }, "POST", transfer.signal);
      received.value = state.received; total.value = state.size;
      while (state.received < state.size) {
        const chunk = new Uint8Array(bytes.slice(state.received, Math.min(state.received + 1024 ** 2, state.size)));
        let binary = ""; for (let index = 0; index < chunk.length; index += 32768) binary += String.fromCharCode(...chunk.subarray(index, index + 32768));
        state = await request<Upload>({ action: "upload-chunk", id: state.id, offset: state.received, base64: btoa(binary) }, "POST", transfer.signal);
        received.value = state.received;
      }
      await request({ action: "upload-finish", id: state.id }, "POST", transfer.signal);
      chosen.value = undefined; if (fileInput.value) fileInput.value.value = "";
      await refresh(); notice.value = t("files.complete");
    } catch (reason) { if (transfer.signal.aborted && !controller.signal.aborted) { notice.value = t("files.paused"); pendingUploads.value = (await request<{ entries: Upload[] }>({ action: "uploads" })).entries; } else throw reason; }
  });
  uploading.value = false; if (uploadController === transfer) uploadController = undefined;
}
function download(entry: Entry) { return run(async () => workspaceDownload(await request<Blob>({ action: "download", path: entry.path }, "GET", controller.signal, true), entry.name)); }
function confirmTrash(entry: Entry) {
  confirmation.value = { message: t("files.confirmTrash", { path: entry.path }), operation: async () => { await request({ action: "trash", path: entry.path, confirm: true }, "POST"); selected.value = selected.value.filter(path => path !== entry.path && !path.startsWith(entry.path + "/")); await refresh(); notice.value = t("files.trashDone"); } };
}
function confirmRestore(item: Trash) {
  confirmation.value = { message: t(item.kind === "restore" ? "trash.confirmRollback" : "trash.confirmRestore", { path: item.path }), operation: async () => { await request({ action: item.kind === "restore" ? "restore-undo" : "trash-restore", id: item.id, confirm: true }, "POST"); await refresh(); notice.value = t("trash.restored"); } };
}
function confirmPurge() { confirmation.value = { message: t("trash.confirmPurge"), operation: async () => { const result = await request<{ removed: number }>({ action: "trash-purge", confirm: true }, "POST"); await refresh(); notice.value = t("trash.purged", { count: result.removed }); } }; }
function discardUpload(item: Upload) { confirmation.value = { message: t("files.confirmDiscardUpload", { path: item.path }), operation: async () => { await request({ action: "upload-cancel", id: item.id }, "POST"); if (chosen.value?.name === item.path.split("/").at(-1)) { chosen.value = undefined; if (fileInput.value) fileInput.value.value = ""; received.value = total.value = 0; } await refresh(); } }; }
function confirmOperation() { const pending = confirmation.value; if (!pending) return; void run(async () => { await pending.operation(); confirmation.value = undefined; }); }
function backupUpdated() { backupRefresh.value++; void run(refresh); }
onMounted(() => { void run(refresh); });
onBeforeUnmount(() => { controller.abort(); uploadController?.abort(); emit("dirty-change", false); });
</script>

<template>
  <div class="workspace-page">
    <section class="workspace-card" aria-labelledby="workspace-files-title" :aria-busy="busy">
      <div class="workspace-heading"><div><h2 id="workspace-files-title" tabindex="-1">{{ t("files.title") }}</h2><p>{{ t("files.description") }}</p></div><ElButton :disabled="busy" @click="run(refresh)">{{ t("files.refresh") }}</ElButton></div>
      <p class="workspace-muted">{{ t("files.scope") }}</p><p class="workspace-muted">{{ t("files.limits") }}<span v-if="inventory"> · {{ workspaceSize(inventory.usage.bytes) }} / 64 MiB · {{ inventory.usage.files }} / 512</span></p>
      <nav class="workspace-breadcrumb" :aria-label="t('files.scope')"><ElButton :disabled="busy || !path" @click="browse('')">{{ t("files.root") }}</ElButton><ElButton :disabled="busy || !path" @click="browse(parentPath)">{{ t("files.up") }}</ElButton><code>/{{ path }}</code></nav>
      <form class="workspace-folder" @submit.prevent="mkdir"><label class="workspace-sr-only" for="workspace-folder-name">{{ t("files.folderName") }}</label><input id="workspace-folder-name" v-model="folderName" autocomplete="off" maxlength="120" :placeholder="t('files.folderName')" :disabled="busy"><ElButton native-type="submit" :disabled="busy || !folderName.trim()">{{ t("files.mkdir") }}</ElButton></form>
      <div class="workspace-upload"><label for="workspace-upload-input">{{ t("files.uploadTarget") }}</label><input id="workspace-upload-input" ref="fileInput" type="file" :aria-label="t('files.choose')" :disabled="busy" @change="choose"><div class="workspace-actions"><ElButton type="primary" :disabled="busy || !chosen" data-action="upload" @click="upload">{{ t("files.upload") }}</ElButton><ElButton v-if="uploading" data-action="upload-pause" @click="uploadController?.abort()">{{ t("files.pause") }}</ElButton></div><p class="workspace-muted">{{ t("files.resumeHint") }}</p><template v-if="chosen || received"><progress :value="received" :max="total || 1" :aria-label="t('files.uploading')"></progress><p class="workspace-muted" role="status">{{ t("files.progress", { received: workspaceSize(received), total: workspaceSize(total), percent }) }}</p></template></div>
      <details class="workspace-pending"><summary>{{ t("files.pendingTitle") }} ({{ pendingUploads.length }})</summary><p v-if="!pendingUploads.length" class="workspace-muted">{{ t("files.pendingEmpty") }}</p><ul v-else><li v-for="item in pendingUploads" :key="item.id"><span>{{ item.path }}<small>{{ workspaceSize(item.received) }} / {{ workspaceSize(item.size) }}</small></span><ElButton :disabled="busy" data-action="upload-cancel" @click="discardUpload(item)">{{ t("files.discardUpload") }}</ElButton></li></ul></details>
      <p v-if="error" class="error" role="alert">{{ error }}</p><p v-if="notice" class="success" role="status">{{ notice }}</p>
      <div class="workspace-actions workspace-selection"><span>{{ t("files.selected", { count: selected.length }) }}</span><ElButton :disabled="!selected.length" @click="selected = []">{{ t("files.clearSelection") }}</ElButton></div>
      <p v-if="inventory && !inventory.entries.length" class="workspace-empty">{{ t("files.empty") }}</p>
      <div v-else class="workspace-table"><table><thead><tr><th>{{ t("files.name") }}</th><th>{{ t("files.size") }}</th><th>{{ t("files.modified") }}</th><th>{{ t("files.actions") }}</th></tr></thead><tbody><tr v-for="entry in inventory?.entries" :key="entry.path" :data-file="entry.path"><td><label v-if="!entry.directory"><input v-model="selected" type="checkbox" :value="entry.path" :disabled="busy" :aria-label="`${t('files.select')} ${entry.name}`"><span>{{ entry.name }}</span></label><button v-else class="workspace-folder-link" :disabled="busy" @click="browse(entry.path)">{{ entry.name }}/</button></td><td>{{ entry.directory ? t("files.folder") : workspaceSize(entry.size) }}</td><td>{{ workspaceDate(entry.modifiedAt) }}</td><td class="workspace-actions"><ElButton v-if="entry.directory" :disabled="busy" @click="browse(entry.path)">{{ t("files.open") }}</ElButton><ElButton v-else :disabled="busy" @click="download(entry)">{{ t("files.download") }}</ElButton><ElButton :disabled="busy" data-action="file-trash" @click="confirmTrash(entry)">{{ t("files.trash") }}</ElButton></td></tr></tbody></table></div>
    </section>
    <section class="workspace-card" aria-labelledby="workspace-trash-title"><div class="workspace-heading"><div><h2 id="workspace-trash-title">{{ t("trash.title") }}</h2><p>{{ t("trash.description") }}</p></div><ElButton :disabled="busy || !trash.some(item => item.expiresAt <= Date.now())" @click="confirmPurge">{{ t("trash.purgeExpired") }}</ElButton></div><p v-if="!trash.length" class="workspace-empty">{{ t("trash.empty") }}</p><div v-else class="workspace-table"><table><thead><tr><th>{{ t("files.name") }}</th><th>{{ t("trash.kind") }}</th><th>{{ t("trash.expires") }}</th><th>{{ t("files.actions") }}</th></tr></thead><tbody><tr v-for="item in trash" :key="item.id" :data-trash="item.id"><td>{{ item.path }}<small>{{ workspaceDate(item.createdAt) }}</small></td><td>{{ t(item.kind === "restore" ? "trash.restoreKind" : "trash.deletedKind") }}</td><td>{{ workspaceDate(item.expiresAt) }}</td><td><ElButton :disabled="busy" :data-action="item.kind === 'restore' ? 'restore-undo' : 'trash-restore'" @click="confirmRestore(item)">{{ t(item.kind === "restore" ? "trash.rollback" : "trash.restore") }}</ElButton></td></tr></tbody></table></div></section>
    <div v-if="confirmation" class="workspace-confirm workspace-sticky-confirm" role="alertdialog" :aria-label="t('files.confirm')"><p>{{ confirmation.message }}</p><div class="workspace-actions"><ElButton :disabled="busy" @click="confirmation = undefined">{{ t("files.cancel") }}</ElButton><ElButton type="danger" :loading="busy" data-action="file-confirm" @click="confirmOperation">{{ t("files.confirm") }}</ElButton></div></div>
    <BackupRestore :auth="auth" :selected="selected" :refresh-key="backupRefresh" @unauthorized="emit('unauthorized')" @dirty-change="backupBusy = $event" @updated="backupUpdated" />
  </div>
</template>
