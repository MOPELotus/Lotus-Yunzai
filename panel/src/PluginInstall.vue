<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ElButton } from "element-plus";
import { panelFetch, type PanelAuth } from "./api.ts";
import { panelText as text } from "./i18n.ts";
interface Catalog { name: string; directory: string; revision: string; installed: boolean }
interface FileRow { path: string; status: string }
interface Preview { id?: string; name?: string; status: string; current?: string; candidate?: string; files: FileRow[]; total: number; hidden: number; offset?: number; limit?: number; expiresAt?: number }
interface Patch { path: string; patch: string; binary?: boolean; truncated?: boolean; hidden?: boolean }
const props = defineProps<{ auth: PanelAuth }>();
const emit = defineEmits<{ unauthorized: []; "dirty-change": [dirty: boolean] }>();
const catalog = ref<Catalog[]>([]), plugins = ref<{name:string}[]>([]), names = ref<string[]>([]), plugin = ref("");
const installAvailable = ref(false), updateAvailable = ref(false), busy = ref(false), error = ref(""), feedback = ref("");
const preview = ref<Preview>(), patch = ref<Patch>(), confirming = ref<"install" | "update">();
const visibleCatalog = computed(() => catalog.value.filter(item => !item.installed));
const statusText = (status: string) => {
  const known = ["ready", "current", "ahead", "diverged", "dirty", "unavailable", "checking", "building", "switching", "busy", "rejected", "failed", "queued", "storage-changed", "expired", "invalid", "stale", "not-found", "unapproved", "exists", "changed", "too-large", "unauthorized", "hidden"];
  return text(`PluginInstall.status.${known.includes(status) ? status : "failed"}`);
};
const lines = computed(() => patch.value?.patch.split("\n") ?? []);
let controller: AbortController | undefined;
async function request(path: string, method = "GET", body?: unknown): Promise<unknown> {
  controller = new AbortController();
  const response = await panelFetch(`${import.meta.env.BASE_URL}api/${path}`, props.auth, {
    method, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]),
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.status === 401 || response.status === 403) { emit("unauthorized"); throw new Error(text("PluginInstall.common.unauthorized")); }
  const value = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(response.status === 409 && value?.status === "expired" ? text("PluginInstall.expired") :
    response.status === 409 && value?.status === "changed" ? text("PluginInstall.common.conflict") : value?.status ? statusText(value.status) : text("PluginInstall.common.failed"));
  return value;
}
async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true; error.value = ""; feedback.value = "";
  try { await action(); } catch (reason) { error.value = reason instanceof Error ? reason.message : text("PluginInstall.common.failed"); }
  finally { busy.value = false; controller = undefined; }
}
async function load() {
  await run(async () => {
    const data = await request("plugin-install") as {catalog:Catalog[];plugins:{name:string}[];installAvailable:boolean;updateAvailable:boolean};
    if (!Array.isArray(data.catalog) || !Array.isArray(data.plugins)) throw new Error(text("PluginInstall.common.failed"));
    catalog.value = data.catalog; plugins.value = data.plugins;
    names.value = names.value.filter(name => data.catalog.some(item => item.name === name && !item.installed));
    if (!data.plugins.some(item => item.name === plugin.value)) plugin.value = data.plugins[0]?.name ?? "";
    installAvailable.value = data.installAvailable; updateAvailable.value = data.updateAvailable;
  });
}
async function check() {
  if (!plugin.value) return;
  preview.value = undefined; patch.value = undefined; confirming.value = undefined;
  await run(async () => { preview.value = await request(`plugin-update/${encodeURIComponent(plugin.value)}/check`, "POST") as Preview; });
}
async function files(offset: number) {
  if (!preview.value?.id) return;
  patch.value = undefined;
  await run(async () => { preview.value = await request(`plugin-update/${encodeURIComponent(plugin.value)}/files?${new URLSearchParams({ id: preview.value!.id!, offset: String(offset) })}`) as Preview; });
}
async function show(path: string) {
  if (!preview.value?.id) return;
  await run(async () => { patch.value = await request(`plugin-update/${encodeURIComponent(plugin.value)}/file?${new URLSearchParams({ id: preview.value!.id!, path })}`) as Patch; });
}
async function submit() {
  const mode = confirming.value;
  if (!mode || mode === "install" && !names.value.length || mode === "update" && !preview.value?.id) return;
  await run(async () => {
    await request(mode === "install" ? "plugin-install" : `plugin-update/${encodeURIComponent(plugin.value)}/apply`, "POST",
      mode === "install" ? { names: names.value } : { id: preview.value!.id });
    feedback.value = text("PluginInstall.queued"); confirming.value = undefined;
    if (mode === "install") names.value = [];
    else if (preview.value) preview.value.status = "queued";
  });
}
function changePlugin() { preview.value = undefined; patch.value = undefined; confirming.value = undefined; }
onMounted(load);
onBeforeUnmount(() => { controller?.abort(); });
</script>
<template>
  <section class="plugin-install" aria-labelledby="plugin-install-title" :aria-busy="busy">
    <div class="section-heading"><div><h1 id="plugin-install-title" tabindex="-1">{{ text('PluginInstall.title') }}</h1><p class="subtitle">{{ text('PluginInstall.subtitle') }}</p></div><ElButton :disabled="busy" @click="load">{{ text('PluginInstall.refresh') }}</ElButton></div>
    <p v-if="error" role="alert" class="error">{{ error }}</p><p v-if="feedback" role="status" class="success">{{ feedback }}</p>
    <section class="install-card"><h2>{{ text('PluginInstall.available') }}</h2>
      <p v-if="!visibleCatalog.length">{{ text('PluginInstall.empty') }}</p>
      <fieldset v-else :disabled="busy || !installAvailable"><legend>{{ text('PluginInstall.selected', {count:names.length}) }}</legend>
        <label v-for="item in visibleCatalog" :key="item.name" class="install-item"><input type="checkbox" v-model="names" :value="item.name" :disabled="names.length >= 16 && !names.includes(item.name)" /><span><strong>{{ item.name }}</strong><small>{{ item.directory }} · {{ item.revision.slice(0,12) }}</small></span></label>
      </fieldset>
      <ElButton type="primary" :disabled="busy || !installAvailable || !names.length" @click="confirming = 'install'">{{ text('PluginInstall.start') }}</ElButton>
    </section>
    <section class="install-card"><h2>{{ text('PluginInstall.updates') }}</h2>
      <div class="update-controls"><label>{{ text('PanelGit.plugin') }}<select v-model="plugin" :disabled="busy" @change="changePlugin"><option v-for="item in plugins" :key="item.name" :value="item.name">{{ item.name }}</option></select></label>
        <ElButton :disabled="busy || !plugin" @click="check">{{ text('PluginInstall.check') }}</ElButton></div>
      <template v-if="preview"><div class="preview-summary"><strong>{{ statusText(preview.status) }}</strong><code v-if="preview.current && preview.candidate">{{ preview.current.slice(0,12) }} → {{ preview.candidate.slice(0,12) }}</code>
          <ElButton type="primary" :disabled="busy || !updateAvailable || preview.status !== 'ready'" @click="confirming = 'update'">{{ text('PluginInstall.apply') }}</ElButton></div>
        <p v-if="preview.hidden" class="subtitle">{{ text('PluginInstall.hidden', {count:preview.hidden}) }}</p>
        <h3>{{ text('PluginInstall.files') }} ({{ preview.total }})</h3><p v-if="!preview.total">{{ text('PluginInstall.noFiles') }}</p>
        <div v-else class="diff-workspace"><div class="diff-files"><button v-for="item in preview.files" :key="item.path" :class="{selected:patch?.path === item.path}" :disabled="busy" @click="show(item.path)"><code>{{ item.status }}</code><span>{{ item.path }}</span></button>
            <div v-if="preview.total > (preview.limit ?? 100)" class="diff-pager"><ElButton :disabled="busy || !(preview.offset ?? 0)" @click="files(Math.max(0,(preview.offset ?? 0)-(preview.limit ?? 100)))">←</ElButton><span>{{ (preview.offset ?? 0)+1 }}–{{ Math.min(preview.total,(preview.offset ?? 0)+preview.files.length) }} / {{ preview.total }}</span><ElButton :disabled="busy || (preview.offset ?? 0)+preview.files.length >= preview.total" @click="files((preview.offset ?? 0)+(preview.limit ?? 100))">→</ElButton></div>
          </div><div class="diff-content"><template v-if="patch"><h4>{{ patch.path }}</h4><p v-if="patch.binary">{{ text('PluginInstall.binary') }}</p><p v-if="patch.truncated">{{ text('PluginInstall.truncated') }}</p><p v-if="patch.hidden">{{ text('PluginInstall.hidden',{count:1}) }}</p><pre v-if="patch.patch"><code><span v-for="(line,index) in lines" :key="index" :class="{'diff-add':line.startsWith('+'),'diff-delete':line.startsWith('-'),'diff-hunk':line.startsWith('@@')}">{{ line }}
</span></code></pre></template></div></div>
      </template>
    </section>
    <div v-if="confirming" class="install-confirm" role="alert"><p>{{ confirming === 'install' ? text('PluginInstall.confirm') : text('PluginInstall.applyConfirm',{name:plugin,revision:preview?.candidate?.slice(0,12) ?? ''}) }}</p><ElButton type="primary" :disabled="busy" :loading="busy" @click="submit">{{ confirming === 'install' ? text('PluginInstall.start') : text('PluginInstall.apply') }}</ElButton><ElButton :disabled="busy" @click="confirming = undefined">{{ text('PluginInstall.cancel') }}</ElButton></div>
  </section>
</template>
<style scoped>
.install-card{margin:1.25rem 0;border:1px solid var(--border,#d6dce7);border-radius:12px;padding:1.25rem;min-width:0}.install-card h2{margin-top:0}.install-card fieldset{border:0;padding:0;margin:0 0 1rem;display:grid;gap:.5rem}.install-item{display:flex;gap:.6rem;padding:.6rem .2rem;align-items:center}.install-item small{display:block;color:#67768d;margin-top:.25rem}.update-controls,.preview-summary{display:flex;gap:1rem;align-items:end;flex-wrap:wrap}.update-controls label{display:grid;gap:.4rem;min-width:15rem}.update-controls select{padding:.6rem;border:1px solid #bdc8d9;border-radius:7px;background:var(--surface,#fff);color:inherit;font:inherit}.preview-summary{margin-top:1.2rem;align-items:center}.preview-summary code{overflow-wrap:anywhere}.diff-workspace{display:grid;grid-template-columns:minmax(13rem,30%) minmax(0,1fr);border:1px solid #d6dce7;border-radius:8px;overflow:hidden}.diff-files{background:#f5f7fb;min-width:0}.diff-files>button{width:100%;text-align:left;display:flex;gap:.65rem;border:0;border-bottom:1px solid #e0e5ed;background:transparent;padding:.75rem;cursor:pointer;color:#273a55}.diff-files>button.selected{background:#dceafb}.diff-files>button span{overflow-wrap:anywhere;min-width:0}.diff-content{min-width:0;max-height:40rem;overflow:auto;padding:.8rem}.diff-content h4{margin:0 0 .8rem;overflow-wrap:anywhere}.diff-content pre{font:12px/1.65 ui-monospace,SFMono-Regular,monospace;margin:0;tab-size:2}.diff-content pre span{display:block;min-width:max-content}.diff-add{background:#e8f6e9;color:#14682b}.diff-delete{background:#fff0f0;color:#a92727}.diff-hunk{color:#2156a6;background:#eef4fc}.diff-pager{display:flex;align-items:center;justify-content:center;gap:.3rem;padding:.6rem;font-size:.8rem}.install-confirm{padding:1.25rem;border:1px solid #4c84cb;border-radius:12px}.success{color:#16804a}@media(max-width:700px){.diff-workspace{grid-template-columns:minmax(0,1fr)}.diff-files{max-height:15rem;overflow:auto}.diff-content{max-height:30rem}.install-card{padding:.9rem}.update-controls label{min-width:0;width:100%}}
</style>
