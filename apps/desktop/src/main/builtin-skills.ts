import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { app } from "electron";
import { zenSkillsRoot } from "./user-paths";

const BUILTIN_SKILLS = ["skill-router"] as const;
const SIGNATURE = ".vela-builtin.sha256";
// 旧版尚无安装标记。只识别仓库中发布过的原文，用户改过的同名路由留在原位。
const LEGACY_ROUTERS = new Set([
  "2317dc3aecbd450c48532b8bdaa7e06369f2b9a563bcd5b7272095ce1b2cb714",
  "73a0e4b9dfbd2a101f74e3cf5497f9fb818f6d0b22f394da8f503bce59011ad3",
  "646480aacb469213ad1bb5344a93557300c05fe99dd00a52995ca028727d8ba4",
  "fa7a1bd2f686d724e47be2e399114e1cfe4c061fd3ee6689e02f385fa62e6903",
]);
const LEGACY_PANELS = new Set([
  "abb379d9e7bea21519da761fe27b07b0a8d4d15b7faf0c1d4b6d1baaee00a5dd",
  "6df24ba93a8af40e9b092495815fb34fdedf072644862b7214765f288a81b8d4",
]);
const LEGACY_PANEL_HTML = "b77222f283faf5c09da9f755788ff94cc95d0b802d43ed794056433a0d7c5da4";

/** 模板目录：dev 在仓库 resources/templates/skills，打包后在 Resources/templates/skills */
function templateDirs(): string[] {
  return [
    join(process.resourcesPath, "templates", "skills"),
    join(app.getAppPath(), "..", "..", "resources", "templates", "skills"),
  ];
}

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function fingerprint(file: string): Promise<string> {
  const text = await readFile(file, "utf8");
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
}

/** 旧版面板的两份原文均匹配才退役，用户自建面板、链接和其它 UI 资源保留。 */
async function removeStalePanel(from: string, to: string): Promise<void> {
  if (await inspect(join(from, "panel.json")) || await inspect(join(from, "ui"))) return;
  const manifest = join(to, "panel.json");
  const html = join(to, "ui", "panel.html");
  if (!(await inspect(manifest))?.isFile() || !(await inspect(join(to, "ui")))?.isDirectory()
    || !(await inspect(html))?.isFile()) return;
  if (!LEGACY_PANELS.has(await fingerprint(manifest)) || await fingerprint(html) !== LEGACY_PANEL_HTML) return;
  await unlink(manifest);
  await unlink(html);
}

/** 把内置技能从模板目录同步到目标技能根；返回本次写入的技能名 */
export async function syncBuiltinSkills(
  sourceRoot: string,
  targetRoot: string,
): Promise<string[]> {
  const synced: string[] = [];
  for (const name of BUILTIN_SKILLS) {
    const from = join(sourceRoot, name);
    const to = join(targetRoot, name);
    try {
      const template = join(from, "SKILL.md");
      if (!(await inspect(template))?.isFile()) continue;
      if ((await inspect(targetRoot))?.isSymbolicLink()) continue;
      const source = await fingerprint(template);
      const marker = join(to, SIGNATURE);
      const existing = await inspect(to);
      if (existing) {
        const entry = join(to, "SKILL.md");
        if (!existing.isDirectory() || !(await inspect(entry))?.isFile()) continue;
        const signature = await inspect(marker);
        const current = await fingerprint(entry);
        const managed = signature
          ? signature.isFile() && await readFile(marker, "utf8") === current
          : name === "skill-router" && LEGACY_ROUTERS.has(current);
        if (!managed) continue;
        if (current === source) continue;
        if (!signature) await removeStalePanel(from, to);
      } else {
        await mkdir(targetRoot, { recursive: true });
        await mkdir(to);
      }
      await cp(template, join(to, "SKILL.md"));
      await writeFile(marker, source, "utf8");
      synced.push(name);
    } catch (error) {
      console.warn(`[skills] 内置技能 ${name} 同步失败:`, error);
    }
  }
  return synced;
}

/** 读不到模板目录时静默跳过。 */
export async function ensureBuiltinSkills(): Promise<void> {
  const targetRoot = zenSkillsRoot();
  for (const source of templateDirs()) {
    const synced = await syncBuiltinSkills(source, targetRoot);
    if (synced.length) {
      return;
    }
  }
}
