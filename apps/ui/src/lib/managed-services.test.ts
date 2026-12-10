import { expect, it } from "vitest";

import type { ManagedServiceInstance } from "@zen/shared";

import { visibleManagedServiceInstances } from "./managed-services";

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
