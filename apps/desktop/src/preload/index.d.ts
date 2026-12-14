import type { VelaApi } from "./index";

declare global {
  interface Window {
    vela: VelaApi;
  }
}

export {};
