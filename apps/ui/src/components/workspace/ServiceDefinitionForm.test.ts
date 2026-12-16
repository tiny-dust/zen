import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import ServiceDefinitionForm from "./ServiceDefinitionForm.vue";

it("requires renewed trust after editing a previously trusted command", async () => {
  const wrapper = mount(ServiceDefinitionForm, { props: {
    workspaceId: "workspace", workspaceRoot: "/workspace", repositories: [], definitions: [], pending: false,
    definition: { id: "auth", workspaceId: "workspace", workspaceRoot: "/workspace", repositoryPath: "/workspace/auth", name: "Auth", command: "node auth.js", ports: [3000], dependencies: [], sourcePolicy: "runtime", trusted: true },
  } });
  await wrapper.find("textarea").setValue("node generate.js");
  await wrapper.find("form").trigger("submit");
  expect(wrapper.emitted("save")).toBeUndefined();
  expect(wrapper.find('[role="alert"]').exists()).toBe(true);
  wrapper.unmount();
});

it("saves explicit policy, dependency and health configuration", async () => {
  const wrapper = mount(ServiceDefinitionForm, { props: {
    workspaceId: "workspace", workspaceRoot: "/workspace", repositories: [], definitions: [], pending: false,
    definition: { id: "auth", workspaceId: "workspace", workspaceRoot: "/workspace", repositoryPath: "/workspace/auth", name: "Auth", command: "node auth.js", ports: [3000], dependencies: ["db"], sourcePolicy: "codegen", trusted: true, health: { type: "tcp", port: 3000, timeoutMs: 1000 } },
  } });
  await wrapper.find("form").trigger("submit");
  expect(() => structuredClone(wrapper.emitted("save")?.[0]?.[0])).not.toThrow();
  expect(wrapper.emitted("save")?.[0]?.[0]).toMatchObject({ repositoryPath: "/workspace/auth", dependencies: ["db"], sourcePolicy: "codegen", trusted: true, health: { type: "tcp", port: 3000, timeoutMs: 1000 } });
  wrapper.unmount();
});

it("keeps the cold-start default when saving a recipe without an explicit timeout", async () => {
  const wrapper = mount(ServiceDefinitionForm, { props: {
    workspaceId: "workspace", workspaceRoot: "/workspace", repositories: [], definitions: [], pending: false,
    definition: { id: "api", workspaceId: "workspace", workspaceRoot: "/workspace", repositoryPath: "/workspace/api", name: "API", command: "mvn spring-boot:run", ports: [8080], dependencies: [], sourcePolicy: "runtime", trusted: true, health: { type: "tcp", port: 8080 } },
  } });
  await wrapper.get("form").trigger("submit");
  expect(wrapper.emitted("save")?.[0]?.[0]).toMatchObject({ health: { timeoutMs: 60000 } });
  wrapper.unmount();
});
