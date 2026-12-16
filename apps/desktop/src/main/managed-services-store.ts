import type Database from "better-sqlite3";
import type { ManagedServiceDefinition } from "@vela/shared";
import type { ManagedServiceRecord, ManagedServicesSnapshot, ManagedServicesStore } from "./managed-services";

/** Uses the existing host connection; callers inject a temp DB/store during validation. */
export class SqliteManagedServicesStore implements ManagedServicesStore {
  constructor(private db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_service_definitions (id TEXT PRIMARY KEY, definition_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_service_instances (id TEXT PRIMARY KEY, instance_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_service_consumers (
        instance_id TEXT NOT NULL, consumer_id TEXT NOT NULL, roots_json TEXT NOT NULL,
        PRIMARY KEY(instance_id, consumer_id)
      );
    `);
  }
  load(): ManagedServicesSnapshot {
    const definitions = this.db.prepare("SELECT definition_json FROM workspace_service_definitions").all() as { definition_json: string }[];
    const instances = this.db.prepare("SELECT instance_json FROM workspace_service_instances").all() as { instance_json: string }[];
    const consumers = this.db.prepare("SELECT instance_id, consumer_id, roots_json FROM workspace_service_consumers").all() as { instance_id: string; consumer_id: string; roots_json: string }[];
    return {
      definitions: definitions.map(row => JSON.parse(row.definition_json) as ManagedServiceDefinition),
      records: instances.map(row => {
        const { identity, ...instance } = JSON.parse(row.instance_json) as ManagedServiceRecord["instance"] & Pick<ManagedServiceRecord, "identity">;
        return { instance, identity, leases: Object.fromEntries(consumers.filter(c => c.instance_id === instance.id).map(c => [c.consumer_id, JSON.parse(c.roots_json) as string[]])) };

      }),
    };
  }
  save(snapshot: ManagedServicesSnapshot): void {
    this.db.transaction(() => {
      this.db.exec("DELETE FROM workspace_service_definitions; DELETE FROM workspace_service_instances; DELETE FROM workspace_service_consumers;");
      const definition = this.db.prepare("INSERT INTO workspace_service_definitions (id, definition_json) VALUES (?, ?)");
      const instance = this.db.prepare("INSERT INTO workspace_service_instances (id, instance_json) VALUES (?, ?)");
      const consumer = this.db.prepare("INSERT INTO workspace_service_consumers (instance_id, consumer_id, roots_json) VALUES (?, ?, ?)");
      for (const def of snapshot.definitions) definition.run(def.id, JSON.stringify(def));
      for (const record of snapshot.records) {
        instance.run(record.instance.id, JSON.stringify({ ...record.instance, identity: record.identity }));
        for (const [id, roots] of Object.entries(record.leases)) consumer.run(record.instance.id, id, JSON.stringify(roots));
      }
    })();
  }
}
