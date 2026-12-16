import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";

import FileViewer from "./FileViewer.vue";

vi.mock("@/composables/useAppTheme", () => ({
  useAppTheme: () => ({ isDark: ref(false) }),
}));

describe("FileViewer absolute paths without a workspace", () => {
  it("previews a referenced file in read-only mode", async () => {
    const readFile = vi.fn().mockResolvedValue(null);
    const previewFile = vi.fn().mockResolvedValue({ kind: "text", content: "hello", truncated: false });
    (window as unknown as { vela: unknown }).vela = { workspace: { readFile, previewFile } };
    const wrapper = mount(FileViewer, { props: { path: "/tmp/output.txt" } });
    await flushPromises();
    expect(previewFile).toHaveBeenCalledWith(undefined, "/tmp/output.txt");
    expect(wrapper.text()).toContain("只读");
    wrapper.unmount();
    delete (window as { vela?: unknown }).vela;
  });
});

it("refuses saving an editor whose parent execution scope is no longer valid", async () => {
  const writeFile = vi.fn();
  vi.stubGlobal("vela", { workspace: { readFile: async () => ({ kind: "text", content: "hello", truncated: false }), writeFile } });
  const wrapper = mount(FileViewer, { props: { path: "test.ts", root: "/source", canWrite: () => false } });
  await flushPromises();
  expect(await wrapper.vm.save()).toBe(false);
  expect(writeFile).not.toHaveBeenCalled();
  wrapper.unmount();
  vi.unstubAllGlobals();
});

it("restores dirty edits only in the original workspace and prevents overwriting a newer file", async () => {
  const { EditorView } = await import("@codemirror/view");
  const { useRightPanelStore } = await import("@/stores/right-panel");
  const panel = useRightPanelStore();
  const writeFile = vi.fn();
  let disk = "disk";
  vi.stubGlobal("vela", { workspace: { readFile: async () => ({ content: disk, truncated: false }), writeFile } });
  async function open(key: string) {
    panel.bindWorkspaceScope(key);
    const drafts = panel.fileView("/project").drafts;
    const wrapper = mount(FileViewer, { props: { path: "test.ts", root: "/project", drafts } });
    await flushPromises();
    return wrapper;
  }
  const original = await open("A");
  const editor = EditorView.findFromDOM(original.get(".cm-content").element as HTMLElement)!;
  editor.dispatch({ changes: { from: 0, to: 4, insert: "draft" } });
  original.unmount();
  const second = await open("B");
  expect(second.text()).not.toContain("draft");
  expect(second.vm.dirty).toBe(false);
  second.unmount();
  disk = "changed outside";
  const restored = await open("A");
  expect(restored.text()).toContain("draft");
  expect(restored.vm.dirty).toBe(true);
  expect(await restored.vm.save()).toBe(false);
  expect(writeFile).not.toHaveBeenCalled();
  restored.vm.revert();
  await flushPromises();
  expect(restored.text()).toContain("changed outside");
  restored.unmount();
  vi.unstubAllGlobals();
});
