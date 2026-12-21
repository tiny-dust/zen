import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import matter from "gray-matter";

import type {
  SkillFileContent,
  SkillFileInfo,
  SkillPanelInfo,
  SkillPanelManifest,
  SkillPanelMetric,
  SkillSummary,
} from "@vela/shared";

/**
 * 技能加载器（ADR-004）：扫描系统技能目录 + 用户自定义路径，
 * 解析 SKILL.md frontmatter（name/description）。
 * 兼容目录：~/.vela/skills（自有）、~/.claude/skills（Claude Code）、~/.agents/skills（通用）。
 */

export interface LoadedSkill {
  id: string;
  name: string;
  description: string;
  dir: string;
  /** 兼容 Claude 技能的手动调用标志。 */
  manualOnly?: boolean;
  /** skill-router 可在 auto-skills 中按名称指定自动技能及短描述，空描述沿用原文。 */
  autoSkills?: Map<string, string>;
  /** SKILL.md 正文（frontmatter 之外），按需读取 */
  body: string;
}

export function builtinSkillDirs(): string[] {
  return [
    join(homedir(), ".vela", "skills"),
    join(homedir(), ".claude", "skills"),
    join(homedir(), ".agents", "skills"),
  ];
}

function normalizeDir(dir: string): string {
  return resolve(dir === "~" || /^~[\\/]/.test(dir) ? join(homedir(), dir.slice(1)) : dir);
}

/** 单目录扫描：每个子目录（或目录本身）含 SKILL.md 即为一个技能 */
export async function scanSkillDir(dir: string): Promise<LoadedSkill[]> {
  if (!dir.trim()) return [];
  const root = normalizeDir(dir);
  let rootInfo;
  try {
    rootInfo = await stat(root);
  } catch {
    return [];
  }
  if (!rootInfo.isDirectory()) {
    return [];
  }

  // 根目录本身就是技能（SKILL.md 直接在 root 下）时一并收录；
  // 子目录仍继续扫描——兼容目录（~/.claude/skills 等）根下可能混有
  // 旧版 CLI 落在根的 SKILL.md，不能因它存在就跳过整个子目录扫描，
  // 否则之后市场安装的所有子目录技能全部不可见。
  const results: LoadedSkill[] = [];
  const direct = await tryLoadSkill(root);
  if (direct) {
    results.push(direct);
  }

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith(".")) {
      continue;
    }
    const skill = await tryLoadSkill(join(root, entry.name));
    if (skill) {
      results.push(skill);
    }
  }
  return results;
}

async function tryLoadSkill(dir: string): Promise<LoadedSkill | null> {
  const file = join(dir, "SKILL.md");
  let raw: string;
  try {
    const info = await lstat(file);
    if (!info.isFile() && !info.isSymbolicLink()) return null;
    const target = info.isSymbolicLink() ? await resolveSkillFile(dir, file) : file;
    if (!target) return null;
    raw = await readFile(target, "utf8");
  } catch {
    return null;
  }
  try {
    // 扫描仅解析声明式数据。显式配置也避免解析失败的文件进入 gray-matter 全局缓存。
    const parsed = matter(raw, {
      engines: {
        javascript: () => { throw new Error("Unsupported skill metadata format"); },
      },
    });
    const name = typeof parsed.data.name === "string" && parsed.data.name.trim()
      ? parsed.data.name.trim()
      : dir.split(/[\\/]/).pop() ?? dir;
    const description =
      typeof parsed.data.description === "string" ? parsed.data.description.trim() : "";
    const manual = parsed.data["disable-model-invocation"];
    const catalog = parsed.data["auto-skills"];
    const autoSkills = catalog && typeof catalog === "object" && !Array.isArray(catalog)
      && Object.values(catalog).every((value) => typeof value === "string")
      ? new Map(Object.entries<string>(catalog)) : undefined;
    return {
      // id 用稳定路径派生，同一技能跨会话稳定
      id: dir,
      name,
      description,
      dir,
      ...(manual === true || manual === "true" ? { manualOnly: true } : {}),
      ...(autoSkills ? { autoSkills } : {}),
      body: parsed.content.trim(),
    };
  } catch {
    return null;
  }
}

function skillRoots(extraPaths: string[]): Set<string> {
  return new Set([...builtinSkillDirs(), ...extraPaths.filter((item) => item.trim()).map(normalizeDir)]);
}

async function collectSkills(extraPaths: string[]): Promise<Map<string, LoadedSkill>> {
  // 同名技能会互相抢触发词，按目录优先级只保留一个（~/.vela > ~/.claude > ~/.agents > 自定义）
  const byName = new Map<string, LoadedSkill>();
  for (const dir of skillRoots(extraPaths)) {
    for (const skill of await scanSkillDir(dir)) {
      if (!byName.has(skill.name)) {
        byName.set(skill.name, skill);
      }
    }
  }
  return byName;
}

/** 目录别名是兼容回退，不能抢占另一个技能声明的名称。 */
function findSkill(byName: Map<string, LoadedSkill>, key: string): LoadedSkill | undefined {
  return byName.get(key) ?? [...byName.values()].find((skill) => basename(skill.dir) === key);
}

/** 只识别用户正文中的技能标签，避免把链接、文件路径中的同名片段当作点名。 */
export function explicitSkillNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/(?<![\w./\\~-])\/skill:([^\s/，。,:：、()（）！？!?]+)/gu)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

/** 会话启动时从同一次扫描生成可自动调用的清单和路由，不把手动技能注入系统提示。 */
export async function prepareSkillContext(extraPaths: string[], userText = "") {
  const byName = await collectSkills(extraPaths);
  const candidate = findSkill(byName, "skill-router");
  const router = candidate?.manualOnly ? undefined : candidate;
  const catalog = router?.autoSkills;
  return {
    skills: [...byName.values()]
      .filter((skill) => !skill.manualOnly && (!catalog || catalog.has(skill.name)))
      .map(({ id, name, description }) => ({ id, name, description: catalog?.get(name)?.trim() || description })),
    skillRouter: router?.body ?? "",
    explicitSkillNames: explicitSkillNames(userText),
  };
}

/** 设置与手动选择器保留全部技能，包括只能由用户点名的技能。 */
export async function listSkills(extraPaths: string[]): Promise<SkillSummary[]> {
  const removableRoots = builtinSkillDirs();
  const byName = await collectSkills(extraPaths);
  return [...byName.values()].map((skill) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    dir: skill.dir,
    source: skill.dir.startsWith(join(homedir(), ".vela")) ? "user" : "builtin",
    // 仅内置根的严格子目录可卸载：根目录本身（混入根的 SKILL.md）不可，
    // 否则会 rm -rf 整个 ~/.claude/skills
    removable: removableRoots.some((root) => skill.dir.startsWith(root + sep)),
    disabled: false,
  }));
}

/** 读取技能全文：支持技能目录 id（绝对路径）或技能名（如 "coder"） */
export async function readSkillById(
  idOrName: string,
  extraPaths: string[],
  /** 模型工具必须传入本轮用户点名集合。设置页面等非模型调用不受此限制。 */
  explicitNames?: ReadonlySet<string>,
): Promise<{ name: string; dir: string; body: string } | null> {
  const key = idOrName.trim();
  if (!key) {
    return null;
  }
  let skill: LoadedSkill | undefined | null;
  if (isAbsolute(key)) {
    const normalized = normalizeDir(key);
    if (!isAllowedSkillDir(normalized, extraPaths)) {
      return null;
    }
    skill = await tryLoadSkill(normalized);
  } else {
    skill = findSkill(await collectSkills(extraPaths), key);
  }
  if (skill?.manualOnly && explicitNames && !explicitNames.has(skill.name)) return null;
  // 仅实际加载时提供相对脚本和子文档的解析根目录。
  return skill ? { name: skill.name, dir: skill.dir, body: skill.body } : null;
}

/** 技能目录文件枚举上限：技能目录一般 < 50 个文件，200 已是宽松护栏 */
const MAX_SKILL_FILES = 200;

/** 单文件读取上限（字节）：技能文件都是文本，512KB 足够覆盖最大规范文档 */
const MAX_SKILL_FILE_BYTES = 512 * 1024;

/** 与 scanSkillDir 一致：技能 id 只能是已配置的根或直接子目录，允许 CLI 安装的目录链接。 */
function isAllowedSkillDir(normalized: string, extraPaths: string[]): boolean {
  const roots = skillRoots(extraPaths);
  return roots.has(normalized) || (roots.has(dirname(normalized)) && !basename(normalized).startsWith("."));
}

/** 允许整个技能目录是链接，目录内的文件和面板仍需限定在实际技能目录内。 */
async function resolveSkillFile(root: string, file: string): Promise<string | null> {
  const [base, target] = await Promise.all([realpath(root), realpath(file)]);
  if (!target.startsWith(base + sep) || !(await stat(target)).isFile()) return null;
  return target;
}

/** 技能目录内文件枚举（技能调用 tag 弹窗用）：跳过点开头目录与 node_modules */
export async function listSkillFiles(
  dir: string,
  extraPaths: string[],
): Promise<SkillFileInfo[]> {
  const root = normalizeDir(dir);
  if (!dir.trim() || !isAllowedSkillDir(root, extraPaths)) {
    return [];
  }
  const base = await realpath(root).catch(() => null);
  if (!base) return [];
  const files: SkillFileInfo[] = [];
  const ancestors = new Set<string>();
  const walk = async (current: string, rel: string): Promise<void> => {
    if (files.length >= MAX_SKILL_FILES) {
      return;
    }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    ancestors.add(current);
    for (const entry of entries) {
      if (files.length >= MAX_SKILL_FILES) {
        break;
      }
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      let child = join(current, entry.name);
      let info;
      try {
        if (entry.isSymbolicLink()) {
          child = await realpath(child);
          if (!child.startsWith(base + sep) || ancestors.has(child)) continue;
        }
        info = await stat(child);
      } catch {
        continue; // 断链 symlink 等直接跳过
      }
      if (info.isDirectory()) {
        await walk(child, childRel);
      } else if (info.isFile()) {
        files.push({ path: childRel, size: info.size });
      }
    }
    ancestors.delete(current);
  };
  await walk(base, "");
  // SKILL.md（实际注入对话的文件）固定排最前，其余按路径排序
  files.sort((a, b) => {
    if (a.path === "SKILL.md") {
      return -1;
    }
    if (b.path === "SKILL.md") {
      return 1;
    }
    return a.path.localeCompare(b.path);
  });
  return files;
}

/** 读取技能目录内单个文件：路径校验（禁绝对路径/越权/二进制）+ 大小截断 */
export async function readSkillFile(
  dir: string,
  relPath: string,
  extraPaths: string[],
): Promise<SkillFileContent> {
  const root = normalizeDir(dir);
  if (!dir.trim() || !isAllowedSkillDir(root, extraPaths)) {
    return { ok: false, error: "skill directory not allowed" };
  }
  const rel = String(relPath ?? "").trim();
  if (
    !rel ||
    isAbsolute(rel) ||
    rel.split(/[\\/]/).some((seg) => seg === ".." || seg === "")
  ) {
    return { ok: false, error: "invalid file path" };
  }
  const file = resolve(root, rel);
  if (!file.startsWith(root + sep)) {
    return { ok: false, error: "invalid file path" };
  }
  let buf: Buffer;
  try {
    const target = await resolveSkillFile(root, file);
    if (!target) return { ok: false, error: "invalid file path" };
    // end 为包含端点，仅读上限加一个字节判断截断，不把大文件整体载入内存。
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(target, { end: MAX_SKILL_FILE_BYTES })) {
      chunks.push(chunk);
    }
    buf = Buffer.concat(chunks);
  } catch {
    return { ok: false, error: "file read failed" };
  }
  // 含 NUL 字节视为二进制（图片/字体等），不进文本渲染链路
  if (buf.includes(0)) {
    return { ok: false, error: "binary file not supported" };
  }
  const truncated = buf.length > MAX_SKILL_FILE_BYTES;
  const content = (truncated ? buf.subarray(0, MAX_SKILL_FILE_BYTES) : buf).toString("utf8");
  return { ok: true, content, truncated };
}

/** panel.json 体量上限（字节）：清单只放声明，64KB 已是宽松护栏 */
const MAX_SKILL_PANEL_BYTES = 64 * 1024;

/** 允许声明的内置指标（顺序即内置指标条的渲染顺序） */
const SKILL_PANEL_METRICS: readonly SkillPanelMetric[] = [
  "rounds",
  "tools",
  "elapsed",
  "tests",
  "tokens",
  "cacheHit",
];

/** manifest.ui 必须是技能目录内的 .html 相对路径：禁绝对路径、`..`、空段 */
function isPanelUiPath(value: string): boolean {
  const rel = value.trim();
  if (!rel || isAbsolute(rel) || !rel.toLowerCase().endsWith(".html")) {
    return false;
  }
  return !rel.split(/[\\/]/).some((seg) => seg === "" || seg === "..");
}

/** 指标：只留允许集合，去重并保持声明顺序；无合法项返回 undefined */
function normalizePanelMetrics(value: unknown): SkillPanelMetric[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const metrics: SkillPanelMetric[] = [];
  for (const item of value) {
    const metric = SKILL_PANEL_METRICS.find((known) => known === item);
    if (metric && !metrics.includes(metric)) {
      metrics.push(metric);
    }
  }
  return metrics.length ? metrics : undefined;
}

/** 命令：只保留值为 "toggle" 的键（键去空白后非空）；无合法项返回 undefined */
function normalizePanelCommands(value: unknown): Record<string, "toggle"> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries: [string, "toggle"][] = [];
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = rawKey.trim();
    if (key && rawValue === "toggle") {
      entries.push([key, "toggle"]);
    }
  }
  // fromEntries 走 CreateDataProperty："__proto__" 之类也只会成为普通自有属性
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** panel.json 反序列化结果 → manifest：version 必须严格为 1，否则 null */
function toPanelManifest(value: unknown, fallbackTitle: string): SkillPanelManifest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const version = raw.version;
  if (version !== 1) {
    return null;
  }
  const title = raw.title;
  const showOnSkillUse = raw.showOnSkillUse;
  const ui = raw.ui;
  const manifest: SkillPanelManifest = {
    version: 1,
    title: typeof title === "string" && title.trim() ? title.trim() : fallbackTitle,
    // 缺省即「用到就显示」，显式回填避免渲染层再判空
    showOnSkillUse: typeof showOnSkillUse === "boolean" ? showOnSkillUse : true,
  };
  if (typeof ui === "string" && isPanelUiPath(ui)) {
    manifest.ui = ui.trim();
  }
  const metrics = normalizePanelMetrics(raw.metrics);
  if (metrics) {
    manifest.metrics = metrics;
  }
  const commands = normalizePanelCommands(raw.commands);
  if (commands) {
    manifest.commands = commands;
  }
  return manifest;
}

async function readPanelManifest(root: string): Promise<SkillPanelManifest | null> {
  let text: string;
  try {
    const file = await resolveSkillFile(root, join(root, "panel.json"));
    if (!file) return null;
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_SKILL_PANEL_BYTES) {
      return null;
    }
    const buf = await readFile(file);
    if (buf.length > MAX_SKILL_PANEL_BYTES) {
      return null;
    }
    text = buf.toString("utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return toPanelManifest(parsed, root.split(/[\\/]/).pop() ?? root);
}

/**
 * 读取技能面板清单：技能目录下的 panel.json 声明（title/metrics/commands/ui）。
 * 目录必须落在已知技能根内；清单缺失/超限/非法返回 null；
 * ui 读取失败只丢 html，manifest 照常返回。
 */
export async function readSkillPanel(
  dir: string,
  extraPaths: string[],
): Promise<SkillPanelInfo | null> {
  const root = normalizeDir(dir);
  if (!dir.trim() || !isAllowedSkillDir(root, extraPaths)) {
    return null;
  }
  const manifest = await readPanelManifest(root);
  if (!manifest) {
    return null;
  }
  const info: SkillPanelInfo = { dir: root, manifest };
  if (manifest.ui) {
    // 复用 readSkillFile 的越权/二进制/截断校验：面板 HTML 与技能文件同一套护栏
    const file = await readSkillFile(root, manifest.ui, extraPaths);
    if (file.ok && file.content?.trim()) {
      info.html = file.content;
    }
  }
  return info;
}
