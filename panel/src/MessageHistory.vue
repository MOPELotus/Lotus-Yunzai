<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { CredentialsError, type PanelAuth } from "./api.ts";
import { historyRequest, readMessageHistory, type HistoryPart, type HistoryRow, type HistorySnapshot } from "./message-history-api.ts";
import { messageHistoryText as t } from "./message-history-text.ts";
const props = defineProps<{ auth: PanelAuth }>();
const emit = defineEmits<{ unauthorized: [] }>();
const snapshot = shallowRef<HistorySnapshot>();
const error = ref(""), notice = ref(""), query = ref(""), kind = ref(""), conversation = ref("");
const busy = ref(false), privateDraft = ref(false), pendingRepeat = shallowRef<HistoryRow>();
const media = ref<Record<string, { url?: string; busy?: boolean; error?: string }>>({});
let current: AbortController | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let sequence = 0;
const lifetime = new AbortController();
const date = (value: number) => new Date(value).toLocaleString();
const label = (part: HistoryPart) => t(["text", "image", "audio", "video", "file", "mention", "face", "reply", "node", "markdown", "json", "xml", "location", "share", "dice", "rps"].includes(part.type) ? part.type : "unknown");
const target = (row: HistoryRow) => { const item = snapshot.value?.conversations.find(item => item.key === row.conversation);
  return `${row.adapter} · ${row.account} · ${t(row.kind)} ${item?.id ?? row.sender}`; };
function flatten(parts: HistoryPart[], depth = 0): { part: HistoryPart; depth: number }[] {
  return parts.flatMap(part => [{ part, depth }, ...(part.children && depth < 4 ? flatten(part.children, depth + 1) : [])]);
}
const rows = computed(() => snapshot.value?.rows.map(row => ({ row, parts: flatten(row.parts) })) ?? []);
function failed(cause: unknown) { if (cause instanceof CredentialsError) { releaseMedia(); emit("unauthorized"); }
  else if (!lifetime.signal.aborted) error.value = cause instanceof Error ? cause.message : t("requestFailed"); }
function releaseMedia(keep = new Set<string>()) {
  for (const [id, item] of Object.entries(media.value)) if (!keep.has(id)) { if (item.url) URL.revokeObjectURL(item.url); delete media.value[id]; }
}
async function load(page = 1) {
  current?.abort(); const active = new AbortController(); current = active;
  const id = ++sequence;
  const params = new URLSearchParams({ page: String(page), q: query.value, kind: kind.value, conversation: conversation.value });
  busy.value = true; error.value = "";
  try {
    const data = await readMessageHistory(props.auth, params, AbortSignal.any([active.signal, lifetime.signal]));
    if (id !== sequence || active.signal.aborted) return;
    snapshot.value = data; privateDraft.value = data.includePrivate;
    releaseMedia(new Set(data.rows.flatMap(row => flatten(row.parts).map(({ part }) => part.mediaId ?? ""))));
    clearTimeout(expiryTimer);
    if (data.enabled && data.expiresAt > Date.now()) expiryTimer = setTimeout(() => { releaseMedia(); void load(); }, data.expiresAt - Date.now() + 20);
  } catch (cause) { if (!active.signal.aborted) failed(cause); }
  finally { if (id === sequence) busy.value = false; }
}
function search() { clearTimeout(searchTimer); searchTimer = setTimeout(() => void load(), 250); }
async function recording(enabled: boolean) {
  if (!snapshot.value || busy.value) return;
  busy.value = true; error.value = ""; notice.value = "";
  try { await historyRequest(props.auth, "/recording", { body: { enabled, includePrivate: privateDraft.value, previous: snapshot.value.revision }, signal: lifetime.signal });
    pendingRepeat.value = undefined; releaseMedia(); await load(); }
  catch (cause) { failed(cause); } finally { busy.value = false; }
}
async function clear() {
  if (!snapshot.value || busy.value) return;
  busy.value = true;
  try { await historyRequest(props.auth, "/clear", { body: { previous: snapshot.value.revision }, signal: lifetime.signal });
    pendingRepeat.value = undefined; releaseMedia(); await load(); }
  catch (cause) { failed(cause); } finally { busy.value = false; }
}
async function repeat() {
  const row = pendingRepeat.value; if (!row || busy.value) return;
  busy.value = true; error.value = ""; notice.value = "";
  try { const response = await historyRequest(props.auth, "/repeat", { body: { id: row.id, confirm: true, requestId: crypto.randomUUID() }, signal: lifetime.signal });
    const result = await response.json() as { result?: string };
    if (result.result === "confirmed") { notice.value = t("repeated"); pendingRepeat.value = undefined; }
    else error.value = t("rejected"); }
  catch (cause) { failed(cause); } finally { busy.value = false; }
}
async function loadMedia(row: HistoryRow, part: HistoryPart) {
  const id = part.mediaId; if (!id || media.value[id]?.busy || media.value[id]?.url) return;
  const state = { busy: true } as { busy: boolean; url?: string; error?: string }; media.value[id] = state;
  try { const response = await historyRequest(props.auth, `/media/${row.id}/${id}`, { signal: lifetime.signal });
    const blob = await response.blob();
    if (lifetime.signal.aborted || !snapshot.value?.rows.some(item => item.id === row.id) || !media.value[id]) return;
    const url = URL.createObjectURL(blob); media.value[id] = { url };
    if (part.type === "file") { const anchor = document.createElement("a"); anchor.href = url; anchor.download = part.name ?? "attachment"; anchor.click(); }
  } catch (cause) { if (cause instanceof CredentialsError) failed(cause); else media.value[id] = { error: cause instanceof Error ? cause.message : t("mediaError") }; }
}
onMounted(() => void load());
onBeforeUnmount(() => { sequence++; lifetime.abort(); current?.abort(); clearTimeout(searchTimer); clearTimeout(expiryTimer); releaseMedia(); });
</script>

<template>
  <section class="message-history" aria-labelledby="message-history-title" :aria-busy="busy">
    <header class="history-header"><div><h2 id="message-history-title" tabindex="-1">{{ t('title') }}</h2><p>{{ t('intro') }}</p></div>
      <span class="record-state" :class="{ recording: snapshot?.enabled }">{{ t(snapshot?.enabled ? 'recording' : 'stopped') }}</span></header>
    <div class="history-controls">
      <label><input v-model="privateDraft" type="checkbox" :disabled="busy || snapshot?.enabled"> {{ t('includePrivate') }}</label>
      <button type="button" :disabled="busy || !snapshot" @click="recording(!snapshot?.enabled)">{{ t(snapshot?.enabled ? 'stop' : 'enable') }}</button>
      <button type="button" :disabled="busy" @click="load(snapshot?.page)">{{ t('refresh') }}</button>
      <button type="button" :disabled="busy || !snapshot?.count" @click="clear">{{ t('clear') }}</button>
    </div>
    <p class="history-privacy">{{ t('privacy') }} <span v-if="snapshot?.enabled">{{ t('expires') }}：{{ date(snapshot.expiresAt) }}</span></p>
    <form class="history-filters" @submit.prevent="load()">
      <input v-model="query" type="search" :placeholder="t('search')" :aria-label="t('search')" maxlength="200" @input="search">
      <select v-model="kind" :aria-label="t('kind')" @change="load()"><option value="">{{ t('allKinds') }}</option><option v-for="item in ['group','private','channel','temporary']" :key="item" :value="item">{{ t(item) }}</option></select>
      <select v-model="conversation" :aria-label="t('conversation')" @change="load()"><option value="">{{ t('allConversations') }}</option><option v-for="item in snapshot?.conversations" :key="item.key" :value="item.key">{{ item.adapter }} · {{ item.account }} · {{ t(item.kind) }} {{ item.id }}</option></select>
    </form>
    <p v-if="error" role="alert" class="history-error">{{ error }}</p><p v-if="notice" role="status" class="history-success">{{ notice }}</p>
    <div v-if="pendingRepeat" role="alertdialog" aria-modal="false" class="repeat-confirm" :aria-label="t('repeatConfirm')"><p>{{ t('repeatPrompt', { target: target(pendingRepeat) }) }}</p><button type="button" :disabled="busy" @click="repeat">{{ t('repeatConfirm') }}</button><button type="button" :disabled="busy" @click="pendingRepeat = undefined">{{ t('cancel') }}</button></div>
    <p v-if="!rows.length" class="history-empty">{{ t(busy ? 'loading' : 'empty') }}</p>
    <ol v-else class="message-list">
      <li v-for="{row, parts} in rows" :key="row.id" class="message-row">
        <div class="message-meta"><strong>{{ row.senderName || row.sender }}</strong><span v-if="row.senderName">{{ row.sender }}</span><time :datetime="new Date(row.timestamp).toISOString()">{{ date(row.timestamp) }}</time></div>
        <div class="message-target">{{ target(row) }}</div>
        <div class="message-content"><div class="message-bubble">
          <div v-for="({part,depth}, index) in parts" :key="index" class="message-part" :style="{ marginInlineStart: `${depth * 16}px` }">
            <span v-if="part.type === 'text'" class="message-text">{{ part.text }}</span>
            <template v-else><span class="message-type">{{ label(part) }}</span><span v-if="part.type === 'mention'"> @{{ part.text }}</span><span v-else-if="part.text" class="message-text"> {{ part.text }}</span><span v-if="part.name"> {{ part.name }}</span>
              <template v-if="['audio','image','video','file'].includes(part.type)">
                <button v-if="part.mediaId && !media[part.mediaId]?.url" type="button" :disabled="media[part.mediaId]?.busy" @click="loadMedia(row, part)">{{ t(media[part.mediaId]?.busy ? 'loading' : part.type === 'audio' ? 'loadAudio' : part.type === 'image' ? 'loadImage' : part.type === 'video' ? 'loadVideo' : 'loadFile') }}</button>
                <span v-else-if="!part.mediaId" class="attachment-unavailable">{{ t('attachmentUnavailable') }}</span>
                <audio v-if="part.type === 'audio' && part.mediaId && media[part.mediaId]?.url" :src="media[part.mediaId]?.url" controls preload="metadata" :aria-label="t('audio')" />
                <img v-if="part.type === 'image' && part.mediaId && media[part.mediaId]?.url" :src="media[part.mediaId]?.url" :alt="part.name || t('image')" loading="lazy">
                <video v-if="part.type === 'video' && part.mediaId && media[part.mediaId]?.url" :src="media[part.mediaId]?.url" controls preload="metadata" :aria-label="t('video')" />
                <a v-if="part.type === 'file' && part.mediaId && media[part.mediaId]?.url" :href="media[part.mediaId]?.url" :download="part.name || 'attachment'">{{ t('loadFile') }}</a>
                <span v-if="part.mediaId && media[part.mediaId]?.error" role="alert" class="history-error">{{ media[part.mediaId]?.error }}</span>
              </template>
              <details v-if="part.details"><summary>{{ t('showDetails') }}</summary><pre>{{ part.details }}</pre></details>
            </template>
          </div>
        </div><button class="repeat-button" type="button" :aria-label="t('repeat')" :title="t(row.repeatable ? 'repeat' : 'repeatUnavailable')" :disabled="busy || !row.repeatable" @click="pendingRepeat = row">+1</button></div>
        <details class="message-source"><summary>{{ t('source') }}</summary><dl><dt>{{ t('messageId') }}</dt><dd>{{ row.messageId }}</dd><dt>{{ t('sender') }}</dt><dd>{{ row.sender }}</dd><dt>{{ t('recordedAt') }}</dt><dd>{{ date(row.timestamp) }}</dd></dl></details>
      </li>
    </ol>
    <nav class="history-pagination" :aria-label="t('title')"><span>{{ t('count', {count: snapshot?.count ?? 0}) }}</span><button type="button" :disabled="busy || !snapshot || snapshot.page <= 1" @click="load((snapshot?.page ?? 1) - 1)">{{ t('previous') }}</button><span>{{ t('page', {page: snapshot?.page ?? 1}) }} / {{ snapshot?.pages ?? 1 }}</span><button type="button" :disabled="busy || !snapshot || snapshot.page >= snapshot.pages" @click="load((snapshot?.page ?? 1) + 1)">{{ t('next') }}</button></nav>
  </section>
</template>

<style scoped>
.message-history{max-width:1080px;margin:0 auto;color:#243147}.history-header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.history-header h2{margin:0 0 10px;font-size:25px}.history-header p,.history-privacy{color:#607087;font-size:14px;line-height:1.6}.record-state{padding:6px 12px;border-radius:20px;background:#e8edf3;color:#57677c;font-size:13px;white-space:nowrap}.record-state.recording{background:#dcf6e9;color:#147249}.history-controls,.history-filters,.history-pagination{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.history-controls label{font-size:14px;margin-right:6px}.history-controls button,.history-filters input,.history-filters select,.history-pagination button,.message-part button,.repeat-confirm button{border:1px solid #cbd5e1;border-radius:7px;background:#fff;color:#30455f;padding:8px 12px;font:inherit;font-size:13px}.history-controls button:first-of-type{background:#2766bd;border-color:#2766bd;color:#fff}button{cursor:pointer}button:disabled{opacity:.5;cursor:default}.history-filters{padding:18px 0;border-block:1px solid #e1e7ef}.history-filters input{flex:1;min-width:200px}.history-filters select{max-width:320px}.history-privacy span{display:block}.history-error{color:#b9323f}.history-success{color:#177b53}.repeat-confirm{border:1px solid #95b8e7;border-radius:9px;background:#edf5ff;padding:12px 16px;margin-top:15px}.repeat-confirm button{margin-right:8px}.history-empty{padding:65px 20px;text-align:center;color:#8491a3}.message-list{list-style:none;padding:0;margin:0}.message-row{padding:22px 0;border-bottom:1px solid #e6ebf1}.message-meta{display:flex;gap:9px;align-items:center;flex-wrap:wrap;font-size:13px}.message-meta strong{font-size:14px}.message-meta span,.message-meta time,.message-target{color:#78879b}.message-meta time{margin-left:auto}.message-target{font-size:12px;margin:6px 0 9px}.message-content{display:flex;gap:9px;align-items:center}.message-bubble{max-width:calc(100% - 58px);min-width:160px;padding:12px 15px;background:#f1f5fa;border:1px solid #e0e7f0;border-radius:3px 13px 13px 13px}.message-part{font-size:14px;line-height:1.6;overflow-wrap:anywhere}.message-part+.message-part{margin-top:7px}.message-text{white-space:pre-wrap}.message-type{display:inline-block;font-size:12px;line-height:1.5;background:#e0e8f3;color:#4c6686;padding:1px 6px;border-radius:4px;margin-right:5px}.message-part audio{display:block;width:310px;max-width:100%;height:44px;margin-top:8px}.message-part img,.message-part video{display:block;max-width:100%;max-height:320px;margin-top:9px;border-radius:5px}.message-part pre{white-space:pre-wrap;font-size:12px;max-height:240px;overflow:auto}.message-part summary,.message-source summary{cursor:pointer;color:#6e8096;font-size:12px}.repeat-button{padding:6px 9px;border-radius:8px;border:1px solid #c5d5e8;background:#fff;color:#2b64ad;font-weight:600;flex-shrink:0}.attachment-unavailable{font-size:12px;color:#8693a3}.message-source{margin-top:7px}.message-source dl{display:grid;grid-template-columns:100px 1fr;font-size:12px;color:#68788d}.message-source dd{margin:0;overflow-wrap:anywhere}.history-pagination{justify-content:flex-end;padding-top:20px;font-size:13px}.history-pagination>span:first-child{margin-right:auto}@media(max-width:640px){.history-header{display:block}.record-state{display:inline-block;margin:0 0 12px}.history-filters>*{width:100%;max-width:none!important}.message-meta time{margin-left:0}.message-bubble{min-width:0}.history-controls label{width:100%}}
</style>
