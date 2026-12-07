import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cliPath: "/tmp/lark-cli" as string | null,
  respond: (_args: string[]): { stdout?: string } | Error => ({ stdout: "{}" }),
  calls: [] as string[][],
}));

vi.mock("node:child_process", () => ({
  execFile: (
    _cmd: string,
    args: string[],
    _opts: unknown,
    callback: (err: Error | null, value?: { stdout: string; stderr: string }) => void,
  ) => {
    state.calls.push(args);
    const result = state.respond(args);
    if (result instanceof Error) {
      callback(result);
      return;
    }
    callback(null, { stdout: result.stdout ?? "", stderr: "" });
  },
}));

vi.mock("./cli", () => ({ resolveLarkCliPath: () => state.cliPath }));

import { OUTBOUND_LINK_MAX_CHARS } from "../work-integration/extract";
import { classifyDocLink, readFeishuDoc } from "./read";

/** 复刻 `docs +fetch` 的真实信封（lark-doc/references/lark-doc-fetch.md） */
function fetchEnvelope(content: string, extra: Record<string, unknown> = {}): unknown {
  return {
    ok: true,
    identity: "user",
    data: {
      document: { document_id: "docx1", revision_id: 12, content, ...extra },
    },
  };
}

function json(payload: unknown): { stdout: string } {
  return { stdout: JSON.stringify(payload) };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("期望失败但成功了");
}

beforeEach(() => {
  state.cliPath = "/tmp/lark-cli";
  state.calls = [];
  state.respond = () => json({ ok: true });
});

describe("classifyDocLink：按 URL 路径识别类型，不发任何请求", () => {
  it("docx / docs / wiki 读正文", () => {
    expect(classifyDocLink("https://x.feishu.cn/docx/Z1FjAbCdEf")).toEqual({
      readable: true,
      token: "Z1FjAbCdEf",
      wiki: false,
    });
    expect(classifyDocLink("https://x.feishu.cn/docs/Z1FjAbCdEf")).toEqual({
      readable: true,
      token: "Z1FjAbCdEf",
      wiki: false,
    });
    expect(classifyDocLink("https://x.larksuite.com/wiki/wikcAbCdEf?from=share")).toEqual({
      readable: true,
      token: "wikcAbCdEf",
      wiki: true,
    });
  });

  it("多维表格 / 电子表格 / Meegle 项目 → source_type_unsupported", () => {
    for (const url of [
      "https://x.feishu.cn/base/bascnAbCdEf",
      "https://x.feishu.cn/sheets/shtcnAbCdEf",
      "https://project.feishu.cn/project/story/detail/1",
      "https://meegle.com/x/story/1",
    ]) {
      expect(classifyDocLink(url)).toEqual({ readable: false, code: "source_type_unsupported" });
    }
  });

  it("普通站点 / 非 https / 缺 token / 未知路径 → source_unsupported", () => {
    for (const url of [
      "https://example.com/docx/Z1FjAbCdEf",
      "http://x.feishu.cn/docx/Z1FjAbCdEf",
      "https://x.feishu.cn/docx/",
      "https://x.feishu.cn/",
      "https://x.feishu.cn/unknown/Z1FjAbCdEf",
      "not a url",
    ]) {
      expect(classifyDocLink(url)).toEqual({ readable: false, code: "source_unsupported" });
    }
  });
});

describe("readFeishuDoc：只走 lark-cli，失败一律归一化", () => {
  it("docx：取 data.document.content，正文截断到 4000 字符并脱敏", async () => {
    const body = `配置 sk-abcdefghijklmnopqrstuvwxyz，日志在 /Users/reynold/app/out.log\n${"啊".repeat(
      OUTBOUND_LINK_MAX_CHARS,
    )}`;
    state.respond = () => json(fetchEnvelope(body, { title: "需求文档" }));

    const doc = await readFeishuDoc("https://x.feishu.cn/docx/Z1FjAbCdEf");

    expect(doc.token).toBe("Z1FjAbCdEf");
    expect(doc.title).toBe("需求文档");
    expect(doc.content).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(doc.content).not.toContain("/Users/reynold");
    expect(doc.content).toContain("[路径已移除]");
    expect(doc.content).toContain("已截断");
    expect(doc.content.length).toBeLessThanOrEqual(OUTBOUND_LINK_MAX_CHARS + 6);
    // 走的是文档读取命令，不是抓网页
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]?.slice(0, 2)).toEqual(["docs", "+fetch"]);
    expect(state.calls[0]).toContain("Z1FjAbCdEf");
  });

  it("wiki：先解析 obj_token，再按文档读正文", async () => {
    state.respond = (args) =>
      args.includes("+node-get")
        ? json({
            ok: true,
            identity: "user",
            data: { node_token: "wikc1", obj_token: "docxReal", obj_type: "docx", title: "知识库文档" },
          })
        : json(fetchEnvelope("正文"));

    const doc = await readFeishuDoc("https://x.feishu.cn/wiki/wikc1");

    expect(doc).toMatchObject({ token: "docxReal", title: "知识库文档", content: "正文" });
    expect(state.calls.map((args) => args[1])).toEqual(["+node-get", "+fetch"]);
    expect(state.calls[1]).toContain("docxReal");
  });

  it("wiki 节点挂着电子表格 → source_type_unsupported，不调 docs +fetch", async () => {
    state.respond = () =>
      json({ ok: true, data: { obj_token: "shtcn1", obj_type: "sheet", title: "表" } });

    expect(await codeOf(readFeishuDoc("https://x.feishu.cn/wiki/wikc1"))).toBe(
      "source_type_unsupported",
    );
    expect(state.calls).toHaveLength(1);
  });

  it("不可读的链接：直接报不支持码，零 CLI 调用", async () => {
    expect(await codeOf(readFeishuDoc("https://example.com/docx/abc"))).toBe("source_unsupported");
    expect(await codeOf(readFeishuDoc("https://x.feishu.cn/base/bascn1"))).toBe(
      "source_type_unsupported",
    );
    expect(state.calls).toEqual([]);
  });

  it("CLI 报 ok:false 无权限 → lark_permission_denied（不返回空正文）", async () => {
    state.respond = () =>
      json({
        ok: false,
        error: { code: 99991672, type: "permission", message: "permission denied" },
      });

    expect(await codeOf(readFeishuDoc("https://x.feishu.cn/docx/Z1FjAbCdEf"))).toBe(
      "lark_permission_denied",
    );
  });

  it("CLI 报 ok:false 登录失效 → lark_not_logged_in", async () => {
    state.respond = () => json({ ok: false, error: { message: "not logged in" } });

    expect(await codeOf(readFeishuDoc("https://x.feishu.cn/docx/Z1FjAbCdEf"))).toBe(
      "lark_not_logged_in",
    );
  });

  it("其它 CLI 失败 → lark_cli_failed", async () => {
    state.respond = () => json({ ok: false, error: { message: "internal error" } });

    expect(await codeOf(readFeishuDoc("https://x.feishu.cn/docx/Z1FjAbCdEf"))).toBe(
      "lark_cli_failed",
    );
  });

  it("结构不认识 → lark_unexpected_response（绝不返回空正文）", async () => {
    for (const payload of [
      { ok: true, data: { foo: 1 } },
      { ok: true, data: { document: { document_id: "x" } } },
      { ok: true },
      "oops",
    ]) {
      state.respond = () => json(payload);
      expect(await codeOf(readFeishuDoc("https://x.feishu.cn/docx/Z1FjAbCdEf"))).toBe(
        "lark_unexpected_response",
      );
    }
  });

  it("文档确实为空（content: ''）→ 返回空正文，由上层记 ok 0 条", async () => {
    state.respond = () => json(fetchEnvelope(""));

    await expect(readFeishuDoc("https://x.feishu.cn/docx/Z1FjAbCdEf")).resolves.toMatchObject({
      content: "",
    });
  });

  it("lark-cli 缺失 → lark_cli_missing", async () => {
    state.cliPath = null;

    expect(await codeOf(readFeishuDoc("https://x.feishu.cn/docx/Z1FjAbCdEf"))).toBe(
      "lark_cli_missing",
    );
  });
});
