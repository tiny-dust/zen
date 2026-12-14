import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateLegacyData } from "./startup-migration";

let home: string;
let appData: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "vela-migration-"));
  appData = join(home, "app-data");
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe("startup migration", () => {
  it("prompts only when legacy exists and target does not", async () => {
    const confirm = vi.fn(async () => false);
    await migrateLegacyData(home, appData, confirm);
    expect(confirm).not.toHaveBeenCalled();
    await mkdir(join(home, ".zen"));
    await migrateLegacyData(home, appData, confirm);
    expect(confirm).toHaveBeenCalledTimes(1);
    await expect(readFile(join(home, ".vela", "config.json"))).rejects.toThrow();
    await mkdir(join(home, ".vela"));
    await migrateLegacyData(home, appData, confirm);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("copies user data and platform profile without modifying the source", async () => {
    await mkdir(join(home, ".zen", "db"), { recursive: true });
    await writeFile(join(home, ".zen", "db", "key"), "original");
    await mkdir(join(appData, "@zen", "desktop"), { recursive: true });
    await writeFile(join(appData, "@zen", "desktop", "settings.json"), "settings");
    await migrateLegacyData(home, appData, async () => true);
    expect(await readFile(join(home, ".vela", "db", "key"), "utf8")).toBe("original");
    expect(await readFile(join(home, ".zen", "db", "key"), "utf8")).toBe("original");
    expect(await readFile(join(appData, "@vela", "desktop", "settings.json"), "utf8")).toBe("settings");
  });

  it("accepts an empty profile directory created by Electron before startup", async () => {
    await mkdir(join(home, ".zen"));
    await mkdir(join(appData, "@zen", "desktop"), { recursive: true });
    await writeFile(join(appData, "@zen", "desktop", "settings.json"), "settings");
    await mkdir(join(appData, "@vela", "desktop"), { recursive: true });
    await migrateLegacyData(home, appData, async () => true);
    expect(await readFile(join(appData, "@vela", "desktop", "settings.json"), "utf8")).toBe("settings");
  });

  it("refuses to overwrite an existing application profile", async () => {
    await mkdir(join(home, ".zen"));
    await mkdir(join(appData, "@zen", "desktop"), { recursive: true });
    await mkdir(join(appData, "@vela", "desktop"), { recursive: true });
    await writeFile(join(appData, "@vela", "desktop", "existing"), "keep");
    await expect(migrateLegacyData(home, appData, async () => true)).rejects.toThrow("不会覆盖");
    expect(await readFile(join(appData, "@vela", "desktop", "existing"), "utf8")).toBe("keep");
  });
});
