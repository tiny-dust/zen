import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { h, nextTick, ref } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { CodeBlockContent, CodeBlockCopyButton, CodeBlockLine } from ".";

enableAutoUnmount(afterEach);

it("keeps numbered plain text exact, focusable and independent of reading direction", async () => {
  const source = "a\r\n\r\nb\n";
  const wrapper = mount(CodeBlockContent, {
    props: { lineNumbers: true, startLine: 11 },
    slots: { default: () => source },
  });
  expect(wrapper.element.textContent).toBe(source);
  expect(wrapper.findAll('[data-slot="code-block-line"]')).toHaveLength(3);
  expect(wrapper.attributes()).toMatchObject({ dir: "ltr", tabindex: "0" });
  expect(wrapper.element.style.counterReset).toBe("code-line 10");
  await wrapper.setProps({ wrap: true, lineNumbers: false });
  expect(wrapper.attributes("data-wrap")).toBe("true");
  expect(wrapper.find('[data-slot="code-block-line"]').exists()).toBe(false);
  expect(wrapper.element.textContent).toBe(source);
});

it("updates custom lines once per render without duplicating markers or adding whitespace", async () => {
  const text = ref("+one");
  const slot = vi.fn(() => h(CodeBlockLine, { variant: "added" }, () => text.value));
  const wrapper = mount(CodeBlockContent, { props: { lineNumbers: true }, slots: { default: slot } });
  expect(slot).toHaveBeenCalledTimes(1);
  expect(wrapper.element.textContent).toBe("+one");
  text.value = "+one\r\n";
  await nextTick();
  expect(wrapper.element.textContent).toBe("+one\r\n");
});

it("reports copy errors, resets on streaming edits and ignores stale success", async () => {
  let done!: () => void;
  const copy = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { done = resolve; }))
    .mockRejectedValueOnce(new Error("blocked"))
    .mockResolvedValueOnce(true);
  const wrapper = mount(CodeBlockCopyButton, { props: { value: "start", copy } });
  const button = wrapper.get("button");
  await button.trigger("click");
  await wrapper.setProps({ value: "next" });
  done();
  await flushPromises();
  expect(button.attributes("data-copied")).toBeUndefined();
  await button.trigger("click");
  await flushPromises();
  expect(wrapper.emitted("error")).toHaveLength(1);
  expect(wrapper.get('[aria-live="polite"]').text()).toBe("复制失败");
  await button.trigger("click");
  await flushPromises();
  expect(button.attributes("data-copied")).toBe("true");
  await wrapper.setProps({ value: "final" });
  expect(button.attributes("data-copied")).toBeUndefined();
});
