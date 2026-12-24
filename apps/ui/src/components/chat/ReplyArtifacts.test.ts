import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRightPanelStore } from "@/stores/right-panel";
import { openAppLink } from "@/lib/open-link";
import ReplyArtifacts from "./ReplyArtifacts.vue";
import type { ToolPart } from "./tool-part";
import { toolResult, toolResultState } from "./tool-result";

vi.mock("@/lib/open-link", () => ({ openAppLink: vi.fn(), isOpenInAppBrowser: () => false }));

function part(toolName: string, output: unknown, state: ToolPart["state"] = "ok"): ToolPart {
  return { type: "tool", toolCallId: toolName, toolName, state, output };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("回复里的页面与图片", () => {
  it("只显示已打开网页的站点和标题，点按后才在应用内打开，异常可重试", async () => {
    const url = "https://example.org:8043/path?code=private#more";
    const page = part("browserOpen", { ok: true, url, title: "文档" });
    const w = mount(ReplyArtifacts, { props: { calls: [page, page] } });
    expect(w.findAll("button")).toHaveLength(1);
    expect(w.html()).not.toContain("private");
    expect(w.text()).toContain("example.org:8043");
    expect(w.text()).toContain("文档");
    expect(openAppLink).not.toHaveBeenCalled();
    vi.mocked(openAppLink).mockRejectedValueOnce(new Error());
    await w.get("button").trigger("click");
    await flushPromises();
    expect(w.find("[role=alert]").exists()).toBe(true);
    await w.get("button").trigger("click");
    await flushPromises();
    expect(openAppLink).toHaveBeenCalledWith(url);
    expect(w.find("[role=alert]").exists()).toBe(false);
    w.unmount();
  });

  it("拒绝执行中、失败、下载、取消和不安全的链接", () => {
    const failed = part("browserOpen", { url: "https://failed.test/", ok: false, error: "no response" });
    expect(toolResultState(failed)).toBe("error");
    expect(toolResult(failed)).toEqual({ kind: "text", text: "no response" });
    const w = mount(ReplyArtifacts, { props: { calls: [
      failed, part("browserOpen", { url: "https://example.org/" }, "running"),
      part("browserOpen", { url: "https://example.org/", download: true }),
      part("browserOpen", { url: "https://example.org/", cancelled: true }),
      ...["javascript:alert(1)", "file:///tmp/info", "https://user:pw@host"].map(url => part("browserOpen", { url })),
    ] } });
    expect(w.find("button").exists()).toBe(false);
    w.unmount();
  });

  it("只预览已确认的本地图片，合并连续重复的截图和查看工具，图片失效后仍可见文件名", async () => {
    const path = "C:\\cache\\screen.png";
    const previewFile = vi.fn().mockResolvedValueOnce({ kind: "image", dataUrl: "data:image/png;base64,AAAA" })
      .mockRejectedValueOnce(new Error("ENOENT"));
    vi.stubGlobal("vela", { workspace: { previewFile } });
    const w = mount(ReplyArtifacts, { props: { calls: [
      part("browserScreenshot", { ok: true, path }), part("viewImage", { absolutePath: path }),
      part("viewImage", { path: "/tmp/deleted.png" }), part("viewImage", { path: "file.txt" }),
      part("viewImage", { path: "https://remote.test/file.jpg" }),
      part("browserScreenshot", { ok: false, path: "/tmp/other.png" }),
    ] } });
    await flushPromises();
    expect(previewFile).toHaveBeenCalledTimes(2);
    expect(w.findAll("img")).toHaveLength(1);
    expect(w.get("img").attributes("alt")).toBe("screen.png");
    const picture = w.get(".response-picture");
    expect(picture.classes()).toContain("picture-pending");
    await w.get("img").trigger("load");
    expect(picture.classes()).not.toContain("picture-pending");
    expect(w.text()).toContain("deleted.png");
    expect(w.text()).not.toContain("加载图片");
    await w.get("img").trigger("click");
    expect(useRightPanelStore().pendingReveal).toBe(path);
    w.unmount();
  });

  it("长回复仅展开前三项，可以展开和收起其余结果", async () => {
    const calls = Array.from({ length: 5 }, (_, i) => part("browserOpen", { url: "http://localhost:" + (4000 + i) }));
    const w = mount(ReplyArtifacts, { props: { calls } });
    expect(w.findAll(".page-result")).toHaveLength(3);
    await w.get("button[aria-expanded=false]").trigger("click");
    expect(w.findAll(".page-result")).toHaveLength(5);
    await w.get("button[aria-expanded=true]").trigger("click");
    expect(w.findAll(".page-result")).toHaveLength(3);
    w.unmount();
  });
});
