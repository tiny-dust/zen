import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import DeferredHtmlPreview from "./DeferredHtmlPreview.vue";

vi.mock("vue-stream-markdown", () => ({
  CODE_PREVIEWERS: { html: { props: ["nodeKey"], template: '<span>{{ nodeKey }}</span>' } },
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("源码模式不运行 HTML，首次显示后保留原预览并释放可见性监听", async () => {
  vi.useFakeTimers();
  let visible!: (width: number) => void;
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: unknown[]) => void) {
      visible = width => callback([{ isIntersecting: width > 0, intersectionRect: { width, height: 200 } }]);
    }
    observe() {}
    disconnect = disconnect;
  });
  const wrapper = mount(DeferredHtmlPreview, { attrs: { nodeKey: "code-1" } });
  visible(480);
  visible(0);
  vi.advanceTimersByTime(200);
  await nextTick();
  expect(wrapper.find("span").exists()).toBe(false);
  visible(480);
  vi.advanceTimersByTime(120);
  await nextTick();
  expect(wrapper.get("span").text()).toBe("code-1");
  expect(disconnect).toHaveBeenCalled();
  wrapper.unmount();
});
