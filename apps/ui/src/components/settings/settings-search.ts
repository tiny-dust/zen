/**
 * 设置项搜索索引：让设置页搜索框匹配到具体配置小节（而不只是导航标签），
 * 命中后跳转对应 tab 并滚动到锚点（各小节组件/面板上的 section id）。
 */

import type { SettingsTab } from "@/stores/settings";

export interface SettingsIndexEntry {
  /** 命中后要切换到的设置页 tab */
  tab: SettingsTab;
  /** 小节锚点（面板内 section id）；空表示整页命中，只切 tab */
  sectionId?: string;
  /** 标题文案的 i18n key */
  titleKey: string;
  /** 描述文案的 i18n key（参与匹配与展示） */
  descKey?: string;
  /** 额外匹配词（中英混排，含常用同义词；不含 UI 上不出现的内容） */
  keywords?: string[];
}

export const SETTINGS_INDEX: SettingsIndexEntry[] = [
  // 通用
  {
    tab: "general",
    sectionId: "set-general-update",
    titleKey: "settings.update.title",
    keywords: ["update upgrade version feed 更新 升级 版本 检查更新"],
  },
  {
    tab: "general",
    sectionId: "set-general-cache",
    titleKey: "settings.cache.title",
    descKey: "settings.cache.description",
    keywords: ["cache clear cleanup temporary favicon 缓存 清理 图标"],
  },
  // 外观
  {
    tab: "appearance",
    sectionId: "set-general-appearance",
    titleKey: "settings.general.appearance",
    keywords: ["theme appearance dark light 主题 外观 深色 浅色 自定义 液态玻璃 新拟态 风格 liquid glass codex nomi neumorphic", "language locale 语言 中文 english"],
  },
  {
    tab: "appearance",
    sectionId: "set-general-code-theme",
    titleKey: "settings.codeTheme.title",
    keywords: ["code theme highlight shiki 代码主题 高亮"],
  },
  // 快捷键
  {
    tab: "shortcuts",
    titleKey: "settings.nav.shortcuts",
    keywords: ["shortcut keybinding hotkey 快捷键 键盘 改键 global 全局"],
  },
  // 权限
  {
    tab: "permissions",
    sectionId: "set-agent-permission",
    titleKey: "settings.agent.permissionTitle",
    descKey: "settings.agent.permissionDesc",
    keywords: ["permission approval mode 权限 审批 确认 放行 full access 完全访问"],
  },
  {
    tab: "permissions",
    sectionId: "set-agent-approval",
    titleKey: "settings.agent.approvalTitle",
    descKey: "settings.agent.approvalDesc",
    keywords: [
      "command rule prefix auto approve allow ask 命令 规则 前缀 自动放行 白名单 帮我核准 助手 审查",
    ],
  },
  {
    tab: "permissions",
    sectionId: "set-agent-sandbox",
    titleKey: "settings.agent.sandboxTitle",
    keywords: ["sandbox isolate worktree 隔离区 沙箱 副本 rebuild 重建"],
  },
  {
    tab: "permissions",
    sectionId: "set-agent-cua",
    titleKey: "settings.agent.cuaTitle",
    keywords: ["cua desktop automation computer use computer-use mouse keyboard accessibility 桌面自动化 鼠标 键盘 辅助功能 屏幕操作 录屏 屏幕录制"],
  },
  // 专家
  {
    tab: "experts",
    sectionId: "set-experts",
    titleKey: "settings.agent.expertsTitle",
    keywords: ["expert role sub-agent dispatch 专家 角色 子任务 派发 模型"],
  },
  {
    tab: "agent",
    sectionId: "set-agent-websearch",
    titleKey: "settings.agent.webSearchTitle",
    keywords: ["web search tavily bocha serper 搜索 联网 api key"],
  },
  {
    tab: "agent",
    sectionId: "set-agent-memory",
    titleKey: "settings.agent.memoryTitle",
    keywords: ["memory notes habits snapshot 记忆 备注 习惯 设备环境 快照"],
  },
  // 飞书
  {
    tab: "lark",
    sectionId: "set-lark-bridge",
    titleKey: "settings.lark.bridgeTitle",
    keywords: ["lark feishu bridge gateway cli 飞书 桥接 网关 quick command 快捷命令"],
  },
  // 手机远程
  {
    tab: "remote",
    sectionId: "set-remote-bridge",
    titleKey: "settings.remote.title",
    descKey: "settings.remote.description",
    keywords: ["phone remote relay pairing wss 手机 远程 中继 配对"],
  },
  // 提示词
  {
    tab: "prompts",
    titleKey: "settings.prompts.title",
    keywords: ["system prompt preset 提示词 系统提示词 自定义 custom distilled 提炼版"],
  },
  // 宠物
  {
    tab: "pet",
    titleKey: "settings.nav.pet",
    descKey: "settings.nav.descPet",
    keywords: ["pet companion sprite image 宠物 桌宠 图片生成"],
  },
  // 个人资料
  {
    tab: "profile",
    titleKey: "settings.nav.profile",
    keywords: ["profile account github login sync 资料 账号 登录 云同步 identity 身份"],
  },
  // 模型
  {
    tab: "models",
    titleKey: "settings.nav.models",
    keywords: ["model provider api key base url 模型 供应商 添加模型 上下文 推理"],
  },
  {
    tab: "usage",
    sectionId: "set-usage-ledger",
    titleKey: "settings.usage.title",
    descKey: "settings.usage.description",
    keywords: ["usage tokens ledger cost billing session 用量 token 账本 统计 费用 会话"],
  },
  {
    tab: "models",
    sectionId: "set-models-phase",
    titleKey: "settings.models.phaseTitle",
    descKey: "settings.models.phaseDesc",
    keywords: [
      "phase plan act model default 阶段 计划 执行 模型 默认 规划 交互",
    ],
  },
];

/** 匹配：标题/描述/关键词中包含查询串（大小写不敏感）即命中 */
export function searchSettings(
  query: string,
  translate: (key: string) => string,
): Array<SettingsIndexEntry & { title: string; desc: string }> {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!q) {
    return [];
  }
  const words = q.split(" ");
  const matches = SETTINGS_INDEX.flatMap((entry) => {
    const title = translate(entry.titleKey);
    const desc = entry.descKey ? translate(entry.descKey) : "";
    const tab = translate("settings.nav." + entry.tab);
    const haystack = [tab, title, desc, ...(entry.keywords ?? [])].join(" ").toLowerCase();
    if (!words.every(word => haystack.includes(word))) {
      return [];
    }
    return [{ ...entry, title, desc }];
  });
  // 回车进入首项，直接搜“模型”时优先定位供应商，而非关键词里提到模型的专家页。
  const rank = (entry: typeof matches[number]) => {
    const title = entry.title.toLowerCase();
    return title === q ? 0 : title.startsWith(q) ? 1 : title.includes(q) ? 2 : 3;
  };
  return matches.sort((a, b) => rank(a) - rank(b));
}
