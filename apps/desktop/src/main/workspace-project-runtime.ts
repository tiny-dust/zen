import type { WorkspaceProject } from "@zen/shared";

type ProjectCommand = WorkspaceProject["commands"][number];

/** Only exact built-in development launchers receive runtime sharing without user review. */
export function knownProjectRuntime(project: WorkspaceProject, command: ProjectCommand, launchCommand: string, port?: number): boolean {
  if (!port || port < 1 || port > 65535) return false;
  if (project.pluginId === "spring-maven" && command.name === "spring-boot:run")
    return /^(?:mvn|\.\/mvnw|mvnw\.cmd) spring-boot:run(?: -Dspring-boot\.run\.arguments=--server\.port=\d{1,5})?$/.test(launchCommand);
  if (project.pluginId === "spring-gradle" && command.name === "bootRun")
    return /^(?:gradle|\.\/gradlew|gradlew\.bat) bootRun(?: --args=--server\.port=\d{1,5})?$/.test(launchCommand);
  if (project.pluginId === "python" && / · Uvicorn$/.test(command.name))
    return /^(?:python3|py -3) -m uvicorn (?:main|app):app --port \d{1,5}$/.test(launchCommand)
      && command.script === "FastAPI/Uvicorn";
  return false;
}
