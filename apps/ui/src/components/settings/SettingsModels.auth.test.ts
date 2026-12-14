import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";

import SettingsModels from "@/components/settings/SettingsModels.vue";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useModelsStore } from "@/stores/models";

import type { FetchModelsResult, ModelCapabilities, ProviderAuthMode, ProviderSummary } from "@vela/shared";

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Codex 账号新增入口", () => {
  it("创建账号供应商并进入手动回调登录页面", async () => {
    const provider: ProviderSummary = {
      id: "codex-account",
      name: "Codex",
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      authMode: "chatgpt-oauth",
      enabled: true,
      hasApiKey: false,
      apiKeyMask: "",
      models: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const addProvider = vi.fn().mockResolvedValue(provider);
    const chatgptLogin = vi.fn();
    vi.stubGlobal("vela", { models: {
      addProvider,
      chatgptLogin,
      list: vi.fn().mockResolvedValue([provider]),
      selection: vi.fn().mockResolvedValue({ providerId: null, modelId: null }),
    } });
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(SettingsModels, { global: { plugins: [pinia] }, attachTo: document.body });
    await wrapper.find('[data-slot="dropdown-menu-trigger"]').trigger("click");
    await flushPromises();
    const accountItem = wrapper.findAllComponents(DropdownMenuItem)
      .find((item) => item.text().includes("ChatGPT 账号"));
    expect(accountItem).toBeTruthy();

    accountItem!.vm.$emit("select");
    await flushPromises();

    expect(addProvider).toHaveBeenCalledWith({
      name: "Codex",
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      authMode: "chatgpt-oauth",
    });
    expect(chatgptLogin).not.toHaveBeenCalled();
    expect(useModelsStore().activeProviderId).toBe(provider.id);
    expect(wrapper.findComponent({ name: "ProviderDetail" }).exists()).toBe(true);
    expect(wrapper.text()).toContain("打开浏览器授权");
    expect(wrapper.text()).not.toContain("自动回调登录");
    wrapper.unmount();
  });
});

describe("刷新模型时切换供应商", () => {
  function createProvider(id: string, authMode: ProviderAuthMode): ProviderSummary {
    return {
      id,
      name: id,
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      authMode,
      enabled: true,
      hasApiKey: false,
      apiKeyMask: "",
      models: [{
        id: "gpt-existing",
        name: "用户命名",
        enabled: false,
        custom: true,
        capabilities: { reasoning: false, contextWindow: 12345 },
      }],
      createdAt: 1,
      updatedAt: 1,
    };
  }

  function mountModels(providerList: ProviderSummary[], fetchFromProvider: (id: string) => Promise<FetchModelsResult>) {
    const addModels = vi.fn(async (input: { providerId: string; models: Array<{ id: string; name?: string; enabled?: boolean; custom?: boolean; capabilities?: ModelCapabilities }> }) => {
      const provider = providerList.find((item) => item.id === input.providerId);
      if (!provider) throw new Error("供应商不存在");
      for (const model of input.models) {
        provider.models = provider.models.filter((item) => item.id !== model.id);
        provider.models.push({
          id: model.id,
          name: model.name ?? model.id,
          enabled: model.enabled ?? true,
          custom: model.custom,
          capabilities: model.capabilities,
        });
      }
      return provider;
    });
    const list = vi.fn(async () => structuredClone(providerList));
    vi.stubGlobal("vela", { models: {
      fetchFromProvider,
      addModels,
      list,
      selection: vi.fn().mockResolvedValue({ providerId: null, modelId: null }),
      chatgptStatus: vi.fn().mockResolvedValue({ loggedIn: false, expiresAt: 0 }),
    } });
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useModelsStore();
    store.providers = structuredClone(providerList);
    store.setActiveProvider(providerList[0]?.id ?? null);
    const wrapper = mount(SettingsModels, {
      global: { plugins: [pinia], stubs: { CodexUsagePanel: true } },
      attachTo: document.body,
    });
    return { wrapper, store, addModels, list };
  }

  it.each<ProviderAuthMode>(["chatgpt-oauth", "api-key"])(
    "API Key 刷新期间切到 %s，仍只向原供应商添加缺失模型",
    async (nextAuthMode) => {
      const original = createProvider("original-api", "api-key");
      const next = createProvider("next-provider", nextAuthMode);
      next.models = [{ id: "gpt-6.2", name: "其他供应商的模型", enabled: true }];
      let resolveFetch!: (result: FetchModelsResult) => void;
      const pending = new Promise<FetchModelsResult>((resolve) => { resolveFetch = resolve; });
      const fetchFromProvider = vi.fn().mockReturnValue(pending);
      const { wrapper, store, addModels } = mountModels([original, next], fetchFromProvider);

      await wrapper.get('[aria-label="刷新模型"]').trigger("click");
      await wrapper.get('[title="next-provider"]').trigger("click");
      resolveFetch({
        models: [
          { id: "gpt-existing", name: "远端名称" },
          { id: "gpt-6.2", name: "GPT-6.2" },
        ],
        fetchedAt: 2,
      });
      await flushPromises();

      expect(fetchFromProvider).toHaveBeenCalledWith(original.id);
      expect(addModels).toHaveBeenCalledTimes(1);
      expect(addModels).toHaveBeenCalledWith({
        providerId: original.id,
        models: [expect.objectContaining({
          id: "gpt-6.2",
          enabled: true,
          custom: false,
        })],
      });
      expect(store.providers.find((item) => item.id === original.id)?.models[0])
        .toEqual(original.models[0]);
      expect(store.activeProviderId).toBe(next.id);
      expect(store.activeProvider?.models).toEqual(next.models);
      await wrapper.get('[title="original-api"]').trigger("click");
      expect(wrapper.get("ul").text()).toContain("GPT-6.2");
      expect(wrapper.get("ul").text()).toContain("用户命名");
      wrapper.unmount();
    },
  );

  it("OAuth 刷新期间切到 API Key，不重复添加已同步模型，切回显示新 gpt-6.2", async () => {
    const original = createProvider("original-oauth", "chatgpt-oauth");
    const existing = structuredClone(original.models[0]);
    const next = createProvider("next-api", "api-key");
    next.models = [];
    let resolveFetch!: (result: FetchModelsResult) => void;
    const pending = new Promise<FetchModelsResult>((resolve) => { resolveFetch = resolve; });
    const fetchFromProvider = vi.fn().mockReturnValue(pending);
    const { wrapper, store, addModels, list } = mountModels([original, next], fetchFromProvider);

    await wrapper.get('[aria-label="刷新模型"]').trigger("click");
    await wrapper.get('[title="next-api"]').trigger("click");
    original.models.push({ id: "gpt-6.2", name: "GPT-6.2", enabled: true });
    resolveFetch({
      models: [
        { id: "gpt-existing", name: "远端名称" },
        { id: "gpt-6.2", name: "GPT-6.2" },
      ],
      fetchedAt: 2,
    });
    await flushPromises();

    expect(fetchFromProvider).toHaveBeenCalledWith(original.id);
    expect(addModels).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
    expect(store.providers.find((item) => item.id === original.id)?.models[0]).toEqual(existing);
    expect(store.activeProviderId).toBe(next.id);
    expect(store.activeProvider?.models).toEqual([]);
    await wrapper.get('[title="original-oauth"]').trigger("click");
    expect(wrapper.get("ul").text()).toContain("GPT-6.2");
    expect(wrapper.get("ul").text()).toContain("用户命名");
    wrapper.unmount();
  });

  it.each<ProviderAuthMode>(["api-key", "chatgpt-oauth"])(
    "%s 刷新失败保留现有列表、用户设置与错误提示",
    async (authMode) => {
      const provider = createProvider("failed-provider", authMode);
      const existing = structuredClone(provider.models);
      const fetchFromProvider = vi.fn().mockRejectedValue(new Error("刷新失败，请重试"));
      const { wrapper, store, addModels, list } = mountModels([provider], fetchFromProvider);

      await wrapper.get('[aria-label="刷新模型"]').trigger("click");
      await flushPromises();

      expect(store.activeProvider?.models).toEqual(existing);
      expect(wrapper.get("ul").text()).toContain("用户命名");
      expect(wrapper.get('[role="alert"]').text()).toBe("刷新失败，请重试");
      expect(addModels).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(store.fetching).toBe(false);
      wrapper.unmount();
    },
  );
});
