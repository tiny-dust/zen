import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

import type { ManagedServiceInstance, ManagedServiceValidation } from "@vela/shared";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import WorkspaceServices from "./WorkspaceServices.vue";

let pinia: ReturnType<typeof createPinia>;
afterEach(() => { disposePinia(pinia); vi.useRealTimers(); vi.unstubAllGlobals(); });
const instance: ManagedServiceInstance = { id: "shared", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace", name: "Auth", command: "node auth.js", status: "ready", ports: [3000], pids: [4], creatorSessionId: "other", consumers: ["one", "two"], output: "Service output", startedAt: 1, configurationKey: "v1" };
const ok = <T>(value: T) => ({ ok: true as const, value });
function setup(validation?: ManagedServiceValidation, ownership?: "external") {
  pinia = createPinia(); setActivePinia(pinia);
  let current = validation;
  const restart = vi.fn(async () => ok(instance));
  const protect = vi.fn(async () => { current = { id: "manual", instanceId: "shared", ownerSessionId: "one", scope: "session", expiresAt: Date.now() + 900000 }; return ok(current); });
  const renewValidation = vi.fn(async () => { if (current) current = { ...current, expiresAt: Date.now() + 900000 }; return ok(current); });
  const releaseValidation = vi.fn(async () => { current = undefined; return ok(undefined); });
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ok([]), list: async () => ok([{ ...instance, ownership, controllable: ownership ? true : undefined, validation: current }]), onChange: () => () => {}, restart, protect, renewValidation, releaseValidation } });
  const wrapper = mount(WorkspaceServices, { props: { workspaceId: "workspace", workspaceRoot: "/workspace", repositories: [], sessions: [{ id: "one", title: "First chat" }, { id: "two", title: "Second chat" }], sessionId: "one" }, global: { plugins: [pinia] } });
  return { wrapper, restart, protect, renewValidation, releaseValidation };
}
function button(wrapper: ReturnType<typeof mount>, text: string) { return wrapper.findAll("button").find((item) => item.text() === text); }

it("shows another validator and expiry, then restores restart after expiry without auto renewing", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  const validation: ManagedServiceValidation = { id: "guard", instanceId: "shared", ownerSessionId: "two", scope: "session", expiresAt: Date.now() + 1000 };
  const { wrapper, restart, renewValidation } = setup(validation); await flushPromises();
  await wrapper.get('[data-testid="service-details-toggle"]').trigger("click");
  expect(wrapper.text()).toContain("Second chat 正在验证，保护至");
  expect(button(wrapper, "重启实例")?.attributes("disabled")).toBeDefined();
  await vi.advanceTimersByTimeAsync(1100); await flushPromises();
  expect(wrapper.text()).toContain("验证保护已到期");
  expect(button(wrapper, "重启实例")?.attributes("disabled")).toBeUndefined();
  expect(renewValidation).not.toHaveBeenCalled();
  await button(wrapper, "重启实例")?.trigger("click");
  expect(restart).not.toHaveBeenCalled();
  wrapper.findComponent(ConfirmDialog).vm.$emit("update:open", false); await flushPromises();
  expect(restart).not.toHaveBeenCalled();
  await button(wrapper, "重启实例")?.trigger("click"); wrapper.findComponent(ConfirmDialog).vm.$emit("confirm"); await flushPromises();
  expect(restart).toHaveBeenCalledWith({ instanceId: "shared", sessionId: "one" });
  wrapper.unmount();
});

it("protects a verified existing service and exposes explicit extend and end controls", async () => {
  const { wrapper, protect, renewValidation, releaseValidation } = setup(undefined, "external"); await flushPromises();
  await wrapper.get('[data-testid="service-details-toggle"]').trigger("click");
  expect(button(wrapper, "重启实例")).toBeDefined();
  await button(wrapper, "保护验证（15 分钟）")?.trigger("click"); await flushPromises();
  expect(protect).toHaveBeenCalledWith({ instanceId: "shared", sessionId: "one", scope: "session" });
  expect(wrapper.text()).toContain("First chat 正在验证");
  await button(wrapper, "延长 15 分钟")?.trigger("click"); await flushPromises();
  expect(renewValidation).toHaveBeenCalledWith({ id: "manual", sessionId: "one" });
  await button(wrapper, "结束验证保护")?.trigger("click"); await flushPromises();
  expect(releaseValidation).toHaveBeenCalledWith({ id: "manual", sessionId: "one" });
  expect(button(wrapper, "保护验证（15 分钟）")).toBeDefined();
  wrapper.unmount();
});
