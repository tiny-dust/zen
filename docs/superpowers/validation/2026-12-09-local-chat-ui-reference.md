# 本机聊天界面资源与 Vela 改造验收

## 参考来源

用户明确要求“逆向本机软件来进行复刻”。本轮只读安装程序包 `/Applications/ChatGPT.app`，CFBundleIdentifier `com.openai.codex`，版本 `26.1201.41126`。

只分析 `Contents/Resources/webview.asar` 中的静态样式与前端组件。没有读取用户配置、聊天数据库、账号或密钥，没有注入/修改参考程序。原生参考窗口被工具限制访问，未通过其它方式读取该窗口。Vela 使用自己的 Vue/Pinia 和原有业务能力实现以下结构，未复制品牌资源或产品私有运行代码。

| 已确认结构/尺寸 | 包内来源 | Vela 对应 |
| --- | --- | --- |
| ComposerLayoutRoot/Surface/Input/Footer；leading/trailing controls；根节点 drag/drop；响应式单行/多行 | async/267245.4d4fe11f9e.js、001d0ff72934.css | ChatComposer 与 ComposerActionsMenu、ComposerAttachments、原 ComposerEditor |
| 默认22px、大圆角28px；comfortable按钮32px；输入内边距11/15/6/14px；footer横向8px；多行高度上限25dvh | async/001d0ff72934.css | 主题 token 与输入框 scoped 样式 |
| 添加文件和更多；@ 为上下文入口；ChatGPT 加号复用候选控制器 | async/156127.e66a2e68c3.js、788276.67555c1ec1.js | 加号菜单打开现有文件引用、技能、MCP 工具与已有面板 |
| 桌面 thread 内容48rem；正文16px/24px；用户消息70%，紧凑消息最多456px，圆角16px、内边距8/12px | async/001d0ff72934.css、295258.ba9598ecdb.js 对应消息样式 | styles.css、MessageBubble、ChatTimeline |
| 紧凑操作栏；正文、工具活动、最终结果分段 | 静态消息组件及现有 Vela parts 模型 | ToolCallGroup/Row、悬停/键盘聚焦操作栏 |

这些尺寸存在不同窗口/密度/功能分支，不能声称所有页面逐像素一致；本轮匹配聊天核心结构与已存在功能，未添加无后端能力的虚假入口。

## 实现

- 环境信息提供“工作区管理”，打开右侧可关闭标签，中央对话保持；所有旧入口统一到右栏，避免挂载两份管理页。
- 窄窗口信息浮层进入管理页后关闭；普通公共会话显示无工作区空态。工作区与会话切换保留现有分桶及数据归属。
- 共享服务、验证保护与当前会话仓库改动复用此前已验收实现，环境信息服务列表也过滤旧重启实例。
- 输入框统一圆角面；左侧“＋”、附件预览，次要设置进菜单，右侧模型/推理、语音、发送/停止；运行中草稿可点击加入队列。
- 消息用户面、助手正文、活动步骤分层；操作在 hover/focus 显示，失败/取消/警告保留可见；各工具分段独立展开。

## 验证记录

- 全量 UI：214 文件、1760 项通过。
- Electron production build、UI vue-tsc、desktop TypeScript、git diff --check 通过；coder 索引刷新完成，check 保留既有尺寸/enum 启发式提示。
- 独立审查检查右栏分桶、会话切换、草稿、菜单焦点、错误可见性与工具分段；中间插入引用实际回归补齐后通过。
- 开发实例实测：1440×1000 下，从环境信息打开管理页，信息 Dialog 关闭、右侧仅一份管理组件，中央消息和编辑框仍可用。
- 实测 + 菜单→引用候选，选 conductor/change.txt 后为内联 token；上传文本/PNG 后只有附件托盘，编辑文本保持原样。
- 实测 + 菜单→本轮上下文、工具权限均打开原有面板；未修改权限。
- 切到 B 会话后，右侧当前会话改动仅列 conductor；切回界面验收会话后原草稿、两个附件和文件引用保留。
- 1024×900 及 3440×1410 布局检查，正文16px/24px、代码局部滚动，页面无横向溢出；编辑区按钮仍可用。窗口变更需等待已有分栏布局稳定后判定。
- 消息页脚通过 focus 显示，活动分段可单独展开；运行中发送入队、停止、IME 与上传元数据由集成测试覆盖。
- 补充边界：文件、技能、MCP、页面标记等原子 token 的临时排除统一生效；异步附件加载跨会话/跨工作区、A→B→A 和卸载后不落入错误草稿；中文 IME 输入时不抢焦点或移动光标。独立复核通过。
- CDP 自动化的 Meta+A 在原生 INPUT 中也不执行全选，属于此工具的按键仿真限制；因此额外使用 DOM Selection + 实际删除/输入事件验证草稿替换，未为测试工具差异修改产品行为。
- 本轮没有改变或重启真实业务服务。开发数据仍位于隔离的临时 profile，示例消息明确标记“界面示例”，不代表新执行的业务任务。

截图：`/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/chat-surface/` 中 chat-and-services.png、chat-and-session-changes.png、narrow-layout.png。

实机为 macOS。Windows/Linux 依赖既有跨平台控件与路径能力，本轮未在对应系统实机验收；没有新增依赖。
