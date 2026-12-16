import type { ManagedServiceInstance, WorkspaceProject } from "../types";

type ProjectCommand = WorkspaceProject["commands"][number];

/** Only append arguments to launchers whose CLI contract we know. Unknown scripts
 * use the supplied port purely as a listener declaration. */
export function projectCommandOnPort(project: WorkspaceProject, command: ProjectCommand, port: number): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (knownProjectRuntime(project, command, command.command, port)) {
    if (project.pluginId === "spring-maven") return `${command.command} -Dspring-boot.run.arguments=--server.port=${port}`;
    if (project.pluginId === "spring-gradle") return `${command.command} --args=--server.port=${port}`;
    return command.command.replace(/--port \d{1,5}$/, `--port ${port}`);
  }
  if (!["nuxt", "vue-vite", "vite"].includes(project.pluginId)
    || !["dev", "start", "preview"].includes(command.name)
    || !/^(?:npm|pnpm|yarn|bun) run (?:dev|start|preview)$/.test(command.command)) return null;
  if (command.script && !/^(?:vite|nuxt|nuxi|vp[ \t]+dev)(?:[ \t]+[\w@./:=+ \t-]*)?$/.test(command.script.trim())) return null;
  // npm consumes the separator. pnpm, Yarn and Bun pass subsequent arguments directly.
  return `${command.command}${command.command.startsWith("npm ") ? " --" : ""} --port ${port}`;
}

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

/** Match exact project generations, including pre-migration pnpm/Yarn/Bun arguments. */
export function matchesProjectCommand(project: WorkspaceProject, command: ProjectCommand, instance: Pick<ManagedServiceInstance, "cwd" | "command" | "ports">) {
  if (instance.cwd !== project.path || !command.command) return false;
  if (instance.command === command.command) return true;
  return instance.ports.some((port) => {
    const rewritten = projectCommandOnPort(project, command, port);
    if (instance.command === rewritten) return true;
    return rewritten !== null && /^(pnpm|yarn|bun) run /.test(command.command)
      && instance.command === `${command.command} -- --port ${port}`;
  });
}
