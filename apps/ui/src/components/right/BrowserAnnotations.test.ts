import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import type { BrowserElementRef } from "@vela/shared";
import BrowserAnnotations from "./BrowserAnnotations.vue";
import { useBrowserStore } from "@/stores/browser";
import { useChatStore } from "@/stores/chat";
import { i18n } from "@/locales";

afterEach(() => vi.unstubAllGlobals());

it("点击元素进入备注列表，支持增删改、工作区恢复、发送失败保留与批量提交", async () => {
  setActivePinia(createPinia());
  let pick!: (ref: BrowserElementRef) => void;
  vi.stubGlobal("vela", {
    browser: {
      setBounds: vi.fn(),
      onStatus: () => () => {},
      onElementPicked: (cb: typeof pick) => { pick = cb; return () => {}; },
    },
  });
  const browser = useBrowserStore();
  browser.bindWorkspaceScope("common");
  const off = browser.bindEvents();
  const chat = useChatStore();
  const submit = vi.spyOn(chat, "sendBrowserAnnotations").mockReturnValueOnce(false).mockReturnValue(true);
  const el = {
    selector: "#save", selectorCandidates: [], tag: "button", id: "", text: "Save",
    className: "", name: "", type: "", ariaLabel: "", placeholder: "", role: "", href: "",
    rect: { x: 0, y: 0, width: 10, height: 10 }, pageUrl: "https://example.test/", pageTitle: "",
  };
  pick(el);
  const wrapper = mount(BrowserAnnotations, { attachTo: document.body, global: { plugins: [i18n] } });
  await flushPromises();
  const send = () => wrapper.get(".send");
  expect(document.activeElement).toBe(wrapper.get("textarea").element);
  expect(send().attributes("disabled")).toBeDefined();
  expect(chat.elementMarks).toHaveLength(0);
  await wrapper.get("textarea").setValue("primary");
  await wrapper.get("textarea").trigger("keydown", { key: "Enter", isComposing: true });
  expect(wrapper.find("textarea").exists()).toBe(true);
  await wrapper.get(".save").trigger("click");
  expect(wrapper.get(".counter").text()).toContain("1");
  pick({ ...el, selector: "#other", pickId: "discard" });
  await flushPromises();
  expect(wrapper.findAll("textarea")).toHaveLength(1);
  await wrapper.get("textarea").setValue("to remove");
  await wrapper.get(".save").trigger("click");
  await wrapper.get(".toolbar [aria-expanded]").trigger("click");
  await wrapper.get("li:last-child button:last-child").trigger("click");
  expect(wrapper.findAll("li")).toHaveLength(1);
  pick({ ...el, selector: "#other", pickId: "discard", sourceFiles: ["old.ts"] });
  expect(browser.annotations).toHaveLength(1);
  pick({ ...el, selector: "#footer", pickId: "keep" });
  pick({ ...el, selector: "#footer", pickId: "keep", sourceFiles: ["footer.ts"] });
  await flushPromises();
  await wrapper.get("textarea").setValue("secondary");
  await wrapper.get("textarea").trigger("keydown", { key: "Enter" });
  browser.bindWorkspaceScope("private");
  expect(browser.annotations).toEqual([]);
  browser.bindWorkspaceScope("common");
  await flushPromises();
  expect(browser.annotations.map(x => x.note)).toEqual(["primary", "secondary"]);
  expect(send().attributes("disabled")).toBeUndefined();
  await send().trigger("click");
  expect(browser.annotations).toHaveLength(2);
  await send().trigger("click");
  expect(submit).toHaveBeenLastCalledWith([
    expect.objectContaining({ note: "primary", ref: el }),
    expect.objectContaining({ note: "secondary", ref: { ...el, selector: "#footer", pickId: "keep", sourceFiles: ["footer.ts"] } }),
  ], "common");
  expect(browser.annotations).toEqual([]);
  wrapper.unmount();
  off();
});

it("带参数的页面按点击处显示批注，滚动后更新标记，提交仅传 CSS 坐标与脱敏 URL", async () => {
  setActivePinia(createPinia());
  const frame = { image: "data:image/png;base64,AA==", pageId: "11", url: "https://example.test/?tab=demo",
    viewportWidth: 800, viewportHeight: 600, scrollY: 0 };
  const hit = vi.fn().mockResolvedValue({ selector: "#save", text: "Save", pageUrl: "https://example.test/",
    rect: { x: 0.2, y: 0.3, width: 0.1, height: 0.05 } });
  const scroll = vi.fn().mockResolvedValue({ ...frame, scrollY: 500 });
  vi.stubGlobal("vela", { browser: { setBounds: vi.fn(), annotationHit: hit, annotationFrame: scroll } });
  const browser = useBrowserStore();
  browser.bindWorkspaceScope("common");
  browser.annotationFrame = frame;
  const submit = vi.spyOn(useChatStore(), "sendBrowserAnnotations").mockReturnValue(true);
  const wrapper = mount(BrowserAnnotations, { attachTo: document.body, global: { plugins: [i18n] } });
  vi.spyOn(wrapper.element, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 30, 400, 300));
  expect(browser.overlayDepth).toBe(1);
  await wrapper.get("img").trigger("click", { clientX: 110, clientY: 126 });
  await flushPromises();
  expect(hit).toHaveBeenCalledWith({ x: 0.25, y: 0.32, pageId: "11", url: frame.url, preview: false });
  expect(wrapper.find(".pin").exists()).toBe(true);
  await wrapper.get("textarea").setValue("primary");
  await wrapper.get(".save").trigger("click");
  await wrapper.get("img").trigger("wheel", { deltaY: 500 });
  await flushPromises();
  expect(scroll).toHaveBeenCalledWith({ scrollY: 500, pageId: "11", url: frame.url });
  expect(wrapper.find(".pin").exists()).toBe(false);
  await wrapper.get(".send").trigger("click");
  expect(submit.mock.calls[0]![0][0]!.ref.rect).toEqual({ x: 160, y: 180, width: 80, height: 30 });
  expect(JSON.stringify(submit.mock.calls)).not.toContain("tab=demo");
  expect(browser.annotationFrame).toBeNull();
  wrapper.unmount();
  expect(browser.overlayDepth).toBe(0);
});
