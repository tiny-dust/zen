<script setup lang="ts">
import { computed, ref } from "vue";

import FileContextMenu from "@/components/files/FileContextMenu.vue";
import FileIcon from "@/components/files/FileIcon.vue";
import { resolveFileRefPath } from "@/components/files/file-ref";
import { Tag } from "@/components/ui/tag";
import { fileBasename } from "@/lib/file-icons";

defineOptions({ inheritAttrs: false });
const props = withDefaults(defineProps<{
  path: string;
  name?: string;
  kind?: "file" | "directory";
  root?: string;
  size?: "compact" | "default" | "attachment";
  interactive?: boolean;
}>(), { kind: "file", root: "", size: "compact", interactive: false });
const emit = defineEmits<{ activate: [] }>();
const label = computed(() => props.name ?? fileBasename(props.path));
const iconPath = computed(() => !props.name || props.name === fileBasename(props.path) ? props.path : props.name);
const title = computed(() => props.root ? resolveFileRefPath(props.path, props.root) : props.path);
const menu = ref<{ x: number; y: number } | null>(null);

function onContextMenu(event: MouseEvent) {
  if (!props.path) return;
  event.preventDefault();
  event.stopPropagation();
  menu.value = { x: event.clientX, y: event.clientY };
}
</script>

<template>
  <Tag
    v-bind="$attrs"
    :size="size"
    variant="outline"
    :interactive="interactive"
    :title="title"
    @activate="emit('activate')"
    @contextmenu="onContextMenu"
  >
    <template #icon><FileIcon :path="iconPath" :kind="kind" /></template>
    <slot>{{ label }}</slot>
    <template v-if="menu" #trailing>
      <FileContextMenu
        :path="path"
        :kind="kind"
        :root="root"
        :x="menu.x"
        :y="menu.y"
        @close="menu = null"
      />
    </template>
  </Tag>
</template>
