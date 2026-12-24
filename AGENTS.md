# AGENTS.md

## 开发与验证

- 每个开发任务先应用 `coder`，包括专项任务和子任务。同一任务已加载且未变化时沿用。Web 项目随后应用 `design-atlas`，按现有设计定稿实施，只读任务仅评审。
- 写代码前核对现有实现、调用方、测试和项目偏好。只处理当前需求，优先复用、组合或兼容扩展。交付说明复用依据、实际验证和未验证项。
- 查调用链或影响范围时，优先通过 `codebase-memory` 查询可用的代码图谱，或使用有效的本地索引。工具缺失或查无结果时定向读源码。文本、配置和只读盘点可直接查找。
- 按改动验证受影响行为。已启用索引且相关源码有变化时刷新。规模或枚举审计时再运行 `--check`，只读任务不建库、不刷新。

## 协作

独立且文件归属不冲突的子任务并行处理，主线程负责拆分、整合与验收。写入同一文件的任务合并或串行。

## 平台兼容

### 跨三方系统可运行

**所有功能必须在三方系统（macOS、Windows、Linux）上都能正常运行。**

- 禁止写死仅某一平台可用的路径、命令、API、字体、shell、终端配置格式。
- 读取系统配置（终端字体、shell、默认应用、用户目录等）时，必须按 `process.platform` 分别解析：
  - **macOS**：`~/Library/...`、`defaults` / `plutil` 等
  - **Windows**：`%APPDATA%`、`%LOCALAPPDATA%`、Windows Terminal / VS Code 等
  - **Linux**：`~/.config/...`、常见终端/编辑器配置文件
- 平台特有能力要有安全降级：读不到配置时使用合理默认值，不得让功能在另两方系统上直接不可用。
- 新增系统相关能力时：实现 + 注释标明各平台分支；验证时至少静态检查三平台路径/分支完整，条件允许则在对应系统实测。
- UI/交互文案与快捷键说明需考虑平台差异（如 ⌘ vs Ctrl），不得默认只按 macOS 编写而不影响其它系统运行。

## 项目速览

Vela：Electron + Vue3 + better-sqlite3 的 AI 编程桌面端。

- `apps/desktop`：主进程（IPC、模型 DB、Agent）
- `apps/ui`：渲染层（shadcn-vue / Pinia）
- `packages/shared`：跨端类型
- UI 以 `DESIGN.md` 和 `apps/ui/src/styles.css` 的语义令牌为准。组件分层和操作约定见 `docs/design/UI_STYLE.md`，禁止在组件内写死色值。

## 模型配置相关约定

- 供应商：协议、名称、Base URL、API Key、User-Agent
- 模型：启用开关、自定义标记、上下文长度、能力开关（工具/推理/视觉/媒体）、推理强度多选
- 市区模型能力落 SQLite（`catalog_models`），添加自定义模型时按 ID 拆分匹配（如 `VW2TTQCH/deepseek-v4-flash` → `deepseek-v4-flash`）
- 知名厂商 Logo 资源放在 `apps/ui/src/components/brand/`


<!-- atlas-policy:v1 -->
<!-- spec: DESIGN.md -->
<!-- sha256: 44e0ad9c1a00b6f68782294bdc8f742add8595e1a6fbadccb7605fa50764e95d -->
<!-- decision: 5b3023f7795e65585900c76203addf122e8dbba60a5accafa5f014582a73b53f -->
<!-- atlas-flow:3 -->
### Web 设计约束
先用 coder 和 design-atlas，读[唯一设计定稿](<DESIGN.md>)，运行 status。沿用定稿的方向、系统、主题、排版与交互，偏离时修复实现。只有用户明确要求再次重构才能更换定稿。
先检索公共组件、变体、令牌、调用、请求和测试。优先复用，能力不足先优化公共组件，确有缺口先封装和验证。通过 components、ready 后才可组装页面，禁止页面私造公共控件、视觉或请求逻辑。
交付需做真实渲染、前后看图、操作回归与 accept，报告复用、结果和未测项。check 只核对定稿。缺少技能时仍按上述顺序执行。
<!-- /atlas-policy:v1 -->
