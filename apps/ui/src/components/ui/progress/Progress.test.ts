import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import { Progress } from ".";

it("keeps download bytes distinct from percentages and an unknown total", async () => {
  const w = mount(Progress, { props: { modelValue: null } });
  expect(w.attributes("aria-valuenow")).toBeUndefined();
  expect(w.attributes("data-state")).toBe("indeterminate");
  await w.setProps({ modelValue: 256, max: 1024 });
  expect(w.attributes("aria-valuenow")).toBe("256");
  expect(w.get("[data-slot=progress-indicator]").attributes("style")).toContain("25%");
  w.unmount();
});
