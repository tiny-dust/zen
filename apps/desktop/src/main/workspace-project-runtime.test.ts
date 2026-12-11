import { expect, it } from "vitest";
import type { WorkspaceProject } from "@zen/shared";
import { knownProjectRuntime } from "./workspace-project-runtime";

function project(pluginId: string, name: string, command: string, script = "") {
  const item = { name, command, script, port: 8000 };
  return [{ pluginId, commands: [item] } as WorkspaceProject, item] as const;
}

it("accepts only exact built-in Spring and Uvicorn development launchers", () => {
  for (const [pluginId, name, command, port] of [
    ["spring-maven", "spring-boot:run", "mvnw.cmd spring-boot:run", 8080],
    ["spring-maven", "spring-boot:run", "./mvnw spring-boot:run", 8080],
    ["spring-gradle", "bootRun", "gradlew.bat bootRun", 8080],
    ["spring-gradle", "bootRun", "./gradlew bootRun", 8080],
    ["python", "main.py · Uvicorn", "py -3 -m uvicorn main:app --port 8000", 8000],
  ] as const) {
    const [detected, item] = project(pluginId, name, command, pluginId === "python" ? "FastAPI/Uvicorn" : "Spring Boot");
    expect(knownProjectRuntime(detected, item, command, port)).toBe(true);
  }
  const [custom, command] = project("custom", "run", "mvn spring-boot:run");
  expect(knownProjectRuntime(custom, command, command.command, 8080)).toBe(false);
  const [python, script] = project("python", "main.py", "python3 main.py");
  expect(knownProjectRuntime(python, script, script.command, 8000)).toBe(false);
  expect(knownProjectRuntime(python, script, "python3 main.py; rm -rf src", 8000)).toBe(false);
});
