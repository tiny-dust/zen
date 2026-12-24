import { mount } from "@vue/test-utils";
import { h } from "vue";
import { expect, it, vi } from "vitest";
import { DialogTitle, NativeDialog } from ".";

it("keeps the host in charge of opening the top layer and preserves the accessible title", () => {
  const cancel = vi.fn();
  const w = mount(NativeDialog, {
    attrs: { "aria-labelledby": "review", onCancel: cancel },
    slots: { default: () => h(DialogTitle, { id: "review" }, () => "确认范围") },
  });
  const dialog = w.element as HTMLDialogElement;
  expect(dialog.open).toBe(false);
  expect(w.get("#review").text()).toBe("确认范围");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  w.vm.showModal();
  expect(w.vm.open).toBe(true);
  dialog.dispatchEvent(new Event("cancel"));
  expect(cancel).toHaveBeenCalledOnce();
  w.vm.close();
  expect(dialog.open).toBe(false);
  w.unmount();
});
