import { describe, expect, it, vi } from "vitest";

import { launchTarget, legacyTarget, LegacyNavigation } from "./legacy-window";

describe("compatibility window", () => {
  it("only accepts the three explicit destinations", () => {
    for (const target of ["workbench", "workIntegration", "lark"]) {
      expect(launchTarget(["/path/to/Vela", "--vela-legacy=" + target])).toBe(target);
    }
    for (const target of [null, {}, "file:///tmp/anything", "settings", "lark --extra", ""]) {
      expect(legacyTarget(target)).toBeUndefined();
    }
    expect(launchTarget(["--other=--vela-legacy=lark"])).toBeUndefined();
  });

  it("does not navigate on normal launches or repeat an already consumed route", () => {
    const send = vi.fn();
    const nav = new LegacyNavigation();
    nav.connect(send);
    expect(send).not.toHaveBeenCalled();
    nav.request("workIntegration");
    nav.disconnect();
    nav.connect(send);
    expect(send.mock.calls).toEqual([["workIntegration"]]);
  });

  it("queues the last route during cold launch and reconnects after a window closes", () => {
    const send = vi.fn();
    const nav = new LegacyNavigation("lark");
    nav.request("workbench");
    nav.connect(send);
    nav.disconnect();
    nav.request("lark");
    nav.connect(send);
    nav.request("workIntegration");
    expect(send.mock.calls).toEqual([["workbench"], ["lark"], ["workIntegration"]]);
  });
});
