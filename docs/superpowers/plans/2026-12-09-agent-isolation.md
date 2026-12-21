# Agent 独立进程与聊天稳定性 Implementation Plan

> **For agentic workers:** 使用 subagent-driven-development 并行执行不重叠文件；主线程整合与验收。

**Goal:** 隔离 Agent 故障，消除已复现无界等待，修复系统工具与 Skills，精简聊天 UI。

**Architecture:** 每个活动 API 会话一个 utilityProcess，主进程通过有界 RPC 提供数据库、浏览器、MCP 与系统桥。保留现有消息和存储格式。

**Tech Stack:** Electron 44、AI SDK 7、TypeScript、Vue 3、better-sqlite3、Vitest。

**Spec:** ../specs/2026-12-09-agent-isolation-design.md

## Global Constraints

- macOS、Windows、Linux 可运行；只在本机实测的能力不得宣称三平台已实测。
- 不迁移 Rust、不更换模型协议、不自动重放副作用、不删除已有工作流/目标数据。
- UI 沿用 docs/design/UI_STYLE.md；无新增组件内硬编码色值。

## Review Focus

- 旧 run 迟到事件不能污染新 run。
- RPC/模型/工具取消后不能遗留永久 pending 或假释放资源锁。
- worker 崩溃后输出落库且下一轮可用；数据库故障不能当正常完成。
- 子任务等待审批不能被判模型失联，批准必须回到真实子会话。
- Skills 重装失败不破坏现有技能；截图与复制输入不能污染模型消息。

## Tasks

- [x] 主线程：添加 agent-rpc.ts/agent-process*.ts 与相应测试；先验证超时、断连、迟到回复失败，再实现；连接 agent-runner、index、会话消费者和 electron.vite 构建入口。
- [x] Agent 核心：为挂起模型/摘要/子任务/取消补红测试；实现模型空闲与取消收敛、审批路由、资源清理语义；跑 agent-core 回归。
- [x] Skills/CUA：复现 symlink 不可见、安装落点/GUI PATH、权限探测与截图闭环；测试先行修复，不扩大系统权限。
- [x] UI：去拥挤入口、修 token chip 复制/剪切/删除/序列化、连续消息与折叠工具；组件测试与类型检查。
- [x] 集成：更新相关 mocks；运行桌面/核心/UI受影响测试、类型检查、构建；实际 utilityProcess smoke 和故障注入；视觉验收。
- [x] 独立代码审阅并处理有效问题，刷新 coder 索引并运行 --check，记录未实测平台与仍受权限限制的能力。

## 验证记录（2026-12-09，macOS）

| 检查 | 结果 |
| --- | --- |
| 桌面端全量 Vitest | 146 文件，1830 通过，6 跳过 |
| agent-core 全量 Vitest | 31 文件，470 通过 |
| UI 全量 Vitest | 204 文件，1694 通过 |
| Skills 全量 Vitest | 1 文件，30 通过 |
| 类型检查 | desktop、Vue UI、agent-core、shared、skills、terminal |
| electron-vite 正式构建 | 通过；包含独立 agent-worker 入口 |
| 实际 Electron utilityProcess | 模型流 + 浏览器桥 RPC + 有序历史、存储失败、挂起取消、进程退出均通过 |
| 视觉预览 | 真实组件 + 模拟数据；桌面、440px窄屏、亮暗主题无溢出或控制台错误 |

桌面端6项跳过：4项依赖当前未安装的 PowerShell AST 检查、2项原有历史桥测试。曾出现原有 CLI 测试在并行构建时超过5秒；独立复核6/6通过，构建结束后完整桌面回归通过，未放宽超时。命令组、子任务、RPC和历史快照缺陷均有先失败再通过的回归证据。

CUA 未获得本机辅助功能授权，因此只验证编译、权限状态、截图协议和模拟执行，不宣称真实桌面点击已通过。Windows/Linux 没有实机运行，Wayland 当前明确不支持。MiMo 原生界面访问被权限拒绝，未逐像素复制。coder规模/枚举启发式仍有项目原有提示，不扩展本次范围。
