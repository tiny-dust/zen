import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DiscussionSection from "@/components/session/DiscussionSection.vue";
import {
  emptyDiscussionDraft,
  groupPostsByRound,
  toDiscussionSummary,
  validateDiscussionDraft,
} from "@/components/session/discussion-draft";

import type { VueWrapper } from "@vue/test-utils";
import type {
  CreateDiscussionInput,
  Discussion,
  DiscussionConclusion,
  DiscussionPost,
  DiscussionSummary,
  ExpertProfile,
} from "@zen/shared";

const SID = "s1";

let pinia: ReturnType<typeof createPinia>;
let wrapper: VueWrapper | null = null;

const EXPERTS: ExpertProfile[] = [
  { id: "e1", name: "前端专家", scope: "页面与组件", instructions: "", model: null, enabled: true },
  { id: "e2", name: "后端专家", scope: "接口与数据", instructions: "", model: null, enabled: true },
  { id: "e3", name: "测试专家", scope: "用例与验收", instructions: "", model: null, enabled: false },
];

function post(patch: Partial<DiscussionPost> = {}): DiscussionPost {
  return {
    id: "p1",
    round: 1,
    memberId: "e1",
    memberName: "前端专家",
    status: "ok",
    text: "建议抽出 composable",
    createdAt: 1_700_000_000_000,
    ...patch,
  };
}

function conclusion(patch: Partial<DiscussionConclusion> = {}): DiscussionConclusion {
  return {
    consensus: ["先补 composable 再改页面"],
    disagreements: [
      { topic: "是否拆分 store", positions: [{ memberName: "后端专家", stance: "先不拆" }] },
    ],
    actions: ["补一个组件测试"],
    openQuestions: ["移动端要不要同步"],
    participation: {
      present: [{ memberId: "e1", memberName: "前端专家", posts: 2 }],
      absent: [{ memberId: "e2", memberName: "后端专家", reason: "模型超时" }],
    },
    coveredRounds: 2,
    createdAt: 1_700_000_000_000,
    ...patch,
  };
}

function summary(patch: Partial<DiscussionSummary> = {}): DiscussionSummary {
  return {
    id: "d1",
    sessionId: SID,
    topic: "登录重构方案",
    status: "running",
    hostId: "e1",
    hostName: "前端专家",
    members: [
      { id: "e1", name: "前端专家" },
      { id: "e2", name: "后端专家" },
    ],
    rounds: 2,
    completedRounds: 1,
    postCount: 2,
    failedPostCount: 1,
    conclusion: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...patch,
  };
}

function discussion(patch: Partial<Discussion> = {}): Discussion {
  return {
    id: "d1",
    sessionId: SID,
    topic: "登录重构方案",
    status: "running",
    hostId: "e1",
    members: [
      { id: "e1", name: "前端专家" },
      { id: "e2", name: "后端专家" },
    ],
    rounds: 2,
    completedRounds: 1,
    generation: 1,
    posts: [post()],
    conclusion: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...patch,
  };
}

interface StubOptions {
  summaries?: DiscussionSummary[];
  details?: Record<string, Discussion>;
  create?: (input: CreateDiscussionInput) => Promise<Discussion>;
  cancel?: (id: string) => Promise<Discussion>;
  finish?: (id: string) => Promise<Discussion>;
  retrySummary?: (id: string) => Promise<Discussion>;
}

/** window.zen 桩：讨论接口按内存数据模拟主进程，另带 experts / workspace / tasks 供子组件用 */
function stubZen(options: StubOptions = {}) {
  const list = vi.fn(async () => [...(options.summaries ?? [])]);
  const get = vi.fn(async (id: string) => options.details?.[id] ?? null);
  const created = vi.fn(
    options.create ??
      (async (input: CreateDiscussionInput) =>
        discussion({ id: "d-new", topic: input.topic, status: "running" })),
  );
  const cancel = vi.fn(
    options.cancel ??
      (async (id: string) => ({ ...(options.details?.[id] ?? discussion({ id })), status: "cancelled" })),
  );
  const finish = vi.fn(
    options.finish ??
      (async (id: string) => ({
        ...(options.details?.[id] ?? discussion({ id })),
        status: "summarizing",
      })),
  );
  const retrySummary = vi.fn(
    options.retrySummary ??
      (async (id: string) => ({
        ...(options.details?.[id] ?? discussion({ id })),
        status: "summarizing",
      })),
  );
  const tasksCreate = vi.fn(async () => ({ id: "t1" }));
  let handler: ((value: DiscussionSummary) => void) | null = null;
  const unsubscribe = vi.fn(() => {
    handler = null;
  });
  const onUpdated = vi.fn((cb: (value: DiscussionSummary) => void) => {
    handler = cb;
    return unsubscribe;
  });

  vi.stubGlobal("zen", {
    discussions: { create: created, list, get, cancel, finish, retrySummary, onUpdated },
    experts: { list: vi.fn(async () => EXPERTS), save: vi.fn(async (rows) => rows), templates: vi.fn(async () => []) },
    workspace: { list: vi.fn(async () => []) },
    tasks: { create: tasksCreate },
  });

  return {
    list,
    get,
    created,
    cancel,
    finish,
    retrySummary,
    tasksCreate,
    onUpdated,
    unsubscribe,
    emit: (value: DiscussionSummary) => handler?.(value),
  };
}

async function mountSection(): Promise<VueWrapper> {
  wrapper = mount(DiscussionSection, { props: { sessionId: SID }, attachTo: document.body });
  await flushPromises();
  return wrapper;
}

function byTestId(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

function clickTestId(id: string) {
  const element = byTestId(id);
  if (!element) {
    throw new Error(`找不到 ${id}`);
  }
  element.click();
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(text),
  );
  if (!found) {
    throw new Error(`找不到文案含「${text}」的按钮`);
  }
  return found;
}

function memberCheckboxes(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="checkbox"]')];
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  disposePinia(pinia);
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("DiscussionSection 讨论节", () => {
  it("没有讨论时展示空态与发起入口，并订阅状态更新", async () => {
    const stub = stubZen({ summaries: [] });
    await mountSection();

    const text = document.body.textContent ?? "";
    expect(text).toContain("还没有讨论");
    // 节说明走悬浮提示（原生 title），不占面板正文
    expect(document.querySelector('[title*="成员只讨论"]')).toBeTruthy();
    expect(byTestId("discussion-create")).toBeTruthy();
    expect(stub.list).toHaveBeenCalledWith(SID);
    expect(stub.onUpdated).toHaveBeenCalledTimes(1);
  });

  it("列出议题、成员数、轮次进度与状态徽标", async () => {
    stubZen({
      summaries: [
        summary({ id: "d1", topic: "登录重构方案", status: "running", completedRounds: 1, rounds: 2 }),
        summary({ id: "d2", topic: "埋点方案", status: "completed", completedRounds: 3, rounds: 3 }),
      ],
    });
    await mountSection();

    const text = document.body.textContent ?? "";
    expect(text).toContain("登录重构方案");
    expect(text).toContain("埋点方案");
    expect(text).toContain("2 人 · 第 1/2 轮");
    expect(text).toContain("进行中");
    expect(text).toContain("已完成");
  });

  it("议题为空时不发请求并提示", async () => {
    const stub = stubZen({ summaries: [] });
    await mountSection();

    clickTestId("discussion-create");
    await flushPromises();

    memberCheckboxes()[0]!.click();
    memberCheckboxes()[1]!.click();
    await flushPromises();

    clickTestId("discussion-submit");
    await flushPromises();

    expect(stub.created).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("请填写讨论议题");
  });

  it("成员不足 2 人时不发请求并提示当前人数", async () => {
    const stub = stubZen({ summaries: [] });
    await mountSection();

    clickTestId("discussion-create");
    await flushPromises();

    const textarea = document.querySelector<HTMLTextAreaElement>("#discussion-topic");
    expect(textarea).toBeTruthy();
    textarea!.value = "要不要拆 store";
    textarea!.dispatchEvent(new Event("input"));
    memberCheckboxes()[0]!.click();
    await flushPromises();

    clickTestId("discussion-submit");
    await flushPromises();

    expect(stub.created).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "至少选择 2 位成员（当前 1 位）",
    );
  });

  it("校验通过后按所选成员/主持人/轮次发起讨论，并把新讨论展开", async () => {
    const stub = stubZen({ summaries: [], details: { "d-new": discussion({ id: "d-new" }) } });
    await mountSection();

    clickTestId("discussion-create");
    await flushPromises();

    const textarea = document.querySelector<HTMLTextAreaElement>("#discussion-topic")!;
    textarea.value = "登录重构要不要拆 store";
    textarea.dispatchEvent(new Event("input"));
    memberCheckboxes()[0]!.click();
    memberCheckboxes()[1]!.click();
    await flushPromises();
    // 第 2 位专家设为主持人
    const hostButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('button[aria-label*="为主持人"]'),
    ];
    hostButtons[1]!.click();
    await flushPromises();
    buttonByText("3 轮").click();
    await flushPromises();

    clickTestId("discussion-submit");
    await flushPromises();

    expect(stub.created).toHaveBeenCalledTimes(1);
    expect(stub.created.mock.calls[0]![0]).toMatchObject({
      sessionId: SID,
      topic: "登录重构要不要拆 store",
      memberIds: ["e1", "e2"],
      hostId: "e2",
      rounds: 3,
    });
    // 新讨论直接展开（用 create 返回的整场，不再多拉一次）
    expect(byTestId("discussion-detail")).toBeTruthy();
    expect(document.body.textContent ?? "").toContain("登录重构要不要拆 store");
  });

  it("展开进行中的讨论：逐轮发言、失败原因，并可取消 / 提前结束", async () => {
    const stub = stubZen({
      summaries: [summary()],
      details: {
        d1: discussion({
          posts: [
            post({ id: "p1", round: 1, text: "建议抽出 composable" }),
            post({
              id: "p2",
              round: 1,
              memberId: "e2",
              memberName: "后端专家",
              status: "failed",
              text: "",
              error: "模型超时",
            }),
          ],
        }),
      },
    });
    await mountSection();

    clickTestId("discussion-row-d1");
    await flushPromises();

    const text = document.body.textContent ?? "";
    expect(text).toContain("第 1 轮");
    expect(text).toContain("建议抽出 composable");
    expect(text).toContain("发言失败：模型超时");

    clickTestId("discussion-finish");
    await flushPromises();
    expect(stub.finish).toHaveBeenCalledWith("d1");

    clickTestId("discussion-cancel");
    await flushPromises();
    expect(stub.cancel).toHaveBeenCalledWith("d1");
  });

  it("尚未有成功发言时不显示「提前结束并总结」", async () => {
    stubZen({
      summaries: [summary({ status: "running", postCount: 1 })],
      details: {
        d1: discussion({
          posts: [post({ status: "failed", text: "", error: "限流" })],
        }),
      },
    });
    await mountSection();

    clickTestId("discussion-row-d1");
    await flushPromises();

    expect(byTestId("discussion-finish")).toBeNull();
    expect(byTestId("discussion-cancel")).toBeTruthy();
  });

  it("结论卡渲染共识/分歧/建议动作/未决问题/参与情况，并可转任务", async () => {
    const stub = stubZen({
      summaries: [summary({ status: "completed", conclusion: conclusion() })],
      details: {
        d1: discussion({ status: "completed", completedRounds: 2, conclusion: conclusion() }),
      },
    });
    await mountSection();

    clickTestId("discussion-row-d1");
    await flushPromises();

    const text = document.body.textContent ?? "";
    expect(text).toContain("共识");
    expect(text).toContain("先补 composable 再改页面");
    expect(text).toContain("分歧");
    expect(text).toContain("后端专家：先不拆");
    expect(text).toContain("建议动作");
    expect(text).toContain("补一个组件测试");
    expect(text).toContain("未决问题");
    expect(text).toContain("移动端要不要同步");
    expect(text).toContain("参与情况");
    expect(text).toContain("前端专家（2 条发言）");
    expect(text).toContain("缺席 后端专家（模型超时）");

    clickTestId("discussion-to-task");
    await flushPromises();

    // 打开既有任务表单并预填结论，不创建、不启动
    expect(byTestId("task-form")).toBeTruthy();
    const titleInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="本周 PR"]',
    );
    expect(titleInput?.value).toBe("登录重构方案");
    const goal = [...document.querySelectorAll<HTMLTextAreaElement>("textarea")].find((item) =>
      (item.value ?? "").includes("议题：登录重构方案"),
    );
    expect(goal).toBeTruthy();
    expect(goal!.value).toContain("先补 composable 再改页面");
    // 来源会话已预填：公共区提示（origin-hint）不出现
    expect(document.querySelector('[data-testid="task-form-origin-hint"]')).toBeNull();
    expect(stub.tasksCreate).not.toHaveBeenCalled();
  });

  it("总结失败时提供重试，失败原因原样展示", async () => {
    const stub = stubZen({
      summaries: [summary({ status: "summary_failed", error: "模型返回为空" })],
      details: { d1: discussion({ status: "summary_failed", error: "模型返回为空" }) },
    });
    await mountSection();

    clickTestId("discussion-row-d1");
    await flushPromises();
    expect(document.body.textContent ?? "").toContain("总结失败：模型返回为空");

    clickTestId("discussion-retry");
    await flushPromises();
    expect(stub.retrySummary).toHaveBeenCalledWith("d1");

    // 重试返回 summarizing：状态推给列表
    expect(document.body.textContent ?? "").toContain("总结中");
  });

  it("中断的讨论提示未完成且不提供重试，状态更新只认真实会话", async () => {
    const stub = stubZen({
      summaries: [summary({ id: "d1", status: "interrupted" })],
      details: { d1: discussion({ id: "d1", status: "interrupted" }) },
    });
    await mountSection();

    clickTestId("discussion-row-d1");
    await flushPromises();
    expect(document.body.textContent ?? "").toContain("上次讨论未完成");
    expect(byTestId("discussion-retry")).toBeNull();

    // 别的会话的推送不落到本会话列表
    stub.emit(summary({ id: "d9", sessionId: "other", topic: "别的会话的讨论" }));
    await flushPromises();
    expect(document.body.textContent ?? "").not.toContain("别的会话的讨论");

    // 本会话的推送插入列表顶部
    stub.emit(summary({ id: "d2", topic: "新推送的讨论", status: "completed" }));
    await flushPromises();
    expect(document.body.textContent ?? "").toContain("新推送的讨论");
  });

  it("卸载时退订状态更新", async () => {
    const stub = stubZen({ summaries: [] });
    await mountSection();
    wrapper!.unmount();
    wrapper = null;
    expect(stub.unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("讨论草稿校验与派生逻辑", () => {
  it("按议题 → 人数 → 主持人 → 轮次的顺序报第一个问题", () => {
    expect(validateDiscussionDraft(emptyDiscussionDraft())).toBe("topic");
    expect(
      validateDiscussionDraft({ topic: "议题", memberIds: ["e1"], hostId: "e1", rounds: 2 }),
    ).toBe("membersTooFew");
    expect(
      validateDiscussionDraft({ topic: "议题", memberIds: ["e1", "e2"], hostId: "", rounds: 2 }),
    ).toBe("hostMissing");
    expect(
      validateDiscussionDraft({ topic: "议题", memberIds: ["e1", "e2"], hostId: "e3", rounds: 2 }),
    ).toBe("hostNotMember");
    expect(
      validateDiscussionDraft({ topic: "议题", memberIds: ["e1", "e2"], hostId: "e1", rounds: 4 }),
    ).toBe("rounds");
    expect(
      validateDiscussionDraft({ topic: "议题", memberIds: ["e1", "e1"], hostId: "e1", rounds: 2 }),
    ).toBe("membersDuplicate");
    expect(
      validateDiscussionDraft({ topic: "议题", memberIds: ["e1", "e2"], hostId: "e1", rounds: 2 }),
    ).toBe("");
  });

  it("发言按轮分组、升序，失败发言也保留", () => {
    const rounds = groupPostsByRound([
      post({ id: "p3", round: 2 }),
      post({ id: "p1", round: 1 }),
      post({ id: "p2", round: 1, status: "failed" }),
    ]);
    expect(rounds.map((item) => item.round)).toEqual([1, 2]);
    expect(rounds[0]!.posts.map((item) => item.id)).toEqual(["p1", "p2"]);
  });

  it("完整讨论转摘要时统计失败发言与主持人名", () => {
    const result = toDiscussionSummary(
      discussion({
        posts: [post({ id: "p1" }), post({ id: "p2", status: "failed" })],
      }),
    );
    expect(result.postCount).toBe(2);
    expect(result.failedPostCount).toBe(1);
    expect(result.hostName).toBe("前端专家");
    expect(result.sessionId).toBe(SID);
  });
});
