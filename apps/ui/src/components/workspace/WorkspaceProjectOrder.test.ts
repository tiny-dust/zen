import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

import type { ManagedServiceInstance, WorkspaceProject } from "@vela/shared";
import { useManagedServicesStore } from "@/stores/managed-services";
import WorkspaceProjectCatalog from "./WorkspaceProjectCatalog.vue";
import { directoryProject, projectTree } from "./project-tree";

afterEach(() => { vi.unstubAllGlobals(); });

it("工作区外同名服务按完整路径区分，实例快照顺序变化时不换位", () => {
  const paths = ["/copies/a/api", "/copies/b/api"];
  const projects = paths.map(path => directoryProject(path, "/ws", "managed"));
  for (const snapshot of [projects, [...projects].reverse()]) {
    const nodes = projectTree(snapshot, [], "/ws", [], () => true);
    expect(nodes.map(node => node.project.path)).toEqual(paths);
  }
});

function project(relativePath: string): WorkspaceProject {
  const path = "/ws/" + relativePath;
  return {
    name: relativePath.split("/").at(-1)!, relativePath, path, repositoryPath: path,
    pluginId: "node", language: "JavaScript", framework: "Node", icon: "node",
    commands: ["dev", "build", "lint"].map(name => ({ name, command: "pnpm run " + name })),
  };
}

function instance(cwd: string, status: ManagedServiceInstance["status"], name = "dev"): ManagedServiceInstance {
  return {
    id: name, definitionId: name, workspaceId: "w", repositoryPath: cwd, cwd, name,
    command: "pnpm run " + name, status, ports: [8181], pids: [1], creatorSessionId: "s",
    consumers: ["s"], output: "", startedAt: 1, configurationKey: "1",
  };
}

async function render(paths: string[]) {
  const pinia = createPinia();
  const services = useManagedServicesStore(pinia);
  vi.stubGlobal("vela", { workspaceManagement: {
    projects: async () => ({
      projects: paths.map(project), truncated: false, scannedDirectories: paths.length,
      repositoryPaths: ["/ws/repo"],
      serviceCheckouts: ["one", "two"].map(branch => ({
        projectPath: "/ws/repo/web", path: "/copies/" + branch, root: "/copies/" + branch, branch,
      })),
    }),
    projectPlugins: async () => [],
    projectOrganization: async () => ({
      revision: 1, otherCollapsed: true, pinnedProjectPaths: ["zoo"],
      groups: [{ id: "apps", name: "Apps", projectPaths: paths, pinned: false, collapsed: false }],
    }),
  } });
  const wrapper = mount(WorkspaceProjectCatalog, {
    props: { workspaceId: "w", workspaceRoot: "/ws" }, global: { plugins: [pinia] },
  });
  await flushPromises();
  return { wrapper, services, dispose: () => { wrapper.unmount(); disposePinia(pinia); } };
}

it("工作树服务启动、就绪和退出只更新状态，保留置顶、父仓、同级项目及工作树的顺序", async () => {
  const { wrapper, services, dispose } = await render(["repo/web", "auth", "repo/api", "zoo"]);
  try {
    await wrapper.get('[aria-label="展开 web"]').trigger("click");
    await wrapper.get(".checkout-list .disclosure-trigger").trigger("click");
    const cards = () => wrapper.findAll(".project-heading strong").map(item => item.text());
    const copies = () => wrapper.findAll(".checkout-identity strong").map(item => item.text());
    expect(cards()).toEqual(["zoo", "auth", "repo", "api", "web"]);
    expect(copies()).toEqual(["one", "two"]);
    for (const status of ["starting", "ready", "exited"] as const) {
      services.instances = [instance("/copies/two", status)];
      await flushPromises();
      expect(cards()).toEqual(["zoo", "auth", "repo", "api", "web"]);
      expect(copies()).toEqual(["one", "two"]);
      expect(wrapper.find(".project-live-branch").exists()).toBe(status === "ready");
      expect(wrapper.find(".project-active").exists()).toBe(status === "ready");
    }
  } finally {
    dispose();
  }
});

it("工具脚本启动和退出时保持原分组、顺序和日志入口", async () => {
  const { wrapper, services, dispose } = await render(["auth"]);
  try {
    const tools = () => wrapper.findAll(".tools-grid .task-command").map(item => item.text());
    expect(tools()).toEqual(["build", "lint"]);
    for (const status of ["starting", "ready", "exited"] as const) {
      services.instances = [instance("/ws/auth", status, "lint")];
      await flushPromises();
      expect(tools()).toEqual(["build", "lint"]);
      expect(wrapper.find(".tools-grid .script-logs").exists()).toBe(true);
    }
  } finally {
    dispose();
  }
});
