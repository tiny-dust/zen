import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ResizeHandle from "./ResizeHandle.vue";

const wrappers: ReturnType<typeof mount<typeof ResizeHandle>>[] = [];
function handle(axis: "x" | "y" = "x") {
  const wrapper = mount(ResizeHandle, { props: { axis, value: 100, min: 20, max: 200, label: "Resize panel" } });
  wrappers.push(wrapper);
  const capture = vi.fn();
  const release = vi.fn();
  Object.defineProperties(wrapper.element, {
    setPointerCapture: { configurable: true, value: capture },
    releasePointerCapture: { configurable: true, value: release },
    hasPointerCapture: { configurable: true, value: () => true },
  });
  return { wrapper, capture, release };
}
beforeEach(() => { document.documentElement.style.userSelect = "text"; });
afterEach(() => { wrappers.splice(0).forEach(wrapper => wrapper.unmount()); document.documentElement.style.userSelect = ""; });

describe("pixel resize handle", () => {
  it("reports incremental pointer deltas while captured, then stops on cancel", async () => {
    const { wrapper, capture, release } = handle();
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 7, clientX: 100, isPrimary: true });
    expect(capture).toHaveBeenCalledWith(7);
    expect(document.documentElement.style.userSelect).toBe("none");
    await wrapper.trigger("pointermove", { pointerId: 7, clientX: 125 });
    await wrapper.trigger("pointermove", { pointerId: 7, clientX: 120 });
    expect(wrapper.emitted("resize")).toEqual([[25], [-5]]);
    await wrapper.trigger("pointercancel", { pointerId: 7 });
    expect(release).toHaveBeenCalledWith(7);
    expect(document.documentElement.style.userSelect).toBe("text");
    await wrapper.trigger("pointermove", { pointerId: 7, clientX: 400 });
    expect(wrapper.emitted("resize")).toHaveLength(2);
  });

  it("uses y coordinates, ignores unrelated pointers and ends on lost capture", async () => {
    const { wrapper } = handle("y");
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 3, clientY: 80, isPrimary: true });
    await wrapper.trigger("pointermove", { pointerId: 9, clientY: 900 });
    await wrapper.trigger("pointerup", { pointerId: 9 });
    await wrapper.trigger("pointermove", { pointerId: 3, clientY: 100 });
    expect(wrapper.emitted("resize")).toEqual([[20]]);
    await wrapper.trigger("lostpointercapture", { pointerId: 3 });
    await wrapper.trigger("pointermove", { pointerId: 3, clientY: 200 });
    expect(wrapper.emitted("resize")).toEqual([[20]]);
    expect(document.documentElement.style.userSelect).toBe("text");
  });

  it("supports 10px arrows, Shift 1px, Home and End with separator semantics", async () => {
    const { wrapper } = handle();
    expect(wrapper.attributes()).toMatchObject({ role: "separator", tabindex: "0", "aria-orientation": "vertical", "aria-label": "Resize panel", "aria-valuenow": "100", "aria-valuemin": "20", "aria-valuemax": "200" });
    for (const [key, shiftKey] of [["ArrowRight", false], ["ArrowLeft", true], ["Home", false], ["End", false]] as const) {
      const event = new KeyboardEvent("keydown", { key, shiftKey, cancelable: true, bubbles: true });
      wrapper.element.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(wrapper.emitted("resize")).toEqual([[10], [-1], [-80], [100]]);
    await wrapper.setProps({ axis: "y", value: 20 });
    expect(wrapper.attributes("aria-orientation")).toBe("horizontal");
    await wrapper.trigger("keydown", { key: "ArrowDown" });
    await wrapper.trigger("keydown", { key: "ArrowUp", shiftKey: true });
    expect(wrapper.emitted("resize")?.slice(-2)).toEqual([[10], [-1]]);
  });

  it("restores document selection and releases capture when unmounted during a drag", async () => {
    const { wrapper, release } = handle();
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 2, clientX: 100, isPrimary: true });
    wrapper.unmount(); wrappers.splice(wrappers.indexOf(wrapper), 1);
    expect(release).toHaveBeenCalledWith(2);
    expect(document.documentElement.style.userSelect).toBe("text");
  });

  it("reverses pointer and arrow deltas for right/bottom panels while Home and End keep real size bounds", async () => {
    const { wrapper } = handle("y");
    await wrapper.setProps({ reverse: true });
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 4, clientY: 100, isPrimary: true });
    await wrapper.trigger("pointermove", { pointerId: 4, clientY: 125 });
    await wrapper.trigger("pointerup", { pointerId: 4 });
    await wrapper.trigger("keydown", { key: "ArrowDown" });
    await wrapper.trigger("keydown", { key: "ArrowUp", shiftKey: true });
    await wrapper.trigger("keydown", { key: "Home" });
    await wrapper.trigger("keydown", { key: "End" });
    expect(wrapper.emitted("resize")).toEqual([[-25], [-10], [1], [-80], [100]]);
    expect(wrapper.attributes("aria-valuenow")).toBe("100");
    expect(document.documentElement.style.userSelect).toBe("text");
  });

  it("does not start for a secondary button or pointer", async () => {
    const { wrapper, capture } = handle();
    await wrapper.trigger("pointerdown", { button: 2, pointerId: 2, clientX: 100, isPrimary: true });
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 3, clientX: 100, isPrimary: false });
    await wrapper.trigger("pointermove", { pointerId: 3, clientX: 200 });
    expect(capture).not.toHaveBeenCalled();
    expect(wrapper.emitted("resize")).toBeUndefined();
    expect(document.documentElement.style.userSelect).toBe("text");
  });
});
