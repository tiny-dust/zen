import { expect, it } from "vitest";
import type { WorkspaceProject } from "@vela/shared";
import { knownProjectRuntime, projectCommandOnPort } from "./workspace-project-runtime";

function project(pluginId: string, name: string, command: string, script = "") {
  const item = { name, command, script, port: 8000 };
  return [{ pluginId, commands: [item] } as WorkspaceProject, item] as const;
}

it.each([
  ["vite", "dev", "npm run dev", "vite", "npm run dev -- --port 5200"],
  ["vue-vite", "dev", "pnpm run dev", "vite --host ::1", "pnpm run dev --port 5200"],
  ["vue-vite", "dev", "npm run dev", "vp dev", "npm run dev -- --port 5200"],
  ["vue-vite", "dev", "npm run dev", "vp build", null],
  ["nuxt", "dev", "yarn run dev", "nuxi dev", "yarn run dev --port 5200"],
  ["vite", "preview", "bun run preview", "vite preview", "bun run preview --port 5200"],
  ["spring-maven", "spring-boot:run", "mvn spring-boot:run", "", "mvn spring-boot:run -Dspring-boot.run.arguments=--server.port=5200"],
  ["spring-gradle", "bootRun", "gradlew.bat bootRun", "", "gradlew.bat bootRun --args=--server.port=5200"],
  ["python", "main.py · Uvicorn", "py -3 -m uvicorn main:app --port 8000", "FastAPI/Uvicorn", "py -3 -m uvicorn main:app --port 5200"],
  ["vite", "dev", "pnpm run dev", "node custom.cjs", null],
  ["vite", "dev", "npm run dev", "vite && echo done", null],
] as const)("applies ports only to recognized %s launchers (%s, %s, %s)", (id, name, command, script, expected) => {
  const [detected, item] = project(id, name, command, script);
  expect(projectCommandOnPort(detected, item, 5200)).toBe(expected);
  expect(projectCommandOnPort(detected, item, -1)).toBeNull();
});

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
