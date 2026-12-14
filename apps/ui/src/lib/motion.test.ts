import { afterEach, expect, it, vi } from "vitest";
import { reducedMotion, userScrollBehavior } from "@/lib/motion";

afterEach(() => vi.unstubAllGlobals());

it("系统偏好改变后，用户发起的定位和画布使用同一动态偏好", () => {
  let reduce = false;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduce && query === "(prefers-reduced-motion: reduce)",
  }));
  expect(userScrollBehavior()).toBe("smooth");
  reduce = true;
  expect(userScrollBehavior()).toBe("instant");
  expect(reducedMotion()).toBe(true);
});

it("没有 matchMedia 的宿主仍能使用定位", () => {
  vi.stubGlobal("matchMedia", undefined);
  expect(userScrollBehavior()).toBe("smooth");
});
