import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** 每个配置文件一条队列，读改写整体串行。单次保存失败不影响后续重试。 */
export function settingsWriteQueue() {
  let pending = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const result = pending.then(operation);
    pending = result.then(() => undefined, () => undefined);
    return result;
  };
}

/** 同目录替换避免中断留下半份 JSON。保留手工链接的配置和已有文件权限。 */
export async function writeSettingsJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const text = JSON.stringify(value, null, 2);
  if (info?.isSymbolicLink()) {
    await writeFile(path, text, "utf8");
    return;
  }
  const tmp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", info ? info.mode & 0o777 : 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}
