# Chat Surface and Workspace Panel Implementation Plan

> Execute independent UI tasks in parallel; preserve all existing uncommitted changes. User already requested direct implementation in this conversation.

**Goal:** 工作区管理从环境信息进入右栏；ChatGPT 风格输入框和 Codex 风格消息流可在同一工作窗口使用。

**Architecture:** 复用 Vue3/Pinia 的右栏、现有工作区服务与会话改动数据、现有富文本编辑器与消息 parts。仅改变呈现、导航与必要的编辑交互，不替换 IPC/Agent 生命周期。

**Tech Stack:** Electron + Vue3 + Pinia + shadcn-vue，沿用现有主题 tokens。

## Design and scope

- 环境信息中增加“工作区管理”入口，在右侧打开可关闭标签页；中间继续聊天。复用服务与当前会话改动两页，窄栏可用；会话/工作区切换时数据跟随，普通公共会话给明确空态。原管理入口统一走右栏，避免中间/右边两份实例互相 dispose。
- 输入框：统一圆角编辑面、自动增高、附件预览、左侧“＋”菜单、右侧语音与发送/停止。工具与引用收纳到菜单；模型与推理保持可达且精简。保留粘贴/拖拽、IME、草稿、排队、运行中插入、审批、键盘发送、文件/技能/MCP token；只暴露 Vela 已实现的能力。不重新引入目标/工作流/模式/内置 Agent 常驻选择和图片专用图标。
- 消息流：用户消息右对齐紧凑面，助手正文留白无外框；正文与工具活动分层、已完成工具默认折叠、活动/错误可见，页脚弱化且 hover/focus 可达。保留选择复制、代码、文件定位、取消/失败状态、撤销/重试/分叉等已实现入口，虚拟列表和流式跟随不回退。
- 更新：用户明确要求逆向本机软件。只读 `/Applications/ChatGPT.app/Contents/Resources/webview.asar` 的静态 UI 样式和前端组件，版本 26.1201.41126；不使用被限制的原生 UI，不读取用户记录/账号/密钥，不修改参考软件。先前公开页面作为补充。
  - https://help.openai.com/en/articles/9295234-using-the-chat-bar-files-and-screenshots-in-chatgpt-classic-for-mac
  - https://openai.com/index/introducing-the-codex-app/
  - https://cdn.openai.com/pdf/8a9f00cf-d379-4e20-b06f-dd7ba5196a11/OAI_WhitePaper_Codex-maxxing26.pdf

## Tasks

- [x] Panel: EnvInfoSection, RightPanel/store/tabs, WorkspaceManagementPage embedded presentation and all old workspace-open callers; tests for open without leaving chat, dedupe, scoped changes, session/workspace switch and no-workspace state.
- [x] Composer: ChatComposer and dedicated editor/attachments/menu children as necessary; tests for menu action, paste/drop/tokens, IME/send, narrow layout, pending run/voice state. No fake actions.
- [x] Timeline: ChatTimeline, MessageBubble, ToolCallGroup/Row presentation; tests preserving ordering, disclosure, streaming/errors and keyboard actions.
- [x] Integration: inspect combined diff, typecheck, UI tests, build; actual development UI wide/narrow, right-panel service protection/current-session changes, composer attachment/reference/menu and message stream. Refresh/check coder index. Independent final review and fix regressions.

## Constraints

No commits, reset, stash, destructive cleanup or new dependencies. Do not stop/restart real business services. Every UI interaction works on macOS/Windows/Linux; platform-specific keyboard labels derive from existing platform utilities. Styles use existing tokens, no business component literal colors. Root owns global styles and final runtime verification; agents edit separate files.

## 本机静态 UI 资源结论

- `webview/assets/async/001d0ff72934.css`：ComposerLayoutRoot/Surface/Input/Footer 四层；单行与多行布局、32px comfortable 按钮、22px 默认或 28px 大圆角；输入堆叠内边距 11/6px 与 15/14px，footer 横向 8px，多行编辑高度限制 25dvh。
- `webview/assets/async/267245.4d4fe11f9e.js`：leading/trailing 控制区与输入内容分开，响应式布局切换和根节点文件拖入事件。
- `webview/assets/async/156127.e66a2e68c3.js` 与 `788276.67555c1ec1.js`：添加文件和更多、@ 键盘等价入口，ChatGPT 加号复用上下文候选控制器。
- `webview/assets/async/295258.ba9598ecdb.js` 的 compact 消息样式：70% 普通用户消息、最多 456px 的紧凑消息，16px 圆角与 8/12px 内边距；代码块撑满本消息面。正文 16px / 24px 行高，操作区小图标。桌面 thread 内容宽度 48rem。
- 实现仅采用这些布局尺寸和交互结构，使用 Vela 的 Vue/Pinia/主题 tokens 重写；不复制运行时、品牌素材或产品私有业务代码。

验收见 `docs/superpowers/validation/2026-12-09-local-chat-ui-reference.md`。
