<script setup lang="ts">
import { IconCheck } from "@tabler/icons-vue";
import { RadioGroupItem, RadioGroupRoot } from "reka-ui";
import { useI18n } from "vue-i18n";
import { isThemeStyle, THEME_STYLES, type ThemeStyle } from "@vela/shared";

defineProps<{ modelValue: ThemeStyle }>();
const emit = defineEmits<{ "update:modelValue": [style: ThemeStyle] }>();
const { t } = useI18n();
</script>

<template>
  <RadioGroupRoot
    class="style-picker"
    :aria-label="t('settings.general.themeStyle')"
    :model-value="modelValue"
    @update:model-value="isThemeStyle($event) && emit('update:modelValue', $event)"
  >
    <RadioGroupItem
      v-for="style in THEME_STYLES"
      :key="style"
      :value="style"
      :data-testid="`theme-style-${style}`"
      :aria-label="t(`settings.general.themeStyles.${style}`)"
      class="style-option"
    >
      <span class="sample" aria-hidden="true" :data-sample="style">
        <span class="sample-nav"><i /><i /><i /></span>
        <span class="sample-main"><i /><i /><i /></span>
      </span>
      <span class="flex min-w-0 items-center justify-center gap-1 px-1">
        <IconCheck v-if="modelValue === style" class="size-3.5 shrink-0 text-[var(--color-accent)]" aria-hidden="true" />
        <span class="truncate">{{ t(`settings.general.themeStyles.${style}`) }}</span>
      </span>
    </RadioGroupItem>
  </RadioGroupRoot>
</template>

<style scoped>
.style-picker {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
@container (width < 440px) {
  .style-picker { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.style-option {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 6px;
  padding: 4px 4px 6px;
  border-radius: var(--radius-md);
  border: 1px solid var(--color-line);
  color: var(--color-txt);
  font-size: 12px;
  cursor: pointer;
}
.style-option:hover { border-color: var(--color-line-strong); }
.style-option[data-state="checked"] {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 7%, transparent);
}
.style-option:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
.sample {
  --ink: var(--sample-ink, var(--color-txt-strong));
  --paper: var(--sample-paper, var(--color-main-bg));
  --tint: var(--sample-tint, var(--color-accent));
  --veil: var(--sample-surface, color-mix(in srgb, var(--ink) 8%, var(--paper)));
  display: grid;
  grid-template-columns: 30% 1fr;
  height: 66px;
  overflow: hidden;
  background: var(--paper);
  border-radius: var(--radius-xs);
  box-shadow: inset 0 0 0 1px var(--color-line-soft);
}
.sample-nav, .sample-main { display: flex; flex-direction: column; gap: 5px; padding: 8px 5px; }
.sample-nav { background: var(--veil); }
.sample-main { padding-inline: 10%; }
.sample i { height: 3px; border-radius: 10px; background: color-mix(in srgb, var(--ink) 22%, transparent); }
.sample-nav i:first-child { width: 6px; height: 6px; background: var(--tint); }
.sample-nav i:last-child { width: 70%; }
.sample-main i:first-child { width: 60%; height: 8px; margin-left: auto; background: var(--veil); }
.sample-main i:nth-child(2) { width: 75%; }
.sample-main i:last-child { height: 13px; margin-top: auto; border-radius: var(--sample-radius, 6px); border: 1px solid var(--color-line-strong); background: var(--paper); }
[data-sample="codex"] { --tint: var(--sample-tint, var(--ink)); }
[data-sample="glass"] {
  gap: 4px;
  padding: 4px;
  background: radial-gradient(ellipse at 0% 100%, var(--accent-preview-blue), transparent 75%),
              radial-gradient(ellipse at 100% 0%, var(--accent-preview-purple), transparent 80%), var(--paper);
}
[data-sample="glass"] > span {
  background: color-mix(in srgb, var(--paper) 62%, transparent);
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--theme-preview-light) 60%, transparent);
}
[data-sample="nomi"] { --tint: var(--sample-tint, var(--accent-preview-nomi)); }
[data-sample="nomi"] .sample-nav { border-right: 1px solid var(--color-line); }
[data-sample="nomi"] .sample-main i:first-child { background: color-mix(in srgb, var(--tint) 35%, var(--paper)); }
[data-sample="nomi"] .sample-main i:last-child { border-radius: var(--sample-radius, 4px); }
[data-sample="neumorphic"] { background: var(--veil); }
[data-sample="neumorphic"] .sample-nav { margin: 6px 2px 6px 6px; border-radius: 5px; }
[data-sample="neumorphic"] .sample-main i:last-child,
[data-sample="neumorphic"] .sample-main i:first-child,
[data-sample="neumorphic"] .sample-nav {
  border: none;
  background: var(--veil);
  box-shadow: 2px 2px 4px color-mix(in srgb, var(--theme-preview-dark) 26%, transparent),
              -2px -2px 4px color-mix(in srgb, var(--theme-preview-light) 45%, transparent);
}

</style>
