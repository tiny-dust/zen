import type {
  RemoteWorkMemoryEntry,
  RemoteWorkMemoryList,
  RemoteWorkMemorySaveInput,
  RemoteWorkMemorySaveResult,
  WorkIntegrationMemoryEntry,
} from "@vela/shared";

import { dirLabelOf, dirTokenOf, isAllowedDir, readDirRegistry, resolveDirToken } from "./dir-tokens";
import { listMemory, removeMemory, saveMemory } from "./memory";

/**
 * 手机端的飞书集成记忆投影：
 * - 目录只以 token + 相对标签出现，绝对路径（含用户名、盘符）绝不出本模块；
 * - 写入前先用 token 解析出真实目录（授权根目录内 + 真实路径仍在根内），
 *   因此手机既不能扩大授权范围，也不能借 token 之外的输入指定目录。
 */

/** 目录仍在授权根内且真实存在才给 token/label，否则两个字段都 null（手机端只能另选） */
function toRemoteEntry(entry: WorkIntegrationMemoryEntry, root: string | null): RemoteWorkMemoryEntry {
  const usable = isAllowedDir(entry.workspacePath, root);
  return {
    id: entry.id,
    projectName: entry.projectName,
    aliases: [...entry.aliases],
    currentVersion: entry.currentVersion,
    enabled: entry.enabled,
    dirToken: usable && root ? dirTokenOf(entry.workspacePath) : null,
    dirLabel: usable && root ? dirLabelOf(entry.workspacePath, root) : null,
  };
}

export function readRemoteWorkMemory(ownerOpenId: string): RemoteWorkMemoryList {
  const { root, roots } = readDirRegistry(ownerOpenId);
  return { entries: listMemory(ownerOpenId).map((entry) => toRemoteEntry(entry, root)), roots };
}

/** 保存：目录只认 token；token 解析同时校验授权根与符号链接逃逸 */
export function saveRemoteWorkMemory(
  ownerOpenId: string,
  input: RemoteWorkMemorySaveInput,
): RemoteWorkMemorySaveResult {
  const dir = resolveDirToken(ownerOpenId, input.dirToken);
  if (!dir) {
    return { ok: false, error: "dir_not_allowed" };
  }
  const result = saveMemory(ownerOpenId, {
    ...(input.id ? { id: input.id } : {}),
    projectName: input.projectName,
    aliases: input.aliases ?? [],
    workspacePath: dir,
    currentVersion: input.currentVersion ?? null,
    enabled: input.enabled !== false,
  });
  if (!result.ok) {
    return result;
  }
  return { ok: true, entry: toRemoteEntry(result.entry, readDirRegistry(ownerOpenId).root) };
}

/** 删除：他人条目与不存在的 id 都回 false（不泄露存在性） */
export function removeRemoteWorkMemory(ownerOpenId: string, id: string): boolean {
  return removeMemory(ownerOpenId, id);
}
