// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { annotationHitScript, ELEMENT_PICK_SCRIPT, ELEMENT_PICK_TEARDOWN } from "@vela/tools-browser";

const target = () => document.querySelector<HTMLElement>("#pick-target")!;
const tip = () => document.querySelector<HTMLElement>("#vela-pick-tip")!;
const box = () => document.querySelector<HTMLElement>("#vela-pick-overlay")!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  document.body.innerHTML = '<button id="pick-target">Pick</button><button id="other-target">Other</button>';
  expect(window.eval(ELEMENT_PICK_SCRIPT)).toBe("started");
});

afterEach(() => {
  window.eval(ELEMENT_PICK_TEARDOWN);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("ELEMENT_PICK_SCRIPT", () => {
  it("高亮实时更新，悬浮信息静止满 1000ms 才展示，移动立即隐藏并重新计时", () => {
    target().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    expect(box().style.display).toBe("block");
    expect(tip().style.display).toBe("none");
    expect(getComputedStyle(tip()).pointerEvents).toBe("none");
    vi.advanceTimersByTime(999);
    expect(tip().style.display).toBe("none");
    vi.advanceTimersByTime(1);
    expect(tip().style.display).toBe("block");
    expect(tip().textContent).toBe("#pick-target");

    document.querySelector("#other-target")!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    expect(tip().style.display).toBe("none");
    expect(box().style.display).toBe("block");
    vi.advanceTimersByTime(500);
    target().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    vi.advanceTimersByTime(999);
    expect(tip().style.display).toBe("none");
    vi.advanceTimersByTime(1);
    expect(tip().textContent).toBe("#pick-target");
    expect(tip().style.display).toBe("block");
  });

  it("离开视口取消计时并隐藏，高亮也收起，返回后重新计时", () => {
    target().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    vi.advanceTimersByTime(500);
    target().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: null }));
    expect(tip().style.display).toBe("none");
    expect(box().style.display).toBe("none");
    vi.advanceTimersByTime(1500);
    expect(tip().style.display).toBe("none");
    target().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    vi.advanceTimersByTime(1000);
    expect(tip().style.display).toBe("block");
  });

  it("未等悬浮出现即可点击选择，清理定时器与标注", () => {
    const picked = vi.fn();
    vi.stubGlobal("velaElementPicked", picked);
    target().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    target().dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(JSON.parse(picked.mock.calls[0]![0] as string)).toMatchObject({ selector: "#pick-target" });
    expect(document.querySelector("#vela-pick-tip")).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("生产拾取拒绝网页合成点击，Escape 通知客户端取消，恢复页面鼠标样式", () => {
    window.eval(ELEMENT_PICK_TEARDOWN);
    document.documentElement.style.cursor = "pointer";
    const picked = vi.fn();
    vi.stubGlobal("__velaTrustedPick", true);
    vi.stubGlobal("velaElementPicked", picked);
    window.eval(ELEMENT_PICK_SCRIPT);
    target().click();
    expect(picked).not.toHaveBeenCalled();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(picked).toHaveBeenCalledWith(null);
    expect(document.documentElement.style.cursor).toBe("pointer");
    document.documentElement.style.cursor = "";
  });

  it("不采集表单值或页面查询串，保持 data-test 的属性名", () => {
    const picked = vi.fn();
    vi.stubGlobal("velaElementPicked", picked);
    const field = document.createElement("textarea");
    field.setAttribute("data-test", "user-note");
    field.textContent = "private";
    document.body.appendChild(field);
    history.replaceState(null, "", "?token=private");
    field.click();
    const result = JSON.parse(picked.mock.calls[0]![0] as string);
    expect(result.selector).toBe('[data-test="user-note"]');
    expect(result.text).toBe("");
    expect(result.pageUrl).not.toContain("private");
    history.replaceState(null, "", "/");
  });

  it.each(["Escape", "teardown"])("%s 清理已显示的信息框和待执行的计时器", (exit) => {
    target().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    vi.advanceTimersByTime(1000);
    expect(tip().style.display).toBe("block");
    target().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    if (exit === "Escape") {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    } else {
      expect(window.eval(ELEMENT_PICK_TEARDOWN)).toBe("ok");
    }
    expect(document.querySelector("#vela-pick-tip")).toBeNull();
    expect(document.querySelector("#vela-pick-overlay")).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    expect(window.eval(ELEMENT_PICK_SCRIPT)).toBe("started");
  });
});


describe("annotationHitScript", () => {
  it("预览只查边界，点击沿用脱敏规则，不触发页面操作", () => {
    window.eval(ELEMENT_PICK_TEARDOWN);
    vi.stubGlobal("__velaAnnotationFrame", {
      url: location.href, scrollX, scrollY, viewportWidth: innerWidth, viewportHeight: innerHeight,
    });
    const el = target();
    el.innerHTML = '<input value="private">Sensitive';
    const click = vi.fn();
    el.onclick = click;
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(innerWidth / 4, 0, innerWidth / 2, innerHeight));
    const previous = document.elementFromPoint;
    const fromPoint = vi.fn(() => el);
    document.elementFromPoint = fromPoint;
    try {
      const rect = { x: 0.25, y: 0, width: 0.5, height: 1 };
      expect(window.eval(annotationHitScript(0.5, 0.1, true))).toEqual({ rect });
      expect(fromPoint).toHaveBeenCalledWith(0.5 * innerWidth, 0.1 * innerHeight);
      expect(window.eval(annotationHitScript(0.5, 0.1, false))).toMatchObject({
        rect, selector: "#pick-target", text: "",
      });
      expect(click).not.toHaveBeenCalled();
      vi.stubGlobal("scrollY", 50);
      expect(window.eval(annotationHitScript(0.5, 0.1, false))).toBeNull();
      expect(fromPoint).toHaveBeenCalledTimes(2);
    } finally {
      document.elementFromPoint = previous;
    }
  });
});
