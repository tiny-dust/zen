import { describe, expect, it } from "vitest";

import {
  classifyMeegleFailure,
  meegleCommand,
  meegleJson,
  meegleJsonSync,
  MEEGLE_CLI_FAILED,
  MEEGLE_CLI_MISSING,
  MEEGLE_NOT_LOGGED_IN,
  MEEGLE_NO_ACCESS,
} from "./meegle";
import type { MeegleExec, MeegleExecResult } from "./meegle";

/** CLI 调用层：只测「怎么启动」与「失败怎么归因」，不真跑 meegle */

function result(patch: Partial<MeegleExecResult> = {}): MeegleExecResult {
  return { code: 0, stdout: "", stderr: "", spawnError: null, ...patch };
}

describe("meegle CLI 启动方式", () => {
  it("POSIX 走登录 shell 并用 $@ 透传参数（MQL 里的引号不参与 shell 解析）", () => {
    if (process.platform === "win32") {
      return;
    }
    const { command, argv } = meegleCommand([
      "workitem",
      "query",
      "--mql",
      "SELECT `a` FROM `p`.`issue` WHERE `x` = 'y'",
    ]);
    expect(command).toBe("bash");
    // -lc 'exec "$@"' + $0 + 命令 + 参数：参数一个个进 argv，不拼成一行命令
    expect(argv.slice(0, 5)).toEqual(["-lc", 'exec "$@"', "sh", "meegle", "workitem"]);
    expect(argv).toHaveLength(8);
    expect(argv[7]).toBe("SELECT `a` FROM `p`.`issue` WHERE `x` = 'y'");
    expect(argv.join(" ")).not.toContain("bash -c");
  });
});

describe("meegle 失败归因", () => {
  it("找不到命令 / 找不到 node / spawn ENOENT → meegle_cli_missing", () => {
    expect(classifyMeegleFailure(result({ code: 127, stderr: "exec: meegle: not found" }))?.code).toBe(
      MEEGLE_CLI_MISSING,
    );
    expect(
      classifyMeegleFailure(result({ code: 127, stderr: "env: node: No such file or directory" }))
        ?.code,
    ).toBe(MEEGLE_CLI_MISSING);
    expect(classifyMeegleFailure(result({ code: null, spawnError: "ENOENT" }))?.code).toBe(
      MEEGLE_CLI_MISSING,
    );
  });

  it("未登录 / 登录过期 → meegle_not_logged_in", () => {
    for (const stderr of [
      "Note: Not logged in. Only basic commands are shown.",
      "please run meegle auth login",
      "token expired",
      "未登录，请先登录",
    ]) {
      expect(classifyMeegleFailure(result({ code: 1, stderr }))?.code).toBe(MEEGLE_NOT_LOGGED_IN);
    }
  });

  it("无权限 / 403 → meegle_no_access", () => {
    for (const stderr of ["permission denied", "Forbidden", "无访问权限"]) {
      expect(classifyMeegleFailure(result({ code: 1, stderr }))?.code).toBe(MEEGLE_NO_ACCESS);
    }
  });

  it("成功的输出不做文案猜测：工单标题里出现「未登录」不算鉴权失败", () => {
    // 实测：query 结果里就有「未登录时…」这类工单标题，误判会把整次读取打成未登录
    const result = {
      code: 0,
      stdout: JSON.stringify({ data: { "1": [{ moql_field_list: [{ key: "name", value: { string_value: "未登录时跳转错误，请先登录" } }] }] } }),
      stderr: "",
      spawnError: null,
    };
    expect(classifyMeegleFailure(result)).toBeNull();
  });

  it("其它非零退出 / 超时 → meegle_cli_failed；成功返回 null", () => {
    expect(classifyMeegleFailure(result({ code: 1, stderr: "boom" }))?.code).toBe(
      MEEGLE_CLI_FAILED,
    );
    expect(classifyMeegleFailure(result({ code: null, spawnError: "ETIMEDOUT" }))?.code).toBe(
      MEEGLE_CLI_FAILED,
    );
    expect(classifyMeegleFailure(result({ code: 0 }))).toBeNull();
  });
});

describe("meegle JSON 解析", () => {
  const execOf =
    (value: MeegleExecResult): MeegleExec =>
    async () =>
      value;

  it("正常 JSON 直接返回对象", async () => {
    const body = await meegleJson(execOf(result({ stdout: '{"projects":[]}' })), [
      "project",
      "search",
    ]);
    expect(body).toEqual({ projects: [] });
  });

  it("输出不是 JSON → meegle_cli_failed（不返回空对象冒充成功）", async () => {
    await expect(
      meegleJson(execOf(result({ stdout: "warning: something" })), ["project", "search"]),
    ).rejects.toMatchObject({ code: MEEGLE_CLI_FAILED });
  });

  it("返回体里带 error → 按错误文案归因", async () => {
    const body = JSON.stringify({
      data: null,
      error: { code: "SERVER_CALL_FAILED", message: "error=Forbidden" },
    });
    await expect(
      meegleJson(execOf(result({ code: 0, stdout: body })), ["workitem", "query"]),
    ).rejects.toMatchObject({ code: MEEGLE_NO_ACCESS });
  });

  it("空输出 → meegle_cli_failed", async () => {
    await expect(meegleJson(execOf(result()), ["project", "search"])).rejects.toMatchObject({
      code: MEEGLE_CLI_FAILED,
    });
  });

  it("同步解析（设置迁移用）：坏输出返回 null 而不是抛错", () => {
    // 这里只验证「不会抛异常」：真实 CLI 不在测试里跑，用不可执行参数触发失败路径
    const parsed = meegleJsonSync(["url", "decode", "--url", ""]);
    expect(parsed === null || typeof parsed === "object").toBe(true);
  });
});
