import { getDb } from "./model-db-connection";
import { decryptSecret, encryptSecret } from "./secret";

/** Checkpoints belong to one engine, identity and working tree, never to the chat transcript. */
export function frameworkStateStore(sessionId: string, scope: readonly string[], current: () => boolean) {
  const key = JSON.stringify(scope);
  return {
    async loadFrameworkState() {
      const row = getDb().prepare("SELECT state FROM session_framework_state WHERE session_id=? AND scope=?")
        .get(sessionId, key) as { state: string } | undefined;
      return row ? decryptSecret(row.state) : undefined;
    },
    async saveFrameworkState(state: string) {
      if (typeof state !== "string") throw new Error("Invalid framework checkpoint");
      const encrypted = await encryptSecret(state);
      if (!current()) throw new Error("Framework run superseded");
      getDb().prepare(`INSERT INTO session_framework_state(session_id, scope, state) VALUES(?, ?, ?)
        ON CONFLICT(session_id, scope) DO UPDATE SET state=excluded.state`).run(sessionId, key, encrypted);
    },
  };
}
