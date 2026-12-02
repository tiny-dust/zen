import { afterEach, describe, expect, it, vi } from "vitest";

import { pinToBottom } from "./scroll";

type FakeBox = { scrollHeight: number; scrollTop: number };

function fakeBox(height: number): FakeBox {
  return { scrollHeight: height, scrollTop: 0 };
}

class FakeMutationObserver {
  disconnected = false;
  constructor(private readonly callback: () => void) {}
  observe() {}
  disconnect() {
    this.disconnected = true;
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  static emit() {
    for (const instance of FakeResizeObserver.instances) instance.callback();
  }
  disconnected = false;
  constructor(private readonly callback: () => void) {
    FakeResizeObserver.instances.push(this);
  }
  observe() {}
  disconnect() {
    this.disconnected = true;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  FakeResizeObserver.instances = [];
});

describe("pinToBottom", () => {
  it("jumps to the latest message immediately", () => {
    vi.stubGlobal("MutationObserver", FakeMutationObserver);
    const scroller = fakeBox(1200);
    pinToBottom(scroller as unknown as HTMLElement);
    expect(scroller.scrollTop).toBe(1200);
  });

  it("keeps following the growing message body", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.stubGlobal("MutationObserver", FakeMutationObserver);
    const scroller = fakeBox(600);
    const body = fakeBox(0);
    pinToBottom(scroller as unknown as HTMLElement, { content: body as unknown as HTMLElement });

    scroller.scrollHeight = 2400;
    FakeResizeObserver.emit();
    expect(scroller.scrollTop).toBe(2400);
  });

  it("stops once the user scrolls away", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.stubGlobal("MutationObserver", FakeMutationObserver);
    const scroller = fakeBox(800);
    pinToBottom(scroller as unknown as HTMLElement, { isPinned: () => false });

    scroller.scrollTop = 120;
    scroller.scrollHeight = 3000;
    FakeResizeObserver.emit();
    expect(scroller.scrollTop).toBe(120);
  });

  it("disconnects after the time limit and on release", () => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.stubGlobal("MutationObserver", FakeMutationObserver);
    const release = pinToBottom(fakeBox(500) as unknown as HTMLElement);
    vi.advanceTimersByTime(11_000);
    expect(FakeResizeObserver.instances[0]?.disconnected).toBe(true);

    const second = pinToBottom(fakeBox(500) as unknown as HTMLElement);
    second();
    expect(FakeResizeObserver.instances[1]?.disconnected).toBe(true);
    expect(() => release()).not.toThrow();
  });
});
