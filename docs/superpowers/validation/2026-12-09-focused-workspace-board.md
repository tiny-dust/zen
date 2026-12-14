# 工作区共享服务与当前会话改动验收

日期：2026-12-09。保留本轮开始前的全部未提交修改；未提交、重置或推送仓库。

## 最终行为

- 服务属于工作区，所有会话共享实例、健康状态、消费者与控制入口。服务启动复用不依赖仓库写入占用。
- 验证保护只限制其他会话停止/重启相关服务及其依赖，不阻塞服务复用、普通读取或文件修改。冲突返回带拥有者、原因、到期时间的结构化状态。
- Agent 保护随实际活跃运行续期，结束/暂停/取消/异常退出释放；工作流也在公布终态前等待释放。宿主生命周期钩子不开放给 worker 工具。
- 人工保护默认 15 分钟，可延长、结束；显式取消、归档、删除、移动会话、删除工作区均清理，包括侧聊。重启应用不恢复旧锁。
- 已核实外部服务的手动控制再次检查运行身份、PID 出生信息和端口，只向明确的单个 PID 发信号。自动退出/解除消费者只解除外部观察，不接管外部进程。Windows 无法核实外部 cwd 时保持只读，Vela 自己启动的服务仍可正常管理。
- 只显示选定会话实际产生记录的仓库。只读、无实际改动的操作、其他会话的既有脏文件、仅使用服务不算修改。自动回迁前迁移历史记录，回迁后保留原会话归属；源已与副本相同时也保留。
- 看板只保留“服务 / 当前会话改动”两页。重启后的旧终止实例不重复展示；没有新实例时仍保留最新停止/失败状态供操作，不隐藏清理未确认等异常证据。

## 实际开发实例

使用独立临时用户数据与数据库，运行最新构建的 Electron 主进程、preload、Agent utilityProcess 和 Vite UI。可复现模型只生成确定性工具调用，工具、IPC、服务进程、文件操作与 SQLite 均实际执行。

在临时 workspace 下建 console/auth/conductor 三个 Git 仓库，每仓库两个 HTTP 测试服务，端口 54120–54125。A 请求 console/auth 的前后端，B 请求 conductor/auth 的前后端：8 次获取对应 6 个实际实例；auth 前后端同时持有 A/B 消费者，PID 未重复。

人工验证：A 保护 auth，B 的相应重启/停止按钮禁用，后端调用返回 validation-protected；B 再次获取 auth 返回原实例/PID。B 通过真实 Agent editFile 修改 conductor/change.txt 成功，auth 保护仍在；B 改动页仅列出 conductor，而不是全部三个仓库。取消 A 后保护清除，B 从看板确认重启 auth，旧 PID 退出、新 PID 就绪，HTTP 返回成功。

Agent 验证：A 实际调用 protectManagedService 并执行长运行测试命令（hold 进程 PID 34325）；B 重启被保护服务返回 validation-protected，scope=run。显式取消 A 后，保护消失、长命令进程退出、原调用结束；B 成功重启，替换 PID 37363。没有遗留保护。随后从 UI 开启 console 验证，确认连带保护 auth 依赖，完成“延长 15 分钟 / 结束验证保护”操作。

最后保留开发实例与 6 个测试服务供检查，所有验证保护均已结束。测试数据独立于真实用户配置。

真实业务的 auth/console/conductor 六个原有进程未停止或重启。再次采集确认 PID（5540、46366、60831、88298、18832、20938）、HTTP 状态和 Git 状态与先前基线一致；auth 后端原有未跟踪 .DS_Store 保持原状。

## 自动化与交叉检查

- Desktop 全量：161 文件，2040 通过、6 跳过。
- Agent Core 全量：31 文件，483 通过。
- UI 全量：212 文件，1729 通过。
- 最后受影响的服务管理、IPC、工作流验证回归：4 文件，105 通过；最终重启历史 UI 回归：3 文件，12 通过。
- Electron 实际子进程 smoke：stream/browser/RPC/history、持久化失败、取消/崩溃、写入允许/拒绝、并发自动隔离与回迁全部通过。
- Electron production build、desktop/core TypeScript、UI vue-tsc、git diff --check 通过。
- 独立交叉检查发现的工作流续期泄漏、外部停止遗留依赖租约、失败重启遗留空闲依赖、成功重启的新依赖租约继承均已补回归并修复。
- 修正既有子任务测试的固定 280ms 等待，改为等待真实 waiting_user 状态，避免构建并行时的计时抖动；未放宽超时行为。
- coder 索引已刷新；check 为尺寸/enum 启发式报告（含构建输出及已有大文件），不作为通过测试的替代。

## 证据与边界

证据目录：`/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/zen-live-validation`。新增 guard-*.json、auto-guard-*.json、after-focused-final-business.json；截图 validation-protected-B.png、session-changes-only.png、validation-final-board.png。未拷贝数据库、API Key 或业务配置。

保护约束 Vela 的服务管理入口，不是操作系统级进程访问控制。冲突文件不会强制覆盖；自动回迁冲突仍保留隔离结果。实机验证平台是 macOS；Windows/Linux 的平台分支、安全降级及注入测试已有检查，但本轮未在相应机器实测。
