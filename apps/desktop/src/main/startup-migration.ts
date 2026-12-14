import { cp, lstat, mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function copyContents(source: string, target: string): Promise<void> {
  for (const name of await readdir(source)) {
    await cp(join(source, name), join(target, name), {
      recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
    });
  }
}

/** Run before any application data is opened or initialized. */
export async function migrateLegacyData(
  home: string,
  appData: string,
  confirm: () => Promise<boolean>,
): Promise<void> {
  const legacy = join(home, ".zen");
  const target = join(home, ".vela");
  const marker = join(home, ".vela-migration-incomplete");
  if (await exists(marker)) {
    throw new Error(`上次数据迁移未完成，旧数据未被修改。请检查 ${target}、${join(appData, "@vela", "desktop")} 和标记 ${marker} 后再重试。`);
  }
  if (!await exists(legacy) || await exists(target)) return;
  if (!await confirm()) return;

  const oldProfile = join(appData, "@zen", "desktop");
  const newProfile = join(appData, "@vela", "desktop");
  // Electron may create the selected userData directory before app.whenReady().
  // Only an empty directory is safe to populate; never merge existing profile data.
  if (await exists(oldProfile) && await exists(newProfile) && (await readdir(newProfile)).length > 0) {
    throw new Error(`迁移已停止：目标应用数据目录已存在，不会覆盖：${newProfile}。旧数据未被修改。`);
  }

  await writeFile(marker, "Migration incomplete", { flag: "wx" });
  try {
    if (await exists(oldProfile)) {
      await mkdir(join(appData, "@vela"), { recursive: true });
      await mkdir(newProfile, { recursive: true });
      await copyContents(oldProfile, newProfile);
    }
    await mkdir(target);
    await copyContents(legacy, target);
    await unlink(marker);
  } catch (error) {
    throw new Error(`迁移未完成，旧数据未被修改。请检查目标目录中的部分副本后再重试：${target}、${newProfile}。${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
