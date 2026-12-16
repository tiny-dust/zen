import { expect, it, vi } from "vitest";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) },
  ipcRenderer: { invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args) },
}));

import { servicesApi } from "../preload/services";
import { AgentServicesRegistry } from "./agent-services";
import { registerAgentServicesIpc } from "./agent-services-ipc";

it("forwards the exact service or session/tool key and requires literal true for force", async () => {
  const registry = new AgentServicesRegistry();
  const timeout = { ok: false, error: "[stop-timeout]" };
  const kill = vi.spyOn(registry, "kill").mockResolvedValue(timeout);
  const killProcess = vi.spyOn(registry, "killProcess").mockResolvedValue(timeout);
  registerAgentServicesIpc(registry);
  const { services } = servicesApi;
  expect(await services.kill("service")).toEqual(timeout);
  expect(await services.kill("service", true)).toEqual(timeout);
  expect(await services.kill(" ")).toMatchObject({ ok: false });
  expect(kill.mock.calls).toEqual([["service", false], ["service", true]]);
  expect(await services.killProcess("session", "tool")).toEqual(timeout);
  expect(await services.killProcess("session", "tool", true)).toEqual(timeout);
  await handlers.get("services:kill-process")!({}, "session", "tool", "true");
  expect(await services.killProcess("session", "")).toMatchObject({ ok: false });
  expect(killProcess.mock.calls).toEqual([["session", "tool", false], ["session", "tool", true], ["session", "tool", false]]);
});
