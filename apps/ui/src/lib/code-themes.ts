import type { BuiltinTheme } from "shiki";

/** 代码主题目录：每项为一对深浅 Shiki 主题，设置页按 id 选择 */
export interface CodeThemeOption {
  id: string;
  label: string;
  light: BuiltinTheme;
  dark: BuiltinTheme;
}

export const CODE_THEMES: CodeThemeOption[] = [
  { id: "github", label: "GitHub", light: "github-light", dark: "github-dark" },
  { id: "vs", label: "VS Code", light: "light-plus", dark: "dark-plus" },
  { id: "vitesse", label: "Vitesse", light: "vitesse-light", dark: "vitesse-dark" },
  { id: "one-dark", label: "One Dark", light: "one-light", dark: "one-dark-pro" },
  { id: "catppuccin", label: "Catppuccin", light: "catppuccin-latte", dark: "catppuccin-mocha" },
  { id: "gruvbox", label: "Gruvbox", light: "gruvbox-light-medium", dark: "gruvbox-dark-medium" },
  { id: "rose-pine", label: "Rosé Pine", light: "rose-pine-dawn", dark: "rose-pine-moon" },
  { id: "everforest", label: "Everforest", light: "everforest-light", dark: "everforest-dark" },
  { id: "min", label: "Min", light: "min-light", dark: "min-dark" },
];
