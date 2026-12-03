<script setup lang="ts">
import { IconCheck as Check, IconCpu as Cpu, IconPlug as Plug, IconSparkles as Sparkles } from "@tabler/icons-vue";
import { computed, ref } from "vue";

import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

interface RemoteSkill {
  name: string;
  description: string;
}

interface RemoteTool {
  server: string;
  name: string;
  description: string;
}

interface RemoteModel {
  providerId: string;
  modelId: string;
  label: string;
  providerName: string;
}

const props = defineProps<{
  skills: RemoteSkill[];
  tools: RemoteTool[];
  models: RemoteModel[];
  currentModel: { providerId: string; modelId: string } | null;
  disabled: boolean;
}>();

const emit = defineEmits<{
  "insert-skill": [payload: { token: string }];
  "insert-tool": [payload: { token: string }];
  "set-model": [payload: { providerId: string; modelId: string }];
}>();

type Panel = "skills" | "tools" | "models";
const panel = ref<Panel | null>(null);

function setOpen(name: Panel, open: boolean) {
  panel.value = open ? name : null;
}

function insertSkill(skill: RemoteSkill) {
  emit("insert-skill", { token: `/skill:${skill.name} ` });
  panel.value = null;
}

function insertTool(tool: RemoteTool) {
  emit("insert-tool", { token: `#mcp:${tool.server}.${tool.name} ` });
  panel.value = null;
}

function isCurrent(model: RemoteModel) {
  return props.currentModel?.providerId === model.providerId && props.currentModel?.modelId === model.modelId;
}

function selectModel(model: RemoteModel) {
  emit("set-model", { providerId: model.providerId, modelId: model.modelId });
  panel.value = null;
}

const currentModelLabel = computed(() => {
  if (!props.currentModel) return "选择模型";
  const match = props.models.find((model) => isCurrent(model));
  return match?.label ?? props.currentModel.modelId;
});
</script>

<template>
  <div class="remote-tools" role="toolbar" aria-label="输入辅助">
    <Popover :open="panel === 'models'" @update:open="(value) => setOpen('models', value)">
      <PopoverTrigger as-child>
        <Button
          variant="ghost"
          class="remote-tools-chip h-auto flex-none gap-1.5 rounded-full text-xs font-medium"
          aria-label="切换模型"
          :disabled="props.disabled"
        >
          <Cpu aria-hidden="true" />
          <span class="remote-tools-chip-label">{{ currentModelLabel }}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" class="remote-tools-panel w-[min(320px,calc(100vw-24px))] p-1" aria-label="模型列表">
        <p v-if="!props.models.length" class="remote-tools-empty">桌面端未启用任何模型</p>
        <Command v-else class="h-auto max-h-[min(60vh,280px)]">
          <CommandInput placeholder="搜索模型" />
          <CommandList>
            <CommandEmpty>没有匹配的模型</CommandEmpty>
            <CommandItem
              v-for="model in props.models"
              :key="`${model.providerId}/${model.modelId}`"
              :value="`${model.label} ${model.modelId}`"
              :keywords="[model.providerName]"
              :aria-current="isCurrent(model) ? 'true' : undefined"
              class="items-center gap-2 px-2 py-1.5"
              @select="selectModel(model)"
            >
              <span class="remote-tools-model-copy">
                <span class="remote-tools-item-name">{{ model.label }}</span>
                <span class="remote-tools-item-desc">{{ model.providerName }}</span>
              </span>
              <Check v-if="isCurrent(model)" class="remote-tools-check" aria-hidden="true" />
            </CommandItem>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>

    <Popover :open="panel === 'skills'" @update:open="(value) => setOpen('skills', value)">
      <PopoverTrigger as-child>
        <Button
          variant="ghost"
          class="remote-tools-chip h-auto flex-none gap-1.5 rounded-full text-xs font-medium"
          aria-label="选择技能"
          :disabled="props.disabled"
        >
          <Sparkles aria-hidden="true" />
          <span>技能</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" class="remote-tools-panel w-[min(320px,calc(100vw-24px))] p-1" aria-label="技能列表">
        <p v-if="!props.skills.length" class="remote-tools-empty">桌面端未启用任何技能</p>
        <Command v-else class="h-auto max-h-[min(60vh,280px)]">
          <CommandInput placeholder="搜索技能" />
          <CommandList>
            <CommandEmpty>没有匹配的技能</CommandEmpty>
            <CommandItem
              v-for="skill in props.skills"
              :key="skill.name"
              :value="skill.name"
              :keywords="[skill.description]"
              class="flex-col items-start gap-0.5 px-2 py-1.5"
              @select="insertSkill(skill)"
            >
              <span class="remote-tools-item-name">/{{ skill.name }}</span>
              <span class="remote-tools-item-desc">{{ skill.description }}</span>
            </CommandItem>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>

    <Popover :open="panel === 'tools'" @update:open="(value) => setOpen('tools', value)">
      <PopoverTrigger as-child>
        <Button
          variant="ghost"
          class="remote-tools-chip h-auto flex-none gap-1.5 rounded-full text-xs font-medium"
          aria-label="选择 MCP 工具"
          :disabled="props.disabled"
        >
          <Plug aria-hidden="true" />
          <span>MCP</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" class="remote-tools-panel w-[min(320px,calc(100vw-24px))] p-1" aria-label="MCP 工具列表">
        <p v-if="!props.tools.length" class="remote-tools-empty">桌面端未启用任何 MCP 服务</p>
        <Command v-else class="h-auto max-h-[min(60vh,280px)]">
          <CommandInput placeholder="搜索 MCP 工具" />
          <CommandList>
            <CommandEmpty>没有匹配的 MCP 工具</CommandEmpty>
            <CommandItem
              v-for="tool in props.tools"
              :key="`${tool.server}.${tool.name}`"
              :value="`${tool.server}.${tool.name}`"
              :keywords="[tool.description]"
              class="flex-col items-start gap-0.5 px-2 py-1.5"
              @select="insertTool(tool)"
            >
              <span class="remote-tools-item-name">{{ tool.server }} · {{ tool.name }}</span>
              <span class="remote-tools-item-desc">{{ tool.description }}</span>
            </CommandItem>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  </div>
</template>

<style scoped>
.remote-tools {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  padding: 1px;
  scrollbar-width: none;
  scroll-snap-type: x proximity;
  overscroll-behavior-x: contain;
}
.remote-tools::-webkit-scrollbar { display: none; }
/* 手机输入坞工具行：一行胶囊，44px 保持可点区域 */
.remote-tools-chip {
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--color-line);
  background: var(--color-np-btn-bg);
  color: var(--color-mut);
  scroll-snap-align: start;
}
.remote-tools-chip:hover { color: var(--color-txt-strong); }
.remote-tools-chip-label { max-width: 148px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.remote-tools-empty { margin: 0; padding: 10px 8px; color: var(--color-mut); font-size: 12px; line-height: 1.6; }
.remote-tools-item-name { color: var(--color-txt-strong); font-size: 13px; font-family: var(--font-mono); }
.remote-tools-item-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  color: var(--color-mut);
  font-size: 12px;
  line-height: 1.5;
}
.remote-tools-model-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.remote-tools-model-copy .remote-tools-item-name { font-family: var(--font-sans); }
.remote-tools-check { margin-left: auto; flex: none; color: var(--color-accent); }
</style>
