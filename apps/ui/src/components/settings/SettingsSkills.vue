<script setup lang="ts">
import { IconFolderOpen as FolderOpen, IconPlus as Plus, IconRefresh as RefreshCw, IconTrash as Trash2 } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";
import { onMounted, ref } from "vue";

import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { skillSourceLabel } from "@/lib/skill-source";
import { useAgentStore } from "@/stores/agent";

/**
 * 技能：技能目录扫描（系统目录 + 自定义多路径）。MCP 服务在独立面板配置。
 */
const { t } = useI18n();
const agentStore = useAgentStore();
const { skills, settings } = storeToRefs(agentStore);
const newSkillPath = ref("");
const errorMessage = ref("");

const SKILL_SYSTEM_DIRS = [
  { path: "~/.zen/skills", label: "Vela 技能" },
  { path: "~/.claude/skills", label: "Claude Code 兼容" },
  { path: "~/.agents/skills", label: "Agent Skills 通用" },
];

onMounted(() => {
  void refreshSkills();
});

async function refreshSkills() {
  errorMessage.value = "";
  try {
    await agentStore.refreshSkills();
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  }
}

async function addSkillPath() {
  errorMessage.value = "";
  try {
    const path = (newSkillPath.value.trim() || await agentStore.pickDirectory() || "").trim();
    if (!path || settings.value.skillExtraPaths.includes(path)) return;
    await agentStore.updateSettings({ skillExtraPaths: [...settings.value.skillExtraPaths, path] });
    newSkillPath.value = "";
    await refreshSkills();
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  }
}

async function removeSkillPath(path: string) {
  errorMessage.value = "";
  try {
    await agentStore.updateSettings({ skillExtraPaths: settings.value.skillExtraPaths.filter((item) => item !== path) });
    await refreshSkills();
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  }
}
</script>

<template>
  <div class="flex flex-col gap-5">
    <p v-if="errorMessage" role="alert" class="m-0 text-[12px] text-[var(--color-danger-fg)]">{{ errorMessage }}</p>
    <section class="flex flex-col gap-2.5">
      <div class="flex items-center justify-between gap-2">
        <h3 class="m-0 text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.skills.title") }}</h3>
        <Button variant="ghost" size="sm" @click="refreshSkills">
          <RefreshCw :size="13" data-icon="inline-start" />{{ t("settings.skills.rescan") }}
        </Button>
      </div>
      <p class="m-0 text-[12px] text-[var(--color-mut)]">
        {{ t("settings.skills.desc") }}
      </p>
      <div class="flex flex-wrap gap-1.5">
        <Tag size="compact" v-for="dir in SKILL_SYSTEM_DIRS" :key="dir.path" variant="outline">
          <template #icon><FolderOpen /></template>
          {{ dir.path }}
        </Tag>
      </div>

      <div v-if="skills.length" class="flex flex-col gap-1.5">
        <div
          v-for="skill in skills"
          :key="skill.id"
          class="rounded-xl border border-[var(--color-line)] px-3 py-2"
        >
          <div class="flex items-center gap-2">
            <span class="text-[12px] font-medium text-[var(--color-txt-strong)]">
              {{ skill.name }}
            </span>
            <Tag size="compact" variant="secondary">
              {{ skillSourceLabel(skill) }}
            </Tag>
          </div>
          <p v-if="skill.description" class="m-0 mt-0.5 line-clamp-2 text-[11px] text-[var(--color-mut)]">
            {{ skill.description }}
          </p>
          <p class="m-0 mt-0.5 truncate text-[10px] text-[var(--color-dim)]">{{ skill.dir }}</p>
        </div>
      </div>
      <p v-else class="m-0 text-[12px] text-[var(--color-dim)]">
        {{ t("settings.skills.empty") }}
      </p>

      <div class="flex flex-col gap-1.5">
        <div class="text-[12px] text-[var(--color-mut)]">{{ t("settings.skills.customDirs") }}</div>
        <div
          v-for="path in settings.skillExtraPaths"
          :key="path"
          class="flex items-center gap-2 rounded-lg border border-[var(--color-line)] px-2.5 py-1.5"
        >
          <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-txt)]">{{ path }}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            :aria-label="t('settings.skills.removeDirAria')"
            @click="removeSkillPath(path)"
          >
            <Trash2 :size="13" />
          </Button>
        </div>
        <div class="flex items-center gap-2">
          <Button variant="outline" size="sm" @click="addSkillPath">
            <Plus :size="13" data-icon="inline-start" />{{ t("settings.skills.addDir") }}
          </Button>
          <Input
            v-model="newSkillPath"
            class="h-8 flex-1 bg-[var(--color-np-btn-bg)] text-[12px]"
            :placeholder="t('settings.skills.pathPlaceholder')"
            @keydown.enter="addSkillPath"
          />
        </div>
      </div>
    </section>
  </div>
</template>
