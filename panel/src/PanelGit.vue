<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElButton } from "element-plus";
import { panelFetch, type PanelAuth } from "./api.ts";
import { panelText as text } from "./i18n.ts";
interface Remote { name: string; fetchUrl: string; pushUrl: string; fetchHidden: boolean; pushHidden: boolean; tracking: boolean; editable: boolean }
interface Snapshot { revision: string; remotes: Remote[] }
const props = defineProps<{ auth: PanelAuth }>();
const emit = defineEmits<{ unauthorized: []; "dirty-change": [dirty: boolean] }>();
const plugins = ref<{name: string}[]>([]), plugin = ref(""), selected = ref("");
const saved = ref<Snapshot>(), original = ref<string>(), remoteName = ref(""), fetchUrl = ref(""), pushUrl = ref("");
const inheritPush = ref(false);
const busy = ref(false), error = ref(""), feedback = ref(""), removing = ref(false);
const activeRemote = computed(() => saved.value?.remotes.find(remote => remote.name === original.value));
const dirty = computed(() => saved.value !== undefined && (original.value === undefined ? Boolean(remoteName.value || fetchUrl.value || pushUrl.value) :
  remoteName.value !== original.value || fetchUrl.value !== activeRemote.value?.fetchUrl || pushUrl.value !== activeRemote.value?.pushUrl || inheritPush.value));
const valid = computed(() => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(remoteName.value) &&
  (Boolean(fetchUrl.value) || Boolean(activeRemote.value?.fetchHidden)) && (activeRemote.value?.editable ?? true));
let controller: AbortController | undefined;
watch(dirty, value => emit("dirty-change", value));
function choose(name: string) {
  selected.value = name; removing.value = false; inheritPush.value = false;
  const remote = saved.value?.remotes.find(remote => remote.name === name);
  original.value = remote?.name; remoteName.value = remote?.name ?? "";
  fetchUrl.value = remote?.fetchUrl ?? ""; pushUrl.value = remote?.pushUrl ?? "";
}
async function request(path: string, method = "GET", body?: unknown): Promise<unknown> {
  controller = new AbortController();
  const response = await panelFetch(`${import.meta.env.BASE_URL}api/plugin-git${path}`, props.auth, {
    method, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.status === 401 || response.status === 403) { emit("unauthorized"); throw new Error(text("PluginInstall.common.unauthorized")); }
  if (!response.ok) throw new Error(text(response.status === 409 ? "PluginInstall.common.conflict" : "PluginInstall.common.failed"));
  return response.json();
}
async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true; error.value = ""; feedback.value = "";
  try { await action(); } catch (reason) { error.value = reason instanceof Error ? reason.message : text("PluginInstall.common.failed"); }
  finally { busy.value = false; controller = undefined; }
}
async function load() {
  await run(async () => {
    if (!plugins.value.length) {
      const data = await request("") as { plugins: {name:string}[] };
      if (!Array.isArray(data.plugins)) throw new Error(text("PluginInstall.common.failed"));
      plugins.value = data.plugins; plugin.value ||= data.plugins[0]?.name ?? "";
    }
    saved.value = undefined;
    if (plugin.value) {
      const data = await request(`/${encodeURIComponent(plugin.value)}`) as Snapshot;
      if (!Array.isArray(data.remotes) || !/^[a-f0-9]{64}$/u.test(data.revision)) throw new Error(text("PluginInstall.common.failed"));
      saved.value = data; choose(data.remotes[0]?.name ?? "");
    }
  });
}
async function save(remove = false) {
  await run(async () => {
    const body = remove ? { revision: saved.value?.revision, name: original.value } : {
      revision: saved.value?.revision, name: remoteName.value, originalName: original.value,
      ...(fetchUrl.value || !activeRemote.value?.fetchHidden ? { fetchUrl: fetchUrl.value } : {}),
      ...(inheritPush.value ? { pushUrl: "" } : pushUrl.value || !activeRemote.value?.pushHidden ? { pushUrl: pushUrl.value } : {}),
    };
    const data = await request(`/${encodeURIComponent(plugin.value)}`, remove ? "DELETE" : "PUT", body) as Snapshot;
    saved.value = data; choose(remove ? data.remotes[0]?.name ?? "" : remoteName.value);
    feedback.value = text("PanelGit.saved");
  });
}
onMounted(load);
onBeforeUnmount(() => { controller?.abort(); });
</script>
<template>
  <section class="panel-git" aria-labelledby="panel-git-title" :aria-busy="busy">
    <div class="section-heading"><div><h1 id="panel-git-title" tabindex="-1">{{ text('PanelGit.title') }}</h1><p class="subtitle">{{ text('PanelGit.subtitle') }}</p></div>
      <ElButton :disabled="busy || dirty" @click="load">{{ text('PluginInstall.refresh') }}</ElButton></div>
    <p v-if="error" class="error" role="alert">{{ error }}</p><p v-if="feedback" class="success" role="status">{{ feedback }}</p>
    <p v-if="!busy && !plugins.length">{{ text('PanelGit.noPlugins') }}</p>
    <div v-if="plugins.length" class="git-selectors">
      <label>{{ text('PanelGit.plugin') }}<select v-model="plugin" :disabled="busy || dirty" @change="load"><option v-for="item in plugins" :key="item.name" :value="item.name">{{ item.name }}</option></select></label>
      <label v-if="saved">{{ text('PanelGit.remote') }}<select :value="selected" :disabled="busy || dirty" @change="choose(($event.target as HTMLSelectElement).value)"><option v-for="remote in saved.remotes" :key="remote.name" :value="remote.name">{{ remote.name }}</option><option value="">{{ text('PanelGit.add') }}</option></select></label>
    </div>
    <form v-if="saved" class="git-editor" @submit.prevent="save()">
      <fieldset :disabled="busy"><legend>{{ original ? text('PanelGit.remote') : text('PanelGit.add') }}</legend>
        <label>{{ text('PanelGit.name') }}<input v-model="remoteName" maxlength="128" autocomplete="off" spellcheck="false" :disabled="activeRemote?.editable === false" /></label>
        <label>{{ text('PanelGit.fetch') }}<input v-model="fetchUrl" type="text" maxlength="2048" autocomplete="off" spellcheck="false" :placeholder="activeRemote?.fetchHidden ? text('PanelGit.keep') : 'https://github.com/owner/repository.git'" :disabled="activeRemote?.editable === false" /></label>
        <label>{{ text('PanelGit.push') }}<input v-model="pushUrl" type="text" maxlength="2048" autocomplete="off" spellcheck="false" :placeholder="activeRemote?.pushHidden ? text('PanelGit.keep') : text('PanelGit.inherit')" :disabled="activeRemote?.editable === false" /></label>
        <label v-if="activeRemote?.pushHidden || activeRemote?.pushUrl" class="inherit-push"><input v-model="inheritPush" type="checkbox" />{{ text('PanelGit.inheritAction') }}</label>
        <p v-if="activeRemote?.fetchHidden || activeRemote?.pushHidden" class="subtitle">{{ text('PanelGit.privateUrl') }}</p><p class="subtitle">{{ text('PanelGit.urlHint') }}</p><p class="subtitle">{{ text('PanelGit.repositoryHint') }}</p>
        <div class="git-actions"><ElButton type="primary" native-type="submit" :disabled="!dirty || !valid" :loading="busy">{{ text('PanelGit.save') }}</ElButton>
          <ElButton :disabled="!dirty" @click="choose(original ?? '')">{{ text('PluginInstall.cancel') }}</ElButton>
          <ElButton v-if="original" type="danger" :disabled="activeRemote?.tracking || dirty" @click="removing = !removing">{{ text('PanelGit.remove') }}</ElButton></div>
      </fieldset>
    </form>
    <div v-if="removing" class="git-confirm" role="alert"><p>{{ text('PanelGit.confirmRemove', { name: original ?? '' }) }}</p><ElButton type="danger" :disabled="busy" @click="save(true)">{{ text('PanelGit.remove') }}</ElButton><ElButton :disabled="busy" @click="removing = false">{{ text('PluginInstall.cancel') }}</ElButton></div>
  </section>
</template>
<style scoped>
.git-selectors,.git-actions{display:flex;gap:1rem;flex-wrap:wrap}.git-selectors label{min-width:12rem;flex:1}.git-editor{margin-top:1.5rem}.git-editor fieldset{border:1px solid var(--border,#d6dce7);border-radius:12px;padding:1.2rem;display:grid;gap:1rem}.panel-git label{display:grid;gap:.4rem}.panel-git input,.panel-git select{box-sizing:border-box;min-width:0;width:100%;padding:.65rem .75rem;border:1px solid #bdc8d9;border-radius:7px;background:var(--surface,#fff);color:inherit;font:inherit}.git-confirm{margin-top:1rem;padding:1rem;border:1px solid #c45555;border-radius:9px}.success{color:#16804a}.git-actions{margin-top:.4rem}.panel-git .inherit-push{display:flex;align-items:center;gap:.6rem}.panel-git .inherit-push input{width:auto}
</style>
