<script setup lang="ts">
import { ChevronDown, ChevronRight, Folder, FolderOpen } from "@lucide/vue";
import type { WorkspaceProject } from "@vela/shared";
import { computed, ref, watch } from "vue";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { i18n } from "@/locales";
import { projectTree, type ProjectBranch } from "./project-tree";
import WorkspaceProjectTree from "./WorkspaceProjectTree.vue";

const props = defineProps<{
  projects: WorkspaceProject[];
  root?: string;
  repositories: string[];
  selected: string[];
  disabled: boolean;
}>();
const emit = defineEmits<{ toggle: [relativePath: string] }>();
const { t } = i18n.global;
const selectedPaths = computed(() => new Set(props.selected));
const atLimit = computed(() => selectedPaths.value.size >= 300); // workspace-project-organization.validGroup
const query = ref("");
const normalize = (text: string) => text.replaceAll("\\", "/").toLowerCase();
const term = computed(() => normalize(query.value.trim()));
const collapsed = ref(new Set<string>());
const searchCollapsed = ref(new Set<string>());
const hidden = computed(() => term.value ? searchCollapsed.value : collapsed.value);
watch(term, () => searchCollapsed.value.clear());
const expanded = (branch: ProjectBranch) => !hidden.value.has(branch.project.path);

// Show intermediate directories even when they contain no project manifest or Git metadata.
const tree = computed(() => {
  const directories = new Set(props.repositories);
  for (const { path, relativePath } of props.projects) {
    const offset = path.length - relativePath.length;
    for (const separator of relativePath.matchAll(/[\\/]/g)) {
      directories.add(path.slice(0, offset + separator.index));
    }
  }
  return projectTree(props.projects, [...directories], props.root ?? "", [], () => false);
});
function match(branches: ProjectBranch[], text: string): ProjectBranch[] {
  return branches.flatMap(branch => {
    const { project } = branch;
    if (normalize(project.relativePath).includes(text) || normalize(project.name).includes(text)) return [branch];
    const children = match(branch.children, text);
    return children.length ? [{ ...branch, children }] : [];
  });
}
const results = computed(() => term.value ? match(tree.value, term.value) : tree.value);
</script>

<template>
  <div class="group-members" role="group">
    <div class="picker-tools">
      <Input v-model="query" type="search" :placeholder="t('workspaceManagement.searchGroupProjects')"
        :aria-label="t('workspaceManagement.searchGroupProjects')" />
      <span role="status">{{ t('workspaceManagement.groupSelected', { count: selectedPaths.size }) }}</span>
    </div>
    <p v-if="atLimit" role="status">{{ t('workspaceManagement.groupLimit') }}</p>
    <div v-if="results.length" class="picker-scroll">
      <WorkspaceProjectTree :nodes="results" :expanded="expanded">
        <template #default="{ node, project, open }">
          <div class="picker-row">
            <label v-if="!project.kind" :title="project.relativePath">
              <Checkbox :aria-label="project.name" :aria-description="project.relativePath"
                :model-value="selectedPaths.has(project.relativePath)"
                :disabled="disabled || (atLimit && !selectedPaths.has(project.relativePath))"
                @update:model-value="emit('toggle', project.relativePath)" />
              <span>{{ project.name }}</span>
              <small v-if="project.relativePath !== project.name">{{ project.relativePath }}</small>
            </label>
            <Button v-if="node.children.length" variant="ghost" :size="project.kind ? 'sm' : 'icon-xs'"
              :class="{ 'picker-folder': project.kind }" :aria-expanded="open"
              :aria-label="t(open ? 'workspaceManagement.collapseProject' : 'workspaceManagement.expandProject', { name: project.name })"
              @click="open ? hidden.add(project.path) : hidden.delete(project.path)">
              <template v-if="project.kind">
                <FolderOpen v-if="open" class="folder-icon" aria-hidden="true" /><Folder v-else class="folder-icon" aria-hidden="true" />
                <span>{{ project.name }}</span>
              </template>
              <ChevronDown class="picker-chevron" v-if="open" aria-hidden="true" /><ChevronRight class="picker-chevron" v-else aria-hidden="true" />
            </Button>
          </div>
        </template>
      </WorkspaceProjectTree>
    </div>
    <p v-else role="status">{{ t(projects.length ? 'workspaceManagement.noGroupMatches' : 'workspaceManagement.noProjects') }}</p>
  </div>
</template>

<style scoped>
.group-members { display:grid; grid-template-columns:minmax(0,1fr); gap:6px; min-width:0; color:var(--color-mut); font-size:var(--font-size-xs); }
.picker-tools { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.picker-tools input { flex:1 1 144px; font-size:var(--font-size-sm); }
.picker-scroll { max-height:min(36vh,320px); overflow:auto; overscroll-behavior:contain; }
.picker-scroll :deep(.project-tree) { gap:2px; }
.picker-scroll :deep(.project-children) { margin-top:2px; }
.picker-scroll :deep(.project-children > li::before) { top:calc(var(--control-h-sm) / 2); }
.picker-row, .picker-row label { display:flex; align-items:center; min-width:0; }
.picker-row label, .picker-folder { flex:1; justify-content:flex-start; gap:6px; min-width:0; padding:0 6px; min-height:var(--control-h-sm); border-radius:var(--radius-sm); color:var(--color-txt); font-size:var(--font-size-sm); }
.picker-folder { font-weight:500; padding-inline:5px 3px; }
.picker-folder .folder-icon { color:var(--color-mut); }
.picker-folder .picker-chevron { margin-left:auto; }
.picker-row :deep([role="checkbox"]), .picker-folder .folder-icon { width:16px; height:16px; flex:none; }
.picker-row label:hover, .picker-row label:focus-within { background:var(--color-menu-hover); }
.picker-row label:has([aria-checked="true"]) { background:var(--color-side-sel); }
.picker-row span, .picker-row small { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.picker-row small { margin-left:auto; max-width:48%; font:var(--font-size-xs)/1.5 var(--font-mono); color:var(--color-mut); }
@container (max-width:400px) {
  .picker-row label { display:grid; grid-template-columns:auto minmax(0,1fr); gap:0 6px; padding-block:3px; }
  .picker-row small { grid-column:2; margin:0; max-width:100%; }
}
</style>
