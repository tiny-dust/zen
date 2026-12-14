/// <reference types="vite/client" />

import type { VelaApi } from "./types/zen-api";

declare global {
  interface Window {
    vela?: VelaApi;
  }
}

declare module "*.vue" {
  import type { DefineComponent } from "vue";

  const component: DefineComponent<object, object, unknown>;
  export default component;
}

export {};
