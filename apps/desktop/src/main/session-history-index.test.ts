import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { getDb } from "./model-db-connection";
import { getSessionHistory, getSession, getSessionRecord, hasSession, setCurrentUserId } from "./workspace-db";

const root = mkdtempSync(join(tmpdir(), "vela-history-"));
vi.mock("./zen-dir", () => ({ zenRoot: () => root }));
vi.mock("electron", () => ({ app: { getPath: () => root } }));

it("migrates existing history without a temporary sort and keeps ties in insertion order", () => {
  let db: Database.Database | undefined;
  try {
    mkdirSync(join(root, "db"));
    db = new Database(join(root, "db", "zen.sqlite"));
    db.exec(`
      CREATE TABLE chat_messages (
        id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
        reasoning TEXT, reasoning_ms INTEGER, meta_json TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, id)
      );
      INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES
        ('z', 's', 'user', 'first', 2), ('a', 's', 'assistant', 'second', 2),
        ('b', 's', 'user', 'before', 1), ('x', 'other', 'user', 'unrelated', 1);
    `);
    db.close();
    db = getDb();
    db.exec("INSERT INTO chat_sessions (id, title, user_id, created_at, updated_at) VALUES ('s', 'T', 'owner', 1, 2)");
    const plan = db.prepare<[string], { detail: string }>(
      "EXPLAIN QUERY PLAN SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
    ).all("s").map(row => row.detail).join("\n");
    expect(plan).toContain("chat_messages_session_created");
    expect(plan).not.toContain("TEMP B-TREE");

    setCurrentUserId("owner");
    expect(getSession("s")?.messages.map(m => m.id)).toEqual(["b", "z", "a"]);
    expect(getSessionHistory("s")?.messages.map(m => m.id)).toEqual(["b", "z", "a"]);
    expect(getSessionRecord("s")?.title).toBe("T");
    expect(hasSession("s")).toBe(true);
    setCurrentUserId("other");
    expect(getSession("s")).toBeUndefined();
    expect(getSessionHistory("s")).toBeUndefined();
    expect(getSessionRecord("s")).toBeUndefined();
    expect(hasSession("s")).toBe(false);
  } finally {
    setCurrentUserId(null);
    if (db?.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
