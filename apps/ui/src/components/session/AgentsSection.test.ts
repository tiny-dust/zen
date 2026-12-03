import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import AgentsSection from "@/components/session/AgentsSection.vue";
import { emptyTeamDraft, validateTeamDraft } from "@/components/session/team-draft";

import type { VueWrapper } from "@vue/test-utils";
import type { ExpertProfile, ExpertTeam } from "@zen/shared";

let pinia: ReturnType<typeof createPinia>;
let wrapper: VueWrapper | null = null;

function expert(id: string, name: string, scope: string): ExpertProfile {
  return { id, name, scope, instructions: "", model: null, enabled: true };
}

const EXPERTS = [
  expert("e1", "前端专家", "页面与组件实现"),
  expert("e2", "后端专家", "接口与数据模型"),
  expert("e3", "测试专家", "用例与验收"),
];

function team(patch: Partial<ExpertTeam> = {}): ExpertTeam {
  return {
    id: "team-1",
    name: "登录重构小组",
    memberIds: ["e1", "e2"],
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

interface StubOptions {
  teams?: ExpertTeam[];
  experts?: ExpertProfile[];
  save?: (rows: ExpertTeam[]) => Promise<ExpertTeam[]>;
  remove?: (id: string) => Promise<ExpertTeam[]>;
}

/** window.zen 桩：teams 列表/保存/删除按内存副本模拟主进程落盘语义 */
function stubZen(options: StubOptions = {}) {
  let stored = [...(options.teams ?? [])];
  const list = vi.fn(async () => [...stored]);
  const save = vi.fn(
    options.save ??
      (async (rows: ExpertTeam[]) => {
        stored = [...rows];
        return [...stored];
      }),
  );
  const remove = vi.fn(
    options.remove ??
      (async (id: string) => {
        stored = stored.filter((item) => item.id !== id);
        return [...stored];
      }),
  );
  const discussionList = vi.fn(async () => []);
  vi.stubGlobal("zen", {
    teams: { list, save, delete: remove },
    experts: {
      list: vi.fn(async () => options.experts ?? EXPERTS),
      save: vi.fn(async (rows: ExpertProfile[]) => rows),
      templates: vi.fn(async () => []),
    },
    discussions: { list: discussionList, onUpdated: vi.fn(() => vi.fn()) },
  });
  return { list, save, remove, discussionList };
}

async function mountSection(): Promise<VueWrapper> {
  wrapper = mount(AgentsSection, { attachTo: document.body });
  await flushPromises();
  return wrapper;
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

function setInputValue(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector);
  if (!input) {
    throw new Error(`找不到输入框 ${selector}`);
  }
  input.value = value;
  input.dispatchEvent(new Event("input"));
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

describe("AgentsSection 团队节", () => {
  it("没有团队时展示空态、说明与创建入口", async () => {
    stubZen({ teams: [] });
    await mountSection();

    const text = document.body.textContent ?? "";
    expect(text).toContain("还没有团队");
    expect(text).toContain("团队只定义分工，派活由主 Agent 完成；不扩大权限");
    expect(document.querySelector('[data-testid="team-create"]')).toBeTruthy();
    // 无子 Agent 时「子 Agent」节整体隐藏，团队节仍常驻
    expect(text).not.toContain("子 Agent");
  });

  it("渲染团队名、成员专家名与成员数，并提供编辑/删除入口", async () => {
    stubZen({ teams: [team()], experts: EXPERTS });
    await mountSection();

    const text = document.body.textContent ?? "";
    expect(text).toContain("登录重构小组");
    expect(text).toContain("前端专家 · 后端专家");
    expect(text).toContain("2 人");
    expect(document.querySelector('[aria-label="编辑团队 登录重构小组"]')).toBeTruthy();
    expect(document.querySelector('[aria-label="删除团队 登录重构小组"]')).toBeTruthy();
  });

  it("成员少于 2 人时拦截提交并提示当前人数", async () => {
    const { save } = stubZen({ teams: [], experts: EXPERTS });
    await mountSection();

    buttonByText("创建团队").click();
    await flushPromises();
    setInputValue("#team-name", "登录重构小组");
    await flushPromises();

    memberCheckboxes()[0]!.click();
    await flushPromises();
    buttonByText("保存").click();
    await flushPromises();

    expect(save).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("至少选择 2 位成员（当前 1 位）");
    // 弹窗保持打开、输入保留
    expect(document.querySelector<HTMLInputElement>("#team-name")?.value).toBe("登录重构小组");
  });

  it("名称为空时拦截提交", async () => {
    const { save } = stubZen({ teams: [], experts: EXPERTS });
    await mountSection();

    buttonByText("创建团队").click();
    await flushPromises();
    buttonByText("保存").click();
    await flushPromises();

    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("请填写团队名称");
  });

  it("后端拒绝重名时原样展示错误并保留表单", async () => {
    const { save } = stubZen({
      teams: [team()],
      experts: EXPERTS,
      save: async () => {
        throw new Error("专家团队无效：名称重复：登录重构小组");
      },
    });
    await mountSection();

    buttonByText("创建团队").click();
    await flushPromises();
    setInputValue("#team-name", "登录重构小组");
    await flushPromises();
    memberCheckboxes()[0]!.click();
    memberCheckboxes()[1]!.click();
    await flushPromises();
    buttonByText("保存").click();
    await flushPromises();

    expect(save).toHaveBeenCalledTimes(1);
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("名称重复：登录重构小组");
    expect(document.querySelector<HTMLInputElement>("#team-name")?.value).toBe("登录重构小组");
  });

  it("删除需二次确认，确认后调用 delete 并刷新列表", async () => {
    const { remove } = stubZen({ teams: [team()], experts: EXPERTS });
    await mountSection();

    document.querySelector<HTMLElement>('[aria-label="删除团队 登录重构小组"]')!.click();
    await flushPromises();
    expect(remove).not.toHaveBeenCalled();
    expect(wrapper!.findComponent(ConfirmDialog).props("open")).toBe(true);

    wrapper!.findComponent(ConfirmDialog).vm.$emit("confirm");
    await flushPromises();

    expect(remove).toHaveBeenCalledWith("team-1");
    expect(document.body.textContent ?? "").toContain("还没有团队");
  });

  it("保存成功后重新读取列表并展示新团队", async () => {
    const { list, save } = stubZen({ teams: [], experts: EXPERTS });
    await mountSection();

    buttonByText("创建团队").click();
    await flushPromises();
    setInputValue("#team-name", "发布小组");
    await flushPromises();
    memberCheckboxes()[0]!.click();
    memberCheckboxes()[1]!.click();
    await flushPromises();
    buttonByText("保存").click();
    await flushPromises();

    expect(save).toHaveBeenCalledTimes(1);
    const saved = save.mock.calls[0]![0] as ExpertTeam[];
    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toBe("发布小组");
    expect(saved[0]!.memberIds).toEqual(["e1", "e2"]);
    // 保存成功后强制重读（首次挂载 + 保存后各一次）
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent ?? "").toContain("发布小组");
  });
});

describe("AgentsSection 讨论节", () => {
  it("讨论节常驻并展示空态与发起入口", async () => {
    stubZen({ teams: [], experts: EXPERTS });
    await mountSection();

    const text = document.body.textContent ?? "";
    expect(text).toContain("讨论");
    expect(text).toContain("还没有讨论");
    expect(document.querySelector('[data-testid="discussion-create"]')).toBeTruthy();
  });
});

describe("团队草稿校验", () => {
  it("成员重复优先于人数不足提示", () => {
    const draft = { ...emptyTeamDraft(), name: "小组", memberIds: ["e1", "e1"] };
    expect(validateTeamDraft(draft)).toBe("membersDuplicate");
  });

  it("成员数与名称按顺序校验", () => {
    expect(validateTeamDraft(emptyTeamDraft())).toBe("name");
    expect(validateTeamDraft({ ...emptyTeamDraft(), name: "小组", memberIds: ["e1"] })).toBe(
      "membersTooFew",
    );
    expect(
      validateTeamDraft({
        ...emptyTeamDraft(),
        name: "小组",
        memberIds: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"],
      }),
    ).toBe("membersTooMany");
    expect(validateTeamDraft({ ...emptyTeamDraft(), name: "小组", memberIds: ["e1", "e2"] })).toBe("");
  });
});
