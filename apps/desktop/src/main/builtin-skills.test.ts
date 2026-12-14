import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const user = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (load) => ({
  ...await load<typeof import("node:os")>(),
  homedir: () => user.home,
}));

import { ensureBuiltinSkills, syncBuiltinSkills } from "./builtin-skills";

async function makeSource(content: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "zen-skills-src-"));
  await mkdir(join(root, "skill-router"), { recursive: true });
  await writeFile(join(root, "skill-router", "SKILL.md"), content, "utf8");
  return root;
}

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTarget(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zen-skills-dst-"));
  roots.push(dir);
  return dir;
}

describe("syncBuiltinSkills", () => {
  it("启动时安装到 Vela 技能根，不创建旧版目录", async () => {
    user.home = await makeTarget();
    const resourcesPath = await makeTarget();
    const template = join(resourcesPath, "templates", "skills", "skill-router");
    await mkdir(template, { recursive: true });
    await writeFile(join(template, "SKILL.md"), "# Vela");
    vi.stubGlobal("process", { ...process, resourcesPath });
    await ensureBuiltinSkills();
    await expect(readFile(join(user.home, ".vela", "skills", "skill-router", "SKILL.md"), "utf8")).resolves.toBe("# Vela");
    await expect(stat(join(user.home, ".zen"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("首次同步把内置技能写入目标技能根", async () => {
    const source = await makeSource("# skill router v1\n");
    roots.push(source);
    const target = await makeTarget();

    await expect(syncBuiltinSkills(source, target)).resolves.toEqual(["skill-router"]);
    await expect(readFile(join(target, "skill-router", "SKILL.md"), "utf8")).resolves.toBe(
      "# skill router v1\n",
    );
  });

  it("内容一致时不重复写盘", async () => {
    const source = await makeSource("# skill router v1\n");
    roots.push(source);
    const target = await makeTarget();

    await syncBuiltinSkills(source, target);
    await expect(syncBuiltinSkills(source, target)).resolves.toEqual([]);
  });

  it("内置技能更新时替换未修改的旧版本", async () => {
    const source = await makeSource("# skill router v2\n");
    roots.push(source);
    const target = await makeTarget();
    const previous = await makeSource("# old\n");
    roots.push(previous);
    await syncBuiltinSkills(previous, target);

    await expect(syncBuiltinSkills(source, target)).resolves.toEqual(["skill-router"]);
    await expect(readFile(join(target, "skill-router", "SKILL.md"), "utf8")).resolves.toBe(
      "# skill router v2\n",
    );
  });

  it.each([true, false])("不覆盖用户自定义路由及面板（曾同步内置版本 %s）", async (installed) => {
    const source = await makeSource("# Vela");
    roots.push(source);
    const target = await makeTarget();
    if (installed) await syncBuiltinSkills(source, target);
    const dir = join(target, "skill-router");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "# personal");
    await writeFile(join(dir, "panel.json"), "{}");
    await expect(syncBuiltinSkills(source, target)).resolves.toEqual([]);
    await expect(readFile(join(dir, "SKILL.md"), "utf8")).resolves.toBe("# personal");
    await expect(readFile(join(dir, "panel.json"), "utf8")).resolves.toBe("{}");
  });

  it("不经符号链接改写外部路由或清理面板", async () => {
    const source = await makeSource("# Vela");
    roots.push(source);
    const owner = await makeTarget();
    const target = await makeTarget();
    await syncBuiltinSkills(source, owner);
    const dir = join(owner, "skill-router");
    await writeFile(join(dir, "panel.json"), "{}");
    await symlink(dir, join(target, "skill-router"), process.platform === "win32" ? "junction" : "dir");
    await expect(syncBuiltinSkills(source, target)).resolves.toEqual([]);
    await expect(readFile(join(dir, "panel.json"), "utf8")).resolves.toBe("{}");
  });

  it("已安装路由的自定义面板与 UI 文件在重复启动和更新时均保留", async () => {
    const source = await makeSource("# skill router v1\n");
    roots.push(source);
    const target = await makeTarget();
    await syncBuiltinSkills(source, target);
    await mkdir(join(target, "skill-router", "ui"), { recursive: true });
    await writeFile(join(target, "skill-router", "panel.json"), '{"version":1}', "utf8");
    await writeFile(join(target, "skill-router", "ui", "panel.html"), "<p>old</p>", "utf8");

    await expect(syncBuiltinSkills(source, target)).resolves.toEqual([]);
    await writeFile(join(source, "skill-router", "SKILL.md"), "# skill router v2\n");
    await expect(syncBuiltinSkills(source, target)).resolves.toEqual(["skill-router"]);
    await expect(readFile(join(target, "skill-router", "panel.json"), "utf8")).resolves.toBe('{"version":1}');
    await expect(readFile(join(target, "skill-router", "ui", "panel.html"), "utf8")).resolves.toBe("<p>old</p>");
    await expect(readFile(join(target, "skill-router", "SKILL.md"), "utf8")).resolves.toBe(
      "# skill router v2\n",
    );
  });

  it("模板目录不存在时静默返回空", async () => {
    const target = await makeTarget();
    await expect(syncBuiltinSkills(join(tmpdir(), "zen-no-such-src"), target)).resolves.toEqual([]);
  });
});
