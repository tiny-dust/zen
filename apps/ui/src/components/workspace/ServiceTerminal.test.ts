import { mount } from "@vue/test-utils";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

import ServiceTerminal from "./ServiceTerminal.vue";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(text = "选择项目") {
  const view = mount(ServiceTerminal, { props: { label: "dev", text }, attachTo: document.body });
  await vi.dynamicImportSettled();
  return view;
}

it("点击聚焦并在真实 xterm 中移动、多选、回车和中止各一次，Tab 交给浏览器", async () => {
  const view = await render();
  const input = view.get("textarea").element;
  expect(input.getAttribute("aria-label")).toBe("dev");
  expect(document.activeElement).not.toBe(input);
  await view.trigger("click");
  expect(document.activeElement).toBe(input);
  function keydown(key: string, keyCode: number, ctrlKey = false) {
    const event = new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true });
    Object.defineProperty(event, "keyCode", { value: keyCode });
    input.dispatchEvent(event);
    return event;
  }
  keydown("ArrowDown", 40);
  keydown(" ", 32);
  const space = new KeyboardEvent("keypress", { key: " ", bubbles: true, cancelable: true });
  Object.defineProperty(space, "charCode", { value: 32 });
  input.dispatchEvent(space);
  keydown("ArrowUp", 38);
  keydown("Enter", 13);
  keydown("c", 67, true);
  expect(keydown("Tab", 9).defaultPrevented).toBe(false);
  expect(view.emitted("input")).toEqual([["\x1b[B"], [" "], ["\x1b[A"], ["\r"], ["\x03"]]);
  view.unmount();
});

it("回放不发送光标位置及设备属性，增量输出只写入后缀，截断后按序重置", async () => {
  const write = vi.spyOn(Terminal.prototype, "write");
  const head = "启动\x1b[6n\x1b[c\x1b[?1004h";
  const view = await render(head);
  await view.setProps({ text: head + "可选" });
  await view.setProps({ text: "另一个快照" });
  expect(write.mock.calls.map(([data]) => data)).toEqual([head, "可选", "\x1bc另一个快照"]);
  const term = write.mock.instances[0] as Terminal;
  await new Promise<void>(resolve => term.write("\x1b[6n", resolve));
  expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("另一个快照");
  expect(view.emitted("input")).toBeUndefined();
  view.unmount();
});

it("接受输入法合成文本和单行粘贴，拦截多行、控制符和超长粘贴", async () => {
  const view = await render();
  const input = view.get("textarea").element;
  input.dispatchEvent(new Event("compositionstart"));
  input.value = "中文";
  input.dispatchEvent(new Event("compositionend"));
  await vi.waitFor(() => expect(view.emitted("input")).toEqual([["中文"]]));
  const paste = async (text: string) => view.get("textarea").trigger("paste", {
    clipboardData: { getData: () => text },
  });
  await paste("启动\n运行");
  await paste("a\x03b");
  await paste("a".repeat(4097));
  expect(view.find('[role="status"]').exists()).toBe(true);
  await paste("测试");
  expect(view.find('[role="status"]').exists()).toBe(false);
  expect(view.emitted("input")).toEqual([["中文"], ["测试"]]);
  view.unmount();
});

it("同步首次尺寸、限制极端尺寸，在卸载后释放资源", async () => {
  let notify!: () => void;
  const disconnected = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(el: Element) {
      if (el.classList.contains("terminal-host")) notify = this.callback;
    }
    unobserve() {}
    disconnect = disconnected;
  });
  const fit = vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue({ cols: 80, rows: 24 });
  const dispose = vi.spyOn(Terminal.prototype, "dispose");
  const view = await render();
  const host = view.get(".terminal-host").element;
  Object.defineProperties(host, { clientWidth: { value: 500 }, clientHeight: { value: 200 } });
  notify();
  notify();
  fit.mockReturnValue({ cols: 3, rows: 1 });
  notify();
  fit.mockReturnValue({ cols: 999, rows: 999 });
  notify();
  expect(view.emitted("resize")).toEqual([[80, 24], [10, 2], [500, 200]]);
  view.unmount();
  expect(disconnected).toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledOnce();
});

it("终端不可用时保留原始日志，不再接收按键", async () => {
  vi.spyOn(Terminal.prototype, "open").mockImplementationOnce(() => { throw new Error("unavailable"); });
  const view = await render();
  expect(view.get('[role="alert"]').text()).toContain("无法连接");
  expect(view.get(".service-output").text()).toBe("选择项目");
  expect(view.find("textarea").exists()).toBe(false);
  view.unmount();
});
