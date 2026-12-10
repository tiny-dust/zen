import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SqliteWorkspaceControlStore } from "./workspace-control-store";

describe("durable repository ownership", () => {
  it("keeps interrupted grants in recovery state across repeated reopenings", () => {
    const db = new Database(":memory:");
    const store = new SqliteWorkspaceControlStore(db);
    store.putClaim({ path: "/repo", ownerId: "A", activeOperations: 1 });
    const recovered = new SqliteWorkspaceControlStore(db).claims()[0]!;
    expect(recovered).toMatchObject({
      ownerId: "A",
      activeOperations: 0,
      recoveryRequired: true,
    });
    store.putClaim(recovered);
    expect(
      new SqliteWorkspaceControlStore(db).claims()[0]?.recoveryRequired,
    ).toBe(true);
    store.deleteClaim("/repo");
    expect(store.claims()).toEqual([]);
    db.close();
  });
});
