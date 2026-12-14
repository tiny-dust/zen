import type Database from "better-sqlite3";
import type { SaveProjectOrganizationResult, WorkspaceProjectGroup, WorkspaceProjectOrganization } from "@vela/shared";

interface OrganizationRow { revision: number; organization_json: string }

const emptyOrganization = (): WorkspaceProjectOrganization => ({
  revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true,
});

function ensureTable(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_project_organizations (
    workspace_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    organization_json TEXT NOT NULL
  )`);
}

function validPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1024 || !value || value.includes("\0")) return false;
  if (value === ".") return true;
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value)) return false;
  return value.split(/[\\/]/).every(segment => !!segment && segment !== "." && segment !== "..");
}

function uniquePaths(value: unknown, limit: number): value is string[] {
  return Array.isArray(value) && value.length <= limit && value.every(validPath) && new Set(value).size === value.length;
}

function validGroup(value: unknown): value is WorkspaceProjectGroup {
  if (!value || typeof value !== "object") return false;
  const group = value as Partial<WorkspaceProjectGroup>;
  return typeof group.id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(group.id)
    && typeof group.name === "string" && group.name.trim().length > 0 && group.name.length <= 80
    && !/[\u0000-\u001f\u007f]/.test(group.name)
    && uniquePaths(group.projectPaths, 300)
    && typeof group.pinned === "boolean" && typeof group.collapsed === "boolean"
    && (group.collapseSetByUser === undefined || typeof group.collapseSetByUser === "boolean");
}

function validOrganization(value: unknown): value is WorkspaceProjectOrganization {
  if (!value || typeof value !== "object") return false;
  const organization = value as Partial<WorkspaceProjectOrganization>;
  return typeof organization.revision === "number" && Number.isSafeInteger(organization.revision) && organization.revision >= 0
    && Array.isArray(organization.groups) && organization.groups.length <= 100
    && organization.groups.every(validGroup)
    && new Set(organization.groups.map(group => group.id)).size === organization.groups.length
    && uniquePaths(organization.pinnedProjectPaths, 500)
    && typeof organization.otherCollapsed === "boolean"
    && (organization.otherCollapseSetByUser === undefined || typeof organization.otherCollapseSetByUser === "boolean");
}

export function readProjectOrganization(db: Database.Database, workspaceId: string): WorkspaceProjectOrganization {
  ensureTable(db);
  const row = db.prepare("SELECT revision, organization_json FROM workspace_project_organizations WHERE workspace_id = ?")
    .get(workspaceId) as OrganizationRow | undefined;
  if (!row) return emptyOrganization();
  const parsed: unknown = JSON.parse(row.organization_json);
  if (!validOrganization(parsed)) throw new Error("工作区项目分组数据无效");
  return { ...parsed, revision: row.revision };
}

export function saveProjectOrganization(
  db: Database.Database, workspaceId: string, input: unknown,
): SaveProjectOrganizationResult {
  if (!validOrganization(input)) return { ok: false, code: "invalid", error: "工作区项目分组内容无效" };
  ensureTable(db);
  return db.transaction((): SaveProjectOrganizationResult => {
    const current = db.prepare("SELECT revision FROM workspace_project_organizations WHERE workspace_id = ?")
      .get(workspaceId) as Pick<OrganizationRow, "revision"> | undefined;
    const revision = current?.revision ?? 0;
    if (input.revision !== revision) return { ok: false, code: "conflict", error: "其他会话已更新分组，请刷新后重试" };
    const value = { ...input, revision: revision + 1 };
    db.prepare(`INSERT INTO workspace_project_organizations (workspace_id, revision, organization_json)
      VALUES (?, ?, ?) ON CONFLICT(workspace_id) DO UPDATE SET
      revision = excluded.revision, organization_json = excluded.organization_json`)
      .run(workspaceId, value.revision, JSON.stringify(value));
    return { ok: true, value };
  })();
}
