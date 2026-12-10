import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import ComposerAttachments from "@/components/chat/ComposerAttachments.vue";

const revealFile = vi.hoisted(() => vi.fn());
vi.mock("@/stores/right-panel", () => ({ useRightPanelStore: () => ({ revealFile }) }));

describe("ComposerAttachments shared tags", () => {
  it("keeps file preview and removal as sibling controls", async () => {
    revealFile.mockClear();
    const wrapper = mount(ComposerAttachments, {
      props: {
        attachments: [{ id: "file-1", name: "中文长文件名.ts", path: "/workspace/中文长文件名.ts", size: 17, isImage: false }],
        elementMarks: [], imageUrls: new Map(), hoveredAttachmentId: null,
      },
    });
    const tag = wrapper.get("[data-slot=tag]");
    expect(tag.attributes("data-size")).toBe("attachment");
    expect(tag.get(".zen-tag__label").text()).toBe("中文长文件名.ts");
    expect(tag.get(".zen-tag__meta").text()).toBe("17B");
    expect(tag.findAll(".zen-tag__icon img")).toHaveLength(1);
    expect(tag.find("button button").exists()).toBe(false);
    await tag.get(".zen-tag__content").trigger("click");
    expect(revealFile).toHaveBeenCalledExactlyOnceWith("/workspace/中文长文件名.ts");
    await tag.get('button[aria-label="移除附件"]').trigger("click");
    expect(wrapper.emitted("remove")).toEqual([["file-1"]]);
    expect(revealFile).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});
