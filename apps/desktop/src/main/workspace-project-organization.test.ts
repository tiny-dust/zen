import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import type { WorkspaceProjectOrganization } from "@vela/shared";
import { readProjectOrganization, saveProjectOrganization } from "./workspace-project-organization";

const db = new Database(":memory:");
afterEach(() => db.exec("DELETE FROM workspace_project_organizations"));

function arrangement(): WorkspaceProjectOrganization {
  return {
    revision: 0,
    groups: [
      { id: "console", name: "Console", projectPaths: ["console/web", "auth\\backend"], pinned: true, collapsed: false },
      { id: "conductor", name: "Conductor", projectPaths: ["conductor/web", "auth\\backend"], pinned: false, collapsed: true },
    ],
    pinnedProjectPaths: ["auth\\backend"], otherCollapsed: true,
  };
}

it("stores a workspace-wide arrangement without duplicating a project shared by two groups", () => {
  expect(readProjectOrganization(db, "workspace")).toEqual({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true });
  const saved = saveProjectOrganization(db, "workspace", arrangement());
  expect(saved).toMatchObject({ ok: true, value: { revision: 1 } });
  expect(readProjectOrganization(db, "workspace")).toMatchObject({ revision: 1, groups: arrangement().groups });
  expect(readProjectOrganization(db, "another")).toMatchObject({ revision: 0, groups: [] });
});

it("rejects a stale revision so two sessions cannot silently overwrite each other", () => {
  expect(saveProjectOrganization(db, "workspace", arrangement()).ok).toBe(true);
  expect(saveProjectOrganization(db, "workspace", arrangement())).toMatchObject({ ok: false, code: "conflict" });
  expect(readProjectOrganization(db, "workspace").revision).toBe(1);
});

it("persists whether a group was explicitly collapsed or expanded", () => {
  const organization = arrangement();
  organization.otherCollapseSetByUser = true;
  organization.groups[0]!.collapseSetByUser = true;
  organization.groups[0]!.collapsed = true;
  const saved = saveProjectOrganization(db, "workspace", organization);
  expect(saved.ok).toBe(true);
  expect(readProjectOrganization(db, "workspace").otherCollapseSetByUser).toBe(true);
  expect(saveProjectOrganization(db, "workspace", { ...organization, otherCollapseSetByUser: "yes" }))
    .toMatchObject({ ok: false, code: "invalid" });
  expect(readProjectOrganization(db, "workspace").groups[0]).toMatchObject({
    collapsed: true, collapseSetByUser: true,
  });
  const invalid = readProjectOrganization(db, "workspace");
  Reflect.set(invalid.groups[0]!, "collapseSetByUser", "yes");
  expect(saveProjectOrganization(db, "workspace", invalid)).toMatchObject({ ok: false, code: "invalid" });
});

it("rejects traversal, absolute paths and duplicate project references within a group", () => {
  for (const path of ["../auth", "auth/../backend", "/tmp/auth", "C:\\auth", "auth//backend"]) {
    const invalid = arrangement();
    invalid.groups[0]!.projectPaths = [path];
    expect(saveProjectOrganization(db, "workspace", invalid)).toMatchObject({ ok: false, code: "invalid" });
  }
  const duplicate = arrangement();
  duplicate.groups[0]!.projectPaths = ["auth", "auth"];
  expect(saveProjectOrganization(db, "workspace", duplicate)).toMatchObject({ ok: false, code: "invalid" });
  expect(readProjectOrganization(db, "workspace").revision).toBe(0);
});
