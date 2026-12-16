<script setup lang="ts">
import type { CatalogProject, ProjectBranch } from "./project-tree";

defineSlots<{ default(props: { node: ProjectBranch; project: CatalogProject; open: boolean }): unknown }>();

withDefaults(defineProps<{
  nodes: ProjectBranch[];
  expanded: (node: ProjectBranch) => boolean;
  depth?: number;
}>(), { depth: 0 });
</script>

<template>
  <ul class="project-tree" :class="{ 'project-children': depth > 0, 'tree-deep': depth > 3 }">
    <li v-for="node in nodes" :key="node.project.path" class="project-branch"
      :class="{ 'branch-running': node.running || node.runningChildren }">
      <slot :node="node" :project="node.project" :open="expanded(node)" />
      <WorkspaceProjectTree v-if="node.children.length && expanded(node)" :nodes="node.children"
        :expanded="expanded" :depth="depth + 1">
        <template #default="branch"><slot v-bind="branch" /></template>
      </WorkspaceProjectTree>
    </li>
  </ul>
</template>

<style scoped>
.project-tree { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; list-style:none; margin:0; padding:0; min-width:0; }
.project-branch { position:relative; min-width:0; }
.project-children { --indent:14px; margin:8px 0 0 var(--indent); padding-left:var(--indent); border-left:1px solid var(--color-line); }
.project-children > li::before { content:""; position:absolute; top:24px; right:100%; width:var(--indent); border-top:1px solid var(--color-line); }
.project-children > .branch-running::before { border-color:var(--color-ok); }
.tree-deep { --indent:4px; }
@container (max-width:380px) {
  .project-children { --indent:6px; }
  .tree-deep { --indent:2px; }
}
</style>
