import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import ServiceOutput from "./ServiceOutput.vue";

function render(text?: string) {
  return mount(ServiceOutput, { props: { label: "auth", text } });
}

it("highlights diagnostic tokens in uncoloured logs without changing copied output", () => {
  const text = "  [INFO] ready at http://localhost:5100/error\n[WARN] slow\n启动失败 Error: EADDRINUSE 127.0.0.1:5100\n";
  const view = render(text);
  const tokens = (tone: string) => view.findAll(`.log-${tone}`).map(node => node.text());
  expect(view.element.textContent).toBe(text);
  expect(tokens("error")).toEqual(["启动失败", "Error", "EADDRINUSE"]);
  expect(tokens("warning")).toEqual(["WARN"]);
  expect(tokens("success")).toEqual(["ready"]);
  expect(tokens("info")).toEqual(["INFO"]);
  expect(tokens("address")).toEqual(["http://localhost:5100/error", "127.0.0.1:5100"]);
});

it("preserves terminal emphasis and discards control sequences without evaluating log markup", () => {
  const view = render("\x1b]0;title\x07\x1b[1;32mVITE\x1b[0m\r\n\x1b[31mERR_PNPM_NO_SCRIPT\x1b[0m <img src=x>");
  expect(view.element.textContent).toBe("VITE\nERR_PNPM_NO_SCRIPT <img src=x>");
  expect(view.find("img").exists()).toBe(false);
  expect(view.get(".ansi-b").text()).toBe("VITE");
  expect(view.get(".ansi-b").attributes("style")).toContain("--ansi-color");
  expect(view.get(".log-error").text()).toBe("ERR_PNPM_NO_SCRIPT");
});

it("avoids success highlights when a health check reports that the service is not ready", () => {
  const view = render("not ready\nnot listening\n未就绪");
  expect(view.find(".log-success").exists()).toBe(false);
  expect(view.findAll(".log-warning")).toHaveLength(3);
});

it("keeps a keyboard-readable empty state and follows updates only while at the bottom", async () => {
  const view = render();
  expect(view.text()).toBe("暂无输出");
  expect(view.attributes("aria-label")).toBe("auth");
  expect(view.attributes("tabindex")).toBe("0");
  Object.defineProperties(view.element, { scrollHeight: { value: 900 }, clientHeight: { value: 200 } });
  await view.setProps({ text: "Listening on port 8080" });
  expect(view.element.scrollTop).toBe(900);
  view.element.scrollTop = 180;
  await view.trigger("scroll");
  await view.setProps({ text: "Listening on port 8080\nTypeError: bad configuration" });
  expect(view.element.scrollTop).toBe(180);
  expect(view.get(".log-error").text()).toBe("TypeError");
  expect(view.get(".log-address").text()).toBe("port 8080");
});
