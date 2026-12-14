import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  home: "",
  failPublish: false,
  externalLink: "",
  extraPaths: [] as string[],
  // raw.githubusercontent 请求记录（URL -> 上游 SKILL.md 内容；缺省 404）
  remoteFiles: new Map<string, string>(),
  fetchLog: [] as string[],
  execLog: [] as string[][],
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, fn);
    },
  },
}));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => state.home };
});

vi.mock("./zen-dir", () => ({
  zenSkillsRoot: () => join(state.home, ".zen", "skills"),
  loadAgentSettings: async () => ({ skillExtraPaths: state.extraPaths }),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: async (from: string, to: string) => {
    if (state.failPublish && from.includes(".zen-install-") && !from.endsWith(".backup") && !to.includes(".zen-install-")) {
      state.failPublish = false;
      throw new Error("fixture publish failed");
    }
    return actual.rename(from, to);
  } };
});

vi.mock("node:child_process", () => ({
  execFile: (
    cmd: string,
    args: string[],
    opts: { cwd?: string },
    cb: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    state.execLog.push([cmd, ...args]);
    if (cmd === "git") {
      cb(new Error("not a git repository"), "", "fatal: not a git repository");
      return;
    }
    // npx skills add：模拟装到 ~/.claude/skills/<skillId>
    const skillFlag = args.indexOf("--skill");
    const skillId = (skillFlag >= 0 ? args[skillFlag + 1] : "") ?? "";
    const installed = join(opts.cwd ?? state.home, ".agents", "skills", skillId);
    mkdir(installed, { recursive: true })
      .then(() => writeFile(join(installed, "SKILL.md"), state.remoteFiles.get(skillId) ?? "installed\n", "utf8"))
      .then(() => state.externalLink ? symlink(state.externalLink, join(installed, "outside"), "junction") : undefined)
      .then(() => cb(null, "", ""))
      .catch((error: Error) => cb(error, "", error.message));
  },
}));

import { registerSkillsMarketIpc } from "./skills-market";

import type { SkillSummary } from "@vela/shared";

function handler(channel: string) {
  const fn = state.handlers.get(channel);
  if (!fn) {
    throw new Error(`handler ${channel} not registered`);
  }
  return fn;
}

function makeSkill(name: string, dir: string): SkillSummary {
  return {
    id: dir,
    name,
    description: "",
    dir,
    source: "user",
    removable: true,
    disabled: false,
  };
}

async function writeLocalSkill(dir: string, body: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), body, "utf8");
}

describe("skills-market", () => {
  beforeEach(async () => {
    state.handlers.clear();
    state.failPublish = false;
    state.externalLink = "";
    state.extraPaths = [];
    state.fetchLog.length = 0;
    state.execLog.length = 0;
    state.remoteFiles.clear();
    state.home = await mkdtemp(join(tmpdir(), "zen-skills-market-"));
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      state.fetchLog.push(url);
      if (url.includes("skills.sh")) {
        return new Response(JSON.stringify({ skills: [] }), { status: 200 });
      }
      const hit = [...state.remoteFiles.entries()].find(([key]) => url.includes(key));
      if (hit && url.includes("raw.githubusercontent.com")) {
        return new Response(hit[1], { status: 200 });
      }
      return new Response("404: Not Found", { status: 404 });
    });
    registerSkillsMarketIpc();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(state.home, { recursive: true, force: true });
  });

  it("市场安装从 CLI 项目落点复制到 Zen，不依赖旧版全局目录", async () => {
    const result = await handler("skills:market-install")({}, {
      id: "acme/skills/fresh", source: "acme/skills", skillId: "fresh", name: "fresh", installs: 1,
    }) as { ok: boolean; dir?: string };
    expect(result.ok).toBe(true);
    expect(result.dir).toBe(join(state.home, ".zen", "skills", "fresh"));
    expect(await readFile(join(result.dir ?? "", "SKILL.md"), "utf8")).toBe("installed\n");
  });

  it("安装拒绝含路径穿越的市场条目，不运行 CLI", async () => {
    const result = await handler("skills:market-install")({}, {
      id: "bad", source: "acme/skills", skillId: "../../escape", name: "bad", installs: 0,
    }) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(state.execLog).toEqual([]);
  });

  it("技能里的外部目录链接不能把用户其它文件复制进技能", async () => {
    const outside = join(state.home, "private-fixture");
    await mkdir(outside);
    await writeFile(join(outside, "private.txt"), "fixture only");
    state.externalLink = outside;
    const result = await handler("skills:market-install")({}, {
      id: "acme/skills/linked", source: "acme/skills", skillId: "linked", name: "linked", installs: 0,
    }) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toContain("链接");
    await expect(readFile(join(state.home, ".zen", "skills", "linked", "outside", "private.txt"))).rejects.toThrow();
  });

  it("覆盖安装发布失败会恢复原技能，允许用户重试", async () => {
    const dir = join(state.home, ".zen", "skills", "existing");
    await writeLocalSkill(dir, "original\n");
    state.failPublish = true;
    const hit = { id: "acme/skills/existing", source: "acme/skills", skillId: "existing", name: "existing", installs: 0 };
    const result = await handler("skills:market-install")({}, hit) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("original\n");
    const retried = await handler("skills:market-install")({}, hit) as { ok: boolean };
    expect(retried.ok).toBe(true);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("installed\n");
  });

  it("按锁文件 skillPath 精确定位上游（任意仓库布局都能比对）", async () => {
    // mattpocock/skills 布局：skills/engineering/<id>/SKILL.md —— 旧的三个猜路径全部 404
    await mkdir(join(state.home, ".agents"), { recursive: true });
    await writeFile(
      join(state.home, ".agents", ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: {
          "ask-matt": {
            source: "mattpocock/skills",
            sourceType: "github",
            skillPath: "skills/engineering/ask-matt/SKILL.md",
          },
        },
      }),
      "utf8",
    );
    const dir = join(state.home, ".agents", "skills", "ask-matt");
    await writeLocalSkill(dir, "local version\n");
    const key = "raw.githubusercontent.com/mattpocock/skills/";
    state.remoteFiles.set(key, "remote version\n");

    const result = (await handler("skills:market-check-updates")({}, [
      makeSkill("ask-matt", dir),
    ])) as { ok: boolean; items: Array<{ hasUpdate: boolean; note?: string }> };

    expect(result.ok).toBe(true);
    expect(result.items[0]?.hasUpdate).toBe(true);
    // 必须按 skillPath 拉取，而不是猜路径
    expect(
      state.fetchLog.some((url) =>
        url.includes("mattpocock/skills/HEAD/skills/engineering/ask-matt/SKILL.md"),
      ),
    ).toBe(true);
    // 更新检测不应打 skills.sh（限流根因）
    expect(state.fetchLog.some((url) => url.includes("skills.sh"))).toBe(false);
  });

  it("无上游来源记录的本地技能跳过比对，且不打 skills.sh", async () => {
    const dir = join(state.home, ".zen", "skills", "coder");
    await writeLocalSkill(dir, "my local skill\n");

    const result = (await handler("skills:market-check-updates")({}, [
      makeSkill("coder", dir),
    ])) as { ok: boolean; items: Array<{ hasUpdate: boolean; via: string; note?: string }> };

    expect(result.items[0]?.hasUpdate).toBe(false);
    expect(result.items[0]?.via).toBe("none");
    expect(result.items[0]?.note).toContain("无上游来源记录");
    expect(state.fetchLog.some((url) => url.includes("skills.sh"))).toBe(false);
  });

  it("内容与上游一致时报已是最新", async () => {
    await mkdir(join(state.home, ".agents"), { recursive: true });
    await writeFile(
      join(state.home, ".agents", ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: {
          "web-design-guidelines": {
            source: "vercel-labs/agent-skills",
            sourceType: "github",
            skillPath: "skills/web-design-guidelines/SKILL.md",
          },
        },
      }),
      "utf8",
    );
    const dir = join(state.home, ".claude", "skills", "web-design-guidelines");
    await writeLocalSkill(dir, "same content\n");
    const key = "raw.githubusercontent.com/vercel-labs/agent-skills/";
    state.remoteFiles.set(key, "same content\n");

    const result = (await handler("skills:market-check-updates")({}, [
      makeSkill("web-design-guidelines", dir),
    ])) as { ok: boolean; items: Array<{ hasUpdate: boolean; note?: string }> };

    expect(result.items[0]?.hasUpdate).toBe(false);
    expect(result.items[0]?.note).toBe("已是最新");
  });

  it("更新落盘到技能实际目录（~/.agents 等），而非 CLI 默认的 ~/.claude", async () => {
    await mkdir(join(state.home, ".agents"), { recursive: true });
    await writeFile(
      join(state.home, ".agents", ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: {
          "my-skill": {
            source: "acme/skills",
            sourceType: "github",
            skillPath: "skills/my-skill/SKILL.md",
          },
        },
      }),
      "utf8",
    );
    // 技能实际位于 ~/.agents/skills（CLI add 固定装到 ~/.claude/skills）
    const dir = join(state.home, ".agents", "skills", "my-skill");
    await writeLocalSkill(dir, "old local\n");
    await writeFile(join(dir, "stale-extra.md"), "should be gone after replace\n", "utf8");
    // mock 的 execFile 会把 remoteFiles[skillId] 写为安装内容
    state.remoteFiles.set("my-skill", "fresh upstream\n");

    const result = (await handler("skills:market-update")({}, makeSkill("my-skill", dir))) as {
      ok: boolean;
      dir?: string;
      error?: string;
    };

    expect(result.ok).toBe(true);
    expect(result.dir).toBe(dir);
    // 原目录内容被整体替换为上游版本
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("fresh upstream\n");
    // 上游已删/本地多余文件不残留（整体替换而非合并）
    await expect(readFile(join(dir, "stale-extra.md"), "utf8")).rejects.toThrow();
    // CLI 默认落点不应留下影子副本
    await expect(
      readFile(join(state.home, ".claude", "skills", "my-skill", "SKILL.md"), "utf8"),
    ).rejects.toThrow();
  });

  it("允许更新已配置的自定义技能路径，但拒绝其未配置的相邻目录", async () => {
    const dir = join(state.home, "custom", "my-skill");
    state.extraPaths = [dir];
    await writeLocalSkill(dir, "old custom\n");
    await writeFile(join(dir, ".zen-origin.json"), JSON.stringify({ source: "acme/skills", skillId: "my-skill" }));
    state.remoteFiles.set("my-skill", "fresh custom\n");
    state.remoteFiles.set("raw.githubusercontent.com/acme/skills/", "fresh custom\n");
    const custom = { ...makeSkill("my-skill", dir), removable: false };
    const check = await handler("skills:market-check-updates")({}, [custom]) as { items: Array<{ hasUpdate: boolean }> };
    expect(check.items[0]?.hasUpdate).toBe(true);
    const result = await handler("skills:market-update")({}, custom) as { ok: boolean; dir?: string };
    expect(result.ok).toBe(true);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("fresh custom\n");
    const outsider = join(state.home, "custom", "my-skill-other");
    await writeLocalSkill(outsider, "untouched\n");
    const rejected = await handler("skills:market-update")({}, makeSkill("outsider", outsider)) as { ok: boolean };
    expect(rejected.ok).toBe(false);
    expect(await readFile(join(outsider, "SKILL.md"), "utf8")).toBe("untouched\n");
  });

  it("无上游来源的技能更新时报错，不静默成功", async () => {
    const dir = join(state.home, ".zen", "skills", "local-only");
    await writeLocalSkill(dir, "local\n");

    const result = (await handler("skills:market-update")({}, makeSkill("local-only", dir))) as {
      ok: boolean;
      error?: string;
    };

    expect(result.ok).toBe(false);
    expect(result.error).toContain("无上游来源记录");
  });

  it("锁来源非 GitHub 形态时按名查 skills.sh 定位上游并完成更新", async () => {
    await mkdir(join(state.home, ".agents"), { recursive: true });
    await writeFile(
      join(state.home, ".agents", ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: { "lark-doc": { source: "open.feishu.cn" } },
      }),
      "utf8",
    );
    const dir = join(state.home, ".agents", "skills", "lark-doc");
    await writeLocalSkill(dir, "old local lark\n");
    state.remoteFiles.set("raw.githubusercontent.com/larksuite/cli/", "fresh lark\n");
    // mock 的 execFile 会把 remoteFiles[skillId] 写为安装内容
    state.remoteFiles.set("lark-doc", "fresh lark\n");
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      state.fetchLog.push(url);
      if (url.includes("skills.sh")) {
        return new Response(
          JSON.stringify({
            skills: [
              { id: "larksuite/cli/lark-doc", skillId: "lark-doc", name: "lark-doc", source: "larksuite/cli", installs: 100 },
            ],
          }),
          { status: 200 },
        );
      }
      const hit = [...state.remoteFiles.entries()].find(([key]) => url.includes(key));
      if (hit && url.includes("raw.githubusercontent.com")) {
        return new Response(hit[1], { status: 200 });
      }
      return new Response("404: Not Found", { status: 404 });
    });

    const check = (await handler("skills:market-check-updates")({}, [
      makeSkill("lark-doc", dir),
    ])) as { ok: boolean; items: Array<{ hasUpdate: boolean }> };
    expect(check.items[0]?.hasUpdate).toBe(true);
    expect(state.fetchLog.some((url) => url.includes("skills.sh/api/search?q=lark-doc"))).toBe(true);

    const update = (await handler("skills:market-update")({}, makeSkill("lark-doc", dir))) as {
      ok: boolean;
      dir?: string;
      error?: string;
    };
    expect(update.ok).toBe(true);
    expect(update.dir).toBe(dir);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("fresh lark\n");
    // CLI add 用的是 skills.sh 定位到的真实仓库
    expect(
      state.execLog.some((args) => args[0]?.includes("npx") && args.includes("larksuite/cli")),
    ).toBe(true);
  });

  it("卸载兼容目录链接时移除受管的 canonical 技能，避免刷新后再次出现", async () => {
    const dir = join(state.home, ".agents", "skills", "linked");
    const alias = join(state.home, ".claude", "skills", "linked");
    await writeLocalSkill(dir, "canonical\n");
    await mkdir(join(alias, ".."), { recursive: true });
    await symlink(dir, alias, "junction");
    const result = await handler("skills:uninstall")({}, makeSkill("linked", alias)) as { ok: boolean };
    expect(result.ok).toBe(true);
    await expect(readFile(join(dir, "SKILL.md"), "utf8")).rejects.toThrow();
  });

  it("已不存在的技能卸载可重复执行", async () => {
    const skill = makeSkill("gone", join(state.home, ".zen", "skills", "gone"));
    expect(await handler("skills:uninstall")({}, skill)).toEqual({ ok: true });
  });

  it("卸载拦截技能根目录本身（根级 SKILL.md 混入时防误删整个目录）", async () => {
    const root = join(state.home, ".claude", "skills");
    await writeLocalSkill(root, "root skill\n");

    const result = (await handler("skills:uninstall")({}, makeSkill("claude-root", root))) as {
      ok: boolean;
      error?: string;
    };

    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    // 根目录与里面的 SKILL.md 都还在
    await expect(readFile(join(root, "SKILL.md"), "utf8")).resolves.toBe("root skill\n");
  });
});
