import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import Response from "./Response.vue";
import MessageBody from "@/remote/MessageBody.vue";

enableAutoUnmount(afterEach);
beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.unstubAllGlobals());

it("renders literal diff lines with original copy text and keyboard-accessible actions", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const value = "--- a\n+++ b\n@@ lines\n-<script>\n+<img src=x>\n\n  end";
  const w = mount(Response, { props: { content: "```diff\n" + value + "\n```" } });
  await flushPromises();
  expect(w.get("pre").attributes("tabindex")).toBe("0");
  expect(w.get("pre").attributes("data-numbered")).toBe("true");
  expect(w.get("pre").element.textContent).toBe(value);
  expect(w.findAll('[data-variant="added"]').map((row) => row.text())).toEqual(["+<img src=x>"]);
  expect(w.get('[data-variant="removed"]').text()).toBe("-<script>");
  expect(w.find("pre img, pre script").exists()).toBe(false);
  await w.get('[data-slot="code-block-copy-button"]').trigger("click");
  expect(writeText).toHaveBeenCalledWith(value);
  await w.get('[aria-label="自动换行"]').trigger("click");
  expect(w.get("pre").attributes("data-wrap")).toBe("true");
  const fold = w.get("button[aria-expanded]");
  await fold.trigger("click");
  expect(fold.attributes("aria-expanded")).toBe("false");
});

it("updates mobile source immediately and keeps dual Shiki themes after streaming", async () => {
  const w = mount(MessageBody, { props: { role: "assistant", streaming: true, content: "```ts\nlet x" } });
  await flushPromises();
  expect(w.get("pre").text()).toContain("let x");
  await w.setProps({ content: "```ts\nconst y = 2;\n```", streaming: false });
  await vi.waitFor(() => expect(w.find('pre [style*="--shiki-light"]').exists()).toBe(true), {
    timeout: 4000,
  });
  expect(w.find('pre [style*="--shiki-dark"]').exists()).toBe(true);
  expect(w.get("pre").text()).toBe("const y = 2;");
});

it("keeps HTML in the renderer's preview and source switch", async () => {
  const w = mount(Response, { props: { content: "```html\n<p>demo</p>\n```" } });
  await vi.waitFor(() => expect(w.find('[data-stream-markdown="code-block"]').exists()).toBe(true));
  expect(w.find('[data-slot="code-block"]').exists()).toBe(false);
  expect(w.find("p").exists()).toBe(false);
});

it("preserves oversized source as one text node without scheduling per-line rendering", async () => {
  const value = "x\n".repeat(1201) + "last";
  const w = mount(MessageBody, { props: { role: "assistant", content: "```ts\n" + value + "\n```" } });
  await flushPromises();
  expect(w.findAll('[data-slot="code-block-line"]')).toHaveLength(0);
  expect(w.get("pre code").element.textContent).toBe(value);
});

it("opens and closes a full-size code view without replacing the transcript", async () => {
  const w = mount(Response, { props: { content: "```js\n1 + 2\n```" } });
  await flushPromises();
  await w.get('[aria-haspopup="dialog"]').trigger("click");
  await flushPromises();
  expect(document.querySelector('[role="dialog"] pre')?.textContent).toBe("1 + 2");
  expect(w.get("pre").text()).toBe("1 + 2");
  const close = document.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]');
  expect(close).not.toBeNull();
  close?.click();
  await flushPromises();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
