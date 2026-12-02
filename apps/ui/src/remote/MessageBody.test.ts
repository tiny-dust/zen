import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import MessageBody from "./MessageBody.vue";

vi.mock("@/components/ai-elements/response/extensions", () => ({
  codeThemeId: "test",
  compactCodeOptions: {},
  streamMarkdownExtensions: {},
}));

async function render(props: {
  content: string;
  role: "user" | "assistant";
  title?: string;
  streaming?: boolean;
}) {
  const wrapper = mount(MessageBody, { props });
  await flushPromises();
  return wrapper;
}

describe("MessageBody", () => {
  it("renders title, bold, list, inline code and fenced code for assistant", async () => {
    const wrapper = await render({
      role: "assistant",
      title: "消息标题",
      content: [
        "## 小节",
        "",
        "**粗体** 与 `inline()`",
        "",
        "- 一",
        "- 二",
        "",
        "```ts",
        "const value = 1;",
        "```",
      ].join("\n"),
    });

    expect(wrapper.get(".message-body__title").text()).toBe("消息标题");
    expect(wrapper.get("h2").text()).toBe("小节");
    expect(wrapper.get("strong").text()).toBe("粗体");

    const items = wrapper.findAll("li");
    expect(items.map((item) => item.text())).toEqual(["一", "二"]);

    const pre = wrapper.get("pre");
    expect(pre.text()).toContain("const value = 1;");

    const inlineCode = wrapper.findAll("code").find((node) => !node.element.closest("pre"));
    expect(inlineCode?.text()).toBe("inline()");
    expect(inlineCode?.element.closest(".message-body__md")).not.toBeNull();
  });

  it("opens external links in a new tab with noopener noreferrer", async () => {
    const wrapper = await render({
      role: "assistant",
      content: "[站点](https://example.com/path) 和 [邮件](mailto:a@b.com)",
    });

    const external = wrapper.get("a[href='https://example.com/path']");
    expect(external.attributes("target")).toBe("_blank");
    expect(external.attributes("rel")).toBe("noopener noreferrer");

    const mail = wrapper.get("a[href='mailto:a@b.com']");
    expect(mail.attributes("target")).toBeUndefined();
    expect(mail.attributes("rel")).toBeUndefined();
  });

  it("drops unsafe markdown links", async () => {
    const wrapper = await render({ role: "assistant", content: "[x](javascript:alert(1))" });
    expect(wrapper.find("a[href]").exists()).toBe(false);
  });

  it("keeps user content as plain text with line breaks", async () => {
    const wrapper = await render({
      role: "user",
      content: "**不是粗体**\n第二行 `不是代码`",
    });

    const text = wrapper.get(".message-body__text");
    expect(text.text()).toBe("**不是粗体**\n第二行 `不是代码`");
    expect(wrapper.find("strong").exists()).toBe(false);
    expect(wrapper.find("code").exists()).toBe(false);
  });

  it("keeps a very long single line intact", async () => {
    const long = "a".repeat(5000);
    const wrapper = await render({ role: "user", content: long });

    const text = wrapper.get(".message-body__text");
    expect(text.text()).toBe(long);
  });

  it("re-parses when streamed content grows", async () => {
    const wrapper = await render({ role: "assistant", streaming: true, content: "Hel" });

    await wrapper.setProps({ content: "Hello **world**" });
    await flushPromises();

    expect(wrapper.text()).toContain("Hello");
    expect(wrapper.get("strong").text()).toBe("world");
  });
});
