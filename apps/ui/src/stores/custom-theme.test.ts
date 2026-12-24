import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { nextTick } from "vue";
import { useAppTheme } from "@/composables/useAppTheme";
import { useSettingsStore } from "./settings";

import { DEFAULT_SHORTCUTS, MAX_CUSTOM_THEMES_PER_SETTINGS, type AppSettings, type CustomTheme } from "@vela/shared";

const THEME: CustomTheme = {
  id: "abc12345",
  name: { zh: "暖夜", en: "Warm night" },
  base: "dark",
  seeds: { accent: "#e98a4f", background: "#1d1512", surface: "#271c17", text: "#f6ece4" },
};

function base(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    shortcuts: [],
    updateFeedUrl: null,
    codeTheme: "github",
    theme: "light",
    customThemes: [],
    accentColor: "nomi",
    themeImage: { id: "", enabled: false, blur: 0, dim: 0.45 },
    locale: "zh-CN",
    displayAccount: "auto",
    planModel: null,
    actModel: null,
    ...overrides,
  };
}

/** 只实现本测试用到的 settings.set：把入参合并回内存并原样返回 */
function stubZen(initial: AppSettings, pack?: { pack?: CustomTheme }) {
  let state = initial;
  (window as unknown as { vela: unknown }).vela = {
    settings: {
      get: async () => state,
      set: async (partial: Partial<AppSettings>) => {
        state = { ...state, ...structuredClone(partial) };
        return state;
      },
      onChanged: () => () => undefined,
    },
    themePack: {
      import: async () => (pack?.pack ? { ok: true, pack: { ...pack.pack, id: undefined } } : { ok: false, error: "pack-invalid" }),
      export: async (theme: CustomTheme) => ({ ok: structuredClone(theme).id === theme.id }),
    },
  };
  return () => state;
}

describe("自定义主题 store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  it("保留其他主题、导出当前主题与修改单条快捷键时，桥接数据均可结构化克隆", async () => {
    const read = stubZen(base({ customThemes: [THEME], shortcuts: DEFAULT_SHORTCUTS }));
    const store = useSettingsStore();
    const stop = store.bootstrap();
    await Promise.resolve();
    await store.saveCustomTheme({ ...THEME, id: "abc12346" });
    expect(read().customThemes).toHaveLength(2);
    expect((await store.exportThemePack(THEME.id)).ok).toBe(true);
    await store.deleteCustomTheme("abc12346");
    expect(read().customThemes).toHaveLength(1);
    await store.updateShortcut(DEFAULT_SHORTCUTS[0]!.id, "Ctrl+Shift+U");
    expect(read().shortcuts[0]?.key).toContain("U");
    stop();
  });

  it("主题数量到达上限时拒绝新增和导入，仍能更新已有主题", async () => {
    const customThemes = Array.from({ length: MAX_CUSTOM_THEMES_PER_SETTINGS }, (_, index) => ({
      ...THEME, id: `customid${index}`,
    }));
    const read = stubZen(base({ customThemes }), { pack: THEME });
    const store = useSettingsStore();
    const stop = store.bootstrap();
    await Promise.resolve();
    await expect(store.saveCustomTheme(THEME)).rejects.toThrow();
    expect((await store.importThemePack()).ok).toBe(false);
    await store.saveCustomTheme({ ...THEME, id: customThemes[0]!.id, name: { zh: "改名", en: "New" } });
    expect(read().customThemes[0]?.name.zh).toBe("改名");
    stop();
  });

  it("用量设置深链接指向用量页", () => {
    const original = location.hash;
    try {
      location.hash = "#settings/usage";
      const store = useSettingsStore();
      store.syncFromHash();
      expect(store.activeTab).toBe("usage");
    } finally {
      location.hash = original;
    }
  });

  it("删除当前正在用的主题时先退回预设", async () => {
    const read = stubZen(base({ theme: "custom:abc12345", customThemes: [THEME] }));
    const store = useSettingsStore();
    await store.bootstrap();
    await store.deleteCustomTheme("abc12345");

    const state = read();
    expect(state.customThemes).toHaveLength(0);
    expect(state.theme).toBe("light");
  });

  it("删除非当前主题不动主题选择", async () => {
    const read = stubZen(base({ theme: "dark", customThemes: [THEME] }));
    const store = useSettingsStore();
    await store.bootstrap();
    await store.deleteCustomTheme("abc12345");

    const state = read();
    expect(state.customThemes).toHaveLength(0);
    expect(state.theme).toBe("dark");
  });

  it("导入主题包会给新主题分配独立 id 并保存", async () => {
    const read = stubZen(base(), { pack: { ...THEME, id: undefined } as unknown as CustomTheme });
    const store = useSettingsStore();
    await store.bootstrap();

    const result = await store.importThemePack();
    expect(result.ok).toBe(true);
    const saved = read().customThemes;
    expect(saved).toHaveLength(1);
    expect(saved[0]?.id).toMatch(/^[a-z0-9]{10}$/);
    expect(result.id).toBe(saved[0]?.id);
    expect(store.settings.customThemes[0]?.id).toBe(result.id);
    expect(saved[0]?.seeds.accent).toBe("#e98a4f");
  });

  it("自定义主题可附带材质和尺寸，切换材质保留主题，切回浅色后清理尺寸", async () => {
    const read = stubZen(base({ themeStyle: "nomi" }));
    const store = useSettingsStore();
    const stop = store.bootstrap();
    await Promise.resolve();
    await nextTick();
    const root = document.documentElement;
    expect(root.dataset.themeStyle).toBe("nomi");
    await store.saveCustomTheme({ ...THEME, themeStyle: "glass", radius: 0, messageGap: 28 }, true);
    await nextTick();
    expect(read()).toMatchObject({ themeStyle: "glass", theme: "custom:abc12345" });
    expect(root.style.getPropertyValue("--radius-md")).toBe("0px");
    expect(root.style.getPropertyValue("--chat-turn-gap")).toBe("28px");
    await store.setThemeStyle("neumorphic");
    expect(read().theme).toBe("custom:abc12345");
    expect(root.dataset.themeStyle).toBe("neumorphic");
    await store.setTheme("light");
    await nextTick();
    expect(root.dataset.themeStyle).toBe("neumorphic");
    expect(root.style.getPropertyValue("--radius-md")).toBe("");
    expect(root.style.getPropertyValue("--chat-turn-gap")).toBe("");
    expect(localStorage.getItem("vela.theme.style")).toBe("neumorphic");
    await store.setTheme("custom:abc12345");
    expect(read().themeStyle).toBe("glass");
    stop();
  });

  it("非法主题包不写入任何东西", async () => {
    const read = stubZen(base());
    const store = useSettingsStore();
    await store.bootstrap();

    const result = await store.importThemePack();
    expect(result.ok).toBe(false);
    expect(read().customThemes).toHaveLength(0);
  });
});

describe("图片替换事务", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  it("保存失败时清掉新文件并恢复原设置", async () => {
    const cleared: string[] = [];
    const failSave = true;
    const initial = base({ themeImage: { id: "aaaaaaaaaaaa.png", enabled: true, blur: 0, dim: 0.4 } });
    let state = initial;
    (window as unknown as { vela: unknown }).vela = {
      settings: {
        get: async () => state,
        set: async (partial: Partial<AppSettings>) => {
          if (failSave) throw new Error("disk full");
          state = { ...state, ...partial } as AppSettings;
          return state;
        },
        onChanged: () => () => undefined,
      },
      themeImage: {
        pick: async () => ({ ok: true, id: "bbbbbbbbbbbb.png" }),
        read: async (id: string) => ({ ok: true, dataUrl: id === "aaaaaaaaaaaa.png"
          ? "data:image/png;base64,AAAA" : "data:image/png;base64,BBBB" }),
        clear: async (id: string) => {
          cleared.push(id);
          return { ok: true };
        },
        exists: async () => true,
      },
    };
    const store = useSettingsStore();
    await store.bootstrap();

    await store.pickThemeImage();

    expect(cleared).toEqual(["bbbbbbbbbbbb.png"]);
    expect(store.settings.themeImage.id).toBe("aaaaaaaaaaaa.png");
    expect(store.themeImageError).toBe("pick-failed");
    expect(store.themeImageUrl).toBe("data:image/png;base64,AAAA");
    await store.clearThemeImage();
    expect(store.settings.themeImage.id).toBe("aaaaaaaaaaaa.png");
    expect(store.themeImageUrl).toBe("data:image/png;base64,AAAA");
  });

  it("清空背景后，旧的读取结果不会把预览带回来", async () => {
    let release!: () => void;
    let state = base({ themeImage: { id: "aaaaaaaaaaaa.png", enabled: true, blur: 0, dim: 0.4 } });
    (window as unknown as { vela: unknown }).vela = {
      settings: {
        get: async () => state,
        set: async (partial: Partial<AppSettings>) => (state = { ...state, ...partial }),
        onChanged: () => () => undefined,
      },
      themeImage: {
        read: () => new Promise((resolve) => {
          release = () => resolve({ ok: true, dataUrl: "data:image/png;base64,AAAA" });
        }),
      },
    };
    const store = useSettingsStore();
    const stop = store.bootstrap();
    await Promise.resolve();
    await store.clearThemeImage();
    release();
    await Promise.resolve();
    expect(store.themeImageUrl).toBe("");
    stop();
  });

  it("慢返回的旧读图结果不会覆盖新选择", async () => {
    const pending = new Map<string, (value: { ok: boolean; dataUrl?: string }) => void>();
    let state = base({ themeImage: { id: "aaaa1111aaaa.png", enabled: true, blur: 0, dim: 0.4 } });
    (window as unknown as { vela: unknown }).vela = {
      settings: {
        get: async () => state,
        set: async (partial: Partial<AppSettings>) => {
          state = { ...state, ...partial } as AppSettings;
          return state;
        },
        onChanged: () => () => undefined,
      },
      themeImage: {
        pick: async () => ({ ok: true, id: "bbbb2222bbbb.png" }),
        read: (id: string) =>
          new Promise((resolve) => {
            pending.set(id, resolve);
          }),
        clear: async () => ({ ok: true }),
        exists: async () => true,
      },
    };
    const store = useSettingsStore();
    await store.bootstrap();

    // 先发旧图请求，再改引用并发新图请求；旧的最后才回来
    const first = store.loadThemeImage();
    store.settings = { ...store.settings, themeImage: { ...store.settings.themeImage, id: "bbbb2222bbbb.png" } };
    const second = store.loadThemeImage();

    pending.get("bbbb2222bbbb.png")?.({ ok: true, dataUrl: "data:image/png;base64,NEW" });
    await second;
    pending.get("aaaa1111aaaa.png")?.({ ok: true, dataUrl: "data:image/png;base64,OLD" });
    await first;

    expect(store.themeImageUrl).toBe("data:image/png;base64,NEW");
  });

});

it("新广播先到时覆盖深色缓存，迟到的初始读取不能覆盖用户选择", async () => {
  setActivePinia(createPinia());
  let send!: (value: AppSettings) => void;
  let ready!: (value: AppSettings) => void;
  const pending = new Promise<AppSettings>((resolve) => { ready = resolve; });
  vi.stubGlobal("vela", { settings: {
    get: () => pending,
    onChanged: (listener: typeof send) => { send = listener; return () => {}; },
  } });
  const theme = useAppTheme();
  theme.setThemeMode("ink");
  theme.setAccentColor("orange");
  const store = useSettingsStore();
  const stop = store.bootstrap();
  try {
    send(base());
    ready(base({ theme: "graphite", accentColor: "purple" }));
    await pending;
    await nextTick();
    expect(store.settings.theme).toBe("light");
    expect(theme.activePreset.value).toBe("light");
    expect(theme.accentColor.value).toBe("nomi");
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});
