import { mount } from "@vue/test-utils";
import { afterEach, expect, it } from "vitest";

import { i18n } from "@/locales";
import SessionSourceBadge from "./SessionSourceBadge.vue";
import type { SessionRecord } from "@vela/shared";

const session = {
  id: "demo", title: "飞书 · 自动任务", workspaceId: null, draft: "",
  pinned: false, archived: false, createdAt: 1, updatedAt: 1,
};

afterEach(() => { i18n.global.locale.value = "zh-CN"; });

it.each([
  ["lark", "飞书", "由飞书集成创建", "Lark", "Created by the Lark integration"],
  ["automation", "自动", "由自动任务创建", "Auto", "Created by an automated task"],
] as const)("%s 显示紧凑来源，语言随界面切换，改名或归档不改变来源", async (source, label, title, enLabel, enTitle) => {
  const view = mount(SessionSourceBadge, { props: { session: { ...session, source } } });
  const tag = view.get(`[data-session-source="${source}"]`);
  expect(tag.attributes("data-size")).toBe("compact");
  expect(tag.text()).toBe(label);
  expect(tag.attributes("title")).toBe(title);
  expect(tag.attributes("aria-label")).toBe(title);
  expect(view.find("button").exists()).toBe(false);
  i18n.global.locale.value = "en-US";
  await view.setProps({ session: { ...session, source, title: "Rename".repeat(50), archived: true } });
  expect(tag.text()).toBe(enLabel);
  expect(tag.attributes("title")).toBe(enTitle);
  view.unmount();
});

it("不从标题、草稿或未知来源猜测会话的创建方式", () => {
  for (const source of [undefined, "manual", "other"]) {
    const restored = { ...session, source, draft: "自动任务" } as SessionRecord;
    const view = mount(SessionSourceBadge, { props: { session: restored } });
    expect(view.find("[data-session-source]").exists()).toBe(false);
    expect(view.text()).toBe("");
    view.unmount();
  }
});
