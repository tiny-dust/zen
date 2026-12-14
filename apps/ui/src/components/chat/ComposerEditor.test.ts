import { flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import ComposerEditor from "@/components/chat/ComposerEditor.vue";

const { openAppLink } = vi.hoisted(() => ({
  openAppLink: vi.fn<(url: string) => Promise<void>>(async () => undefined),
}));
vi.mock("@/lib/open-link", () => ({ openAppLink }));

const wrappers: ReturnType<typeof mount<typeof ComposerEditor>>[] = [];

const elementMark = {
  id: "be_1",
  label: "登录",
  token: "$el:登录",
  ref: {
    selector: "#login",
    selectorCandidates: ["#login"],
    tag: "button",
    id: "login",
    className: "btn",
    text: "登录",
    name: "",
    type: "submit",
    placeholder: "",
    ariaLabel: "登录按钮",
    role: "button",
    href: "",
    rect: { x: 10, y: 20, width: 80, height: 32 },
    pageUrl: "https://example.com/",
    pageTitle: "Example",
  },
};

function editor(source: string, attachments = false, elements: typeof elementMark[] = []) {
  const wrapper = mount(ComposerEditor, {
    attachTo: document.body,
    props: {
      modelValue: source,
      attachments: attachments ? [{ id: "file-1", name: "报告.ts", path: "/tmp/报告.ts", size: 1, isImage: false }] : [],
      elements,
    },
  });
  wrappers.push(wrapper);
  wrapper.get(".composer-editor").element.setAttribute("tabindex", "0");
  wrapper.vm.focus();
  return wrapper;
}

function select(start: Node, offset: number, end = start, endOffset = offset) {
  const range = document.createRange();
  range.setStart(start, offset);
  range.setEnd(end, endOffset);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
}

function beforeInput(element: Element, inputType: string, data: string | null = null) {
  const event = new InputEvent("beforeinput", { inputType, data, bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  return event;
}

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  window.getSelection()?.removeAllRanges();
});

describe("ComposerEditor atomic tokens", () => {
  it("moves across a reference in one arrow step without entering hidden prefixes", async () => {
    const wrapper = editor("前 /skill:coder 后");
    wrapper.vm.setCaretSoon(2);
    await nextTick();
    await wrapper.get(".composer-editor").trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.vm.caretOffset()).toBe(14);
    await wrapper.get(".composer-editor").trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.vm.caretOffset()).toBe(2);
  });

  it("keeps an element's original token when its friendly label differs", () => {
    const wrapper = editor("点击 $el:be_1", false, [{ ...elementMark, token: "$el:be_1" }]);
    expect(wrapper.get(".composer-token-element").attributes("aria-label")).toContain("登录");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("点击 $el:be_1");
    wrapper.vm.insertAtCaret(" 再检查");
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual(["点击 $el:be_1 再检查"]);
  });

  it("copies and cuts complete reference source instead of its displayed label", () => {
    const wrapper = editor("看 /skill:coder 然后继续");
    const name = wrapper.get(".composer-token-name").element.firstChild!;
    select(name, 1, name, 3);
    const setData = vi.fn();
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copy, "clipboardData", { value: { setData } });
    wrapper.get(".composer-editor").element.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith("text/plain", "/skill:coder");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("看 /skill:coder 然后继续");
    const cut = new Event("cut", { bubbles: true, cancelable: true });
    Object.defineProperty(cut, "clipboardData", { value: { setData } });
    wrapper.get(".composer-editor").element.dispatchEvent(cut);
    expect(cut.defaultPrevented).toBe(true);
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual(["看  然后继续"]);
  });

  it.each([
    ["@src/报告.ts", "file"],
    ["$报告.ts", "file"],
    ["/skill:coder", "skill"],
    ["#mcp:fs.read", "mcp"],
    ["$el:登录", "element"],
  ])("keeps copy, cut and source boundaries for shared %s tags", (source, kind) => {
    const wrapper = editor(`前 ${source} 后`, true, [elementMark]);
    const token = wrapper.get(`.composer-token-${kind}`);
    expect(token.find("[data-slot=tag]").exists()).toBe(true);
    expect(token.findAll(".zen-tag__icon")).toHaveLength(1);
    expect(token.find("button").exists()).toBe(false);
    const name = token.get(".composer-token-name").element.firstChild;
    if (!name) throw new Error("Missing tag label");
    select(name, 0, name, 1);
    const setData = vi.fn();
    for (const type of ["copy", "cut"]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { setData } });
      wrapper.get(".composer-editor").element.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(setData).toHaveBeenLastCalledWith("text/plain", source);
    }
    expect(wrapper.get(".composer-editor").element.textContent).toBe("前  后");
  });

  it("keeps exact source with hidden prefixes and shared tags", () => {
    const source = "前 /skill:coder $报告.ts **bold** [link](https://example.com)";
    const wrapper = editor(source, true);
    expect(wrapper.get(".composer-editor").element.textContent).toBe(source);
    expect(wrapper.find(".composer-token-skill .composer-token-prefix").text()).toBe("/skill:");
    expect(wrapper.find(".composer-token-skill svg").exists()).toBe(true);
    expect(wrapper.find(".composer-token-file .zen-tag__label").text()).toBe("报告.ts");
    expect(wrapper.findAll(".composer-token").every(token => token.attributes("contenteditable") === "false")).toBe(true);
  });

  it("restores all source offsets outside non-editable tokens", async () => {
    const wrapper = editor("/skill:coder $报告.ts #mcp:fs.read $el:登录", true, [elementMark]);
    for (let offset = 0; offset <= (wrapper.get(".composer-editor").element.textContent?.length ?? 0); offset++) {
      wrapper.vm.setCaretSoon(offset);
      await nextTick();
      const anchor = window.getSelection()?.anchorNode;
      expect(anchor).toBeTruthy();
      expect(anchor?.parentElement?.closest(".composer-token")).toBeNull();
    }
  });

  it("inserts after a restored token boundary without changing its source", async () => {
    const wrapper = editor("/skill:coder");
    wrapper.vm.setCaretSoon(12);
    await nextTick();
    wrapper.vm.insertAtCaret(" 中文");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("/skill:coder 中文");
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual(["/skill:coder 中文"]);
  });

  it.each(["@src/报告.ts", "$报告.ts", "/skill:coder", "#mcp:fs.read", "$el:登录"])("deletes the whole %s tag in both directions", async source => {
    for (const inputType of ["deleteContentBackward", "deleteContentForward"]) {
      const wrapper = editor(source, true, [elementMark]);
      wrapper.vm.setCaretSoon(inputType === "deleteContentBackward" ? source.length : 0);
      await nextTick();
      expect(beforeInput(wrapper.get(".composer-editor").element, inputType).defaultPrevented).toBe(true);
      expect(wrapper.get(".composer-editor").element.textContent).toBe("");
    }
  });

  it("expands partial token deletion to the whole token", () => {
    const wrapper = editor("/skill:coder end");
    const name = wrapper.find(".composer-token-name").element.firstChild;
    if (!name) throw new Error("Missing skill name");
    select(name, 1, name, 3);
    beforeInput(wrapper.get(".composer-editor").element, "deleteContentBackward");
    expect(wrapper.get(".composer-editor").element.textContent).toBe(" end");
  });

  it("deletes from an interior caret without consuming adjacent text", () => {
    const wrapper = editor("前 /skill:coder 后");
    const name = wrapper.find(".composer-token-name").element.firstChild;
    if (!name) throw new Error("Missing skill name");
    select(name, 1);
    beforeInput(wrapper.get(".composer-editor").element, "deleteContentBackward");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("前  后");
  });

  it("replaces a selection with plain text on insertion and paragraph input", () => {
    const wrapper = editor("before /skill:coder after");
    select(wrapper.get(".composer-editor").element, 0, wrapper.get(".composer-editor").element, 2);
    wrapper.vm.insertAtCaret("替换");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("替换 after");
    select(wrapper.get(".composer-editor").element, 0, wrapper.get(".composer-editor").element, wrapper.get(".composer-editor").element.childNodes.length);
    beforeInput(wrapper.get(".composer-editor").element, "insertParagraph");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("\n");
  });

  it("keeps composition nodes stable and emits the committed Chinese text", async () => {
    const source = "@src/报告.ts /skill:coder #mcp:fs.read $el:登录 ";
    const wrapper = editor(source, true, [elementMark]);
    const tokens = wrapper.findAll(".composer-token").map(token => token.element);
    await wrapper.get(".composer-editor").trigger("compositionstart");
    const text = document.createTextNode("中文");
    wrapper.get(".composer-editor").element.append(text);
    select(text, 2);
    await wrapper.get(".composer-editor").trigger("input");
    await wrapper.setProps({ modelValue: "external" });
    expect(wrapper.findAll(".composer-token").map(token => token.element)).toEqual(tokens);
    expect(wrapper.get(".composer-editor").element.textContent).toBe(`${source}中文`);
    await wrapper.get(".composer-editor").trigger("compositionend");
    expect(wrapper.get(".composer-editor").element.textContent).toBe(`${source}中文`);
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([`${source}中文`]);
  });

  it("cleans up mounted token views on rebuild and unmount", async () => {
    const wrapper = editor("/skill:coder $报告.ts", true);
    const icon = wrapper.find(".composer-token-skill .composer-token-view").element;
    const label = wrapper.find(".composer-token-file .composer-token-view").element;
    await wrapper.setProps({ modelValue: "/skill:qa" });
    expect(icon.childNodes.length).toBe(0);
    expect(label.childNodes.length).toBe(0);
    const nextIcon = wrapper.find(".composer-token-view").element;
    wrapper.unmount();
    wrappers.splice(wrappers.indexOf(wrapper), 1);
    expect(nextIcon.childNodes.length).toBe(0);
  });

  it("keeps editor source intact when opening the shared file tag menu", async () => {
    const previousZen = window.vela;
    Object.defineProperty(window, "vela", {
      configurable: true,
      value: { shell: { platformInfo: vi.fn().mockResolvedValue({ platform: "darwin", showInFolderLabel: "在 Finder 中显示", openFolderLabel: "打开文件夹" }) } },
    });
    try {
      const source = "看 @src/报告.ts 再继续";
      const wrapper = editor(source);
      await wrapper.get(".composer-token-file .zen-tag").trigger("contextmenu");
      await flushPromises();
      expect(document.querySelector('[role="menu"]')?.textContent).toContain("在 Finder 中显示");
      expect(wrapper.get(".composer-editor").element.textContent).toBe(source);
      wrapper.unmount();
      wrappers.splice(wrappers.indexOf(wrapper), 1);
      expect(document.querySelector('[role="menu"]')).toBeNull();
    } finally {
      Object.defineProperty(window, "vela", { configurable: true, value: previousZen });
    }
  });

  it("updates attachment decoration without changing source", async () => {
    // 数字开头的名字不呈引用形态（排除 "$5.00"），注册附件后才成 chip
    const wrapper = editor("$2026报告.pdf");
    expect(wrapper.find(".composer-token-file [data-slot=tag]").exists()).toBe(false);
    await wrapper.setProps({ attachments: [{ id: "file-1", name: "2026报告.pdf", path: "/tmp/2026报告.pdf", size: 1, isImage: false }] });
    expect(wrapper.find(".composer-token-file [data-slot=tag]").exists()).toBe(true);
    expect(wrapper.get(".composer-editor").element.textContent).toBe("$2026报告.pdf");
  });

  it("renders unregistered @/$ path mentions as file chips without changing source", () => {
    const source = "看 @src/App.vue 和 $lib/util.ts，金额 $5.00 与邮箱 hi@ex.com 保持纯文本";
    const wrapper = editor(source);
    const labels = wrapper.findAll(".composer-token-file .zen-tag__label");
    expect(labels.map((label) => label.text())).toEqual(["App.vue", "util.ts"]);
    // 目录部分并入隐藏前缀，textContent 仍与源文本一致
    expect(wrapper.get(".composer-editor").element.textContent).toBe(source);
    expect(wrapper.find(".composer-token-file .composer-token-prefix").text()).toBe("@src/");
    wrapper.unmount();
  });

  it("does not insert when disabled", async () => {
    const wrapper = editor("/skill:coder");
    await wrapper.setProps({ disabled: true });
    wrapper.vm.insertAtCaret("bad");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("/skill:coder");
  });

  it("renders browser element tokens as globe tags like skills", () => {
    const wrapper = editor("请点 $el:登录", false, [elementMark]);
    const token = wrapper.get(".composer-token-element");
    expect(token.find(".composer-token-prefix").text()).toBe("$el:");
    expect(token.find(".composer-token-name").text()).toBe("登录");
    expect(token.find("svg").exists()).toBe(true);
    expect(token.attributes("contenteditable")).toBe("false");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("请点 $el:登录");
  });

  it("shows element detail tooltip on hover and hides on leave", async () => {
    const wrapper = editor("请点 $el:登录", false, [elementMark]);
    const token = wrapper.get(".composer-token-element");
    await token.trigger("mouseenter");
    await new Promise((resolve) => setTimeout(resolve, 150));
    const tip = document.querySelector(".composer-el-tooltip");
    expect(tip).toBeTruthy();
    expect(tip?.textContent).toContain("登录");
    expect(tip?.textContent).toContain("#login");
    expect(tip?.textContent).toContain("https://example.com/");
    await token.trigger("mouseleave");
    expect((tip as HTMLElement | null)?.style.display).toBe("none");
  });

  it("deletes the whole element token on backspace", async () => {
    const wrapper = editor("$el:登录", false, [elementMark]);
    wrapper.vm.setCaretSoon(6);
    await nextTick();
    beforeInput(wrapper.get(".composer-editor").element, "deleteContentBackward");
    expect(wrapper.get(".composer-editor").element.textContent).toBe("");
  });
});

describe("ComposerEditor bare URLs", () => {
  it("renders a bare http(s) URL as a link without changing the source", () => {
    const source = "看 https://example.com/a。";
    const wrapper = editor(source);
    const link = wrapper.get(".composer-link-url");
    expect(link.text()).toBe("https://example.com/a");
    expect(link.attributes("data-url")).toBe("https://example.com/a");
    expect(link.attributes("title")).toBeTruthy();
    // 结尾标点仍是纯文本：字符总数与源文本一致，光标偏移不受影响
    expect(wrapper.get(".composer-editor").element.textContent).toBe(source);
  });

  it("does not open on a plain click", async () => {
    openAppLink.mockClear();
    const wrapper = editor("https://example.com/a");
    await wrapper.get(".composer-link-url").trigger("click");
    expect(openAppLink).not.toHaveBeenCalled();
  });

  it("opens through the shared open-link entry on Cmd/Ctrl+click", async () => {
    openAppLink.mockClear();
    const wrapper = editor("https://example.com/a");
    const link = wrapper.get(".composer-link-url");
    await link.trigger("mousedown", { metaKey: true });
    await link.trigger("click", { metaKey: true });
    await link.trigger("click", { ctrlKey: true });
    expect(openAppLink).toHaveBeenCalledTimes(2);
    expect(openAppLink.mock.calls.map((call) => call[0])).toEqual([
      "https://example.com/a",
      "https://example.com/a",
    ]);
  });

  it("keeps illegal or incomplete addresses as plain text", () => {
    const wrapper = editor("http:// 和 https:// 都不是链接");
    expect(wrapper.find(".composer-link-url").exists()).toBe(false);
  });

  it("leaves skill and mcp tokens untouched next to a URL", () => {
    const source = "/skill:coder #mcp:a.b https://example.com/x";
    const wrapper = editor(source);
    expect(wrapper.find(".composer-token-skill").exists()).toBe(true);
    expect(wrapper.find(".composer-token-mcp").exists()).toBe(true);
    expect(wrapper.get(".composer-editor").element.textContent).toBe(source);
  });
});


it("delayed caret and focus restoration cannot interrupt an active composition", async () => {
  const wrapper = editor("draft 中文");
  const input = wrapper.get(".composer-editor");
  select(input.element.firstChild!, 2);
  await input.trigger("compositionstart");
  wrapper.vm.setCaretSoon(0); await nextTick();
  expect(wrapper.vm.caretOffset()).toBe(2);
  const other = document.createElement("button"); document.body.append(other); other.focus();
  wrapper.vm.focus(); expect(document.activeElement).toBe(other);
  other.remove();
});
