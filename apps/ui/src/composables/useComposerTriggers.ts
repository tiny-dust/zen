import { computed, ref } from "vue";

import { loadLocalApps, localApps, referenceText, referenceUrl, type ComposerReference } from "@/lib/composer-references";
import type { MentionTabs, WorkspaceFile } from "@vela/shared";
import { BUILTIN_SKILLS } from "@vela/shared";
import { i18n } from "@/locales";
import { findSlashCommand, matchSlashCommands, type SlashCommandId } from "@/lib/slash-commands";
import { useAgentStore } from "@/stores/agent";
import { useExpertsStore } from "@/stores/experts";
import { useWorkspaceStore } from "@/stores/workspace";

export interface TriggerItem {
  insert: string;
  label: string;
  desc: string;
  icon: "skill" | "file" | "dir" | "mcp" | "command" | "agent" | "project" | "reference" | "pick";
  reference?: ComposerReference;
  tabId?: string;
  /** 本地斜杠命令：选中即执行，不插入正文 */
  commandId?: SlashCommandId;
  /** 技能条目附加信息（文件类无） */
  id?: string;
  dir?: string;
  source?: "builtin" | "user";
  /** 会话内已上传文件条目：置顶 + 「已上传」标识，apply 时先登记为 composer 附件 */
  uploaded?: UploadedFileRef;
  /** MCP 工具条目：所属服务名 */
  serverName?: string;
  /** 目录钻取的「上一级」条目：Tab/Enter 都只回退层级，不插入正文 */
  up?: boolean;
}


export type TriggerCategory = "agent" | "file" | "project" | "app" | "folder" | "internal" | "external";

const CATEGORY_ORDER: TriggerCategory[] = ["agent", "file", "project"];

/** 本会话上传过的文件（当前 composer 附件 + 已发送消息附件），path 唯一 */
export interface UploadedFileRef {
  name: string;
  path: string;
  size?: number;
  isImage?: boolean;
}

export type TriggerKind = "skill" | "mcp" | "file" | "command";

/**
 * 模糊匹配打分：query 以子序列命中 haystack（大小写不敏感）；
 * 连续命中与词边界（开头、/ - _ . 空白之后、camelCase 大写边界）加分，
 * haystack 越长略微降分。返回 null 表示不匹配。
 */
function fuzzyScore(haystack: string, query: string): number | null {
  if (!query) {
    return 0;
  }
  const lower = haystack.toLowerCase();
  const needle = query.toLowerCase();
  let from = 0;
  let prevIndex = -1;
  let score = 0;
  for (const ch of needle) {
    const index = lower.indexOf(ch, from);
    if (index < 0) {
      return null;
    }
    score += 1;
    if (index === prevIndex + 1) {
      score += 2; // 连续命中
    }
    const prev = index > 0 ? (haystack[index - 1] ?? "") : "";
    const curr = haystack[index] ?? "";
    if (index === 0 || /[/_.\s-]/.test(prev) || (/[a-z]/.test(prev) && /[A-Z]/.test(curr))) {
      score += 3; // 词边界：起始、路径/扩展名分隔、驼峰大写
    }
    prevIndex = index;
    from = index + 1;
  }
  return score - haystack.length * 0.01;
}

/** 按 query 模糊打分排序（不匹配的剔除）；同分时更短的 haystack 排前面 */
function rankByQuery<T>(entries: Array<{ haystack: string; value: T }>, query: string): T[] {
  return entries
    .flatMap((entry) => {
      const score = fuzzyScore(entry.haystack, query);
      return score === null ? [] : [{ value: entry.value, score, len: entry.haystack.length }];
    })
    .sort((a, b) => b.score - a.score || a.len - b.len)
    .map((row) => row.value);
}

export function useComposerTriggers(options: {
  /** 光标在源文本中的偏移（由编辑器提供） */
  caret: () => number;
  tabs?: () => Array<{ id: string; title: string; url: string }>;
  refreshTabs?: () => void;
  selectTab?: (id: string) => Promise<boolean>;
  value: () => string;
  setValue: (next: string) => void;
  /** 光标落点：由编辑器保证在重渲染后设置 */
  setCaret: (offset: number) => void;
  focus: () => void;
  /** @ 文件补全的根目录；不传则用 main 的默认目录 */
  rootPath?: () => string | undefined;
  /** 本会话上传过的文件（当前附件 + 历史消息附件），@ 弹层置顶展示 */
  uploadedFiles?: () => UploadedFileRef[];
  /** 选中已上传文件时登记为 composer 附件（path 去重），`$名称` 才能按附件 token 渲染并随消息发送 */
  registerUploaded?: (file: UploadedFileRef) => void;
  /** 选中本地斜杠命令时执行（不插入正文） */
  onCommand?: (id: SlashCommandId) => void;
}) {
  const open = ref(false);
  const kind = ref<TriggerKind>("skill");
  const query = ref("");
  const active = ref(0);
  const files = ref<WorkspaceFile[]>([]);
  let filesFetchedAt = 0;
  let fileRoot: string | undefined;
  let fileRequest = 0;
  let fetchingFiles = false;
  let menuVersion = 0;
  let directoryVersion = 0;
  let tabRequest = 0;
  let prefix = "";
  const richMenu = ref(false);
  const loadingApps = ref(false);
  const loadingTabs = ref(false);
  const appFailed = ref(false);
  const tabResult = ref<MentionTabs>();
  const actionFailed = ref(false);
  const order = computed<TriggerCategory[]>(() => richMenu.value
    ? ["file", "app", "folder", "internal", "external", "agent", "project"]
    : CATEGORY_ORDER);

  const tokenStart = ref(0);

  const agentStore = useAgentStore();
  const expertStore = useExpertsStore();
  const workspaceStore = useWorkspaceStore();

  /** 手动切换后，后续输入只在指定分类内过滤。 */
  const selectedCategory = ref<TriggerCategory>();
  /** 目录钻取：正在浏览的相对目录（null = 工作区根） */
  const browsePath = ref<string | null>(null);
  /** 钻取后当前目录的单层条目 */
  const dirEntries = ref<WorkspaceFile[]>([]);

  const skillItems = computed<TriggerItem[]>(() => {
    // 扫描到的真实技能优先；无扫描结果时回退到内置占位
    if (agentStore.skills.length) {
      return rankByQuery(
        agentStore.skills.map((skill) => ({
          haystack: `${skill.id} ${skill.name}`,
          value: {
            insert: `/skill:${skill.name} `,
            label: skill.name,
            desc: skill.description || skill.dir,
            icon: "skill" as const,
            id: skill.id,
            dir: skill.dir,
            source: skill.source,
          },
        })),
        query.value,
      ).slice(0, 30);
    }
    return rankByQuery(
      BUILTIN_SKILLS.map((item) => ({
        haystack: `${item.id} ${item.label}`,
        value: {
          insert: `/skill:${item.id} `,
          label: item.label,
          desc: item.description,
          icon: "skill" as const,
          id: item.id,
          source: "builtin" as const,
        },
      })),
      query.value,
    ).slice(0, 30);
  });

  /**
   * 本地斜杠命令（`/help` 这类，不含冒号）；技能是 `/skill:名称`，两者共用 `/` 前缀。
   * 命令选中即执行，不往正文插入 token。
   */
  const commandItems = computed<TriggerItem[]>(() =>
    matchSlashCommands(query.value).map((command) => ({
      insert: "",
      label: i18n.global.t(`chat.${command.labelKey}`),
      desc: i18n.global.t(`chat.${command.descKey}`),
      icon: "command" as const,
      commandId: command.id,
    })),
  );

  /** 运行中 MCP 服务的工具清单（# 触发）：无运行中服务时为空 */
  const mcpItems = computed<TriggerItem[]>(() =>
    rankByQuery(
      agentStore.mcpStatuses
        .filter((server) => server.state === "running")
        .flatMap((server) =>
          server.tools.map((tool) => ({
            haystack: `${server.config.name} ${tool.name} ${tool.description || server.config.name}`,
            value: {
              insert: `#mcp:${server.config.name}.${tool.name} `,
              label: tool.name,
              desc: tool.description || server.config.name,
              icon: "mcp" as const,
              serverName: server.config.name,
            },
          })),
        ),
      query.value,
    ).slice(0, 30),
  );

  /**
   * 文件分类：根目录给工作区文件树（含本会话已上传文件，置顶）；
   * 钻取到子目录后只给该目录的单层条目，另加一条「上一级」。
   */
  const fileItems = computed<TriggerItem[]>(() => {
    const browsing = browsePath.value !== null;
    // 本会话上传过的文件（当前附件 + 历史消息附件）置顶；同 path 只保留已上传条目
    const foldersOnly = selectedCategory.value === "folder";
    const uploaded = browsing || foldersOnly ? [] : (options.uploadedFiles?.() ?? []);
    const uploadedPaths = new Set(uploaded.map((file) => file.path));
    const uploadedEntries = uploaded.map((file) => ({
      haystack: `${file.name} ${file.path}`,
      value: {
        insert: `$${file.name} `,
        label: file.name,
        desc: file.path,
        icon: "file" as const,
        uploaded: file,
      },
    }));
    // 工作区文件全量参与打分（上限 4000 量级，逐键计算可接受），避免头部截断漏掉深目录文件
    const treeEntries = (browsing ? dirEntries.value : files.value)
      .filter((file) => !uploadedPaths.has(file.path) && (!foldersOnly || file.isDir))
      .map((file) => ({
        // 文件名在前：文件名命中排在纯路径命中之前
        haystack: `${file.name} ${file.path}`,
        value: {
          insert: file.isDir && richMenu.value
            ? referenceText({ kind: "folder", label: file.name, target: file.path }) + " "
            : `$${file.path} `,
          label: file.name,
          desc: file.path,
          icon: file.isDir ? ("dir" as const) : ("file" as const),
          dir: file.isDir ? file.path : undefined,
        },
      }));
    // 「上一级」不参与模糊过滤：钻进去后始终留一个回退入口
    const upEntry: TriggerItem[] = browsing
      ? [
          {
            insert: "",
            label: i18n.global.t("chat.trigger.up"),
            desc: browsePath.value ?? "",
            icon: "dir" as const,
            up: true,
          },
        ]
      : [];
    // 已上传置顶（组内仍按模糊打分），工作区文件树跟在后面
    return [
      ...upEntry,
      ...rankByQuery(uploadedEntries, query.value),
      ...rankByQuery(treeEntries, query.value),
    ].slice(0, 30);
  });

  /** 智能体分类：专家配置（启用中的），说明用擅长领域 */
  const agentItems = computed<TriggerItem[]>(() =>
    rankByQuery(
      expertStore.enabled.map((expert) => ({
        haystack: `${expert.name} ${expert.scope}`,
        value: {
          insert: `@${expert.name} `,
          label: expert.name,
          desc: expert.scope,
          icon: "agent" as const,
          id: expert.id,
        },
      })),
      query.value,
    ).slice(0, 30),
  );

  /** 项目分类：工作区分组（已归档的不列），说明用工作区目录 */
  const projectItems = computed<TriggerItem[]>(() =>
    rankByQuery(
      workspaceStore.groups
        .filter((group) => group.kind === "workspace" && !group.archived)
        .map((group) => ({
          haystack: `${group.name} ${group.path ?? ""}`,
          value: {
            insert: `@${group.name} `,
            label: group.name,
            desc: group.path ?? "",
            icon: "project" as const,
          },
        })),
      query.value,
    ).slice(0, 30),
  );

  function referenceItem(reference: ComposerReference, desc: string, tabId?: string): TriggerItem {
    return { reference, label: reference.label, icon: "reference", insert: referenceText(reference) + " ", desc, tabId };
  }

  function rank(items: TriggerItem[]) {
    if (!query.value) return items;
    return rankByQuery(items.map(value => ({
      haystack: value.tabId || value.reference?.kind === "default-browser"
        ? value.label + " " + value.desc : value.label,
      value,
    })), query.value).slice(0, 80);
  }
  const apps = computed(() => rank(localApps.value.map(app =>
    referenceItem({ kind: "computer-use", label: app.name, target: app.id }, "computer-use"))));
  const internal = computed(() => rank((options.tabs?.() ?? []).flatMap(tab => {
    const url = referenceUrl(tab.url);
    if (!url) return [];
    return [referenceItem({ kind: "browser-tab", label: tab.title && tab.title !== tab.url ? tab.title : url, target: tab.id + " " + url },
      i18n.global.t("chat.trigger.category.internal") + " · " + new URL(url).host, tab.id)];
  })));
  const external = computed(() => {
    const result = tabResult.value;
    if (!result) return [];
    return rank(result.tabs.map(tab => {
      const url = tab.url ? referenceUrl(tab.url) : "";
      const label = tab.title === tab.url && url ? url : tab.title;
      return referenceItem({
        kind: "default-browser", label, target: [result.browser, url].filter(Boolean).join(" "),
      }, [result.browser, url].filter(Boolean).join(" · "));
    }));
  });

  // 直接输入 @名称 时定位最匹配的分类。选中的标签和可见列表始终对应。
  const autoSearch = computed(() => kind.value === "file" && richMenu.value &&
    !selectedCategory.value && browsePath.value === null && !!query.value);
  const category = computed<TriggerCategory>(() => {
    if (!autoSearch.value) return selectedCategory.value ?? "file";
    const groups: Array<[TriggerCategory, TriggerItem[]]> = [
      ["app", apps.value], ["internal", internal.value], ["file", fileItems.value],
      ["agent", agentItems.value], ["project", projectItems.value],
    ];
    let best: TriggerCategory = "file";
    let bestScore = -Infinity;
    for (const [id, rows] of groups) {
      for (const row of rows) {
        // 各组已过滤，只有路径或说明命中的结果排在名称命中之后。
        const score = fuzzyScore(row.label, query.value) ?? -100;
        if (score > bestScore) {
          best = id;
          bestScore = score;
        }
      }
    }
    return best;
  });

  const categories = computed(() => order.value.map(id => {
    if (richMenu.value) return { id, count: null };
    const count = id === "agent" ? agentItems.value.length : id === "file" ? fileItems.value.length : projectItems.value.length;
    return { id, count };
  }));
  const status = computed(() => {
    if (kind.value !== "file") return "";
    const t = i18n.global.t;
    if (actionFailed.value) return t("chat.trigger.retry");
    if (category.value === "external") {
      if (loadingTabs.value) return t("chat.trigger.loading");
      if (tabResult.value?.error) return t(`chat.trigger.${tabResult.value.error}`);
      if (!tabResult.value?.tabs.length) return t("chat.trigger.noTabs");
    }
    if (category.value === "internal" && !query.value && !internal.value.length) return t("chat.trigger.noTabs");
    if (category.value === "app" || autoSearch.value) {
      if (loadingApps.value) return t("chat.trigger.loading");
      if (appFailed.value) return t("chat.trigger.retry");
    }
    return "";
  });

  const items = computed<TriggerItem[]>(() => {
    if (kind.value === "skill") {
      return skillItems.value;
    }
    if (kind.value === "command") {
      // `/` 同时给出本地命令与技能：命令在前，避免技能模糊命中把命令挤到后面
      return [...commandItems.value, ...skillItems.value];
    }
    if (kind.value === "mcp") {
      return mcpItems.value;
    }
    switch (category.value) {
      case "app": return apps.value;
      case "external": return external.value;
      case "internal": return internal.value;
      case "agent": return agentItems.value;
      case "project": return projectItems.value;
      case "folder": return window.vela?.agent?.pickDirectory && !browsePath.value
        ? [...fileItems.value, { icon: "pick", label: i18n.global.t("chat.trigger.pick"), desc: "", insert: "" }]
        : fileItems.value;
      default: return fileItems.value;
    }
  });

  const activeItem = computed(() => items.value[active.value] ?? null);

  /** 选中项是（真实）目录：只有这时提示「Tab 打开文件夹」 */
  const activeIsDir = computed(
    () => activeItem.value?.icon === "dir" && !activeItem.value?.up,
  );

  /**
   * 文件弹层打开时的输入中 token 范围（tokenStart..光标）：
   * 编辑器据此把该段提及降级为纯文本，选中落定（apply 插入完整 `$路径 `）后才变 tag
   */
  const activeTokenRange = computed(() =>
    open.value && kind.value === "file"
      ? { start: tokenStart.value, end: tokenStart.value + 1 + query.value.length }
      : null,
  );

  async function ensureFiles() {
    const root = options.rootPath?.();
    if (fileRoot !== root) {
      fileRoot = root;
      filesFetchedAt = 0;
      fetchingFiles = false;
      files.value = [];
      fileRequest++;
    }
    if (fetchingFiles || Date.now() - filesFetchedAt < 30_000) {
      return;
    }
    const zen = window.vela;
    if (!zen) {
      return;
    }
    const request = ++fileRequest;
    fetchingFiles = true;
    try {
      const rows = await zen.workspace.listFiles(root);
      if (request !== fileRequest || root !== options.rootPath?.()) return;
      files.value = rows;
      filesFetchedAt = Date.now();
    } catch {
      if (request === fileRequest) files.value = [];
    } finally {
      if (request === fileRequest) fetchingFiles = false;
    }
  }

  /** 输入变化后检测光标前的触发 token（/ 技能；# MCP 工具；@ 或 $ 文件引用） */
  function evaluate(): void {
    const value = options.value();
    const cursor = Math.min(Math.max(options.caret(), 0), value.length);
    const before = value.slice(0, cursor);
    // / 唤起技能；# 唤起 MCP 工具；@/$ 唤起文件引用（@ 前不能是字母数字等，避免邮箱误触）
    const skillMatch = /(?:^|\s)(\/[\w-]*)$/.exec(before);
    const mcpMatch = /(?:^|\s)(#[\p{L}\p{N}_.:-]*)$/u.exec(before);
    const fileMatch = /(?:^|[^\w.@$/])([@$][\p{L}\p{N}_.\/-]*)$/u.exec(before);
    const match = skillMatch ?? mcpMatch ?? fileMatch;

    if (!match || !match[1]) {
      close();
      return;
    }

    const token = match[1];
    // 已应用的内联技能 token（/skill:xxx）不再唤起弹窗，由用户直接编辑
    if (token.toLowerCase().startsWith("/skill:")) {
      close();
      return;
    }
    // 已应用的完整 MCP token（#mcp:服务.工具）同理不再唤起
    if (token.toLowerCase().startsWith("#mcp:")) {
      close();
      return;
    }
    if (open.value && (tokenStart.value !== cursor - token.length || token[0] !== prefix)) close();
    prefix = token[0]!;
    tokenStart.value = cursor - token.length;
    // `/名字`（无冒号）走本地命令；`/skill:名字` 走技能
    kind.value = token.startsWith("/")
      ? token.includes(":")
        ? "skill"
        : "command"
      : token.startsWith("#")
        ? "mcp"
        : "file";
    // 每次打开从根目录开始；$ 仍走旧文件补全。
    if (kind.value === "file" && !open.value) {
      richMenu.value = token.startsWith("@") && !!(options.tabs || window.vela?.shell?.mentionApps);
      selectedCategory.value = undefined;
      browsePath.value = null;
      dirEntries.value = [];
    }
    actionFailed.value = false;
    const startingSearch = !query.value;
    query.value = token.slice(1);
    active.value = 0;

    if (kind.value === "file") {
      if (startingSearch && autoSearch.value) {
        options.refreshTabs?.();
        void refreshApps();
      }
      void ensureFiles();
      // 分类 tab 的计数要真实：打开时把专家与工作区数据一起备好（各自有加载缓存）
      void ensureCategoryData("agent");
      void ensureCategoryData("project");
    }
    open.value = true;
  }

  async function refreshApps() {
    const version = menuVersion;
    loadingApps.value = true;
    appFailed.value = false;
    try { await loadLocalApps(); }
    catch { if (menuVersion === version) appFailed.value = true; }
    finally { if (menuVersion === version) loadingApps.value = false; }
  }

  async function refreshExternal() {
    const request = ++tabRequest;
    loadingTabs.value = true;
    tabResult.value = undefined;
    try {
      const result = await window.vela?.shell?.defaultBrowserTabs?.();
      if (request === tabRequest) tabResult.value = result ?? { browser: "", tabs: [], error: "unsupported" };
    } catch {
      if (request === tabRequest) tabResult.value = { browser: "", tabs: [], error: "access" };
    } finally {
      if (request === tabRequest) loadingTabs.value = false;
    }
  }

  function close(): void {
    ++menuVersion;
    ++directoryVersion;
    ++tabRequest;
    loadingTabs.value = false;
    loadingApps.value = false;
    tabResult.value = undefined;
    open.value = false;
    query.value = "";
    active.value = 0;
    browsePath.value = null;
    dirEntries.value = [];
  }

  /** 切分类时按需拉数据：专家配置 / 工作区分组 / 工作区文件 */
  function ensureCategoryData(next: TriggerCategory): void {
    if (next === "agent") {
      void expertStore.load();
      return;
    }
    if (next === "project") {
      if (!workspaceStore.groups.length) {
        void workspaceStore.refresh();
      }
      return;
    }
    void ensureFiles();
  }

  /** 切到指定分类（tab 点击） */
  function setCategory(next: TriggerCategory): void {
    directoryVersion++;
    browsePath.value = null;
    dirEntries.value = [];
    actionFailed.value = false;
    if (next === "external") void refreshExternal();
    else if (tabResult.value || loadingTabs.value) {
      tabRequest++;
      tabResult.value = undefined;
      loadingTabs.value = false;
    }
    if (next === "internal") options.refreshTabs?.();
    if (next === "app") void refreshApps();
    selectedCategory.value = next;
    active.value = 0;
    ensureCategoryData(next);
  }

  /** 左右方向键按固定顺序循环切分类 */
  function switchCategory(delta: number): void {
    const index = order.value.indexOf(category.value);
    const next =
      order.value[(index + delta + order.value.length) % order.value.length] ?? "file";
    setCategory(next);
  }

  /** 相对目录的上一级；已在根目录时返回空串 */
  function parentPath(rel: string | null): string {
    if (!rel) {
      return "";
    }
    return rel.split("/").slice(0, -1).join("/");
  }

  /**
   * 目录钻取：读该目录的单层条目后替换列表；「上一级」回退一层。
   * 目录读不到（权限/已删除）时留在原层，不把列表清空。
   */
  async function enterDir(item: TriggerItem): Promise<void> {
    const zen = window.vela;
    if (!zen) {
      return;
    }
    const target = item.up ? parentPath(browsePath.value) : (item.dir ?? "");
    if (!item.up && !target) {
      return;
    }
    const version = ++directoryVersion;
    try {
      const entries = await zen.workspace.readDir(options.rootPath?.(), target);
      if (version !== directoryVersion || !entries) {
        return;
      }
      browsePath.value = target || null;
      dirEntries.value = entries.map((entry) => ({
        name: entry.name,
        path: target ? `${target}/${entry.name}` : entry.name,
        isDir: entry.isDir,
      }));
      active.value = 0;
    } catch {
      // 读目录失败：保持当前层级
    }
  }

  function move(delta: number): void {
    if (!items.value.length) {
      return;
    }
    active.value = (active.value + delta + items.value.length) % items.value.length;
  }

  async function resolveSelection(target: TriggerItem) {
    const version = ++directoryVersion;
    const value = options.value();
    const cursor = options.caret();
    const valid = () => version === directoryVersion && value === options.value() && open.value;
    try {
      if (target.tabId && !await options.selectTab?.(target.tabId)) {
        if (valid()) actionFailed.value = true;
        return;
      }
      if (target.icon === "pick") {
        const path = await window.vela?.agent?.pickDirectory();
        if (!path) return;
        target = referenceItem({ kind: "folder", label: path.split(/[\\/]/).pop() || path, target: path }, path);
      }
      if (valid()) insert(target, cursor);
    } catch {
      if (valid()) actionFailed.value = true;
    }
  }

  function apply(item: TriggerItem | null): boolean {
    const target = item ?? activeItem.value;
    if (!open.value || !target) {
      return false;
    }
    // 「上一级」只回退层级，不插入正文
    if (target.up) {
      void enterDir(target);
      return true;
    }
    if (target.icon === "pick" || target.tabId) {
      void resolveSelection(target);
      return true;
    }
    return insert(target, options.caret());
  }

  function insert(target: TriggerItem, offset: number): boolean {
    // 已上传文件先登记为 composer 附件：`$名称` 绑定到附件才是附件 token，
    // 发送时随消息带 attachmentRefs（含 path），Agent 才能打开工作区外的文件
    if (target.uploaded) {
      options.registerUploaded?.(target.uploaded);
    }
    const value = options.value();
    const cursor = Math.min(Math.max(offset, 0), value.length);

    // 本地命令：抹掉已输入的 `/名字`，再交给调用方执行（不进正文、不发送消息）
    if (target.commandId) {
      options.setValue(value.slice(0, tokenStart.value) + value.slice(cursor));
      close();
      options.onCommand?.(target.commandId);
      return true;
    }

    // 技能与文件一致：以 token 形式插入正文（/skill:名称），编辑器渲染成内联技能标签
    const next = value.slice(0, tokenStart.value) + target.insert + value.slice(cursor);
    options.setValue(next);
    close();
    options.focus();
    options.setCaret(tokenStart.value + target.insert.length);
    return true;
  }

  /** 返回 true 表示按键已消费（弹窗打开时拦截方向键/回车/Esc） */
  function onKeydown(event: KeyboardEvent): boolean {
    if (!open.value) {
      return false;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      move(1);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      move(-1);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return true;
    }
    // @ 菜单：左右键切分类（其它触发类型不抢占光标移动）
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && kind.value === "file") {
      event.preventDefault();
      switchCategory(event.key === "ArrowRight" ? 1 : -1);
      return true;
    }
    // The system application list may arrive after the files. A quick Enter on
    // @fig must not pick the first matching file while the app list is loading.
    if ((event.key === "Enter" || event.key === "Tab") && kind.value === "file" &&
        ((category.value === "external" && loadingTabs.value) ||
         (loadingApps.value && (category.value === "app" || (autoSearch.value && active.value === 0))))) {
      event.preventDefault();
      return true;
    }
    if (event.key === "Tab") {
      // Tab 只补全：本地命令补成 `/名字 ` 不执行；技能/文件/MCP 仍按原逻辑落 token
      const target = activeItem.value;
      // 文件分类的目录项：Tab 是进入目录（菜单提示与行为一致）
      if (kind.value === "file" && target && (target.up || target.icon === "dir")) {
        event.preventDefault();
        void enterDir(target);
        return true;
      }
      const command = target?.commandId ? findSlashCommand(target.commandId) : undefined;
      if (command) {
        event.preventDefault();
        const value = options.value();
        const cursor = Math.min(Math.max(options.caret(), 0), value.length);
        const insert = `/${command.name} `;
        options.setValue(value.slice(0, tokenStart.value) + insert + value.slice(cursor));
        options.setCaret(tokenStart.value + insert.length);
        close();
        return true;
      }
      if (apply(null)) {
        event.preventDefault();
        return true;
      }
      close();
      return false;
    }
    if (event.key === "Enter") {
      // 本地命令无命中时不把半截 `/xxx` 直接发给模型：先收起弹层，再按一次 Enter 才是普通文本
      if ((kind.value === "command" || (kind.value === "file" && richMenu.value)) && !items.value.length) {
        event.preventDefault();
        close();
        return true;
      }
      if (apply(null)) {
        event.preventDefault();
        return true;
      }
      close();
      return false;
    }
    return false;
  }

  return {
    open,
    kind,
    items,
    active,
    activeItem,
    status,
    category,
    categories,
    activeIsDir,
    browsePath,
    setCategory,
    switchCategory,
    evaluate,
    close,
    move,
    apply,
    onKeydown,
    activeTokenRange,
  };
}
