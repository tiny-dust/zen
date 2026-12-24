import { CalendarDate } from "@internationalized/date";
import { flushPromises, mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import Calendar from "./Calendar.vue";

it("keeps month and year controls keyboard-operable without committing a day", async () => {
  const wrapper = mount(Calendar, {
    attachTo: document.body,
    props: {
      layout: "month-and-year",
      locale: "en-US",
      defaultPlaceholder: new CalendarDate(2026, 1, 10),
      yearRange: [new CalendarDate(2026, 1, 1), new CalendarDate(2027, 1, 1)],
    },
  });
  try {
    const fields = wrapper.findAll('[role="combobox"]');
    expect(fields.map(f => f.text())).toEqual(["Jan", "2026"]);
    for (const [i, label] of ["Dec", "2027"].entries()) {
      await fields[i]!.trigger("keydown", { key: "ArrowDown" });
      await flushPromises();
      const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
      const choice = options.find(option => option.textContent?.trim() === label);
      expect(choice).toBeDefined();
      choice!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flushPromises();
      expect(fields[i]!.text()).toBe(label);
    }
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
  } finally {
    wrapper.unmount();
  }
});
