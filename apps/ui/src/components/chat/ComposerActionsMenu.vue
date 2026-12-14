<script setup lang="ts">
import { IconAt as AtSign, IconFilePlus as FilePlus, IconGauge as Gauge, IconHelp as Help, IconLock as Lock, IconPlus as Plus, IconSparkles as Sparkles, IconTool as Wrench } from "@tabler/icons-vue";
import { ref } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export type ComposerAction = "file" | "reference" | "skill" | "mcp" | "context" | "permission" | "help";
const emit = defineEmits<{ choose: [action: ComposerAction]; prepare: [] }>();
const { t } = useI18n();
const open = ref(false);
let selected: ComposerAction | null = null;
function choose(action: ComposerAction) { selected = action; }
function onCloseAutoFocus(event: Event) {
  // Dispatch after the menu releases its focus trap; Escape still returns to +.
  if (!selected) return;
  event.preventDefault();
  const action = selected;
  selected = null;
  emit("choose", action);
}
function rememberCaret(event: KeyboardEvent) {
  if (!open.value && ["Enter", " ", "ArrowDown"].includes(event.key)) emit("prepare");
}
</script>

<template>
  <DropdownMenu v-model:open="open" :modal="false">
    <DropdownMenuTrigger as-child>
      <Button variant="ghost" size="icon-sm" class="composer-add" :aria-label="t('composerSurface.add')" :title="t('composerSurface.add')" @pointerdown.capture="emit('prepare')" @keydown.capture="rememberCaret">
        <Plus class="size-5" aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="start" :side-offset="10" class="w-64 p-1.5" data-testid="composer-add-menu" @close-auto-focus="onCloseAutoFocus">
      <DropdownMenuItem data-composer-action="file" class="composer-menu-item" @select="choose('file')"><FilePlus />{{ t('composerSurface.attach') }}</DropdownMenuItem>
      <DropdownMenuItem data-composer-action="reference" class="composer-menu-item" @select="choose('reference')"><AtSign />{{ t('composerSurface.reference') }}<DropdownMenuShortcut>@</DropdownMenuShortcut></DropdownMenuItem>
      <DropdownMenuItem data-composer-action="skill" class="composer-menu-item" @select="choose('skill')"><Sparkles />{{ t('composerSurface.skills') }}<DropdownMenuShortcut>/</DropdownMenuShortcut></DropdownMenuItem>
      <DropdownMenuItem data-composer-action="mcp" class="composer-menu-item" @select="choose('mcp')"><Wrench />{{ t('composerSurface.tools') }}<DropdownMenuShortcut>#</DropdownMenuShortcut></DropdownMenuItem>
      <DropdownMenuSeparator />
      <slot name="options" />
      <DropdownMenuItem data-composer-action="context" class="composer-menu-item" @select="choose('context')"><Gauge />{{ t('composerSurface.context') }}</DropdownMenuItem>
      <DropdownMenuItem data-composer-action="permission" class="composer-menu-item" @select="choose('permission')"><Lock />{{ t('composerSurface.permissions') }}</DropdownMenuItem>
      <DropdownMenuItem data-composer-action="help" class="composer-menu-item" @select="choose('help')"><Help />{{ t('composerSurface.help') }}</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<style scoped>
.composer-add { flex: none; border-radius: var(--radius-md); border-color: var(--color-line); color: var(--color-txt); }
.composer-add:hover, .composer-add[aria-expanded="true"] { border-color: var(--color-line-strong); color: var(--color-txt-strong); }
.composer-menu-item { min-height:36px; padding-inline:10px; gap:10px; }
</style>
