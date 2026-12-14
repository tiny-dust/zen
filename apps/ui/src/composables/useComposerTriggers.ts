import { computed, ref } from "vue";

import type { WorkspaceFile } from "@vela/shared";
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
  icon: "skill" | "file" | "dir" | "mcp" | "command" | "agent" | "project";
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

/** @ 菜单的三个分类：智能体（专家）/ 文件 / 项目（工作区） */
export type TriggerCategory = "agent" | "file" | "project";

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

  const tokenStart = ref(0);

  const agentStore = useAgentStore();
  const expertStore = useExpertsStore();
  const workspaceStore = useWorkspaceStore();

  /** @ 菜单当前分类（只影响 @/$ 文件触发；/ 与 # 仍是单一列表） */
  const category = ref<TriggerCategory>("file");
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
    const uploaded = browsing ? [] : (options.uploadedFiles?.() ?? []);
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
      .filter((file) => !uploadedPaths.has(file.path))
      .map((file) => ({
        // 文件名在前：文件名命中排在纯路径命中之前
        haystack: `${file.name} ${file.path}`,
        value: {
          insert: `$${file.path} `,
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

  const categoryItems = computed<Record<TriggerCategory, TriggerItem[]>>(() => ({
    agent: agentItems.value,
    file: fileItems.value,
    project: projectItems.value,
  }));

  /** 分类 tab 的计数：与该分类当前（按输入过滤后的）条目数一致 */
  const categories = computed(() =>
    CATEGORY_ORDER.map((id) => ({ id, count: categoryItems.value[id].length })),
  );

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
    return categoryItems.value[category.value];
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
    if (Date.now() - filesFetchedAt < 30_000 && files.value.length) {
      return;
    }
    const zen = window.vela;
    if (!zen) {
      return;
    }
    try {
      files.value = await zen.workspace.listFiles(options.rootPath?.());
      filesFetchedAt = Date.now();
    } catch {
      files.value = [];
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
    tokenStart.value = cursor - token.length;
    // `/名字`（无冒号）走本地命令；`/skill:名字` 走技能
    kind.value = token.startsWith("/")
      ? token.includes(":")
        ? "skill"
        : "command"
      : token.startsWith("#")
        ? "mcp"
        : "file";
    // 新开一次 @ 菜单：回到「文件」分类与工作区根目录，不沿用上次的浏览位置
    if (kind.value === "file" && !open.value) {
      category.value = "file";
      browsePath.value = null;
      dirEntries.value = [];
    }
    query.value = token.slice(1);
    active.value = 0;

    if (kind.value === "file") {
      void ensureFiles();
      // 分类 tab 的计数要真实：打开时把专家与工作区数据一起备好（各自有加载缓存）
      void ensureCategoryData("agent");
      void ensureCategoryData("project");
    }
    open.value = true;
  }

  function close(): void {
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
    category.value = next;
    active.value = 0;
    ensureCategoryData(next);
  }

  /** 左右方向键按固定顺序循环切分类 */
  function switchCategory(delta: number): void {
    const index = CATEGORY_ORDER.indexOf(category.value);
    const next =
      CATEGORY_ORDER[(index + delta + CATEGORY_ORDER.length) % CATEGORY_ORDER.length] ?? "file";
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
    try {
      const entries = await zen.workspace.readDir(options.rootPath?.(), target);
      if (!entries) {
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
    // 已上传文件先登记为 composer 附件：`$名称` 绑定到附件才是附件 token，
    // 发送时随消息带 attachmentRefs（含 path），Agent 才能打开工作区外的文件
    if (target.uploaded) {
      options.registerUploaded?.(target.uploaded);
    }
    const value = options.value();
    const cursor = Math.min(Math.max(options.caret(), 0), value.length);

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
      if (kind.value === "command" && !items.value.length) {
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
