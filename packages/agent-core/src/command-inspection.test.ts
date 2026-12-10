import { describe, expect, it } from "vitest";
import { isInspectionCommand } from "./command-inspection";

describe("repository inspection commands", () => {
  it.each(["node --version", "true", "pwd", "echo ok", "node --version && echo ready", "python3 --version"])("recognizes %s", (command) => {
    expect(isInspectionCommand(command)).toBe(true);
  });
  it.each(["npm test --", "node script.js", "node -e 'write()'", "echo ok > file", "node --version && rm file", "echo $(touch file)", "echo ok | sh", "node --version &", "echo x\npwd", "node --version;", "C:\\node.exe --version"])("keeps %s behind mutation protection", (command) => {
    expect(isInspectionCommand(command)).toBe(false);
  });
});
