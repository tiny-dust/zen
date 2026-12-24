import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";

import EffortSlider from "@/components/chat/EffortSlider.vue";

import type { ReasoningEffort } from "@vela/shared";

enableAutoUnmount(afterEach);

describe("EffortSlider", () => {
  it("按强度显示模型支持的档位，并保持选中值和滑杆发出的档位", async () => {
    const allowed: readonly ReasoningEffort[] = Object.freeze(["xhigh", "low", "high"]);
    const wrapper = mount(EffortSlider, { props: { modelValue: "high", allowed } });
    const trigger = wrapper.get('button[aria-label="思考强度"]');
    expect(trigger.text()).toBe("高");
    await trigger.trigger("click");

    const dialog = wrapper.get('[role="dialog"]');
    const slider = dialog.get('[role="slider"]');
    expect(dialog.findAll("span").slice(-3).map((item) => item.text())).toEqual(["低", "高", "极高"]);
    expect(slider.attributes("aria-valuemax")).toBe("2");
    expect(slider.attributes("aria-valuetext")).toBe("高");
    expect(slider.attributes("aria-valuenow")).toBe("1");

    await slider.trigger("keydown", { key: "End" });
    expect(wrapper.emitted("update:modelValue")).toEqual([["xhigh"]]);
  });

  it("键盘打开后聚焦滑杆，Escape 收起后回到原按钮", async () => {
    const wrapper = mount(EffortSlider, { attachTo: document.body, props: { modelValue: "high", allowed: ["medium", "high"] } });
    const trigger = wrapper.get<HTMLButtonElement>("button");
    trigger.element.focus();
    await trigger.trigger("click");
    const slider = wrapper.get('[role="slider"]');
    expect(document.activeElement).toBe(slider.element);
    await slider.trigger("keydown", { key: "Escape" });
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(document.activeElement).toBe(trigger.element);
  });

  it("当前档位不可用时保留配置列表原有的默认档位", async () => {
    const wrapper = mount(EffortSlider, { props: { modelValue: "off", allowed: ["xhigh", "low", "high"] } });
    const trigger = wrapper.get('button[aria-label="思考强度"]');
    expect(trigger.text()).toBe("低");
    await trigger.trigger("click");
    expect(wrapper.get('[role="slider"]').attributes("aria-valuenow")).toBe("0");
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
  });

  it("小屏底栏收起档位文字，进 title 与 sr-only", () => {
    const wrapper = mount(EffortSlider, {
      props: { modelValue: "high", allowed: ["low", "medium", "high"], compact: true },
    });
    const trigger = wrapper.get('button[aria-label="思考强度"]');
    // 视觉上只留信号条；档位名只剩 sr-only（读屏），悬停走 title
    const labelSpans = trigger.findAll("span").filter((item) => item.text() === "高");
    expect(labelSpans).toHaveLength(1);
    expect(labelSpans[0].classes()).toContain("sr-only");
    expect(trigger.attributes("title")).toBe("高");
  });
});
