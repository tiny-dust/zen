import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useChatStore } from "@/stores/chat";
import { Select } from "@/components/ui/select";

import MemorySection from "./MemorySection.vue";

const note = { id: "note-1", text: "Remember this", createdAt: 1 };
const provider = {
  id: "provider-1",
  name: "Test Provider",
  enabled: true,
  hasApiKey: true,
  models: [{ id: "model-1", name: "Test Model", enabled: true }],
};

const episode = {
  id: "ep-1",
  sessionId: "session-1",
  workspaceId: "common",
  title: "Kickoff",
  summary: "Discussed the migration plan",
  keywords: ["plan", "migration"],
  messageCount: 4,
  pinned: false,
  edited: false,
  createdAt: 1,
  updatedAt: 2,
};

const fact = {
  id: "fact-1",
  kind: "preference",
  text: "Prefers small diffs",
  source: "auto",
  pinned: false,
  createdAt: 1,
  updatedAt: 2,
};

const enabledSettings = {
  enabled: true,
  autoSummarize: true,
  autoExtractFacts: false,
  recall: true,
  topK: 3,
  model: null,
};

/** 固定一套对话记忆桥：各用例只覆盖自己关心的方法 */
function createConversationBridge(overrides: Record<string, unknown> = {}) {
  return {
    state: vi.fn().mockResolvedValue({
      settings: enabledSettings,
      stats: { episodes: 1, facts: 1, personaChars: 6 },
      lastError: "",
    }),
    list: vi.fn().mockResolvedValue({ episodes: [episode], facts: [fact] }),
    ingest: vi.fn().mockResolvedValue({ ok: true, factsAdded: 0, episode }),
    updateEpisode: vi.fn().mockResolvedValue({ episodes: [episode], facts: [fact] }),
    upsertFact: vi.fn().mockResolvedValue({ episodes: [episode], facts: [fact] }),
    remove: vi.fn().mockResolvedValue({ episodes: [], facts: [fact] }),
    persona: vi.fn().mockResolvedValue("Backend engineer"),
    setPersona: vi.fn().mockResolvedValue({ ok: true }),
    setSettings: vi.fn().mockResolvedValue({
      settings: enabledSettings,
      stats: { episodes: 1, facts: 1, personaChars: 6 },
      lastError: "",
    }),
    exportAll: vi.fn().mockResolvedValue({ ok: true, path: "/tmp/memory-export.json" }),
    clear: vi.fn().mockResolvedValue({ episodes: [], facts: [] }),
    onChanged: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  };
}

const mergeNotesIntoFacts = vi.fn().mockResolvedValue({ episodes: [episode], facts: [fact] });

function stubZen(
  conversations: Record<string, unknown>,
  memoryExtra: Record<string, unknown> = {},
) {
  vi.stubGlobal("vela", {
    models: { list: vi.fn().mockResolvedValue([provider]) },
    memory: {
      ...memoryExtra,
      mergeNotesIntoFacts: mergeNotesIntoFacts,
      get: vi.fn().mockResolvedValue({
        user: { notes: [note] },
        device: { groups: [], tools: {}, collectedAt: 1, platform: "darwin", arch: "arm64", home: "/tmp", shell: "/bin/zsh", locale: "zh-CN", timezone: "Asia/Shanghai" },
      }),
      conversations,
    },
  });
}

async function mountSection() {
  const wrapper = mount(MemorySection, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

/** reka 的 TabsTrigger 在 mousedown 时激活页签（不是 click） */
async function openTab(wrapper: Awaited<ReturnType<typeof mountSection>>, id: string) {
  await wrapper.get(`[data-testid="mem-tab-${id}"]`).trigger("mousedown");
  await flushPromises();
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("MemorySection long-term memory tabs", () => {
  it("renders the four tabs and folds habits/device notes into 关于我", async () => {
    stubZen(createConversationBridge());
    const wrapper = await mountSection();

    for (const id of ["episodes", "facts", "persona", "settings"]) {
      expect(wrapper.find(`[data-testid="mem-tab-${id}"]`).exists()).toBe(true);
    }
    expect(wrapper.find('[data-testid="mem-tab-device"]').exists()).toBe(false);
    // 默认对话记忆页签：展示摘要卡片
    expect(wrapper.text()).toContain("Kickoff");
    expect(wrapper.text()).toContain("Discussed the migration plan");

    // 用户习惯 / 设备备注逐条并入「关于我」的事实列表，不再保留独立卡片
    await openTab(wrapper, "facts");
    expect(wrapper.text()).not.toContain("设备备注");
    expect(wrapper.text()).not.toContain("用户习惯");
    expect(wrapper.text()).not.toContain("设备环境快照");
    expect(mergeNotesIntoFacts).toHaveBeenCalled();
    wrapper.unmount();
  });

  it("disables dependent switches while long-term memory is off", async () => {
    stubZen(
      createConversationBridge({
        state: vi.fn().mockResolvedValue({
          settings: { ...enabledSettings, enabled: false },
          stats: { episodes: 0, facts: 0, personaChars: 0 },
          lastError: "",
        }),
      }),
    );
    const wrapper = await mountSection();

    await openTab(wrapper, "settings");

    const enabled = wrapper.get('[data-testid="mem-switch-enabled"]');
    expect(enabled.attributes("disabled")).toBeUndefined();
    for (const id of ["auto-summarize", "auto-extract", "recall"]) {
      expect(wrapper.get(`[data-testid="mem-switch-${id}"]`).attributes("disabled")).toBeDefined();
    }
    // 关闭态提示条带一键开启
    expect(wrapper.text()).toContain("长期记忆已关闭");
    wrapper.unmount();
  });

  it("summarizes the current conversation with force", async () => {
    const ingest = vi.fn().mockResolvedValue({ ok: true, factsAdded: 1, episode });
    stubZen(createConversationBridge({ ingest }));
    const wrapper = await mountSection();

    const chat = useChatStore();
    chat.messages.push(
      { id: "m1", role: "user", content: "  plan the migration  ", createdAt: 1 },
      { id: "m2", role: "assistant", content: "", createdAt: 2 },
      { id: "m3", role: "assistant", content: "here is the plan", createdAt: 3 },
      { id: "m4", role: "user", content: "failed", createdAt: 4, meta: { error: "boom" } },
    );

    await wrapper.get('[data-testid="mem-summarize"]').trigger("click");
    await flushPromises();

    expect(ingest).toHaveBeenCalledOnce();
    const [sessionId, messages, options] = ingest.mock.calls[0]!;
    expect(sessionId).toBe(chat.sessionId);
    expect(messages).toEqual([
      { role: "user", content: "plan the migration" },
      { role: "assistant", content: "here is the plan" },
    ]);
    expect(options).toEqual({ force: true });
    wrapper.unmount();
  });

  it("tells the user when the conversation is too short", async () => {
    stubZen(
      createConversationBridge({
        ingest: vi.fn().mockResolvedValue({ ok: true, factsAdded: 0, skipped: "too-short" }),
      }),
    );
    const wrapper = await mountSection();

    const chat = useChatStore();
    chat.messages.push({ id: "m1", role: "user", content: "hi", createdAt: 1 });

    await wrapper.get('[data-testid="mem-summarize"]').trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("这段对话还太短");
    wrapper.unmount();
  });

  it("asks for confirmation before deleting an episode", async () => {
    const remove = vi.fn().mockResolvedValue({ episodes: [], facts: [fact] });
    stubZen(createConversationBridge({ remove }));
    const wrapper = await mountSection();

    await wrapper.get('[data-testid="mem-episode-delete"]').trigger("click");
    await flushPromises();
    expect(remove).not.toHaveBeenCalled();

    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
      (button) => button.textContent?.trim() === "删除",
    );
    expect(confirm).toBeTruthy();
    confirm!.click();
    await flushPromises();

    expect(remove).toHaveBeenCalledWith("episode", "ep-1");
    wrapper.unmount();
  });

  it("shows the export path after exporting", async () => {
    const exportAll = vi.fn().mockResolvedValue({ ok: true, path: "/tmp/memory-export.json" });
    stubZen(createConversationBridge({ exportAll }));
    const wrapper = await mountSection();

    await openTab(wrapper, "settings");
    await wrapper.get('[data-testid="mem-export-json"]').trigger("click");
    await flushPromises();

    expect(exportAll).toHaveBeenCalledWith("json");
    expect(wrapper.get('[data-testid="mem-export-path"]').text()).toContain("/tmp/memory-export.json");
    wrapper.unmount();
  });

  it("debounces the search box into list(query)", async () => {
    const list = vi.fn().mockResolvedValue({ episodes: [episode], facts: [fact] });
    stubZen(createConversationBridge({ list }));
    const wrapper = await mountSection();

    expect(list).toHaveBeenCalledWith(undefined);
    list.mockClear();

    await wrapper.get('[data-testid="mem-search"]').setValue("migration");
    await new Promise((resolve) => setTimeout(resolve, 350));
    await flushPromises();

    expect(list).toHaveBeenCalledWith("migration");
    wrapper.unmount();
  });

  it("refreshes when the main process broadcasts a change", async () => {
    let changed: (() => void) | undefined;
    const onChanged = vi.fn((handler: () => void) => {
      changed = handler;
      return () => {};
    });
    const list = vi.fn().mockResolvedValue({ episodes: [episode], facts: [fact] });
    stubZen(createConversationBridge({ list, onChanged }));
    const wrapper = await mountSection();

    expect(onChanged).toHaveBeenCalledOnce();
    list.mockClear();

    changed?.();
    await flushPromises();

    expect(list).toHaveBeenCalledOnce();
    wrapper.unmount();
  });
});

describe("MemorySection consolidation model selection", () => {
  it("waits for a model choice before requesting a preview", async () => {
    const list = vi.fn().mockResolvedValue([provider, { ...provider, id: "provider-2", name: "Second Provider" }]);
    const consolidatePersonaPreview = vi.fn().mockResolvedValue({ ok: true, before: "旧档案", after: "新档案" });
    vi.stubGlobal("vela", {
      models: { list },
      memory: {
        get: vi.fn().mockResolvedValue({ user: { notes: [note] }, device: { groups: [] } }),
        mergeNotesIntoFacts: vi.fn().mockResolvedValue({ episodes: [episode], facts: [fact] }),
        conversations: {
          ...createConversationBridge(),
          consolidatePersonaPreview,
        },
      },
    });
    const wrapper = await mountSection();

    await openTab(wrapper, "persona");
    await wrapper.get('[data-testid="mem-persona-consolidate"]').trigger("click");
    await flushPromises();
    expect(list).toHaveBeenCalledOnce();
    expect(consolidatePersonaPreview).not.toHaveBeenCalled();

    const preview = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "生成预览")!;
    expect(preview.disabled).toBe(true);
    const modelSelect = wrapper
      .findAllComponents(Select)
      .find((component) => component.find("#conv-consolidate-model").exists())!;
    modelSelect.vm.$emit("update:modelValue", JSON.stringify(["provider-2", "model-1"]));
    await flushPromises();
    expect(preview.disabled).toBe(false);
    preview.click();
    await flushPromises();
    expect(consolidatePersonaPreview).toHaveBeenCalledWith("provider-2", "model-1");
    wrapper.unmount();
  });
});

// ---------------------------------------------------------------------------
// 对话记忆 / 用户档案整固 + 设置页统一入口
// ---------------------------------------------------------------------------

/** 弹窗内容渲染在 teleport 里，直接查 document */
function inDialog<T extends HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function clickInDialog(selector: string) {
  const element = inDialog<HTMLButtonElement>(selector);
  expect(element, selector).toBeTruthy();
  element!.click();
}

function clickDialogCancel() {
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (button) => button.textContent?.trim() === "取消",
  );
  expect(cancel).toBeTruthy();
  cancel!.click();
}

/** 弹窗里的模型选择（按 trigger id 定位，别依赖页面上的 Select 顺序） */
async function pickDialogModel(
  wrapper: Awaited<ReturnType<typeof mountSection>>,
  id: string,
) {
  const select = wrapper
    .findAllComponents(Select)
    .find((component) => component.find(`#${id}`).exists());
  expect(select, id).toBeTruthy();
  select!.vm.$emit("update:modelValue", JSON.stringify(["provider-1", "model-1"]));
  await flushPromises();
}

const episodePreviewResult = {
  ok: true,
  before: [episode, { ...episode, id: "ep-2", title: "Second" }],
  after: [{ ...episode, summary: "Merged summary" }],
  merged: { "ep-1": ["ep-2"] },
  changedCount: 2,
};

describe("MemorySection conversation / persona consolidation", () => {
  it("对话记忆整固：预览展示 before/after 与合并来源，确认后调用 apply", async () => {
    const consolidateEpisodesPreview = vi.fn().mockResolvedValue(episodePreviewResult);
    const applyEpisodesConsolidation = vi.fn().mockResolvedValue({
      ok: true,
      episodes: [{ ...episode, summary: "Merged summary" }],
    });
    stubZen(createConversationBridge({ consolidateEpisodesPreview, applyEpisodesConsolidation }));
    const wrapper = await mountSection();

    await wrapper.get('[data-testid="mem-episodes-consolidate"]').trigger("click");
    await flushPromises();
    expect(consolidateEpisodesPreview).not.toHaveBeenCalled();

    await pickDialogModel(wrapper, "conv-consolidate-model");
    clickInDialog('[data-testid="mem-conv-preview"]');
    await flushPromises();

    expect(consolidateEpisodesPreview).toHaveBeenCalledWith("provider-1", "model-1");
    const dialog = inDialog('[data-testid="mem-conv-consolidate-dialog"]')!;
    // 左栏保留当前摘要，右栏是整固后结果，并标出合并来源 id
    expect(dialog.textContent).toContain("Discussed the migration plan");
    expect(dialog.textContent).toContain("Merged summary");
    expect(dialog.textContent).toContain("合并自：ep-2");
    expect(dialog.querySelector('[data-diff-status="merged"]')).toBeTruthy();

    clickInDialog('[data-testid="mem-conv-apply"]');
    await flushPromises();

    expect(applyEpisodesConsolidation).toHaveBeenCalledOnce();
    const payload = applyEpisodesConsolidation.mock.calls[0]![0] as Array<Record<string, unknown>>;
    expect(payload).toHaveLength(1);
    expect(payload[0]).toMatchObject({ id: "ep-1", summary: "Merged summary" });
    expect(inDialog('[data-testid="mem-conv-apply"]')).toBeNull();
    wrapper.unmount();
  });

  it("取消不调用 apply", async () => {
    const applyEpisodesConsolidation = vi.fn();
    stubZen(
      createConversationBridge({
        consolidateEpisodesPreview: vi.fn().mockResolvedValue(episodePreviewResult),
        applyEpisodesConsolidation,
      }),
    );
    const wrapper = await mountSection();

    await wrapper.get('[data-testid="mem-episodes-consolidate"]').trigger("click");
    await flushPromises();
    await pickDialogModel(wrapper, "conv-consolidate-model");
    clickInDialog('[data-testid="mem-conv-preview"]');
    await flushPromises();

    clickInDialog('[data-testid="mem-conv-cancel"]');
    await flushPromises();

    expect(applyEpisodesConsolidation).not.toHaveBeenCalled();
    expect(inDialog('[data-testid="mem-conv-consolidate-dialog"]')).toBeNull();
    wrapper.unmount();
  });

  it("用户档案整固：after 可继续编辑，保存时带上预览原文作为 expected", async () => {
    const consolidatePersonaPreview = vi.fn().mockResolvedValue({
      ok: true,
      before: "Backend engineer",
      after: "Backend engineer\nPrefers small diffs",
    });
    const applyPersonaConsolidation = vi.fn().mockResolvedValue({
      ok: true,
      persona: "Edited profile",
    });
    stubZen(createConversationBridge({ consolidatePersonaPreview, applyPersonaConsolidation }));
    const wrapper = await mountSection();

    await openTab(wrapper, "persona");
    await wrapper.get('[data-testid="mem-persona-consolidate"]').trigger("click");
    await flushPromises();

    await pickDialogModel(wrapper, "conv-consolidate-model");
    clickInDialog('[data-testid="mem-conv-preview"]');
    await flushPromises();
    expect(consolidatePersonaPreview).toHaveBeenCalledWith("provider-1", "model-1");
    expect(inDialog<HTMLTextAreaElement>('[data-testid="mem-persona-before"]')?.value).toBe(
      "Backend engineer",
    );

    // after 可编辑：改完再保存
    const after = inDialog<HTMLTextAreaElement>('[data-testid="mem-persona-after"]')!;
    after.value = "Edited profile";
    after.dispatchEvent(new Event("input"));
    await flushPromises();

    clickInDialog('[data-testid="mem-conv-apply"]');
    await flushPromises();

    expect(applyPersonaConsolidation).toHaveBeenCalledWith("Edited profile", "Backend engineer");
    wrapper.unmount();
  });

  it("用户档案有未保存修改时不允许整固（不覆盖正在编辑的内容）", async () => {
    const consolidatePersonaPreview = vi.fn();
    stubZen(createConversationBridge({ consolidatePersonaPreview }));
    const wrapper = await mountSection();

    await openTab(wrapper, "persona");
    await wrapper.get('[data-testid="mem-persona"]').setValue("Unsaved edit");
    await flushPromises();

    expect(
      wrapper.get('[data-testid="mem-persona-consolidate"]').attributes("disabled"),
    ).toBeDefined();
    expect(consolidatePersonaPreview).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("设置与导出统一入口：四类对象各自走对应的整固流程", async () => {
    const consolidatePreview = vi.fn().mockResolvedValue({
      ok: true,
      before: [note],
      after: [note],
      changedCount: 0,
    });
    const consolidateEpisodesPreview = vi.fn().mockResolvedValue(episodePreviewResult);
    const consolidatePersonaPreview = vi
      .fn()
      .mockResolvedValue({ ok: true, before: "Backend engineer", after: "Backend engineer" });
    stubZen(
      createConversationBridge({ consolidateEpisodesPreview, consolidatePersonaPreview }),
      // 备注整固挂在 memory 顶层（与 conversations 平级）
      { consolidatePreview },
    );
    const wrapper = await mountSection();
    await openTab(wrapper, "settings");

    const targetSelect = wrapper
      .findAllComponents(Select)
      .find((component) => component.find("#consolidate-target").exists())!;
    expect(targetSelect).toBeTruthy();
    const modelSelect = wrapper
      .findAllComponents(Select)
      .find((component) => component.find("#consolidate-unified-model").exists())!;
    modelSelect.vm.$emit("update:modelValue", JSON.stringify(["provider-1", "model-1"]));
    await flushPromises();

    // 关于我 · 用户习惯 / 设备备注 → 备注整固（scope 直传）
    for (const [target, scope] of [
      ["user", "user"],
      ["device", "device"],
    ] as const) {
      targetSelect.vm.$emit("update:modelValue", target);
      await flushPromises();
      await wrapper.get('[data-testid="mem-consolidate-start"]').trigger("click");
      await flushPromises();
      expect(consolidatePreview).toHaveBeenLastCalledWith(scope, "provider-1", "model-1");
      clickDialogCancel();
      await flushPromises();
    }

    // 对话记忆 / 用户档案 → 对话记忆整固
    for (const [target, spy] of [
      ["episodes", consolidateEpisodesPreview],
      ["persona", consolidatePersonaPreview],
    ] as const) {
      targetSelect.vm.$emit("update:modelValue", target);
      await flushPromises();
      await wrapper.get('[data-testid="mem-consolidate-start"]').trigger("click");
      await flushPromises();
      expect(spy).toHaveBeenLastCalledWith("provider-1", "model-1");
      clickInDialog('[data-testid="mem-conv-cancel"]');
      await flushPromises();
    }
    wrapper.unmount();
  });
});
