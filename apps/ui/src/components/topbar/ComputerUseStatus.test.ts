import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import ComputerUseStatus from "./ComputerUseStatus.vue";
import { useComputerUseStore } from "@/stores/computer-use";

afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); });
it("shows current app/task and sends the exact control lease to Stop", async () => {
  const stop = vi.fn(async () => ({ ok: true }));
  const preview = vi.fn(async () => "data:image/jpeg;base64,dGVzdA==");
  const state = { enabled: true, sessions: [{ previewId: "token", pointer: { x: 100, y: 100, width: 400, height: 200 }, id: "lease-2", sessionId: "chat-A", runId: "run-2", title: "检查按钮对齐", app: { id: "demo", name: "Demo" }, phase: "acting", startedAt: 1, updatedAt: 2 }] };
  vi.stubGlobal("vela", { cua: { preview, stop, state: async () => state, onChanged: () => () => {} } });
  const wrapper = mount(ComputerUseStatus, { attachTo: document.body });
  await flushPromises();
  await wrapper.get('[data-testid="computer-use-trigger"]').trigger("click"); await flushPromises();
  expect(document.body.textContent).toContain("检查按钮对齐");
  expect(preview).toHaveBeenCalledWith("lease-2", "token");
  const pointer = document.querySelector<HTMLElement>(".virtual-pointer");
  expect(pointer?.style.left).toBe("25%");
  expect(pointer?.style.top).toBe("50%");
  const button = document.querySelector<HTMLElement>('[data-control-stop="lease-2"]');
  expect(button?.textContent).toContain("停止使用 Demo"); button?.click(); await flushPromises();
  expect(stop).toHaveBeenCalledWith("lease-2");
  useComputerUseStore().state = { enabled: true, sessions: [] }; await flushPromises();
  expect(wrapper.find('[data-testid="computer-use-trigger"]').exists()).toBe(false);
  wrapper.unmount();
});

it("keeps cancellation failures visible after native control has already been revoked", async () => {
  const state = { enabled: true, sessions: [], lastError: "所属会话的取消未确认" };
  vi.stubGlobal("vela", { cua: { state: async () => state, onChanged: () => () => {} } });
  const wrapper = mount(ComputerUseStatus, { attachTo: document.body }); await flushPromises();
  expect(wrapper.get('[data-testid="computer-use-trigger"]').attributes("aria-label")).toContain("取消未确认");
  await wrapper.get('[data-testid="computer-use-trigger"]').trigger("click"); await flushPromises();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("取消未确认");
  useComputerUseStore().state = { enabled: false, sessions: [] };
  wrapper.unmount();
});
