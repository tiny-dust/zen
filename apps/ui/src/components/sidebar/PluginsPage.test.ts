import { flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/locales";
import PluginsPage from "./PluginsPage.vue";

const item = {
  id: "report@local", name: "Report", marketplace: "local", version: "1", revision: "123",
  description: "Reports", codexEnabled: true, skills: ["draft"], hostOnly: [], servers: [], enabled: false,
};

function render() {
  const listSkills = vi.fn(async () => []);
  const list = vi.fn(async () => [
    item, { ...item, name: "Other", marketplace: "curated", id: "other@local", skills: [], hostOnly: ["Hooks"] },
  ]);
  const setEnabled = vi.fn(async (_id, _version, enabled) => [{ ...item, enabled }]);
  vi.stubGlobal("vela", { agent: { listSkills }, plugins: { list, setEnabled } });
  const wrapper = mount(PluginsPage, { global: { plugins: [createPinia()] } });
  return { wrapper, list, listSkills, setEnabled };
}

afterEach(() => vi.unstubAllGlobals());

describe("PluginsPage", () => {
  it("searches skills and marks host-only plugins without a toggle", async () => {
    const { wrapper } = render();
    await flushPromises();
    expect(wrapper.findAll("article")).toHaveLength(2);
    expect(wrapper.findAll("[role=switch]")).toHaveLength(1);
    await wrapper.get("input").setValue("Curated");
    expect(wrapper.findAll("article")).toHaveLength(1);
    expect(wrapper.text()).toContain("Other");
    await wrapper.get("input").setValue("draft");
    expect(wrapper.findAll("article")).toHaveLength(1);
    expect(wrapper.text()).toContain("Report");
    await wrapper.get("input").setValue("missing");
    expect(wrapper.get(".resource-notice [role=status]").text()).toBeTruthy();
    await wrapper.get(".resource-notice button").trigger("click");
    expect(wrapper.findAll("article")).toHaveLength(2);
    await wrapper.get("input").setValue("missing");
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(wrapper.find(".resource-notice").exists()).toBe(false);
    expect(wrapper.findAll("article")).toHaveLength(2);
    wrapper.unmount();
  });

  it("requires approval, refreshes skills and lets users disable the plugin directly", async () => {
    const { wrapper, setEnabled, listSkills } = render();
    await flushPromises();
    await wrapper.get("[role=switch]").trigger("click");
    await flushPromises();
    expect(setEnabled).not.toHaveBeenCalled();
    const confirm = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes(i18n.global.t("plugins.enable")));
    expect(confirm).toBeTruthy();
    confirm!.click();
    await flushPromises();
    expect(setEnabled).toHaveBeenCalledWith("report@local", "123", true);
    expect(listSkills).toHaveBeenCalled();
    await wrapper.get("[role=switch]").trigger("click");
    await flushPromises();
    expect(setEnabled).toHaveBeenCalledWith("report@local", "123", false);
    wrapper.unmount();
  });
});
