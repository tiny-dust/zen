# 多会话工作区实际验证 · 2026-12-09

本机 macOS，独立 Vela Dev 实例。工作区绑定真实目录 /Users/reynold/Company/tars，创建 A、B 两个真实会话，并通过界面发送消息。模型响应来自本地可控 OpenAI 协议端点；渲染层、IPC、Agent utilityProcess、SQLite、服务管理、Git worktree 与文件操作均为产品实现。

测试配置与数据库隔离于 /tmp/zen-live-validation-jtxPFC，没有复制正式客户端的凭据或会话库。正式 Vela 客户端保持运行。

## 服务共享

开始时六个业务服务已经运行，因此验证的是请求启动时识别并复用已有服务，没有冷启动或重启业务后端，也没有执行 Maven 数据库迁移。

| 服务 | 端口 | 验证前与验证后监听 PID | HTTP 根路径 |
| --- | ---: | ---: | ---: |
| auth 前端 | 10001 | 5540 | 200 |
| auth 后端 | 8893 | 46366 | 401，受保护接口；TCP 健康检查通过 |
| console 前端 | 10003 | 60831 | 200 |
| console 后端 | 8894 | 88298 | 200 |
| conductor 前端 | 10002 | 18832 | 200 |
| conductor 后端 | 8892 | 20938 | 200 |

A 请求 console 与 auth 的前后端，B 请求 conductor 与 auth 的前后端。auth 前后端分别只登记一个活动实例，使用方同时为 A、B。随后通过普通 runTerminal 调用实际 vp dev、pnpm dev、mvn spring-boot:run 配方，A/B 共 8 条命令均返回共享服务成功，没有新业务进程。auth 前端只接受 IPv6，配方健康检查使用 ::1，避免把 IPv4 连接失败误认为服务未启动。

管理界面显示仓库、端口、使用会话和健康状态；外部既有进程标为只读复用，不能误操作停止/重启。

## 实际仓库并发修改

在真实 console 后端仓库创建两个明确命名的临时 txt 文件，没有编辑业务代码或配置。

1. A 写入 A=written，并通过实际 Node 子进程保持任务运行。
2. A 运行时切到 B；B 修改相同仓库文件的另一段，自动建立独立 worktree。
3. 核对源文件仍为 B=baseline，副本为 B=written；B 状态为等待回迁，源仓库仍由 A 执行。
4. 释放 A 的等待进程；A 再写入 A=finished 后结束。
5. 系统自动回迁，源文件同时包含 A=finished、B=written，所有未改动行逐字不变，待回迁记录为 0。

## 同一行冲突

A 写 VALUE=A-active 后保持运行，B 在副本写同一行为 VALUE=B-private。A 结束前再写 VALUE=A-final。结果：源文件保留 A-final，副本保留 B-private，面板显示回写冲突及保留路径，没有强行覆盖。之后对测试数据采用明确的冲突解决步骤，先对齐源版本，再将已经保存的 B 值作为独立字段写回；最终两份值均保留，记录清零。

## 实测发现并修复

- 已经运行的外部服务原本会被当成端口冲突；现在核对监听端口、规范工作目录、实际运行入口、进程出生信息与健康状态后只读复用。
- 拒绝同目录但不同脚本的监听进程；无法证明来源时不猜测、不启动替代进程、不发送终止信号。
- 外部进程自行重启、检查暂时失败和应用恢复后可以重新验证，恢复健康监控和会话使用方。
- 优雅退出后再次复用外部服务会保留原记录 ID，避免面板重复登记。
- 如实标记无法确认的源码版本：auth 前端引用的旧 VP CLI 文件已经从磁盘移除；conductor 后端实际使用另一个 worktree 的 JAR，不能把当前源码 HEAD 当成运行构建版本。

## 清理与证据

两个测试文件在内容核对并归档后删除；仅移除本轮两个临时 worktree 和基线副本。六个真实仓库最终分支、Git 状态、监听 PID 和 HTTP 状态均与开始时基线一致；auth 后端原有未跟踪 .DS_Store 保留。

证据目录：/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/zen-live-validation 。只归档选定截图、PID/消费者记录、源与副本内容和 Git 状态，不包含数据库、凭据、业务配置或完整工作副本。

[重启后的服务共享截图](/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/zen-live-validation/services-final-after-restart.png) · [冲突保留截图](/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/zen-live-validation/conflict-retained.png)

## 最终复测

- [x] 最终构建、类型检查与全量回归。
- [x] 重启开发实例后 A/B 普通启动命令继续复用原六个实例 ID 和 PID，没有新增记录。

本轮原生验证仅覆盖 macOS；Windows/Linux 未实机验证。Windows 无可靠 cwd 证据时保守拒绝只读接入外部进程，正常受管服务启动不受影响。

最终结果：桌面 158 个测试文件、1981 条通过、6 条条件跳过；UI 210 个文件、1721 条通过。桌面类型检查、UI 类型检查和 electron-vite 构建通过。最终重启后的原始六个实例 ID、PID 均相同，两个 auth 的 A/B 使用方均保留；普通启动命令再次 8/8 复用成功。开发实例保持打开，实际仓库无测试残留文件或 worktree。
