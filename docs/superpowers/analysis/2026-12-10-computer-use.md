# Vela Computer Use：实现与验证边界

## 参考依据

本次参考 ChatGPT/Codex 可观察的交互、官方公开说明和本机会话中可用的工具契约，没有取得或声称取得其私有实现。

- ChatGPT Computer Use：https://learn.chatgpt.com/docs/computer-use
- OpenAI 桌面操作示例：https://developers.openai.com/training/walkthroughs/using-your-computer-and-browser
- Electron 系统托盘：https://www.electronjs.org/docs/latest/api/tray

主要契约是：绑定应用 → 读取控件树和窗口截图 → 根据最新观察操作 → 再次观察；控制状态始终可见，用户可以在任务之外停止。应用授权、系统辅助功能授权和屏幕录制授权是不同层次。

## 本次替换的实现

旧工具主要提供整屏截图和全局鼠标键盘指令，没有目标应用身份、快照有效期、跨会话输入协调及菜单栏状态。新实现保留旧工具名称兼容调用，但生产 Agent 的鼠标键盘桥必须先绑定应用，所有动作经过同一控制器。

- Agent worker 只持有可序列化 RPC 方法。原生句柄、控件定位路径、截图、原生子进程和控制取消全部属于主进程。
- 每轮会话有独立控制 ID 和 AbortController。菜单和 UI 按控制 ID 停止，旧菜单不能停止新一轮。暂停、完成、取消、关闭均撤销本轮控制。
- 同一应用不能被两个会话同时控制。跨应用的选择和输入串行执行，避免前台焦点和鼠标互相争抢；只读观察可独立进行。
- 60 秒快照仅允许一次动作。原生层复核进程、窗口、几何、控件定位及指纹；过期或变化要求重新观察，不盲目继续。
- `type + elementId` 替换完整控件值；不传 elementId 时模拟键盘输入。文字限制为 16000 个 UTF-16 编码单元，不使用剪贴板覆盖用户内容。
- 停止立即撤销权限并中断原生调用，排队请求再次检查轮次。原生执行、取消和所属会话收尾均有期限，不无限等待。Worker 自己调用停止不会等待自身退出而造成 RPC 死锁。
- 窗口截图只匹配目标窗口 ID，使用窗口内 DIP 坐标；缺权限或找不到窗口保留控件树和明确 screenshotError，不使用其他窗口或整屏图片冒充观察。

## 系统入口与平台

macOS 常驻菜单栏 Vela 模板图标，活动时显示“控制中”；菜单显示 Computer Use、目标应用、任务、查看所属会话、停止指定控制及停止全部。Windows/Linux 使用系统托盘，桌面不支持托盘时不阻止启动，仍有应用顶栏停止入口。中文和英文按应用语言选择。

macOS 使用公开 Accessibility API 读取控件树、AXPress/AXValue 执行可用的语义操作。坐标和快捷键操作先验证目标前台窗口。运行时 Swift 组件需要 Xcode Command Line Tools；检查其自身授权，不能用 Electron 宿主授权代替组件授权。屏幕录制单独检测和引导，不自动修改系统权限。

Windows 使用 PowerShell/user32，Linux X11 使用 xdotool，当前两者明确报告 semantic/background=false，主要依赖目标窗口截图和前台输入。Wayland 返回明确不可用原因。没有声称三平台都具备 macOS 同等的后台控件树能力。

截图交给模型还取决于协议：当前支持 Anthropic Messages 和 OpenAI Responses 的工具图片；OpenAI Chat 等协议只返回控件树和明确提示，不能把本地图片路径当作模型已经看到截图。需要视觉验证时应使用同时支持视觉和工具图片的模型配置。

## 主要代码

- `apps/desktop/src/main/computer-use-control.ts`：轮次、所属会话、互斥、超时和停止。
- `apps/desktop/src/main/abilities/cua-native*.ts`：原生应用观察、动作和平台实现。
- `apps/desktop/src/main/abilities/cua.ts`：系统权限、窗口截图和 scoped bridge。
- `apps/desktop/src/main/computer-use-ipc.ts` / `computer-use-tray.ts`：系统菜单和 renderer 状态同步。
- `packages/agent-core/src/cua-tools.ts`：新旧 Agent 工具、权限分类与模型图片输出。
- `apps/ui/src/components/topbar/ComputerUseStatus.vue`：应用内状态、所属会话和停止。

## 验证

结果及真实系统权限限制见同日期 validation 文档。Windows/Linux 在本机做平台分支与脚本回归，尚未在对应系统桌面做端到端操作验证。
