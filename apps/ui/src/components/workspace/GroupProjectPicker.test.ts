import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceProject, WorkspaceProjectOrganization } from "@vela/shared";
import WorkspaceProjectCatalog from "./WorkspaceProjectCatalog.vue";

function project(relativePath: string, name: string): WorkspaceProject {
  return { relativePath, name, path: "/workspace/" + relativePath, repositoryPath: "/workspace/tars",
    language: "TypeScript", framework: "Vue", pluginId: "vue-vite", icon: "vue", commands: [] };
}

const projects = [project("tars/apps/auth", "Login"), project("tars/apps/admin", "Admin"), project("tars/apps/admin/web", "Console")];
const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.unstubAllGlobals(); });

async function setup() {
  const pinia = createPinia();
  let saved: WorkspaceProjectOrganization = { revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true };
  const save = vi.fn(async (_id: string, draft: WorkspaceProjectOrganization) => {
    saved = { ...structuredClone(draft), revision: saved.revision + 1 };
    return { ok: true, value: saved };
  });
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({ projects, repositoryPaths: ["/workspace/tars"], truncated: false, scannedDirectories: 5 }),
    projectOrganization: async () => saved, saveProjectOrganization: save, projectPlugins: async () => [],
  } });
  const wrapper = mount(WorkspaceProjectCatalog, { props: { workspaceId: "work", workspaceRoot: "/workspace" }, global: { plugins: [pinia] } });
  cleanup.push(() => { wrapper.unmount(); disposePinia(pinia); });
  await flushPromises();
  const click = async (name: string) => { await wrapper.findAll("button").find(button => button.text() === name)!.trigger("click"); await flushPromises(); };
  await click("新建分组");
  await wrapper.get('[aria-label="新分组名称"]').setValue("Review");
  return { wrapper, click, save, selection: () => saved.groups[0]!.projectPaths };
}

it("keeps ancestors, restores disclosure state and creates a group with hidden selections in one write", async () => {
  const { wrapper, click, save, selection } = await setup();
  const picker = wrapper.get(".group-members");
  const search = picker.get('input[type="search"]');
  expect(picker.findAll('[role="checkbox"]')).toHaveLength(3);
  await picker.get('[aria-label="折叠 apps"]').trigger("click");
  expect(picker.findAll('[role="checkbox"]')).toHaveLength(0);
  await search.setValue("conSOLE");
  expect(picker.text()).toContain("Admin");
  expect(picker.text()).toContain("Console");
  expect(picker.text()).not.toContain("Login");
  await picker.get('[role="checkbox"][aria-label="Console"]').trigger("click");
  await search.setValue("apps\\auth");
  expect(picker.findAll('[role="checkbox"]')).toHaveLength(1);
  await picker.get('[role="checkbox"]').trigger("click");
  await search.setValue("nothing-here");
  expect(picker.findAll('[role="checkbox"]')).toHaveLength(0);
  expect(picker.text()).toContain("没有匹配的项目");
  expect(picker.text()).toContain("已选 2 项");
  await search.setValue("");
  expect(picker.get('[aria-label="展开 apps"]').attributes("aria-expanded")).toBe("false");
  expect(save).not.toHaveBeenCalled();
  await click("创建");
  expect(save).toHaveBeenCalledTimes(1);
  expect(selection()).toEqual(["tars/apps/admin/web", "tars/apps/auth"]);
  await click("管理项目");
  const edit = wrapper.get('[aria-label="Review 的项目"]');
  await edit.get('input[type="search"]').setValue("login");
  expect(edit.get('[role="checkbox"]').attributes("aria-checked")).toBe("true");
  await edit.get('[role="checkbox"]').trigger("click");
  await flushPromises();
  expect(selection()).toEqual(["tars/apps/admin/web"]);
});

it("drops pending edits on cancel or when switching workspaces", async () => {
  const { wrapper, click, save } = await setup();
  await wrapper.get('[role="checkbox"]').trigger("click");
  await click("取消");
  await click("新建分组");
  expect(wrapper.findAll('[aria-checked="true"]')).toHaveLength(0);
  expect((wrapper.get('[aria-label="新分组名称"]').element as HTMLInputElement).value).toBe("");
  await wrapper.get('[role="checkbox"]').trigger("click");
  await wrapper.setProps({ workspaceId: "other" });
  await flushPromises();
  expect(wrapper.find(".group-members").exists()).toBe(false);
  await click("新建分组");
  expect(wrapper.findAll('[aria-checked="true"]')).toHaveLength(0);
  expect(save).not.toHaveBeenCalled();
});

it("keeps the group name and checked projects after a rejected creation", async () => {
  const { wrapper, click, save, selection } = await setup();
  await wrapper.get('[aria-label="Login"][role="checkbox"]').trigger("click");
  save.mockRejectedValueOnce(new Error("Storage unavailable"));
  await click("创建");
  expect(wrapper.find('[role="alert"]').exists()).toBe(true);
  expect(wrapper.get('[aria-label="Login"][role="checkbox"]').attributes("aria-checked")).toBe("true");
  await click("创建");
  expect(selection()).toEqual(["tars/apps/auth"]);
});

it("places disclosure after the project checkbox or folder name", async () => {
  const { wrapper } = await setup();
  const rows = wrapper.findAll(".picker-row").filter(row => row.find(".picker-chevron").exists());
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.find(".picker-chevron").element.nextElementSibling).toBeNull();
    expect(row.find("span").element.compareDocumentPosition(row.get(".picker-chevron").element)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});
