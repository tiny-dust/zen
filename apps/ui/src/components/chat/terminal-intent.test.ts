import { describe, expect, it } from "vitest";
import { terminalIntent } from "./terminal-intent";

describe("terminalIntent", () => {
  it.each([
    ['cd "my app" && pnpm --filter @vela/ui run test:unit', "test"],
    ["CI=1 ./node_modules/.bin/vitest run src/cart.test.ts", "test"],
    ["cd apps/ui; pnpm exec vue-tsc --noEmit", "typecheck"],
    ["npm --prefix apps/ui run type-check", "typecheck"],
    ["pnpm -r build", "build"],
    ["pnpm -w run build", "build"],
    ["env CI=true pnpm --filter ui exec vitest run", "test"],
    ["pnpm --filter=app run lint:fix", "lint"],
    ["npx eslint apps/ui", "lint"],
    ["npm ci", "install"],
    ["yarn dev", "start"],
    ["git -C /workspace status --short", "status"],
    ["git log -1", "history"],
    ["git checkout feature", "git"],
    ["cd app && python3 -c 'print(1)'", "script"],
    ["wc -l index.html", "stats"],
    ["Get-Command pnpm", "environment"],
    ["mkdir -p temp", "directory"],
    ["curl https://localhost", "network"],
    ["rg -n 'pnpm build' src | head -3", "search"],
    ["sed -n '3,5p' README.md", "read"],
    ["sed -i '' 's/x/y/' file", "edit"],
    ["python3 -m pytest", "test"],
    ["cargo test", "test"],
    ["lark-cli docs +fetch --doc SECRET_DOC_ID", "docs"],
    ["lark-cli docs +update --doc SECRET_DOC_ID", "lark"],
    [String.raw`cd /d "C:\Dev Folder" && pnpm.cmd run build`, "build"],
    [String.raw`& "C:\Program Files\Git\bin\git.exe" diff`, "diff"],
    ["Set-Location src; Get-Content app.ts", "read"],
    ["Select-String -Pattern TOKEN -Path index.ts", "search"],
    ["dotnet test", "test"],
    ["echo 'test && git status'", "other"],
    ["unknown --token SECRET; npm run build", "other"],
    ["pnpm --filter test unknown", "other"],
    ["pnpm run deploy --token SECRET", "other"],
    ["npm run git:sync", "other"],
    ["node script.js --test", "script"],
  ])("%s → %s", (command, expected) => {
    expect(terminalIntent(command)).toBe(expected);
  });

  it("handles missing and partially streamed input without exposing it", () => {
    for (const input of [undefined, null, {}, ["git"], "", "cd dir &&", "TOKEN=SECRET", "npm run", "pnpm --filter"]) {
      expect(terminalIntent(input)).toBe("other");
    }
  });
});
