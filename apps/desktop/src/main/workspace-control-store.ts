import type Database from "better-sqlite3";
import type { WorkspaceChangeRecord } from "@vela/shared";

export interface RepositoryClaim {
  path: string;
  ownerId: string;
  activeOperations: number;
  recoveryRequired?: boolean;
  dirtyOwned?: boolean;
}

export interface WorkspaceControlStore {
  claims(): RepositoryClaim[];
  putClaim(claim: RepositoryClaim): void;
  deleteClaim(path: string): void;
  changes(): WorkspaceChangeRecord[];
  addChange(change: WorkspaceChangeRecord): void;
}

export class SqliteWorkspaceControlStore implements WorkspaceControlStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS repository_claims (
      path TEXT PRIMARY KEY, owner_id TEXT NOT NULL, active_operations INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS session_repository_changes (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, record_json TEXT NOT NULL
    );`);
    const columns = db
      .prepare("PRAGMA table_info(repository_claims)")
      .all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "dirty_owned"))
      db.exec(
        "ALTER TABLE repository_claims ADD COLUMN dirty_owned INTEGER NOT NULL DEFAULT 1",
      );
  }
  claims(): RepositoryClaim[] {
    return (
      this.db
        .prepare(
          "SELECT path, owner_id, active_operations, dirty_owned FROM repository_claims",
        )
        .all() as Array<{
        path: string;
        owner_id: string;
        active_operations: number;
        dirty_owned: number;
      }>
    ).map((row) => ({
      path: row.path,
      ownerId: row.owner_id,
      activeOperations: 0,
      recoveryRequired: row.active_operations !== 0,
      dirtyOwned: !!row.dirty_owned,
    }));
  }
  putClaim(claim: RepositoryClaim): void {
    this.db
      .prepare(
        `INSERT INTO repository_claims(path,owner_id,active_operations,dirty_owned) VALUES(?,?,?,?)
      ON CONFLICT(path) DO UPDATE SET owner_id=excluded.owner_id,active_operations=excluded.active_operations,dirty_owned=excluded.dirty_owned`,
      )
      .run(
        claim.path,
        claim.ownerId,
        claim.activeOperations || (claim.recoveryRequired ? -1 : 0),
        claim.dirtyOwned ? 1 : 0,
      );
  }
  deleteClaim(path: string): void {
    this.db.prepare("DELETE FROM repository_claims WHERE path=?").run(path);
  }
  changes(): WorkspaceChangeRecord[] {
    return (
      this.db
        .prepare(
          "SELECT record_json FROM session_repository_changes ORDER BY rowid DESC LIMIT 5000",
        )
        .all() as Array<{ record_json: string }>
    ).map((row) => JSON.parse(row.record_json) as WorkspaceChangeRecord);
  }
  addChange(change: WorkspaceChangeRecord): void {
    this.db
      .prepare(
        "INSERT INTO session_repository_changes(id,session_id,record_json) VALUES(?,?,?)",
      )
      .run(change.id, change.sessionId, JSON.stringify(change));
  }
}
