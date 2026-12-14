import { expect, it } from "vitest";

import { matchesProjectCommand } from "./workspace-project-runtime";

it.each([
  ["vue-vite", "dev", "pnpm run dev", "pnpm run dev --port 4567"],
  ["vue-vite", "dev", "pnpm run dev", "pnpm run dev -- --port 4567"],
  ["vite", "dev", "npm run dev", "npm run dev -- --port 4567"],
  ["spring-maven", "spring-boot:run", "mvn spring-boot:run", "mvn spring-boot:run -Dspring-boot.run.arguments=--server.port=4567"],
  ["spring-gradle", "bootRun", "gradle bootRun", "gradle bootRun --args=--server.port=4567"],
  ["python", "app.py · Uvicorn", "python3 -m uvicorn app:app --port 8000", "python3 -m uvicorn app:app --port 4567"],
])("matches only the expected directory and listener for %s %s (%s → %s)", (pluginId, name, command, rewritten) => {
  const project = { name: "Demo", path: "/workspace/FE", relativePath: "FE", repositoryPath: "/workspace", pluginId, language: "", framework: "", icon: "code" as const, commands: [] };
  const script = { name, command, script: pluginId === "python" ? "FastAPI/Uvicorn" : undefined };
  const running = { command: rewritten, ports: [4567], cwd: project.path };
  expect(matchesProjectCommand(project, script, running)).toBe(true);
  expect(matchesProjectCommand(project, script, { ...running, command: rewritten + " && echo other" })).toBe(false);
  expect(matchesProjectCommand(project, script, { ...running, cwd: "/other" })).toBe(false);
  expect(matchesProjectCommand(project, script, { ...running, ports: [3214] })).toBe(false);
});
