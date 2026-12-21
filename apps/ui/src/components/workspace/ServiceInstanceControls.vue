<script setup lang="ts">
import { RotateCw, Square, SquareTerminal } from "@lucide/vue";
import type { ManagedServiceInstance } from "@vela/shared";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { serviceCanStop, serviceDisplayPorts, serviceDisplayState } from "@/lib/managed-services";
import { useManagedServicesStore } from "@/stores/managed-services";
import ServiceTerminal from "./ServiceTerminal.vue";
import ServiceOutput from "./ServiceOutput.vue";

const props = defineProps<{ instance: ManagedServiceInstance; expanded: boolean }>();
const emit = defineEmits<{ toggle: []; control: [action: "restart" | "stop" | "acknowledge", instance: ManagedServiceInstance] }>();
const { t } = useI18n();
const store = useManagedServicesStore();
const protectedRun = computed(() => !!store.validationFor(props.instance));
const cancel = computed(() => props.instance.status === "starting" && props.instance.ownership !== "external");
const state = computed(() => serviceDisplayState(props.instance));
const ports = computed(() => serviceDisplayPorts(props.instance));
const target = computed(() => [props.instance.name, props.instance.version?.branch, ...ports.value, props.instance.cwd].filter(Boolean).join(" · "));
const waiting = computed(() => props.instance.terminal === "waiting");
const interactive = computed(() => !!props.instance.terminal && !protectedRun.value && props.instance.ownership !== "external");
const showTerminal = ref(false);
const failed = ref(false);
const shortcuts = [
  { label: "terminalUp", data: "\x1b[A", text: "↑" },
  { label: "terminalDown", data: "\x1b[B", text: "↓" },
  { label: "terminalSpace", data: " " },
  { label: "terminalEnter", data: "\r" },
];
watch([() => props.instance.id, waiting, () => props.expanded], ([, prompt, open]) => {
  if (open && prompt) showTerminal.value = true;
  if (!open) showTerminal.value = false;
  failed.value = false;
}, { immediate: true });
async function send(input: { type: "input"; data: string } | { type: "resize"; cols: number; rows: number }) {
  if (!interactive.value || !props.expanded) return;
  const { id, workspaceId } = props.instance;
  const ok = await store.terminal({ instanceId: id, workspaceId, ...input });
  if (props.instance.id === id && interactive.value) failed.value = !ok;
}
function write(data: string) { void send({ type: "input", data }); }
function resize(cols: number, rows: number) { void send({ type: "resize", cols, rows }); }

async function stop() {
  if (!cancel.value) return emit("control", "stop", props.instance);
  const message = await store.cancelStartup(props.instance);
  if (message) store.actionErrors[props.instance.id] = message;
}
</script>

<template>
  <div class="instance-tag" :data-status="state" :title="target">
    <span v-if="waiting" role="status">{{ t("workspaceManagement.terminalWaiting") }}</span>
    <span v-else-if="state !== 'ready' || !ports.length">{{ t('workspaceManagement.statuses.' + state) }}</span>
    <span v-if="ports.length">{{ ports.map(port => ':' + port).join(', ') }}</span>
    <Button variant="ghost" size="icon-xs" class="script-logs" :aria-expanded="expanded"
      :title="t('workspaceManagement.logs')" :aria-label="t('workspaceManagement.logs') + ' ' + target" @click="emit('toggle')">
      <SquareTerminal aria-hidden="true" />
    </Button>
    <Button v-if="serviceCanStop(instance) && instance.status !== 'cleanup-unconfirmed'" variant="ghost" size="icon-xs" class="script-restart"
      :disabled="store.instancePending(instance) || protectedRun" :title="t('workspaceManagement.restart')" :aria-label="t('workspaceManagement.restart') + ' ' + target"
      @click="emit('control', 'restart', instance)"><RotateCw aria-hidden="true" /></Button>
    <Button v-if="serviceCanStop(instance) || cancel" variant="ghost" size="icon-xs" class="script-stop"
      :disabled="protectedRun || (cancel ? store.cancelling.has(instance.id) : store.instancePending(instance))"
      :title="t(cancel ? 'workspaceManagement.cancelStartup' : 'workspaceManagement.stop')"
      :aria-label="t(cancel ? 'workspaceManagement.cancelStartup' : 'workspaceManagement.stop') + ' ' + target"
      @click="stop"><Square aria-hidden="true" /></Button>
    <Button v-if="instance.status === 'unknown' && instance.ownership !== 'external'" variant="ghost" size="xs" :disabled="store.instancePending(instance)"
      @click="emit('control', 'acknowledge', instance)">{{ t('workspaceManagement.acknowledge') }}</Button>
  </div>
  <p v-if="protectedRun" class="instance-note">{{ t('workspaceManagement.protectedUntil', { time: new Date(instance.validation!.expiresAt).toLocaleTimeString() }) }}</p>
  <p v-if="instance.ownership === 'external' && !instance.controllable" class="instance-note">{{ t('workspaceManagement.externalServiceReadonly') }}</p>
  <p v-if="store.actionErrors[instance.id] || instance.error" class="instance-note" role="alert">{{ store.actionErrors[instance.id] || instance.error }}</p>
  <div v-if="expanded" class="instance-output">
    <p>{{ instance.command }} · {{ instance.cwd }}</p>
    <div v-if="interactive" class="terminal-actions">
      <Button variant="outline" size="xs" class="terminal-toggle" :aria-pressed="showTerminal" @click="showTerminal = !showTerminal">
        {{ t(showTerminal ? "workspaceManagement.terminalLog" : "workspaceManagement.terminalOpen") }}
      </Button>
      <template v-if="showTerminal">
        <Button v-for="key in shortcuts" :key="key.label" size="xs" variant="outline"
          :aria-label="t('workspaceManagement.' + key.label)" :title="t('workspaceManagement.' + key.label)"
          @click="write(key.data)">{{ key.text || t('workspaceManagement.' + key.label) }}</Button>
      </template>
    </div>
    <template v-if="interactive && showTerminal">
      <p class="terminal-hint">{{ t("workspaceManagement.terminalHint") }}</p>
      <ServiceTerminal :key="instance.id" :label="target" :text="instance.output" @input="write" @resize="resize" />
      <span v-if="failed" class="instance-note" role="alert">{{ t("workspaceManagement.terminalFailed") }}</span>
    </template>
    <ServiceOutput v-else :label="target" :text="instance.output" />
  </div>
</template>

<style scoped>
.instance-tag { display:inline-flex; align-items:center; flex-wrap:wrap; max-width:100%; border-radius:var(--radius-sm); padding:1px 2px; border:1px solid color-mix(in srgb,currentColor 32%,var(--color-line-soft)); color:var(--color-mut); background:var(--color-sunken); }
.terminal-actions { display:flex; align-items:center; gap:5px; flex-wrap:wrap; margin-block:6px; }
.terminal-toggle { margin-inline-end:auto; }
.instance-output .terminal-hint { font-family:inherit; line-height:1.5; }
.instance-tag[data-status="waiting"] { color:var(--agent-approval); }
.instance-tag:is([data-status="ready"],[data-status="listening"]) { color:var(--color-ok); background:color-mix(in srgb,currentColor 7%,var(--color-panel)); }
.instance-tag:is([data-status="unhealthy"],[data-status="failed"],[data-status="cleanup-unconfirmed"]), .script-stop:hover,.instance-note[role="alert"] { color:var(--color-err); }
.instance-tag span { padding:0 5px; font:500 var(--font-size-xs)/1.5 var(--font-mono); overflow-wrap:anywhere; }
.instance-tag button { color:var(--color-mut); }
.instance-tag button:is(:hover,[aria-expanded="true"]) { color:var(--color-txt-strong); }
.instance-tag .script-stop:hover { color:var(--color-err); }
.instance-tag button:focus-visible { outline:1px solid var(--ring); }
.instance-tag svg { width:14px; height:14px; }
.instance-output,.instance-note { flex:1 0 100%; min-width:0; max-width:100%; overflow-wrap:anywhere; color:var(--color-mut); font-size:var(--font-size-xs); }
.instance-output { order:2; }
.instance-output p { font-family:var(--font-mono); margin:0 0 5px; }
</style>
