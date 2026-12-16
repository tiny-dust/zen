import { expect, it } from "vitest";
import { referenceText, referenceUrl } from "./composer-references";
import { parseSegments, snapToToken } from "./composer-segments";

it("keeps spaces, brackets, parentheses and URL escapes in one atomic token", () => {
  const ref = { kind: "browser-tab" as const, label: "演示 ](x) $foo", target: "123 https://example.org/(a)?q=%20" };
  const text = referenceText(ref);
  const segments = parseSegments(text, [], undefined);
  expect(segments).toEqual([{ kind: "token", text, reference: ref }]);
  expect(snapToToken(segments, 5, "end")).toBe(text.length);
});

it("omits embedded credentials, empty or non-web pages", () => {
  expect(referenceUrl("https://u:p@example.org/")).toBe("https://example.org/");
  expect(referenceUrl("https://example.org/?x=1&code=private#access_token=secret")).toBe("https://example.org/?x=1");
  expect(referenceUrl("about:blank")).toBe("");
  expect(referenceUrl("file:///private/a")).toBe("");
});
