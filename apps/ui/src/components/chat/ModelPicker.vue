<script setup lang="ts">
import { IconArrowRight as ArrowRight, IconCheck as Check, IconHistory as History, IconStack2 as Layers, IconSearch as Search, IconSparkles as Sparkles } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { classes } from "rattail";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { isResumableCliRuntime, type CliRuntimeId, type SessionCliBinding } from "@vela/shared";

import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { Input } from "@/components/ui/input";
import VendorLogo from "@/components/brand/VendorLogo.vue";
import { useChatStore } from "@/stores/chat";
import { useModelsStore } from "@/stores/models";
import { useSettingsStore } from "@/stores/settings";

const props = defineProps<{
  /** 小屏底栏：只显示厂商 icon，完整名称进 title */
  compact?: boolean;
}>();

const { t } = useI18n();
const chatStore = useChatStore();
/** 本机外部 CLI 探测结果；未安装的只展示状态，不可选中 */
const cliRuntimes = ref<Array<{ id: CliRuntimeId; label: string; path: string | null }>>([]);
/** 当前会话的厂商续聊绑定：stale/invalid 时给出重置入口，否则会话会被永久卡住 */
const cliBinding = ref<SessionCliBinding | null>(null);
const modelsStore = useModelsStore();
const settingsStore = useSettingsStore();
const { enabledModels, autoRoute, lastRouting } = storeToRefs(modelsStore);
// 会话级模型覆盖与 P/A 阶段配置都在 chat store：切换只影响当前会话
const { effectiveSelection, planModel, actModel, pairMode, sessionMode, activeModelSelection } =
  storeToRefs(chatStore);

const open = ref(false);
const query = ref("");
/** 模型 / 计划+执行 / 子代理 / 外部 agent 共用同一个弹层；计划与执行在同一 tab 内切换 */
const activeTab = ref<"model" | "phases" | "sub" | "external">("model");

/**
 * 读取当前底座的续聊槽位：绑定按 CLI 分槽（claude / codex 各存一份），
 * 这里只展示当前 runtime 那一槽，切底座后再刷新。
 */
async function loadCliBinding(): Promise<void> {
  const runtime = chatStore.sessionRuntimeCli;
  if (!runtime) {
    cliBinding.value = null;
    return;
  }
  await window.vela?.session
    ?.getCliBinding?.(chatStore.sessionId, runtime)
    .then((binding) => {
      cliBinding.value = binding;
    })
    .catch(() => undefined);
}

// 外部 agent tab 首次打开时探测本机 CLI（只读探测，不安装、不改配置）
watch(
  activeTab,
  (tab) => {
    if (tab !== "external") return;
    void loadCliBinding();
    if (cliRuntimes.value.length) return;
    void window.vela?.agent
      .cliRuntimes?.()
      .then((list) => {
        cliRuntimes.value = list;
      })
      .catch(() => undefined);
  },
  { immediate: true },
);

// 切换会话：槽位属于会话，必须重新读，否则会显示上一个会话的绑定
watch(
  () => chatStore.sessionId,
  () => {
    if (activeTab.value === "external") void loadCliBinding();
  },
);

// 切换底座：展示新底座自己的槽位状态（旧绑定不会被覆盖或挪用）
watch(
  () => chatStore.sessionRuntimeCli,
  () => {
    if (activeTab.value === "external") void loadCliBinding();
  },
);

/** 当前底座是否支持原生续聊：只有 claude / codex，其余底座每条消息都是新会话 */
const currentRuntimeResumable = computed(
  () => !chatStore.sessionRuntimeCli || isResumableCliRuntime(chatStore.sessionRuntimeCli),
);

/** 选中即切会话底座；再点一次回到 API 模型 */
/** 清除厂商续聊绑定：续聊失败（stale/invalid）后必须能重来，否则会话会被永久卡住 */
async function resetCliBinding() {
  const zen = window.vela;
  if (!zen) return;
  // 只清当前底座那一槽：另一个 CLI 的绑定保持可续聊
  await zen.session.clearCliBinding(chatStore.sessionId, chatStore.sessionRuntimeCli ?? undefined);
  cliBinding.value = null;
}

function toggleRuntime(id: CliRuntimeId) {
  void chatStore.setSessionRuntimeCli(chatStore.sessionRuntimeCli === id ? null : id);
}
/** 「计划 / 执行」tab 内当前正在编辑的阶段 */
const editingPhase = ref<"plan" | "act">("plan");
const activeProviderId = ref<string | "recent" | null>(null);
const recentKeys = ref<string[]>([]);
const rootEl = ref<HTMLElement | null>(null);
const searchEl = ref<InstanceType<typeof Input> | null>(null);
/** 弹层向上展开：按触发器到窗口顶部的距离限制高度，短窗口下也不溢出画面 */
const maxHeight = ref(0);
const panelLeft = ref(0);
const panelWidth = ref(520);
const stackProviders = computed(() => props.compact || panelWidth.value < 460);

const tabs = computed(() => [
  { id: "model" as const, label: t("chat.model.tabModel") },
  { id: "phases" as const, label: t("chat.model.tabPhases") },
  { id: "sub" as const, label: t("chat.model.tabSub") },
  { id: "external" as const, label: t("chat.model.tabExternal") },
]);

/** 当前正在编辑的阶段；null = 选择会话模型（模型/子代理/外部 tab） */
const activePhase = computed<"plan" | "act" | null>(() =>
  activeTab.value === "phases" ? editingPhase.value : null,
);

type PhaseSource = "override" | "default" | "session";

interface PhaseSlot {
  /** 当前阶段生效的模型选择 */
  selection: { providerId: string; modelId: string };
  /** 展示名（模型名，取不到时退回供应商名） */
  label: string;
  /** 供应商名（小屏头像组按它取品牌图标） */
  vendor: string;
  /** 来源：会话覆盖 / 设置页全局默认 / 会话模型 */
  source: PhaseSource;
}

/** 阶段生效模型：会话覆盖 → 设置页阶段默认（仍需启用）→ 会话模型 */
function resolvePhase(phase: "plan" | "act"): PhaseSlot {
  const override = phase === "plan" ? planModel.value : actModel.value;
  const overrideModel =
    override && modelsStore.findEnabledModel(override.providerId, override.modelId);
  if (override && overrideModel) {
    return {
      selection: override,
      label: overrideModel.model.name,
      vendor: overrideModel.provider.name,
      source: "override",
    };
  }
  const phaseDefault = phase === "plan" ? settingsStore.settings.planModel : settingsStore.settings.actModel;
  const defaultModel =
    phaseDefault && modelsStore.findEnabledModel(phaseDefault.providerId, phaseDefault.modelId);
  if (phaseDefault && defaultModel) {
    return {
      selection: phaseDefault,
      label: defaultModel.model.name,
      vendor: defaultModel.provider.name,
      source: "default",
    };
  }
  const session = effectiveSelection.value;
  const sessionModel = modelsStore.findEnabledModel(session.providerId, session.modelId);
  return {
    selection: session,
    label: sessionModel?.model.name ?? "",
    vendor: sessionModel?.provider.name ?? "",
    source: "session",
  };
}

const planSlot = computed(() => resolvePhase("plan"));
const actSlot = computed(() => resolvePhase("act"));
/** 双模型展示只由会话的 P/A 开关决定：关闭时阶段配置保留但不生效 */
const dualMode = computed(() => pairMode.value);
/** 相同模型只显示一次；P/A 配置与执行方式保持独立。 */
const distinctPhaseModels = computed(() =>
  dualMode.value && (
    planSlot.value.selection.providerId !== actSlot.value.selection.providerId ||
    planSlot.value.selection.modelId !== actSlot.value.selection.modelId
  ),
);

/** 外部 CLI 会话：执行模型由 CLI 自己决定，输入框的 P/A 配置不代表实际执行 */
const cliRuntime = computed(() => chatStore.sessionRuntimeCli);

/** P/A 开关的状态说明：开启时列出两段生效模型，关闭时明确当前是单模型 */
const pairModeStateText = computed(() => {
  if (cliRuntime.value) {
    return t("chat.model.pairModeExternal");
  }
  if (!pairMode.value) {
    return t("chat.model.pairModeOffHint", {
      model:
        displayedModel.value?.model.name ||
        displayedModel.value?.provider.name ||
        t("chat.model.noModel"),
    });
  }
  return t("chat.model.pairModeOnHint", {
    plan: planSlot.value.label || t("chat.model.noModel"),
    act: actSlot.value.label || t("chat.model.noModel"),
  });
});

/** P/A 行是真正的双向开关：开启后进入配置 tab；关闭回落会话单模型（阶段配置保留） */
async function togglePairMode() {
  if (cliRuntime.value) {
    return;
  }
  const next = !pairMode.value;
  if (next) {
    modelsStore.setAutoRoute(false);
    activeTab.value = "phases";
  }
  await chatStore.setPairMode(next);
}

/** 触发器展示的模型：会话模式对应的阶段（plan 模式看计划模型，其余看执行模型） */
const displayedModel = computed(() => {
  const selection = activeModelSelection.value;
  return modelsStore.findEnabledModel(selection.providerId, selection.modelId);
});

/** 当前会话模式落在哪个阶段：双模型触发器用它强调真正生效的那一段 */
const currentPhase = computed<"plan" | "act">(() =>
  sessionMode.value === "plan" ? "plan" : "act",
);

/** 当前编辑阶段的会话覆盖与全局默认 */
const phaseOverride = computed(() =>
  activePhase.value === "plan" ? planModel.value : activePhase.value === "act" ? actModel.value : null,
);
const globalPhaseDefault = computed(() =>
  activePhase.value === "plan"
    ? settingsStore.settings.planModel ?? null
    : activePhase.value === "act"
      ? settingsStore.settings.actModel ?? null
      : null,
);
const globalPhaseDefaultModel = computed(() => {
  const ref = globalPhaseDefault.value;
  return ref ? modelsStore.findEnabledModel(ref.providerId, ref.modelId) : null;
});
const globalPhaseDefaultLabel = computed(() => {
  const found = globalPhaseDefaultModel.value;
  return found
    ? t("chat.model.providerModel", { provider: found.provider.name, model: found.model.name })
    : t("chat.model.providerModel", {
        provider: globalPhaseDefault.value?.providerId ?? "",
        model: globalPhaseDefault.value?.modelId ?? "",
      });
});

/** 列表当前对比的模型：阶段 tab 用该阶段的生效选择，否则用会话模型 */
const displayedSelection = computed(() =>
  activePhase.value ? resolvePhase(activePhase.value).selection : effectiveSelection.value,
);

const enabledGroups = computed(() =>
  [...new Map(enabledModels.value.map(({ provider }) => [provider.id, provider])).values()],
);

const allModels = computed(() =>
  enabledModels.value.map(({ provider, model }) => ({ providerId: provider.id, providerName: provider.name, model })),
);

const recentModels = computed(() => {
  const map = new Map(
    allModels.value.map((item) => [`${item.providerId}:${item.model.id}`, item]),
  );
  return recentKeys.value
    .map((key) => map.get(key))
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .slice(0, 6);
});

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  let list = allModels.value;
  if (activeProviderId.value && activeProviderId.value !== "recent") {
    list = list.filter((item) => item.providerId === activeProviderId.value);
  } else if (activeProviderId.value === "recent") {
    list = recentModels.value;
  }
  if (!q) {
    return list;
  }
  return list.filter(
    (item) =>
      item.model.name.toLowerCase().includes(q) ||
      item.model.id.toLowerCase().includes(q) ||
      item.providerName.toLowerCase().includes(q),
  );
});

const selectedKey = computed(() => {
  const selected = displayedSelection.value;
  return selected.providerId && selected.modelId ? `${selected.providerId}:${selected.modelId}` : "";
});

function itemKey(providerId: string, modelId: string) {
  return `${providerId}:${modelId}`;
}

function isSelected(providerId: string, modelId: string) {
  // 自动路由 / P/A 模式下唯一选中态挂在各自顶部项上（zen-001：同屏不出现两个勾）
  if (activePhase.value) {
    return phaseOverride.value ? selectedKey.value === itemKey(providerId, modelId) : false;
  }
  if (autoRoute.value || pairMode.value) return false;
  return selectedKey.value === itemKey(providerId, modelId);
}

/** 该项是否是当前阶段的全局默认（用于「全局默认」来源标注） */
function isPhaseGlobalDefault(providerId: string, modelId: string) {
  const ref = globalPhaseDefault.value;
  return Boolean(ref && ref.providerId === providerId && ref.modelId === modelId);
}

/** 顶部首项：「自动（推荐）」或「跟随全局默认」的选中态 */
const topChoiceSelected = computed(() =>
  activePhase.value ? !phaseOverride.value : autoRoute.value && !pairMode.value,
);

/** 上次路由理由：规则 id → i18n 文本，多规则以「；」拼接 */
const routingReason = computed(() => {
  const routing = lastRouting.value;
  if (!routing?.rules.length) {
    return "";
  }
  return routing.rules
    .map((rule) => t(`model-routing.modelRouting.rule.${rule}`))
    .filter(Boolean)
    .join(t("model-routing.modelRouting.reasonSeparator"));
});

const sourceLabel = computed(() => ({
  override: t("chat.model.phaseSourceOverride"),
  default: t("chat.model.phaseSourceDefault"),
  session: t("chat.model.phaseSourceSession"),
}));

/** 触发按钮 title：单模型给自动模式理由；双模型给两段完整说明 */
const triggerTitle = computed(() => {
  if (dualMode.value) {
    return [
      t("chat.model.triggerDual", {
        plan: `${planSlot.value.label}（${sourceLabel.value[planSlot.value.source]}）`,
        act: `${actSlot.value.label}（${sourceLabel.value[actSlot.value.source]}）`,
      }),
      t("chat.model.phaseActiveHint", { phase: phaseLabel.value }),
    ].join("\n");
  }
  const modelName = displayedModel.value?.model.name || displayedModel.value?.provider.name || t("chat.model.noModel");
  if (!autoRoute.value) return modelName;
  return t("model-routing.modelRouting.autoTitle", { model: modelName, reason: routingReason.value || t("model-routing.modelRouting.autoSubtitle") });
});

const triggerAria = computed(() =>
  distinctPhaseModels.value
    ? t("chat.model.labelDual", { plan: planSlot.value.label, act: actSlot.value.label })
    : t("chat.model.label", {
        name: displayedModel.value?.model.name || displayedModel.value?.provider.name || t("chat.model.noModel"),
      }),
);

const phaseTabs = computed(() => [
  { id: "plan" as const, label: t("chat.model.phasePlan") },
  { id: "act" as const, label: t("chat.model.phaseAct") },
]);

function slotOf(phase: "plan" | "act"): PhaseSlot {
  return phase === "plan" ? planSlot.value : actSlot.value;
}

/** 当前编辑阶段的展示名：搜索行 chip、列表项 title、选中提示共用 */
const phaseLabel = computed(() =>
  activePhase.value === "plan" ? t("chat.model.phasePlan") : t("chat.model.phaseAct"),
);

function railClass(id: string | "recent") {
  return classes(
    "flex min-h-[30px] items-center justify-start gap-2 rounded-lg px-2 text-left text-[12px] text-[var(--color-txt)] hover:bg-[var(--color-menu-hover)]",
    [activeProviderId.value === id, "bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]"],
  );
}

async function pick(providerId: string, modelId: string) {
  if (activePhase.value) {
    await chatStore.setPhaseModel(activePhase.value, providerId, modelId);
  } else {
    // 直接选单个模型 = 退出 P/A 双模型，本会话回到单模型
    modelsStore.setAutoRoute(false);
    await chatStore.setPairMode(false);
    await chatStore.setSessionModel(providerId, modelId);
  }
  const key = itemKey(providerId, modelId);
  recentKeys.value = [key, ...recentKeys.value.filter((k) => k !== key)].slice(0, 8);
  // 阶段选模后保持弹层打开：两个 tab 的状态同步可见，可直接接着配另一段
  if (!activePhase.value) {
    open.value = false;
  }
}

/**
 * 顶部首项：模型 tab 选中「自动（推荐）」清掉会话级覆盖，每次发送前路由；
 * 阶段 tab 选中「跟随全局默认」清掉本会话的阶段覆盖（回落全局默认 / 会话模型）。
 */
async function pickTopChoice() {
  if (activePhase.value) {
    await chatStore.setPhaseModel(activePhase.value, null, null);
  } else {
    // 自动路由是单模型口径：同样退出 P/A 双模型
    modelsStore.setAutoRoute(true);
    await chatStore.setPairMode(false);
    await chatStore.setSessionModel(null, null);
  }
  open.value = false;
}

/** 选中 P/A 项：开启会话双模型并进入配置 tab */
async function pickPairMode() {
  modelsStore.setAutoRoute(false);
  await chatStore.setPairMode(true);
  activeTab.value = "phases";
}

function selectProvider(id: string | "recent" | null) {
  activeProviderId.value = id;
  query.value = "";
}

/** 切 tab：点「P/A」即视为选中双模型（与「计划模式」无关，只影响选模） */
function pickTab(id: "model" | "phases" | "sub" | "external") {
  activeTab.value = id;
  if (id === "phases") {
    void pickPairMode();
  }
}

// 四栏可独立拖动，视口不变时也要避开会裁切浮层的会话边缘。
function syncPanelBounds() {
  const el = rootEl.value;
  if (!el || !open.value) return;
  const anchor = el.getBoundingClientRect();
  const pane = el.closest(".conversation-pane")?.getBoundingClientRect();
  const left = (pane?.width ? pane.left : 0) + 16;
  const right = (pane?.width ? pane.right : window.innerWidth) - 16;
  const top = pane?.height ? pane.top : 0;
  maxHeight.value = Math.max(128, Math.min(440, Math.floor(anchor.top - top - 16)));
  panelWidth.value = Math.max(0, Math.min(520, right - left));
  panelLeft.value = Math.max(left - anchor.left, Math.min(0, right - anchor.left - panelWidth.value));
}

watch(open, (visible, _, onCleanup) => {
  const el = rootEl.value;
  if (!visible || !el || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(syncPanelBounds);
  observer.observe(el);
  const pane = el.closest(".conversation-pane");
  if (pane) observer.observe(pane);
  onCleanup(() => observer.disconnect());
}, { flush: "post" });

function toggleOpen() {
  open.value = !open.value;
  if (open.value) {
    syncPanelBounds();
    void modelsStore.refresh();
    if (!activeProviderId.value && displayedSelection.value.providerId) {
      activeProviderId.value = displayedSelection.value.providerId;
    }
    void nextTick(() => searchEl.value?.focus());
  }
}

function onDocClick(event: MouseEvent) {
  const el = rootEl.value;
  if (el && !el.contains(event.target as Node)) {
    open.value = false;
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && open.value) {
    open.value = false;
    rootEl.value?.querySelector("button")?.focus();
  }
}

onMounted(() => {
  document.addEventListener("mousedown", onDocClick);
  document.addEventListener("keydown", onKeydown);
  window.addEventListener("resize", syncPanelBounds);
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onDocClick);
  document.removeEventListener("keydown", onKeydown);
  window.removeEventListener("resize", syncPanelBounds);
});

watch([enabledGroups, open], ([groups, visible]) => {
  if (!visible || activeProviderId.value === "recent") return;
  if (!groups.some((group) => group.id === activeProviderId.value)) {
    activeProviderId.value = groups[0]?.id ?? null;
  }
});

watch(activeTab, () => {
  query.value = "";
  if (!activeProviderId.value && displayedSelection.value.providerId) {
    activeProviderId.value = displayedSelection.value.providerId;
  }
});

/** 供斜杠命令 /model 打开弹层（与点触发器同一路径） */
defineExpose({
  openPanel: () => {
    if (!open.value) toggleOpen();
  },
});
</script>

<template>
  <div ref="rootEl" class="relative min-w-0 max-w-[280px]">
    <Button
      variant="ghost"
      class="inline-flex items-center rounded-lg text-[var(--color-txt-strong)] hover:bg-[var(--color-menu-hover)] disabled:cursor-not-allowed disabled:opacity-55"
      :class="compact
        ? ['h-7 justify-center', distinctPhaseModels ? 'min-w-7 gap-0 px-1.5' : 'size-7']
        : 'max-w-full gap-1.5 px-1.5 py-1 text-[12px]'"
      :disabled="!enabledGroups.length"
      :title="triggerTitle"
      :aria-label="triggerAria"
      aria-haspopup="listbox"
      :aria-expanded="open"
      @click="toggleOpen"
    >
      <!-- 小屏双模型：头像组（计划 / 执行 两个品牌图标叠放） -->
      <span v-if="compact && distinctPhaseModels" class="flex items-center -space-x-1.5">
        <VendorLogo
          :vendor="planSlot.vendor || planSlot.label || t('chat.model.noModel')"
          :size="15"
          class="rounded-md ring-2 ring-[var(--color-composer-surface)]"
        />
        <VendorLogo
          :vendor="actSlot.vendor || actSlot.label || t('chat.model.noModel')"
          :size="15"
          class="rounded-md ring-2 ring-[var(--color-composer-surface)]"
        />
      </span>
      <VendorLogo
        v-else
        :vendor="displayedModel?.provider.name || displayedModel?.model.name || t('chat.model.noModel')"
        :size="16"
      />
      <span v-if="!compact && autoRoute && !dualMode" class="shrink-0 text-[var(--color-accent)]" :title="triggerTitle">
        <Sparkles class="size-3" aria-hidden="true" />
      </span>
      <!-- 双模型：P · / A · 直接显示各自生效的模型名；单模型只写模型名（不再挂「单模型 / P/A 不适用」徽标，避免挤换行） -->
      <span v-if="!compact && distinctPhaseModels && !cliRuntime" class="flex min-w-0 items-center gap-1 font-medium">
        <span
          class="flex min-w-0 items-center gap-0.5"
          :class="currentPhase === 'plan' ? 'text-[var(--color-accent)]' : ''"
        >
          <span class="shrink-0 text-[10px] text-[var(--color-dim)]">{{ t("chat.model.phasePrefixPlan") }}</span>
          <span class="max-w-[104px] truncate">{{ planSlot.label || t("chat.model.noModel") }}</span>
        </span>
        <ArrowRight class="size-3 shrink-0 text-[var(--color-dim)]" aria-hidden="true" />
        <span
          class="flex min-w-0 items-center gap-0.5"
          :class="currentPhase === 'act' ? 'text-[var(--color-accent)]' : ''"
        >
          <span class="shrink-0 text-[10px] text-[var(--color-dim)]">{{ t("chat.model.phasePrefixAct") }}</span>
          <span class="max-w-[104px] truncate">{{ actSlot.label || t("chat.model.noModel") }}</span>
        </span>
      </span>
      <span v-else-if="!compact" class="min-w-0 truncate font-medium">
        {{ displayedModel?.model.name || displayedModel?.provider.name || t("chat.model.noModel") }}
      </span>
      <svg
        v-if="!compact"
        class="size-3 shrink-0 text-[var(--color-mut)]"
        viewBox="0 0 12 12"
        fill="none"
        aria-hidden="true"
      >
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </Button>

    <div
      v-if="open"
      class="absolute bottom-[calc(100%+8px)] z-[var(--z-popup)] flex flex-col overflow-y-auto overscroll-contain rounded-xl border border-[var(--color-line-strong)] bg-[var(--color-popover)] shadow-[var(--shadow-menu)]"
      :style="{ maxHeight: `${maxHeight}px`, left: `${panelLeft}px`, width: `${panelWidth}px` }"
      role="listbox"
      :aria-label="t('chat.model.select')"
    >
      <div class="flex flex-none gap-3.5 overflow-x-auto border-b border-[var(--color-line)] px-3.5 pt-2.5">
        <Button
          v-for="tab in tabs"
          :key="tab.id"
          variant="ghost"
          class="relative h-auto rounded-none px-0 pb-2 text-[12px] font-normal hover:bg-transparent"
          :class="
            activeTab === tab.id
              ? 'font-semibold text-[var(--color-txt-strong)] after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-t after:bg-[var(--color-accent)] after:content-\'\']'
              : 'text-[var(--color-mut)]'
          "
          @click="pickTab(tab.id)"
        >
          {{ tab.label }}
        </Button>
      </div>

      <!-- P/A 开关：任何 tab、搜索中都不隐藏；关闭时明确写「单模型」，不再靠看不见的勾表达状态 -->
      <div class="flex flex-none items-center gap-2 border-b border-[var(--color-line)] px-3 py-2">
        <Button
          variant="ghost"
          class="flex min-h-[34px] w-full items-center justify-start gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] font-normal hover:bg-[var(--color-menu-hover)] disabled:cursor-not-allowed disabled:opacity-60"
          :class="
            pairMode && !cliRuntime
              ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
              : 'text-[var(--color-txt)]'
          "
          :disabled="Boolean(cliRuntime)"
          :aria-pressed="pairMode && !cliRuntime"
          :aria-label="t('chat.model.pairMode')"
          :title="cliRuntime ? t('chat.model.pairModeExternal') : t('chat.model.pairModeHint')"
          @click="togglePairMode"
        >
          <span
            class="flex size-3.5 shrink-0 items-center justify-center rounded-full border"
            :class="
              pairMode
                ? 'border-[var(--color-accent)] bg-[var(--color-accent)] text-[var(--color-composer-surface)]'
                : 'border-[var(--color-line-strong)] text-transparent'
            "
            aria-hidden="true"
          >
            <Check class="size-2.5" />
          </span>
          <Layers class="size-3.5 shrink-0 text-[var(--color-accent)]" aria-hidden="true" />
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="truncate">{{ t("chat.model.pairMode") }}</span>
            <span class="w-full truncate text-[11px] font-normal leading-4 text-[var(--color-mut)]">
              {{ pairModeStateText }}
            </span>
          </span>
          <Tag size="compact" variant="outline" class="shrink-0 text-[var(--color-mut)]">
            {{
              cliRuntime
                ? t("chat.model.pairModeNa")
                : pairMode
                  ? t("chat.model.pairModeOnTag")
                  : t("chat.model.singleTag")
            }}
          </Tag>
        </Button>
      </div>

      <template v-if="activeTab === 'model' || activePhase">
        <p
          v-if="activePhase"
          class="mx-3 mt-2 mb-0 flex-none text-[11px] leading-4 text-[var(--color-mut)]"
        >
          {{ t("chat.model.phaseModeHint") }}
        </p>
        <!-- P/A 二级 tab：计划 / 执行各一个，tab 上直接显示该段生效模型与来源 -->
        <div v-if="activePhase" class="flex flex-none gap-2 border-b border-[var(--color-line)] px-3">
          <Button
            v-for="phase in phaseTabs"
            :key="phase.id"
            variant="ghost"
            class="relative flex h-auto min-w-0 flex-1 flex-col items-start gap-0 rounded-none px-0 pb-2 pt-1.5 text-left font-normal hover:bg-transparent"
            :class="
              editingPhase === phase.id
                ? 'text-[var(--color-txt-strong)] after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-t after:bg-[var(--color-accent)] after:content-\'\''
                : 'text-[var(--color-mut)]'
            "
            :aria-label="t('chat.model.editPhase', { phase: phase.label })"
            :aria-pressed="editingPhase === phase.id"
            :title="t('chat.model.editPhaseHint')"
            @click="editingPhase = phase.id"
          >
            <span class="flex w-full items-center gap-1.5 text-[10px] text-[var(--color-dim)]">
              {{ phase.label }}
              <Tag size="compact" variant="outline" class="">
                {{ sourceLabel[slotOf(phase.id).source] }}
              </Tag>
            </span>
            <span class="w-full truncate text-[12px] font-medium">
              {{ slotOf(phase.id).label || t("chat.model.noModel") }}
            </span>
          </Button>
        </div>

        <div class="flex flex-none items-center gap-2 border-b border-[var(--color-line)] px-3 py-2">
          <Search class="size-3.5 shrink-0 text-[var(--color-mut)]" aria-hidden="true" />
          <Input
            ref="searchEl"
            v-model="query"
            variant="ghost"
            class="h-6 min-w-0 flex-1 text-[12px] text-[var(--color-txt-strong)] placeholder:text-[var(--color-dim)]"
            type="search"
            :aria-label="activePhase ? t('chat.model.searchForPhase', { phase: phaseLabel }) : t('chat.model.search')"
            :placeholder="activePhase ? t('chat.model.searchForPhase', { phase: phaseLabel }) : t('chat.model.search')"
          />
        </div>

        <!-- 列各占一行/一列且可收缩（minmax(0,1fr)）：列表超长时在自身容器内滚动，不再溢出弹层 -->
        <div
          class="grid min-h-36 flex-1"
          :class="stackProviders
            ? 'grid-cols-1 grid-rows-[auto_minmax(0,1fr)]'
            : 'grid-cols-[168px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)]'"
        >
          <nav
            class="flex min-h-0 gap-0.5 overflow-auto bg-[var(--color-sunken)] p-1.5"
            :class="stackProviders ? 'flex-row border-b border-[var(--color-line)]' : 'flex-col border-r border-[var(--color-line)]'"
            :aria-label="t('chat.model.providers')"
          >
            <Button variant="ghost" :class="railClass('recent')" @click="selectProvider('recent')">
              <History class="size-4 shrink-0 text-[var(--color-mut)]" aria-hidden="true" />
              <span class="truncate font-normal">{{ t("chat.model.recentlyUsed") }}</span>
            </Button>
            <Button
              v-for="group in enabledGroups"
              :key="group.id"
              variant="ghost"
              :class="railClass(group.id)"
              @click="selectProvider(group.id)"
            >
              <VendorLogo :vendor="group.name" :size="16" />
              <span class="truncate font-normal">{{ group.name }}</span>
            </Button>
          </nav>

          <div class="min-h-0 overflow-auto p-1.5">
            <!-- 顶部常驻项：模型 tab = 自动（推荐）；阶段 tab = 跟随全局默认（清除会话覆盖） -->
            <div v-if="!query.trim()" class="mb-1 border-b border-[var(--color-line-soft)] pb-1">
              <Button
                variant="ghost"
                class="flex min-h-[40px] w-full items-center justify-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-normal hover:bg-[var(--color-menu-hover)]"
                :class="
                  topChoiceSelected
                    ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
                    : 'text-[var(--color-txt)]'
                "
                :aria-label="activePhase ? t('chat.model.followGlobal') : t('model-routing.modelRouting.autoAria')"
                :title="activePhase ? t('chat.model.followGlobalHint') : t('model-routing.modelRouting.autoHint')"
                @click="pickTopChoice"
              >
                <Check
                  class="size-3.5 shrink-0 text-[var(--color-accent)]"
                  :class="topChoiceSelected ? '' : 'invisible'"
                  aria-hidden="true"
                />
                <Sparkles class="size-3.5 shrink-0 text-[var(--color-accent)]" aria-hidden="true" />
                <span class="flex min-w-0 flex-1 flex-col">
                  <span class="truncate">{{ activePhase ? t('chat.model.followGlobal') : t("model-routing.modelRouting.auto") }}</span>
                  <!-- 阶段 tab 的说明交给按钮 title（弹层高度有限）；模型 tab 保留自动模式的副标题 -->
                  <span
                    v-if="!activePhase"
                    class="w-full truncate text-[11px] font-normal leading-4 text-[var(--color-mut)]"
                  >
                    {{ t("model-routing.modelRouting.autoSubtitle") }}
                  </span>
                  <span
                    v-if="activePhase && globalPhaseDefault"
                    class="w-full truncate text-[11px] font-normal leading-4 text-[var(--color-accent)]"
                  >
                    {{ t("chat.model.followGlobalCurrent", { model: globalPhaseDefaultLabel }) }}
                  </span>
                  <span
                    v-else-if="activePhase"
                    class="w-full truncate text-[11px] font-normal leading-4 text-[var(--color-dim)]"
                  >
                    {{ t("chat.model.followGlobalUnset") }}
                  </span>
                  <span
                    v-if="!activePhase && autoRoute && lastRouting"
                    class="w-full truncate text-[11px] font-normal leading-4 text-[var(--color-mut)]"
                  >
                    {{ t("model-routing.modelRouting.routedTo", { model: lastRouting.modelName }) }}
                  </span>
                </span>
              </Button>
              <!-- 上次路由理由（简短）：仅自动模式下有记录时展示 -->
              <p
                v-if="!activePhase && autoRoute && routingReason"
                class="m-0 px-2.5 pb-1.5 pt-0.5 text-[11px] leading-4 text-[var(--color-mut)]"
                :title="routingReason"
              >
                {{ t("model-routing.modelRouting.reasonPrefix") }}{{ routingReason }}
              </p>
            </div>
            <Button
              v-for="item in filtered"
              :key="itemKey(item.providerId, item.model.id)"
              variant="ghost"
              class="flex min-h-[34px] w-full items-center justify-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-normal hover:bg-[var(--color-menu-hover)]"
              :class="
                isSelected(item.providerId, item.model.id)
                  ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
                  : 'text-[var(--color-txt)]'
              "
              :title="activePhase ? t('chat.model.pickForPhase', { phase: phaseLabel }) : undefined"
              @click="pick(item.providerId, item.model.id)"
            >
              <Check
                class="size-3.5 shrink-0 text-[var(--color-accent)]"
                :class="isSelected(item.providerId, item.model.id) ? '' : 'invisible'"
                aria-hidden="true"
              />
              <span class="min-w-0 flex-1 truncate">
                <span>{{ item.model.name }}</span>
                <!-- 阶段 tab：标出全局默认来源（会话未覆盖时即生效模型） -->
                <Tag size="compact" variant="outline"
                  v-if="isPhaseGlobalDefault(item.providerId, item.model.id)"
                  class="ml-1.5 text-[var(--color-mut)]"
                >
                  {{ t("chat.model.globalDefault") }}
                </Tag>
              </span>
              <Tag size="compact" variant="outline"
                v-if="item.model.custom"
                class="shrink-0 text-[var(--color-mut)]"
              >
                {{ t("chat.model.custom") }}
              </Tag>
            </Button>
            <p v-if="!filtered.length" class="m-0 px-3 py-4 text-center text-[12px] text-[var(--color-mut)]">
              {{ t("chat.model.noMatch") }}
            </p>
          </div>
        </div>
      </template>

      <!-- 外部 agent：本机已安装的 CLI 可作为会话底座（未安装只显示状态，不可选） -->
      <div v-else-if="activeTab === 'external'" class="flex flex-col gap-0.5">
        <Button
          v-for="runtime in cliRuntimes"
          :key="runtime.id"
          variant="ghost"
          class="h-9 w-full justify-start gap-2 rounded-md px-2.5 text-[13px] font-normal"
          :disabled="!runtime.path"
          @click="toggleRuntime(runtime.id)"
        >
          <Check
            class="size-3.5 shrink-0 text-[var(--color-accent)]"
            :class="chatStore.sessionRuntimeCli === runtime.id ? '' : 'invisible'"
            aria-hidden="true"
          />
          <span class="min-w-0 flex-1 truncate text-left">{{ runtime.label }}</span>
          <span v-if="!runtime.path" class="shrink-0 text-[11px] text-[var(--color-mut)]">
            {{ t("chat.model.cliNotInstalled") }}
          </span>
        </Button>
        <p
          v-if="chatStore.sessionRuntimeCli && !currentRuntimeResumable"
          class="m-0 px-3 pt-2 pb-0 text-[11px] leading-relaxed text-[var(--color-mut)]"
        >
          {{ t("chat.model.cliNoResumeHint") }}
        </p>
        <div
          v-if="cliBinding && cliBinding.runtime === chatStore.sessionRuntimeCli"
          class="flex items-center justify-between gap-2 px-3 pt-2"
        >
          <span class="min-w-0 text-[11px] leading-relaxed text-[var(--color-mut)]">
            {{
              cliBinding.state === "active"
                ? t("chat.model.cliBindingActive")
                : cliBinding.state === "stale"
                  ? t("chat.model.cliBindingStale")
                  : t("chat.model.cliBindingInvalid")
            }}
          </span>
          <button
            v-if="cliBinding.state !== 'active'"
            type="button"
            class="shrink-0 cursor-pointer rounded border-0 bg-transparent p-0 text-[11px] text-[var(--color-accent)] underline"
            @click="resetCliBinding"
          >
            {{ t("chat.model.cliBindingReset") }}
          </button>
        </div>
        <p class="m-0 px-3 py-3 text-[11px] leading-relaxed text-[var(--color-mut)]">
          {{ t("chat.model.cliHint") }}
        </p>
      </div>
      <div v-else class="m-0 px-3 py-4 text-center text-[12px] text-[var(--color-mut)]">
        {{ t("chat.model.noSubAgents") }}
      </div>
    </div>
  </div>
</template>
