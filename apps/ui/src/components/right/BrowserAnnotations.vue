<script setup lang="ts">
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import {
  IconAdjustmentsHorizontal, IconCheck, IconEye, IconEyeOff, IconFocusCentered, IconGripVertical,
  IconLayoutSidebarRight, IconMicrophone, IconRefresh, IconSquare, IconTrash, IconX,
} from "@tabler/icons-vue";
import { useElementSize } from "@vueuse/core";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { BrowserElementRef, BrowserAnnotationFrame } from "@vela/shared";
import { useBrowserOverlayGuard } from "@/composables/useBrowserOverlayGuard";
import { useVoiceInput } from "@/composables/useSystemAbilities";
import { elementLabel, formatElementDetail, type BrowserAnnotation } from "@/lib/browser-element";
import { useBrowserStore } from "@/stores/browser";

const browser = useBrowserStore();
const { t } = useI18n();
const frame = computed(() => browser.annotationFrame);
const surface = ref<HTMLElement>();
const input = ref<InstanceType<typeof Textarea>>();
const bar = ref<HTMLElement>();
const { width, height } = useElementSize(surface);
const size = useElementSize(bar, { width: 342, height: 40 }, { box: "border-box" });
const editor = ref<HTMLElement>();
const editorSize = useElementSize(editor, { width: 294, height: 44 }, { box: "border-box" });
const selected = ref<number>();
const editing = computed(() => browser.annotations.find(item => item.id === selected.value));
const review = ref(false);
const hidden = ref(false);
const details = ref(false);
const clearing = ref(false);
const stale = ref(false);
const loading = ref(false);
const outline = ref<BrowserElementRef["rect"]>();
const savedCount = computed(() => browser.annotations.filter(item => item.note.trim() && item.id !== selected.value).length);
const ready = computed(() => savedCount.value > 0 && savedCount.value === browser.annotations.length && !loading.value);
const { supported, active, phase, message, partialText, duration, start, finish, cancel } = useVoiceInput(text => {
  if (editing.value) editing.value.note = (editing.value.note + text).slice(0, 2000);
  void focusInput();
});

// 评论、麦克风与发送始终由可信渲染层持有，网页只能提供画面和元素描述。
useBrowserOverlayGuard(true);
let sequence = 0;
let pendingWheel = 0;
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
onMounted(() => { if (!editing.value) surface.value?.focus(); });
onBeforeUnmount(() => {
  sequence++;
  clearTimeout(hoverTimer);
  cancel();
  browser.annotationFrame = null;
});

async function focusInput() {
  await nextTick();
  input.value?.focus();
}
function edit(id?: number) {
  cancel();
  selected.value = id;
  review.value = details.value = clearing.value = false;
  outline.value = undefined;
  if (id) void focusInput();
  else surface.value?.focus();
}
watch(() => browser.annotations.at(-1)?.id, id => {
  if (id && !browser.annotations.at(-1)?.note.trim()) edit(id);
}, { immediate: true });

function remove(id: number) {
  const index = browser.annotations.findIndex(item => item.id === id);
  if (index !== -1) browser.annotations.splice(index, 1);
  if (selected.value === id || !browser.annotations.length) edit();
}
function save() {
  if (!editing.value?.note.trim() || active.value) return;
  editing.value.note = editing.value.note.trim();
  edit();
}
function dismiss() {
  if (active.value) return cancel();
  if (details.value) details.value = false;
  else if (review.value || clearing.value) review.value = clearing.value = false;
  else if (editing.value) {
    if (editing.value.note.trim()) save();
    else remove(editing.value.id);
  } else close();
}
function close() {
  if (editing.value && !editing.value.note.trim()) remove(editing.value.id);
  void browser.stopAnnotate();
}
function clear() {
  if (!clearing.value) {
    clearing.value = true;
    review.value = false;
    return;
  }
  browser.annotations.splice(0);
  edit();
}
function invalidateHover() {
  clearTimeout(hoverTimer);
  outline.value = undefined;
  if (!loading.value) sequence++;
}
async function hit(event: MouseEvent, preview: boolean) {
  const current = frame.value;
  if (!current || !surface.value || loading.value || editing.value || review.value || clearing.value) return;
  const box = surface.value.getBoundingClientRect();
  const x = (event.clientX - box.left) / box.width;
  const y = (event.clientY - box.top) / box.height;
  const request = ++sequence;
  if (!preview) loading.value = true;
  try {
    const result = await window.vela?.browser.annotationHit({ pageId: current.pageId, url: current.url, x, y, preview });
    if (request !== sequence || current !== frame.value) return;
    outline.value = result?.rect;
    if (!result) {
      if (!preview) stale.value = true;
      return;
    }
    if (preview) return;
    stale.value = hidden.value = false;
    const rect = result.rect;
    const w = current.viewportWidth, h = current.viewportHeight;
    // 模型与旧版元素标签都使用 CSS 像素，只有本地预览使用归一化坐标。
    result.rect = { x: Math.round(rect.x*w), y: Math.round(rect.y*h),
      width: Math.round(rect.width*w), height: Math.round(rect.height*h) };
    const id = browser.addAnnotation(result, { pageId: current.pageId, url: current.url, x, top: y*h + current.scrollY });
    edit(id);
  } catch {
    if (request === sequence) stale.value = true;
  } finally {
    if (!preview) loading.value = false;
  }
}
function hover(event: MouseEvent) {
  if (hoverTimer || loading.value || editing.value) return;
  hoverTimer = setTimeout(() => {
    hoverTimer = undefined;
    void hit(event, true);
  }, 36);
}
function resumePicking() {
  edit();
  hidden.value = false;
  if (frame.value) void refresh();
  else void browser.startAnnotate();
}
function select(event: MouseEvent) {
  invalidateHover();
  if (editing.value || review.value || clearing.value) return dismiss();
  void hit(event, false);
}
async function refresh(delta = 0) {
  pendingWheel += delta;
  if (loading.value || !frame.value || editing.value) return;
  invalidateHover();
  loading.value = true;
  try {
    do {
      const previous: BrowserAnnotationFrame = frame.value;
      const scrollY = pendingWheel;
      pendingWheel = 0;
      const next = await window.vela!.browser.annotationFrame({ pageId: previous.pageId, url: previous.url, scrollY });
      if (previous !== frame.value) return;
      browser.annotationFrame = next;
      stale.value = false;
    } while (pendingWheel);
  } catch {
    stale.value = true;
  } finally {
    loading.value = false;
  }
}
function wheel(event: WheelEvent) {
  if (event.deltaY && !editing.value) void refresh(event.deltaY * (event.deltaMode === 1 ? 16 : 1));
}
const clamp = (v: number, max: number, min = 6) => Math.max(min, Math.min(v, max - min));
function point(item: BrowserAnnotation) {
  const a = item.anchor;
  if (!a || !frame.value || a.pageId !== frame.value.pageId || a.url !== frame.value.url) return;
  const y = (a.top - frame.value.scrollY) / frame.value.viewportHeight;
  if (y < 0 || y > 1) return;
  return { x: clamp(a.x * width.value, width.value, 14), y: clamp(y * height.value, height.value, 14) };
}
const pins = computed(() => browser.annotations.map((item, index) => ({ item, index, pos: point(item) })));
const editorStyle = computed(() => {
  const anchor = editing.value && point(editing.value);
  const w = Math.min(294, width.value - 12);
  const x = anchor ? anchor.x + 12 + w <= width.value - 6 ? anchor.x + 12 : anchor.x - w - 12 : (width.value-w)/2;
  const h = Math.max(44, editorSize.height.value);
  let y = anchor ? anchor.y - 22 : (height.value - h)/2;
  const left = clamp(x, width.value - w);
  if (anchor && left < anchor.x + 10 && left + w > anchor.x - 10) y += y > height.value - h - 56 ? 6 - h : 38;
  return { left: left + "px", top: clamp(y, height.value - h) + "px" };
});

const offset = ref<{ x: number; y: number }>();
const position = computed(() => {
  const dx = width.value - size.width.value, dy = height.value - size.height.value;
  return { x: clamp(offset.value?.x ?? dx/2, dx), y: clamp(offset.value?.y ?? dy-16, dy) };
});
let drag: { x: number; y: number } | undefined;
function startDrag(event: PointerEvent) {
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  drag = { x: event.clientX - position.value.x, y: event.clientY - position.value.y };
}
function move(event: PointerEvent) {
  if (drag) offset.value = { x: event.clientX - drag.x, y: event.clientY - drag.y };
}
</script>

<template>
  <section ref="surface" class="annotations absolute inset-0 overflow-hidden outline-none" tabindex="-1"
    @keydown.esc.stop="!$event.isComposing && dismiss()">
    <img v-if="frame" :src="frame.image" alt="" draggable="false" class="absolute inset-0 size-full cursor-crosshair select-none"
      @mousemove="hover" @mouseleave="invalidateHover" @click="select" @wheel.prevent="wheel" />
    <div v-if="outline && !hidden" class="outline-box" :style="{
      left: outline.x*100+'%', top: outline.y*100+'%', width: outline.width*100+'%', height: outline.height*100+'%',
    }" />
    <template v-for="{item,index,pos} in pins" :key="item.id">
      <Button variant="bare" v-if="pos && (!hidden || item === editing)" class="pin" :style="{ left: pos.x+'px', top: pos.y+'px' }"
        :title="item.note || elementLabel(item.ref)" :aria-label="elementLabel(item.ref)" @click="edit(item.id)">
        {{ item === editing ? '' : index + 1 }}
      </Button>
    </template>
    <div v-if="editing" ref="editor" class="editor float" :style="editorStyle">
      <Button variant="bare" :title="t('app.browser.notesDetails')" :aria-label="t('app.browser.notesDetails')" :aria-expanded="details" @click="details = !details">
        <IconAdjustmentsHorizontal />
      </Button>
      <Textarea variant="bare" ref="input" v-model="editing.note" rows="1" maxlength="2000" :readonly="active"
        :aria-label="t('app.browser.notesPlaceholder')" :placeholder="t('app.browser.notesPlaceholder')"
        @keydown.enter.exact="!$event.isComposing && ($event.preventDefault(), save())" />
      <span v-if="active" class="recording">{{ partialText || duration }}</span>
      <Button variant="bare" v-if="supported" :aria-pressed="active" :disabled="active && phase !== 'recording'"
        :aria-label="t(active ? 'system-abilities.voice.stop' : 'system-abilities.voice.start')"
        :title="t(active ? 'system-abilities.voice.stop' : 'system-abilities.voice.start')" @click="active ? finish() : start()">
        <IconSquare v-if="active" /><IconMicrophone v-else />
      </Button>
      <Button variant="bare" class="save" :disabled="active || !editing.note.trim()" :aria-label="t('app.browser.notesSave')"
        :title="t('app.browser.notesSave')" @click="save"><IconCheck /></Button>
      <div v-if="details || message" class="float info" :class="{ above: parseFloat(editorStyle.top) > height / 2 }">
        <span v-if="message" role="alert">{{ message }}</span>
        <template v-if="details">
          <span class="truncate" :title="formatElementDetail(editing.ref)">{{ elementLabel(editing.ref) }} · {{ editing.ref.selector }}</span>
          <Button variant="bare" :aria-label="t('app.browser.notesRemove', { n: browser.annotations.indexOf(editing)+1 })" @click="remove(editing.id)"><IconTrash /></Button>
        </template>
      </div>
    </div>
    <div v-if="stale" class="float warning" role="alert">
      {{ t('app.browser.notesStale') }}
      <Button variant="bare" :aria-label="t('app.browser.notesRefresh')" @click="refresh()"><IconRefresh /></Button>
    </div>
    <div v-show="!editing" ref="bar" class="float toolbar" :style="{ left: position.x+'px', top: position.y+'px' }">
      <Button variant="bare" class="grip" :title="t('app.browser.notesMove')" :aria-label="t('app.browser.notesMove')"
        @pointerdown="startDrag" @pointermove="move" @lostpointercapture="drag = undefined" @dblclick="offset = undefined"><IconGripVertical /></Button>
      <span class="counter" aria-live="polite">{{ t('app.browser.notesCount', { n: savedCount }) }}</span>
      <Button variant="bare" :title="t('app.browser.notesAdd')" :aria-label="t('app.browser.notesAdd')" @click="resumePicking"><IconFocusCentered /></Button>
      <Button variant="bare" :title="t(hidden ? 'app.browser.notesShow' : 'app.browser.notesHide')" :aria-label="t(hidden ? 'app.browser.notesShow' : 'app.browser.notesHide')" @click="hidden = !hidden"><IconEye v-if="hidden" /><IconEyeOff v-else /></Button>
      <Button variant="bare" :disabled="!browser.annotations.length" :aria-expanded="review" :aria-label="t('app.browser.notesReview')" :title="t('app.browser.notesReview')" @click="review = !review; clearing = false"><IconLayoutSidebarRight /></Button>
      <Button variant="bare" :disabled="!browser.annotations.length" :aria-label="t('app.browser.notesClear')" :title="t('app.browser.notesClear')" @click="clear"><IconTrash /></Button>
      <Button variant="bare" class="send" :disabled="!ready" @click="browser.submitAnnotations()">{{ t('app.browser.notesSend') }}</Button>
      <Button variant="bare" :aria-label="t('common.close')" :title="t('common.close')" @click="close"><IconX /></Button>
      <div v-if="review || clearing" class="float pop" :class="{ above: position.y > height/2 }" :style="{ maxHeight: Math.max(55, height/2-52)+'px' }">
        <Button variant="bare" v-if="clearing" class="confirm" @click="clear">{{ t('app.browser.notesConfirm') }}</Button>
        <ol v-else>
          <li v-for="(item,index) in browser.annotations" :key="item.id" class="flex items-center">
            <Button variant="bare" class="row" :title="formatElementDetail(item.ref)" @click="edit(item.id)">
              <span class="truncate">{{ index + 1 }}. {{ elementLabel(item.ref) }} · {{ item.note }}</span>
            </Button>
            <Button variant="bare" :aria-label="t('app.browser.notesRemove', { n: index+1 })" @click="remove(item.id)"><IconX /></Button>
          </li>
        </ol>
      </div>
    </div>
  </section>
</template>

<style scoped>
.annotations {
  container-type: inline-size;
  font-size: 13px;
  line-height: 20px;
  color: var(--annotation-ink);
  -webkit-app-region: no-drag;
}
.float {
  position: absolute;
  display: flex;
  align-items: center;
  background: var(--annotation-surface);
  box-shadow: var(--shadow-composer);
  border-radius: 12px;
}
button {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 9px;
  cursor: pointer;
}
button:not(:disabled):hover, button[aria-expanded=true] {
  background: color-mix(in srgb, var(--annotation-ink) 13%, transparent);
  color: var(--annotation-on-action);
}
button:disabled { opacity: .4; cursor: default; }
button:focus-visible { outline: 2px solid var(--annotation-pin); }
svg { width: 16px; height: 16px; stroke-width: 1.55; }
.toolbar {
  width: min(342px, 100% - 12px);
  height: 40px;
  padding: 6px;
  justify-content: space-between;
  user-select: none;
}
.grip { width: 24px; opacity: .7; cursor: grab; touch-action: none; }
.grip:active { cursor: grabbing; }
.counter { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
button.send, button.save:enabled {
  background: var(--annotation-action);
  color: var(--annotation-on-action);
}
button.send:hover:enabled, button.save:hover:enabled { background: var(--annotation-action); filter: brightness(1.1); }
.send { width: auto; padding: 0 9px; font-size: 12px; font-weight: 550; border-radius: 11px; }
.editor { width: min(294px, 100% - 12px); min-height: 44px; border-radius: 22px; padding: 8px; gap: 8px; }
textarea {
  min-width: 0;
  flex: 1;
  field-sizing: content;
  min-height: 24px;
  max-height: 84px;
  line-height: 20px;
  padding: 2px 0;
  resize: none;
  outline: none;
  color: var(--annotation-on-action);
  background: transparent;
  scrollbar-width: none;
}
textarea::placeholder { color: var(--annotation-ink); opacity: .62; }
.save { border-radius: 50%; background: var(--annotation-ink); color: var(--annotation-surface); }
.recording { overflow: hidden; white-space: nowrap; max-width: 55%; text-overflow: ellipsis; }
.pin {
  position: absolute;
  transform: translate(-50%,-50%);
  border: 2px solid var(--annotation-on-action);
  background: var(--annotation-pin);
  color: var(--annotation-on-action);
  border-radius: 50% 50% 50% 5px;
  font-size: 12px;
  font-weight: 600;
  box-shadow: var(--shadow-composer);
}
button.pin:hover:enabled { background: var(--annotation-action); }
.outline-box {
  pointer-events: none;
  position: absolute;
  border: 1px solid var(--annotation-pin);
  background: color-mix(in srgb, var(--annotation-pin) 10%, transparent);
}
.pop,.info { top: calc(100% + 6px); left: 0; width: 100%; padding: 6px; overflow: auto; font-size: 12px; }
.above { top: auto; bottom: calc(100% + 6px); }
.pop ol { width: 100%; }
.info { padding-left: 12px; justify-content: space-between; }
.row { min-width: 0; flex: 1; justify-content: start; padding-inline: 8px; }
.confirm { width: 100%; }
.warning { top: 8px; left: 50%; transform: translateX(-50%); width: max-content; max-width: 95%; padding: 4px 8px; }
@container (width < 300px) {
  .toolbar button:not(.send) { width: 23px; }
  .counter { font-size: 11px; }
}
</style>
