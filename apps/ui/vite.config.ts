import { resolve } from "node:path";

import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const srcDir = resolve(__dirname, "src");

export default defineConfig(({ mode }) => ({
  root: mode === "mobile" ? resolve(__dirname, "mobile") : __dirname,
  server: {
    port: 10011,
    strictPort: true,
  },
  plugins: [
    vue(),
    tailwindcss({
      // monorepo: ensure scan root is the UI package
      base: __dirname,
    }),
  ],
  resolve: {
    alias: {
      "@": srcDir,
    },
  },
  envDir: __dirname,
  build: mode === "mobile" ? { outDir: resolve(__dirname, "dist-mobile"), emptyOutDir: true } : undefined,
}));