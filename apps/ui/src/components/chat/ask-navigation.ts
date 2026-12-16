import { useEventBus } from "@vueuse/core";

/** 消息与圆桌只定位待答题，草稿和提交仍由输入区统一管理。 */
export function useAskNavigation() {
  return useEventBus<string | undefined>("vela:focus-pending-ask");
}
