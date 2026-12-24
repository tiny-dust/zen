<script setup lang="ts">
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { Bot, ChevronRight, UsersRound } from "@lucide/vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useAgentsStore } from "@/stores/agents";
import { useRightPanelStore } from "@/stores/right-panel";

import { agentIdOf, delegateStatusKey, nodeOf, record, type DelegateResult, type DelegateStatusKey } from "./delegation-state";
import type { ToolPart } from "./tool-part";

const props = defineProps<{ parts: ToolPart[]; fresh?: boolean; results?: ReadonlyMap<string, DelegateResult> }>();
const emit = defineEmits<{ review: [] }>();
const { t } = useI18n();
const agents = useAgentsStore();
const rightPanel = useRightPanelStore();

function statusLabel(state: DelegateStatusKey | "") {
  if (!state) return t("delegation.dispatched");
  if (state === "blocked") return t("delegation.blocked");
  if (state === "approval") return t("chat.tool.state.awaitingApproval");
  return t(`chat.delegate.status.${state}`);
}

const members = computed(() => props.parts.map(part => {
  const node = nodeOf(part, agents.nodes);
  const id = agentIdOf(part);
  const saved = props.results?.get(id);
  let state = delegateStatusKey(part, node);
  if (!node || node.status === "ended") {
    if (saved) state = saved.status;
    else if (!props.fresh && ["running", "queued", "waitingDeps", "waitingUser"].includes(state)) state = "";
  }
  const name = [node?.name, record(part.output).name, record(part.args).name]
    .find((value): value is string => typeof value === "string" && !!value.trim());
  const reason = record(part.output).reason;
  return {
    key: part.toolCallId, id: node ? id : "", name: name?.trim() || "Agent", state,
    detail: !node ? saved?.detail : undefined,
    reason: state === "blocked" && typeof reason === "string" ? reason.trim() : "",
  };
}));

const reasons = computed(() => [...new Set(members.value.map(member => member.reason).filter(Boolean))]);
const selected = ref("");
const detail = computed(() => members.value.find(member => member.key === selected.value)?.detail);

const summary = computed(() => {
  const n = members.value.length;
  const agents = t("delegation.agents", { n }, n);
  const counts = new Map<DelegateStatusKey | "", number>();
  for (const { state } of members.value) counts.set(state, (counts.get(state) ?? 0) + 1);
  if (counts.size === 1) {
    const state = members.value[0]!.state;
    if (state === "running") return t("delegation.started", { agents });
    return t("delegation.status", { agents, status: statusLabel(state) });
  }
  // 混合状态优先露出需要处理的情况，窄栏省略时仍可展开逐一查看。
  const priority = ["waitingUser", "approval", "error", "blocked"];
  const states = [...counts].sort(([a], [b]) => Number(priority.includes(b)) - Number(priority.includes(a)));
  return [agents, ...states.map(([state, n]) => t("delegation.count", { n, status: statusLabel(state) }))].join(" · ");
});

function openAgent(id: string, key: string) {
  if (!id) {
    selected.value = selected.value === key ? "" : key;
    return;
  }
  selected.value = "";
  agents.select(id);
  rightPanel.ensureTab("agents");
}
</script>

<template>
  <Collapsible v-if="parts.length" class="delegation" @update:open="value => value && emit('review')">
    <CollapsibleTrigger class="delegation-trigger" :title="summary">
      <UsersRound class="size-3.5 shrink-0" aria-hidden="true" />
      <span class="truncate" :aria-live="fresh ? 'polite' : undefined">{{ summary }}</span>
      <ChevronRight class="delegation-arrow size-3.5 shrink-0" aria-hidden="true" />
    </CollapsibleTrigger>
    <CollapsibleContent class="delegation-members">
      <Button variant="bare"
        v-for="member in members"
        :key="member.key"
        type="button"
        class="delegation-item"
        :data-state="member.state"
        :disabled="!member.id && !member.detail"
        :aria-expanded="member.detail ? selected === member.key : undefined"
        :title="member.name"
        @click="openAgent(member.id, member.key)"
      >
        <Bot class="size-3.5 shrink-0" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate text-[var(--color-txt)]">{{ member.name }}</span>
        <Tag size="compact" variant="outline" class="delegation-status shrink-0 border-transparent" :data-state="member.state">{{ statusLabel(member.state) }}</Tag>
      </Button>
      <p v-if="detail" class="delegation-detail">{{ detail }}</p>
      <p v-for="reason in reasons" :key="reason" class="delegation-detail">{{ reason }}</p>
    </CollapsibleContent>
  </Collapsible>
</template>

<style scoped>
.delegation {
  min-width: 0;
  color: var(--color-mut);
  font-size: var(--font-size-sm);
}
.delegation-trigger, .delegation-item {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: var(--control-h-sm);
  max-width: 100%;
  border-radius: var(--radius-xs);
  text-align: left;
  cursor: pointer;
}
.delegation-item {
  width: 100%;
  padding: 2px 4px;
}
.delegation-status {
  padding: 0 6px;
  border-radius: var(--radius-xs);
  background: var(--color-chip-bg);
  color: var(--color-dim);
  font-size: 11px;
  line-height: 1.55;
}
.delegation-status[data-state="running"] {
  color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 12%, transparent);
}
.delegation-status[data-state="error"] {
  color: var(--agent-danger);
  background: color-mix(in srgb, var(--agent-danger) 12%, transparent);
}
.delegation-status:is([data-state="waitingUser"], [data-state="approval"]) {
  color: var(--agent-approval);
  background: color-mix(in srgb, var(--agent-approval) 14%, transparent);
}
.delegation-detail {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 16em;
  overflow: auto;
  margin-top: 4px;
  padding: 6px 8px;
  border-radius: var(--radius-xs);
  background: var(--color-code-bg);
  color: var(--color-mut);
  font-size: 12px;
  line-height: 1.55;
  user-select: text;
}
.delegation-item:disabled { cursor: default; }
.delegation-item[data-state="error"] svg { color: var(--agent-danger); }
.delegation-item:is([data-state="waitingUser"], [data-state="approval"]) svg { color: var(--agent-approval); }
.delegation button:enabled:is(:hover, :focus-visible) { color: var(--color-txt-strong); }
.delegation button:focus-visible { outline: 1px solid var(--ring); outline-offset: 2px; }
.delegation-trigger[aria-expanded="true"] .delegation-arrow { transform: rotate(90deg); }
.delegation-members {
  margin: 2px 0 0 6px;
  padding-left: 14px;
  border-left: 1px solid var(--color-line);
}
@media (prefers-reduced-motion: no-preference) {
  .delegation-arrow { transition: transform var(--motion-fast) var(--ease-enter); }
}
</style>
