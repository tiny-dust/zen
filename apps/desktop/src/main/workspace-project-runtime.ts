import { createHash } from "node:crypto";
import type { ManagedServiceDefinition } from "@vela/shared";

export { knownProjectRuntime, matchesProjectCommand, projectCommandOnPort } from "@vela/shared";

/** Only normalize package-manager shorthands, never substitute another launcher. */
export function canonicalProjectCommand(command: string): string | undefined {
  if (/^(?:npm|pnpm|yarn|bun) (?:run )?(?:dev|start|preview|serve)(?::[\w.-]+)?$/.test(command))
    return command.replace(/^(pnpm|bun|yarn) ((?:dev|start|preview|serve)(?::[\w.-]+)?)$/, "$1 run $2").replace(/^npm start$/, "npm run start");
  if (/^(?:mvn|\.\/mvnw|mvnw\.cmd) spring-boot:run$/.test(command)
    || /^(?:gradle|\.\/gradlew|gradlew\.bat) bootRun$/.test(command)
    || /^(?:python3|py -3) -m uvicorn (?:main|app):app --port \d+$/.test(command))
    return command;
  return undefined;
}

/** One recipe identity for panel and session launches of the same checkout. */
export function projectServiceDefinition(input: {
  workspaceId: string; workspaceRoot: string; repositoryPath: string; cwd: string;
  command: string; name: string; port?: number; fingerprint?: string;
  runtime: boolean; auto?: ManagedServiceDefinition | null;
}): ManagedServiceDefinition {
  const { workspaceId, workspaceRoot, repositoryPath, cwd, command, name, port, fingerprint, runtime, auto } = input;
  const id = "project-service:" + createHash("sha256").update(`${workspaceId}\0${cwd}\0${command}\0${port ?? ""}`).digest("hex");
  return auto && runtime
    ? { ...auto, id, name, ports: port ? [port] : auto.ports, ...(port ? { health: { ...auto.health, type: "tcp", port } } : {}),
        configurationVersion: fingerprint ?? auto.configurationVersion, keepAlive: true }
    : { id, workspaceId, workspaceRoot, repositoryPath, cwd, name, command, ports: port ? [port] : [], dependencies: [],
        sourcePolicy: runtime ? "runtime" : "unknown", trusted: runtime, keepAlive: true,
        ...(fingerprint ? { configurationVersion: fingerprint } : {}), ...(port ? { health: { type: "tcp", port } as const } : {}) };
}
