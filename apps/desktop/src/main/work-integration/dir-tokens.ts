import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import type { RemoteWorkMemoryDirectory } from "@vela/shared";
import { WORK_DIR_TOKEN_PATTERN } from "@vela/shared";

import { isDirectory, isWithinRoot, listMemory } from "./memory";
import { readWorkIntegrationSettings } from "./settings";

/**
 * 手机端目录 token：桌面把「授权根目录（settings.workspacePath）下的一级/二级子目录」
 * 枚举成 {token,label}，token 是目录绝对路径的 sha256 前缀。
 *
 * - 映射只在桌面进程内维护，每次读取按当前授权目录重建（重启后自然重建）；
 * - 手机只能回传下发过的 token，绝对路径无解；
 * - label 只取相对根目录的片段，绝不含用户名、盘符或其它绝对路径成分。
 */

const TOKEN_SLICE = 16;
/** 枚举深度：根目录 + 一级 + 二级子目录 */
const MAX_DEPTH = 2;
/** 单层子目录数、整棵树节点数与标签长度上限：单帧 32 KiB，目录树不能把预算吃光 */
const MAX_CHILDREN = 40;
const MAX_NODES = 120;
const MAX_LABEL = 80;

export function dirTokenOf(path: string): string {
  return createHash("sha256").update(resolve(path)).digest("hex").slice(0, TOKEN_SLICE);
}

export function isDirToken(value: unknown): value is string {
  return typeof value === "string" && WORK_DIR_TOKEN_PATTERN.test(value);
}

/**
 * 展示标签：相对授权根目录的片段（分隔符统一成 /）。
 * 根目录本身为空串；越界路径由调用方先挡掉，这里的相对路径不会带 `..`。
 */
export function dirLabelOf(path: string, root: string): string {
  return relative(resolve(root), resolve(path))
    .split(sep)
    .filter((part) => part && part !== "..")
    .join("/")
    .slice(0, MAX_LABEL);
}

/** 跳过隐藏目录与依赖目录：它们不是项目根，也会把列表撑爆 */
function visibleChildren(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    // 只认真实目录：符号链接（entry.isDirectory() 为 false）不进枚举，避免枚举越界
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_CHILDREN);
}

export interface DirTokenRegistry {
  /** 授权根目录（绝对路径，仅桌面内部使用，绝不下发） */
  root: string | null;
  roots: RemoteWorkMemoryDirectory[];
  /** token → 绝对路径 */
  byToken: Map<string, string>;
}

/** 按当前授权目录与既有记忆重建 token 映射；未配置/目录不存在时返回空登记表 */
export function readDirRegistry(ownerOpenId: string): DirTokenRegistry {
  const byToken = new Map<string, string>();
  const configured = readWorkIntegrationSettings().workspacePath;
  if (!configured || !isDirectory(configured)) {
    return { root: null, roots: [], byToken };
  }
  const root = resolve(configured);
  let budget = MAX_NODES;
  const build = (path: string, depth: number): RemoteWorkMemoryDirectory => {
    const token = dirTokenOf(path);
    // 16 位前缀理论上可能碰撞：先登记的路径优先，不覆盖已有映射
    if (!byToken.has(token)) {
      byToken.set(token, path);
    }
    budget -= 1;
    const node: RemoteWorkMemoryDirectory = { token, label: dirLabelOf(path, root) };
    if (depth > 0 && budget > 0) {
      const children: RemoteWorkMemoryDirectory[] = [];
      for (const name of visibleChildren(path)) {
        if (budget <= 0) {
          break;
        }
        children.push(build(join(path, name), depth - 1));
      }
      if (children.length) {
        node.children = children;
      }
    }
    return node;
  };
  const roots = [build(root, MAX_DEPTH)];
  // 既有记忆可能指向更深的目录：也登记 token，手机才能在不改目录的前提下回写这条记忆
  for (const entry of listMemory(ownerOpenId)) {
    if (!isAllowedDir(entry.workspacePath, root)) {
      continue;
    }
    const token = dirTokenOf(entry.workspacePath);
    if (!byToken.has(token)) {
      byToken.set(token, resolve(entry.workspacePath));
    }
  }
  return { root, roots, byToken };
}

/**
 * 目录可用性：授权根目录内（复用 isWithinRoot 挡 `..`）+ 真实存在 +
 * 真实路径（解掉符号链接）仍在根内。任一不满足即不可用。
 */
export function isAllowedDir(path: string, root: string | null): boolean {
  if (!root || !isWithinRoot(path, root) || !isDirectory(path)) {
    return false;
  }
  try {
    const real = realpathSync(path);
    const realRoot = realpathSync(root);
    return real === realRoot || real.startsWith(`${realRoot}${sep}`);
  } catch {
    return false;
  }
}

/**
 * token → 目录。token 必须已登记（手机只能回传下发过的值），且目录必须可用
 * （授权根内 + 真实路径未逃逸）。任一不满足返回 null，调用方回 dir_not_allowed。
 */
export function resolveDirToken(ownerOpenId: string, token: unknown): string | null {
  if (!isDirToken(token)) {
    return null;
  }
  const { root, byToken } = readDirRegistry(ownerOpenId);
  const path = root ? byToken.get(token) : undefined;
  return path && isAllowedDir(path, root) ? path : null;
}
