import { afterEach, expect, it, vi } from "vitest";

import { runWebFetch } from "./agent-webfetch";

const counts = vi.hoisted(() => ({ loaded: 0, closed: 0 }));
vi.mock(import("jsdom"), async (importOriginal) => {
  counts.loaded++;
  const original = await importOriginal();
  return {
    ...original,
    JSDOM: class extends original.JSDOM {
      constructor(...args: ConstructorParameters<typeof original.JSDOM>) {
        super(...args);
        const close = this.window.close.bind(this.window);
        this.window.close = () => {
          counts.closed++;
          close();
        };
      }
    },
  };
});

afterEach(() => { vi.unstubAllGlobals(); });

it("普通启动与 JSON 抓取不加载 DOM，HTML 按需加载一次且成功和失败均关闭窗口", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ test: true }))
    .mockResolvedValueOnce(new Response("<body>正文</body>", { headers: { "content-type": "text/html" } }))
    .mockResolvedValueOnce(new Response("<body></body>", { headers: { "content-type": "text/html" } }))
    .mockResolvedValueOnce(new Response("兜底正文"));
  vi.stubGlobal("fetch", fetch);
  expect(counts.loaded).toBe(0);
  const url = "https://example.test/";
  expect((await runWebFetch(url)).content).toBe('{"test":true}');
  expect(counts.loaded).toBe(0);
  expect((await runWebFetch(url)).content).toBe("正文");
  expect((await runWebFetch(url)).content).toBe("兜底正文");
  expect(counts.loaded).toBe(1);
  expect(counts.closed).toBe(2);
});
