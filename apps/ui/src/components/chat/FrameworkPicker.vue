<script setup lang="ts">
import { IconSparkles, IconStack2, IconTerminal2, IconUsersGroup, IconCloud, IconDeviceDesktop, IconListDetails } from "@tabler/icons-vue";
import {
  AGENT_FRAMEWORKS, isAgentFrameworkId, isLocalFrameworkId,
  isResumableCliRuntime, type AgentFrameworkId, type CliRuntimeId, type SessionCliBinding,
  type SuperAgentConnection,
} from "@vela/shared";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuLabel, DropdownMenuItem,
  DropdownMenuCheckboxItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import { useChatStore } from "@/stores/chat";
import { frameworkLabel } from "@/locales/framework";
import { chatDefaultFramework, setDefaultFramework } from "@/stores/framework-default";

const props = defineProps<{ compact?: boolean }>();
const { t } = useI18n();
const chat = useChatStore();
type FrameworkChoice = AgentFrameworkId | "auto";
const frameworks = ["auto", ...AGENT_FRAMEWORKS] as const;
const icons = {
  auto: IconSparkles, vela: IconStack2, "openai-agents": IconUsersGroup, "deep-agents": IconListDetails,
  "deepseek-superagent-local": IconDeviceDesktop, "deepseek-superagent": IconCloud,
};
const open = ref(false);
defineExpose({ openPanel: () => { open.value = true; } });
const remote = ref<SuperAgentConnection>();
const checking = ref(false);
const runtimes = ref<{ id: CliRuntimeId; label: string; path: string | null }[]>([]);
const binding = ref<SessionCliBinding | null>(null);
const preferred = ref(chatDefaultFramework(chat.sessionWorkspaceId));
const ticket = ref("");
const canStop = ref(false);
const confirmStop = ref(false);
const busy = ref(false);
const framework = computed(() => chat.autoAgent ? "auto" : chat.framework);
const selected = computed(() => chat.sessionRuntimeCli ?? framework.value);
const local = computed(() => selected.value === "auto" || isLocalFrameworkId(selected.value));
const cliLabel = computed(() => runtimes.value.find(row => row.id === chat.sessionRuntimeCli)?.label ?? chat.sessionRuntimeCli);
const label = computed(() => cliLabel.value ?? choiceLabel(framework.value, props.compact ? "mode" : "short"));
const title = computed(() => [t(chat.isRunning ? "framework.next" : "framework.title"), cliLabel.value ?? choiceLabel(framework.value),
  chat.sessionRuntimeCli ? t("framework.managed") : chat.framework === "deepseek-superagent" ? t("framework.deepseek-superagent") : "",
].filter(Boolean).join(" · "));
function choiceLabel(id: FrameworkChoice, format?: "mode" | "short") {
  return id === "auto" ? t("framework.autoLabel") : frameworkLabel(id, t, format);
}
function description(id: FrameworkChoice) {
  if (id !== "deepseek-superagent") return t("framework." + id);
  if (checking.value) return t("framework.checking");
  const info = remote.value;
  if (!info) return t("framework.checkRemote");
  if (!info.available) return info.reason || t("framework.offline");
  return [info.service, info.repository, t(chat.framework === id ? "framework.remote" : "framework.selectRemote")].join(" · ");
}

let revision = 0;
watch([open, () => chat.sessionId, () => chat.sessionWorkspaceId, () => chat.sessionRuntimeCli], () => {
  const current = ++revision;
  confirmStop.value = canStop.value = busy.value = false;
  ticket.value = "";
  checking.value = false;
  remote.value = undefined;
  binding.value = null;
  if (!open.value) return;
  preferred.value = chatDefaultFramework(chat.sessionWorkspaceId);
  const zen = window.vela;
  if (!zen) return;
  void zen.agent?.cliRuntimes?.().then(list => {
    if (revision === current) runtimes.value = list;
  }).catch(() => undefined);
  if (chat.sessionRuntimeCli) {
    void zen.session?.getCliBinding?.(chat.sessionId, chat.sessionRuntimeCli).then(value => {
      if (revision === current) binding.value = value;
    }).catch(() => undefined);
  }
});

// A probe contacts the configured service. Only an explicit remote selection may start one.
// Keep the menu open for target review. A late probe must never switch engines.
async function checkRemote(id: FrameworkChoice, event: Event) {
  if (id !== "deepseek-superagent" || remote.value?.available) return;
  event.preventDefault();
  if (checking.value) return;
  const current = revision;
  checking.value = true;
  try {
    const info = await window.vela?.agent?.superConnection?.(chat.sessionWorkspaceId);
    if (revision === current) remote.value = info ?? { available: false };
  } catch {
    if (revision === current) remote.value = { available: false, reason: t("framework.failed") };
  } finally {
    if (revision === current) checking.value = false;
  }
}

function select(id: unknown) {
  if (id === "auto" || isAgentFrameworkId(id)) {
    if (id === "deepseek-superagent" && !remote.value?.available) return;
    void chat.setSessionFramework(id);
  } else {
    const cli = runtimes.value.find(row => row.id === id && row.path);
    if (cli) void chat.setSessionRuntimeCli(cli.id);
  }
}

function pin() {
  const id = selected.value;
  if (id !== "auto" && !isLocalFrameworkId(id)) return;
  preferred.value = preferred.value === id ? "vela" : id;
  setDefaultFramework(chat.sessionWorkspaceId, preferred.value);
}

async function resetBinding() {
  const cli = chat.sessionRuntimeCli;
  if (!cli) return;
  const current = revision;
  await window.vela?.session.clearCliBinding(chat.sessionId, cli);
  if (current === revision) binding.value = null;
}

async function inspect(stop = false) {
  if (busy.value) return;
  if (stop && !confirmStop.value) {
    confirmStop.value = true;
    return;
  }
  const current = revision;
  busy.value = true;
  canStop.value = confirmStop.value = false;
  ticket.value = t("framework.checking");
  try {
    const result = await window.vela?.agent.inspectSuperRun?.(chat.sessionId, stop);
    if (current !== revision || !result) return;
    ticket.value = [result.ticketId, result.state, result.text].filter(Boolean).join(" · ");
    canStop.value = !["completed", "failed", "stopped", "rejected"].includes(result.state);
  } catch (error) {
    if (current === revision) ticket.value = error instanceof Error ? error.message : t("framework.failed");
  } finally {
    if (current === revision) busy.value = false;
  }
}
</script>

<template>
  <DropdownMenu v-model:open="open">
    <DropdownMenuTrigger as-child>
      <Button type="button" variant="ghost" data-testid="framework-picker" :aria-label="title" :title="title"
        class="h-7 shrink-0 gap-1 rounded-md px-1.5 text-[12px] text-[var(--color-mut)]"
        :class="{ 'text-[var(--color-txt-strong)]': selected !== 'vela' || chat.collaborationEnabled }">
        <component :is="chat.sessionRuntimeCli ? IconTerminal2 : icons[framework] ?? IconStack2" class="size-4 shrink-0" aria-hidden="true" />
        <span v-if="!compact" class="max-w-32 truncate">{{ chat.isRunning ? t('framework.next') + ' · ' : '' }}{{ label }}</span>
        <span v-else-if="selected !== 'vela'" class="max-w-20 truncate">{{ label }}</span>
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" side="top" :side-offset="6" class="w-72">
      <DropdownMenuLabel>{{ t(chat.isRunning ? "framework.next" : "framework.title") }}</DropdownMenuLabel>
      <DropdownMenuRadioGroup :model-value="selected" @update:model-value="select">
        <DropdownMenuRadioItem v-for="id in frameworks" :key="id" :value="id" :data-framework="id"
          :disabled="id === 'deepseek-superagent' && checking" class="gap-2 py-1.5" @select="checkRemote(id, $event)">
          <component :is="icons[id]" class="size-4" aria-hidden="true" />
          <span class="min-w-0 text-[13px]">
            {{ id === 'vela' ? t('framework.native') : choiceLabel(id) }}
            <span :aria-live="id === 'deepseek-superagent' ? 'polite' : undefined"
              class="block text-xs text-[var(--color-mut)] [overflow-wrap:anywhere]">{{ description(id) }}</span>
          </span>
        </DropdownMenuRadioItem>
        <DropdownMenuSub v-if="runtimes.length">
          <DropdownMenuSubTrigger class="gap-2 text-[13px]">
            <IconTerminal2 class="size-4" /> {{ t('framework.cli') }}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioItem v-for="cli in runtimes" :key="cli.id" :value="cli.id" :disabled="!cli.path">
              {{ cli.label }} <span v-if="!cli.path" class="text-xs">{{ t('chat.model.cliNotInstalled') }}</span>
            </DropdownMenuRadioItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <template v-if="chat.sessionRuntimeCli">
        <DropdownMenuLabel>{{ t('framework.managed') }}</DropdownMenuLabel>
        <DropdownMenuLabel v-if="!isResumableCliRuntime(chat.sessionRuntimeCli)">{{ t('chat.model.cliNoResumeHint') }}</DropdownMenuLabel>
        <template v-if="binding">
          <DropdownMenuLabel>{{ t(binding.state === "active" ? "chat.model.cliBindingActive" : binding.state === "stale" ? "chat.model.cliBindingStale" : "chat.model.cliBindingInvalid") }}</DropdownMenuLabel>
          <DropdownMenuItem v-if="binding.state !== 'active'" @select="resetBinding">{{ t('chat.model.cliBindingReset') }}</DropdownMenuItem>
        </template>
      </template>
      <template v-else-if="local">
        <DropdownMenuCheckboxItem v-if="selected === 'vela'" :model-value="chat.collaborationEnabled"
          @update:model-value="chat.setCollaborationEnabled($event === true)">
          {{ t('teamCollaboration.title') }}
        </DropdownMenuCheckboxItem>
        <DropdownMenuItem v-if="selected !== 'vela' || preferred !== 'vela'" @select="pin">
          {{ t(preferred === selected ? "framework.unpin" : "framework.pin") }}
        </DropdownMenuItem>
        <DropdownMenuLabel>{{ t("framework.context") }}</DropdownMenuLabel>
      </template>
      <template v-else>
        <DropdownMenuLabel>{{ t("framework.deepseek-superagent") }}</DropdownMenuLabel>
        <DropdownMenuItem :disabled="busy || checking" @select.prevent="inspect()">{{ t("framework.inspect") }}</DropdownMenuItem>
        <p v-if="ticket" role="status" class="px-2 py-1 text-xs [overflow-wrap:anywhere]">{{ ticket }}</p>
        <DropdownMenuItem v-if="canStop && !chat.isRunning" @select.prevent="inspect(true)">
          {{ t(confirmStop ? "framework.confirm" : "framework.stop") }}
        </DropdownMenuItem>
      </template>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
