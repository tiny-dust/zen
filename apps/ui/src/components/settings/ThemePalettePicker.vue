<script setup lang="ts">
import { Disclosure } from "@/components/ui/collapsible";
import { IconDeviceDesktop, IconMoon, IconSun } from "@tabler/icons-vue";
import { RadioGroupItem, RadioGroupRoot } from "reka-ui";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { THEME_PRESET_INFO, normalizeTheme, type ThemeMode, type ThemeSelection } from "@vela/shared";

const props = defineProps<{ modelValue: ThemeSelection }>();
const emit = defineEmits<{ "update:modelValue": [theme: ThemeMode] }>();
const { t } = useI18n();
const modes = [
  { value: "light", icon: IconSun, label: "settings.general.themeLight" },
  { value: "dark", icon: IconMoon, label: "settings.general.themeDark" },
  { value: "system", icon: IconDeviceDesktop, label: "settings.general.themeSystem" },
] as const;
const palettes = THEME_PRESET_INFO.filter(({ id }) => id !== "light" && id !== "dark");
const paletteSelected = computed(() => palettes.some(({ id }) => id === props.modelValue));
const palettesOpen = ref(paletteSelected.value);
watch(paletteSelected, selected => { palettesOpen.value = selected; });
</script>

<template>
  <div class="flex flex-col gap-2" data-testid="theme-presets">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-[13px] text-[var(--color-txt)]">{{ t("settings.general.theme") }}</span>
      <RadioGroupRoot
        :aria-label="t('settings.general.theme')"
        :model-value="modelValue"
        @update:model-value="emit('update:modelValue', normalizeTheme($event))"
        class="flex flex-wrap gap-0.5 rounded-[var(--radius-md)] bg-[var(--color-sunken)] p-0.5">
        <RadioGroupItem
          v-for="mode in modes"
          :key="mode.value"
          :value="mode.value"
          :data-testid="`theme-preset-${mode.value}`"
          class="choice data-[state=checked]:bg-[var(--color-main-bg)] data-[state=checked]:shadow-xs"
        >
          <component :is="mode.icon" class="size-3.5" aria-hidden="true" />
          {{ t(mode.label) }}
        </RadioGroupItem>
      </RadioGroupRoot>
    </div>
    <Disclosure v-model:open="palettesOpen" trigger-class="py-1 text-[12px] text-[var(--color-mut)]">
      <template #summary>{{ t("settings.general.palettes") }}</template>
      <RadioGroupRoot
        class="flex flex-wrap gap-1"
        :aria-label="t('settings.general.palettes')"
        :model-value="modelValue"
        @update:model-value="emit('update:modelValue', normalizeTheme($event))"
      >
        <RadioGroupItem
          v-for="palette in palettes"
          :key="palette.id"
          :value="palette.id"
          :data-testid="`theme-preset-${palette.id}`"
          class="choice palette"
        >
          <span class="flex size-4 overflow-hidden rounded-full border border-[var(--color-line)]" aria-hidden="true">
            <span v-for="(color, i) in palette.swatch" :key="i" class="flex-1" :style="{ backgroundColor: color }" />
          </span>
          {{ t(`settings.general.themePresets.${palette.id}`) }}
        </RadioGroupItem>
      </RadioGroupRoot>
    </Disclosure>
  </div>
</template>

<style scoped>
.choice {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding-inline: 9px;
  min-height: var(--control-h-sm);
  border-radius: var(--radius-sm);
  color: var(--color-mut);
  font-size: 12px;
  cursor: pointer;
  border: 1px solid transparent;
}
.palette[data-state="checked"] { border-color: var(--color-accent); }
.choice:hover { background: var(--color-menu-hover); }
.choice[data-state="checked"] { color: var(--color-txt-strong); font-weight: 500; }
.choice:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
</style>
