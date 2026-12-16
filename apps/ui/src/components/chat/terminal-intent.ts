export type TerminalIntent = "test" | "typecheck" | "build" | "lint" | "git" | "search" | "read"
  | "docs" | "install" | "start" | "edit" | "other" | "diff" | "status" | "history"
  | "script" | "stats" | "environment" | "directory" | "lark" | "network";

function executable(word = "") {
  return word.toLowerCase().split(/[\\/]/).at(-1)!.replace(/\.(exe|cmd|bat|ps1)$/, "");
}

/** Display hint only. Inspect the leading invocation, never echo shell text or use it for permissions. */
export function terminalIntent(command: unknown): TerminalIntent {
  if (typeof command !== "string") return "other";
  // Like runTerminal, skip a simple directory change. Also accept PowerShell and cmd forms.
  const line = command.slice(0, 2048).trimStart()
    .replace(/^(?:cd|set-location)\s+(?:\/d\s+)?(?:"[^"]+"|'[^']+'|[^\s;&|]+)[ \t]*(?:&&|;|\r?\n)\s*/i, "")
    .replace(/^&\s+/, "");
  const words = line.match(/"[^"]*"|'[^']*'|[;&|\n]|[^\s;&|"']+/g) ?? [];
  const stop = words.findIndex(word => /^[;&|\n]$/.test(word));
  const args = words.slice(0, stop < 0 ? undefined : stop).map(word => word.replace(/^["']|["']$/g, ""));
  if (args[0] === "env") args.shift();
  while (/^\w+=/.test(args[0] ?? "")) args.shift();
  let tool = executable(args.shift());
  if (/^(npm|npx|pnpm|yarn|bun|bunx)$/.test(tool)) {
    while (args[0]?.startsWith("-")) {
      const option = args.shift()!;
      if (/^(--filter|-F|--dir|-C|--prefix|--workspace|--cwd)$/.test(option) || (option === "-w" && tool === "npm")) args.shift();
    }
    const action = args.shift();
    const runner = tool === "npx" || tool === "bunx" || action === "exec" || action === "dlx";
    if (!runner && /^(install|i|ci|add)$/.test(action ?? "")) return "install";
    const script = /^(run|run-script|exec|dlx)$/.test(action ?? "") ? args.shift() : action;
    tool = script?.split(":")[0] ?? "";
    if (/^(dev|start|serve|preview)$/.test(tool)) return "start";
    if (tool === "test") return "test";
    if (tool === "build") return "build";
    if (tool === "lint") return "lint";
    if (tool === "typecheck" || tool === "type-check") return "typecheck";
    if (!runner && (action === "run" || action === "run-script")) return "other";
  }
  const sub = args[0];
  if (tool === "git") {
    while (args[0] === "-C" || args[0] === "-c") args.splice(0, 2);
    if (args[0] === "grep") return "search";
    if (args[0] === "diff" || args[0] === "status") return args[0];
    if (args[0] === "log" || args[0] === "show") return "history";
    return "git";
  }
  if (tool === "lark-cli" && sub === "docs" && /^\+?(fetch|get|list|history-list)$/.test(args[1] ?? "")) return "docs";
  if (tool === "lark-cli") return "lark";
  if (tool === "wc") return "stats";
  if (/^(which|where|get-command)$/.test(tool)) return "environment";
  if (/^(mkdir|md)$/.test(tool)) return "directory";
  if (/^(curl|wget|invoke-webrequest)$/.test(tool)) return "network";
  if (/^(rg|grep|egrep|find|fd|findstr|select-string)$/.test(tool)) return "search";
  if (tool === "sed") return args.some(arg => /^-i|^--in-place/.test(arg)) ? "edit" : "read";
  if (/^(cat|head|tail|ls|dir|tree|type|get-content|get-childitem)$/.test(tool)) return "read";
  if (/^(apply_patch|patch|set-content|add-content)$/.test(tool)) return "edit";
  if (/^(vitest|jest|pytest|mocha)$/.test(tool) || (tool === "node" && sub === "--test")
    || (/^(python[23]?|py)$/.test(tool) && sub === "-m" && /^(pytest|unittest)$/.test(args[1] ?? ""))) return "test";
  if (/^(python[23]?|py|node)$/.test(tool) && sub && /^(?:-c$|-e$|-?$|<<)|\.(?:py|[cm]?js|ts)$/i.test(sub)) return "script";
  if (/^(vue-tsc|tsc|pyright|mypy)$/.test(tool)) return "typecheck";
  if (/^(eslint|stylelint|oxlint|ruff)$/.test(tool)) return "lint";
  if (/^(pip|pip3)$/.test(tool) && sub === "install") return "install";
  if (/^(cargo|go|dotnet|gradle|gradlew|mvn|mvnw|vite|electron-vite|next|playwright)$/.test(tool)) {
    if (sub === "test") return "test";
    if (sub === "build" || sub === "package") return "build";
    if (sub === "dev" || sub === "spring-boot:run" || sub === "bootRun") return "start";
  }
  return "other";
}
