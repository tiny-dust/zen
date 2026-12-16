import { expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: {} }));
import { tabRows } from "./composer-references";

it("filters browser-internal tabs and strips credentials, without merging duplicate tabs", () => {
  const entries = [
    { title: "A", url: "https://user:pass@example.org/" },
    { title: "A", url: "https://example.org/" },
    { title: "internal", url: "chrome://settings/" },
    { title: "B", url: "file:///private/a" },
    { title: "C" },
  ];
  const expected = { title: "A", url: "https://example.org/" };
  expect(tabRows(entries, true)).toEqual([expected, expected]);
  expect(tabRows(entries, false)).toEqual([expected, expected, { title: "C" }]);
});
