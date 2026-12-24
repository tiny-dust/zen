import { lstat, open } from "node:fs/promises";
import { resolve } from "node:path";
import type { GitFileChange } from "@vela/shared";

const LINE_LIMIT = 2000;
const READERS = 4;
const CHUNK_SIZE = 64 * 1024;

async function countLines(path: string, buffer: Buffer): Promise<number> {
  const info = await lstat(path);
  // Git 暂存的是链接本身。不要为行数统计读取工作区外的目标或特殊设备。
  if (info.isSymbolicLink()) return 1;
  if (!info.isFile() || !info.size) return 0;

  const file = await open(path, "r");
  try {
    let lines = 0;
    let partial = false;
    // 仅读取开始时的大小，避免持续追加的日志导致轮询无法结束。
    let remaining = info.size;
    while (remaining > 0) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(remaining, buffer.length), null);
      if (!bytesRead) break;
      remaining -= bytesRead;
      // UTF-8 的 LF 不会出现在多字节字符内部，直接扫描字节，跨块也无需解码。
      const chunk = buffer.subarray(0, bytesRead);
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
        if (++lines === LINE_LIMIT) return LINE_LIMIT;
      }
      partial = chunk[bytesRead - 1] !== 10;
    }
    return lines + Number(partial);
  } finally {
    await file.close();
  }
}

/** 每个读取任务复用一块缓冲区，按原引用更新，保留 Git 输出的顺序。 */
export async function populateUntrackedLines(cwd: string, files: GitFileChange[]): Promise<void> {
  const pending = files.filter(file => file.untracked);
  if (!pending.length) return;
  let next = 0;
  async function worker() {
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    while (next < pending.length) {
      const file = pending[next++]!;
      try {
        file.add = await countLines(resolve(cwd, file.path), buffer);
      } catch {
        // 文件在 git status 后可能已被移动、删除或变为不可读。
        file.add = 0;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READERS, pending.length) }, worker));
}
