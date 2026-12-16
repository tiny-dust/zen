import { expect, it } from "vitest";

import type { ManagedServiceInstance } from "@vela/shared";

import { managedServiceSessionConsumers, visibleLocalServices, visibleManagedServiceInstances } from "./managed-services";

const instance: ManagedServiceInstance = { id: "old", definitionId: "auth", workspaceId: "workspace", repositoryPath: "/workspace", cwd: "/workspace/FE", name: "Auth", command: "pnpm dev", status: "exited", ports: [], pids: [], creatorSessionId: "one", consumers: [], output: "", startedAt: 1, configurationKey: "v1" };

it("hides replaced terminal generations while preserving live generations at different working directories", () => {
  const current = { ...instance, id: "current", startedAt: 2, status: "ready" as const };
  const other = { ...instance, id: "other-directory", cwd: "/workspace/BE", status: "ready" as const };
  expect(visibleManagedServiceInstances([current, instance, other]).map((item) => item.id)).toEqual(["current", "other-directory"]);
});

it("retains the latest stopped or failed generation for restart and keeps cleanup evidence visible", () => {
  const failed = { ...instance, id: "latest-failure", startedAt: 2, status: "failed" as const };
  const cleanup = { ...instance, id: "cleanup", status: "cleanup-unconfirmed" as const };
  expect(visibleManagedServiceInstances([instance, cleanup, failed]).map((item) => item.id)).toEqual(["cleanup", "latest-failure"]);
  expect(visibleManagedServiceInstances([instance])).toEqual([instance]);
});

it("uses insertion order to distinguish generations with the same timestamp", () => {
  expect(visibleManagedServiceInstances([instance, { ...instance, id: "new", status: "ready" }]).map((item) => item.id)).toEqual(["new"]);
});

it("keeps local observations separate from PID and port matches without letting stale records mask live processes", () => {
  const active = { ...instance, status: "ready" as const, ports: [3000], pids: [10] };
  const local = { projectPath: active.cwd, ports: [3000], pids: [11] };
  const extra = { ...local, ports: [8080] };
  const other = { ...local, projectPath: "/workspace/BE", pids: [12] };
  expect(visibleLocalServices([{ ...local, pids: [10], ports: [5173] }, local, extra, extra, other], [active])).toEqual([extra, other]);
  expect(visibleLocalServices([local], [{ ...active, status: "exited" }])).toEqual([local]);
});

it("excludes the workspace lease from session consumers", () => {
  expect(managedServiceSessionConsumers({ ...instance, consumers: ["workspace:workspace", "keepalive:one", "one"] })).toEqual(["one"]);
});
