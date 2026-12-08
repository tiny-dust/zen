import { describe, expect, it } from "vitest";

import { parseSegments, snapToToken } from "@/lib/composer-segments";

describe("parseSegments 的 mcp 分段", () => {
  it("解析单个 #mcp:服务.工具 引用", () => {
    const segments = parseSegments("看下 #mcp:mobbin.search_apps 的结果", [], undefined);
    const mcp = segments.filter((segment) => segment.kind === "mcp");
    expect(mcp).toHaveLength(1);
    expect(mcp[0]?.text).toBe("#mcp:mobbin.search_apps");
  });

  it("与技能、附件引用 token 同段共存互不吞并", () => {
    const segments = parseSegments("#mcp:a.b /skill:x $file.md", [], undefined);
    expect(segments.map((segment) => segment.kind)).toEqual([
      "mcp",
      "text",
      "skill",
      "text",
      "token",
    ]);
    expect(segments.map((segment) => segment.text)).toEqual([
      "#mcp:a.b",
      " ",
      "/skill:x",
      " ",
      "$file.md",
    ]);
  });

  it("区间已被先到的分段占用时不再产生 mcp 分段（先到先得）", () => {
    const segments = parseSegments("/skill:#mcp:a.b", [], undefined);
    expect(segments.some((segment) => segment.kind === "mcp")).toBe(false);
    expect(segments.some((segment) => segment.kind === "skill")).toBe(true);
  });

  it("普通 # / #5 / 空的 #mcp: 不产生 mcp 分段", () => {
    const segments = parseSegments("普通 # 和 #5 还有 #mcp: 都不算", [], undefined);
    expect(segments.some((segment) => segment.kind === "mcp")).toBe(false);
  });

  it("多个 mcp 引用同时解析", () => {
    const segments = parseSegments("用 #mcp:a.search 和 #mcp:b.fetch 查", [], undefined);
    const mcp = segments.filter((segment) => segment.kind === "mcp");
    expect(mcp.map((segment) => segment.text)).toEqual(["#mcp:a.search", "#mcp:b.fetch"]);
  });
});

describe("parseSegments 的裸 URL 分段", () => {
  function urlsOf(source: string) {
    return parseSegments(source, [], undefined)
      .filter((segment) => segment.kind === "url")
      .map((segment) => segment.text);
  }

  it("识别 http / https 地址", () => {
    expect(urlsOf("看 https://example.com/a?b=1 和 http://127.0.0.1:5173/x")).toEqual([
      "https://example.com/a?b=1",
      "http://127.0.0.1:5173/x",
    ]);
  });

  it("剥掉结尾的中英文标点，标点仍留在纯文本里", () => {
    const segments = parseSegments("见 https://example.com/a。", [], undefined);
    expect(segments.find((segment) => segment.kind === "url")?.text).toBe("https://example.com/a");
    // 源文本总长不变：装饰不改字符，光标偏移依赖它
    expect(segments.map((segment) => segment.text).join("")).toBe("见 https://example.com/a。");

    expect(urlsOf("https://example.com/a, then https://example.com/b!")).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
  });

  it("成对括号属于地址的一部分，不成对的右括号剥掉", () => {
    expect(urlsOf("https://en.wikipedia.org/wiki/Foo_(bar)")).toEqual([
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    ]);
    expect(urlsOf("（见 https://example.com/a）")).toEqual(["https://example.com/a"]);
  });

  it("非法 / 残缺地址不生成链接", () => {
    expect(urlsOf("http:// 和 https:// 都不算")).toEqual([]);
    expect(urlsOf("mailto:a@b.c 与 file:///tmp/a.md")).toEqual([]);
  });

  it("markdown 链接里的地址不重复装饰", () => {
    const segments = parseSegments("[文档](https://example.com/a)", [], undefined);
    expect(segments.some((segment) => segment.kind === "url")).toBe(false);
    expect(segments.some((segment) => segment.kind === "link")).toBe(true);
  });

  it("与技能 / MCP / 附件 token 共存", () => {
    const segments = parseSegments("/skill:coder #mcp:a.b https://example.com/x", [], undefined);
    expect(segments.map((segment) => segment.kind)).toEqual([
      "skill",
      "text",
      "mcp",
      "text",
      "url",
    ]);
  });
});

describe("snapToToken 对 mcp 分段的吸附", () => {
  it("偏移落在分段内部时吸附到起点/终点，nearest 就近，与 skill 语义一致", () => {
    const mcpSegments = parseSegments("前 #mcp:a.b 后", [], undefined);
    expect(snapToToken(mcpSegments, 5, "start")).toBe(2);
    expect(snapToToken(mcpSegments, 5, "end")).toBe(10);
    expect(snapToToken(mcpSegments, 3, "nearest")).toBe(2);
    expect(snapToToken(mcpSegments, 9, "nearest")).toBe(10);

    const skillSegments = parseSegments("前 /skill:x 后", [], undefined);
    expect(snapToToken(skillSegments, 5, "start")).toBe(2);
    expect(snapToToken(skillSegments, 5, "end")).toBe(10);
  });
});
