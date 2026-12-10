# Computer Use 验证记录

## 实现范围

见 [实现说明](../analysis/2026-12-10-computer-use.md)。保留现有版本号改动和之前所有功能，未替换 /Applications/Vela.app 或修改用户会话数据库。

## 原生与进程验证

- `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS electron scripts/computer-use-smoke.cjs`：真实 Electron 创建系统托盘，原生位图不是空图片，macOS 逻辑尺寸 16；活动/空闲图标均可创建。指定控制 ID 的停止回调调用一次，撤销后 observe/select 失败。
- 同一冒烟进程调用只读 NativeCuaBackend.probe，实际返回 `supported:true, backend:macOS Accessibility`。Swift 源码另有真实 swiftc 编译验证。没有发送用户应用操作或自动修改系统权限。
- `electron scripts/agent-process-smoke.cjs`：真实 utilityProcess 全部通过，覆盖桥调用、取消、无响应、异常退出、子任务终态、共享服务/自动隔离等原有链路。
- Agent 进程单元回归确认只暴露可序列化的 CUA 方法；beginRun/endRun 不能由 Worker RPC 调用。暂停、主任务完成、取消、关闭先撤销控制，子任务完成不提前撤销父任务。

## 重点回归

- 控制器：跨应用输入串行，同应用排他；stopAll 包含排队选择；旧轮次列表返回不会恢复控制；旧菜单不能停止新轮次；Worker stop 不等待自身退出；原生无响应有超时和队列撤销。
- 图像：只匹配目标窗口，Retina 使用窗口 DIP；未授权/窗口不可用保留真实 AX 与 screenshotError，不错误抓取其他窗口。
- 工具：计划阶段写操作拦截、权限分类、多模态图片输出、旧工具兼容、文字上限及中文输入语义。
- 状态：先订阅再读初始值，防旧请求覆盖新状态；停止失败在无活动会话时也可见；应用退出不允许异步初始化重新创建托盘或启用控制。
- Windows/X11 静态与模拟回归：PID/窗口变化、激活后几何变化、Unicode、焦点切换、滚轮符号、点击/拖动的独立按键释放、Wayland 明确降级。

## 界面实查

通过本机 Computer Use 接口打开隔离开发实例，在设置 → 权限确认“Computer Use（桌面控制）”入口、开关与说明已呈现。系统托盘是否创建和图标解码由真实 Electron 冒烟验证；没有将单元测试或探针等同于真实应用点击端到端验收。

## 最终回归结果

- Workspace 全量类型检查通过；最终 Electron 主进程、Worker、preload、renderer 构建通过。
- Agent 核心：37 文件、540 项通过。
- UI：227 文件、1835 项通过。
- 桌面本次链路（CUA service/native/controller/IPC/tray、Agent process/runner）：8 文件、117 项通过。
- 桌面全量首次运行：2183 项通过、6 项跳过，9 项 Git 重负载用例超时。并行重复时超时数量不稳定，未修改相关实现或放宽源码测试期限。
- 最终停止其他本轮宽范围检查、单独串行运行这 3 个文件：session-repository-handoff、workspace-auto-isolation、workspace-control，45 项全部通过，62.50 秒。不是将最初全量失败直接记为通过。
- 真实托盘与只读原生探针 smoke、真实 Agent Worker smoke 均通过；独立代码审查发现的点击取消释放问题修复后，平台专项 13 项通过，审查无剩余发现。
- `git diff --check` 通过。

## 验证限制

Windows/Linux 没有本机桌面环境，尚未做对应系统端到端操作。macOS 探针与托盘已实测；本轮没有让 Vela 实际修改用户正在使用的其他应用。

`coder --refresh` 已更新索引。`coder --check` 返回既有大文件/枚举启发式报告（包含生成的 out 文件）；按其要求不为清理报告而改动无关模块。
