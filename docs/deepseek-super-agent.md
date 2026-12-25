# 在 Vela 中使用 DeepSeek Super-agent

## 本地运行

打开输入框下方的「运行框架」，选择 **DeepSeek Super-agent · 本地**，再选择一个已启用、支持工具调用的 API 模型。可在同一菜单设为此项目新会话的默认框架。后台任务在「任务 → 新建任务 → Agent」中选「本地 · Super-agent」，再核对模型、目录与授权。全局默认仍是 Vela 内置。

本地模式无需部署 DSH 服务、设置远端变量或安装 GitHub CLI、tmux。调度在桌面应用内完成，模型请求发给选定供应商。选用云模型时，提示词和执行所需的工具结果会发送给该供应商，照常计费。只支持文本输入，不使用 ChatGPT 登录凭证。可以先用一个只读任务验证，例如「读 README，列出项目的验证命令，不运行它们」。

| 阶段 | 本地行为 |
|---|---|
| 接单 | Vela 嵌入 [DeepSeek 官方核心](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core)，只接收当前会话直接提交的指令。引擎负责接收、评估、工单授权、派发和回复。显式指令的受理规则在本地判断，无额外路由模型调用。 |
| 工作 | Vela 执行器使用本次选择的模型，沿用现有工作树、工具审批、任务授权、取消和用量统计。每轮主任务最多 64 个模型步骤，可另行委派最多两次串行只读研究，每次最多 8 步。研究只可使用已授权的读取、列目录和检索工具，不能再委派。步数上限无法保证固定费用。 |
| 追问 | 聊天中引擎发出问题后，在同一会话、工作树、模型和运行条件下回复即可续接原工单。后台任务遇到需要用户决定的条件时可报告阻塞，后台不开放终端。 |
| 存档 | 工作前后经 Vela 加密保存最新工单、最近 128 条请求的去重标识和最多 16 轮对话正文。过长的早期对话会裁掉。历史工具输出与模型内部推理不回放。正常完成后新请求另开工单。 |
| 恢复 | 暂停和待审批仅在当前进程有效。若上次运行中途退出，首次回来发送时会中止派发并提示核对，检查改动后再发送。不会自动重放中断的工具调用。 |

[内置源码与许可](../packages/agent-core/src/super-agent/upstream/)和 [Vela 本地适配器](../packages/agent-core/src/super-agent/local.ts)分开维护。桌面端没有启用上游的持续 GitHub 监听、自动提 PR、自动合并或独立常驻进程。关闭 Vela 后本地工作不会在云端继续。需要持续处理仓库事件的用户可以选择下方的远端模式。

## 远端运行（可选）

已保存的远端会话继续关联原服务，不会迁移到本地或自动改投。点击 **DeepSeek Super-agent · 远端** 才会检查连接。核对显示的服务与仓库后，再点一次选择。提交正文前仍有独立的系统确认框。以下部署步骤仅用于远端。

远端连接器对接 [dsh-superagent-prototype 0.1.0，提交 8c32a9d](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)。服务端使用原型的来源注册、评估、工单、订阅、执行器和状态库。Vela 提供一个新的来源、受限的连接协议和桌面客户端。协议由 Vela 定义，未获得 DeepSeek 官方认证。请保留原型的 [MIT 许可](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/LICENSE)。

## 部署前先明确边界

- 桌面端在 macOS、Windows 和 Linux 上都通过 HTTPS 通信。服务端部署在单独的受控环境。上游原型依赖 Unix 工具、GitHub CLI 和 tmux，无需在 Windows 桌面安装这些工具。
- 一套部署绑定一个 github.com 仓库、一个自动化 GitHub 写账号和一位 Vela 提交者。Worker 与 Router 可以全权限执行命令、访问服务端文件和发出 GitHub 请求。使用独立主机或隔离环境、专用系统账号、最低必要仓库权限及受保护的主分支。切勿放入个人 SSH 密钥、生产配置或 Vela 本地模型令牌。服务端另设费用和并发限制。Vela 无法逐项确认远端工具调用，也无法保证限制远端总 Token。
- 首次验证使用无真实数据的独立测试仓库。将 GitHub 主动观察、自动合并和额外消息源保持关闭。实际部署、创建可写账号或向外发送任务均应得到操作方授权。断开连接、关窗口、关电脑都无法保证终止已派发的工单。
- 桌面只发经用户确认的纯文本正文，未附带历史、附件、密钥、文件、工作树或本地修改。正文可能由用户粘贴敏感信息，提交前请检查全文。远端工作目录、分支和模型由服务配置，结果不会自动合并到本地。

## 服务端安装

1. 按 [上游部署文档](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/006-deployment.md) 准备单独的 DeepSeek Harness Web profile、单独的 GitHub 账号和服务工作树。核实原型 package.json 的 DSH 版本范围。下列步骤在固定提交的干净检出中完成，升级前先备份服务状态并重新核对接口。
2. 将本仓库 [integrations/deepseek-super-agent](../integrations/deepseek-super-agent/) 下的 `bridge.ts` 和 `vela.ts` 复制到上游的 `src/sources/`。将该目录的 `runtime.patch` 放在上游根目录。先运行第一条命令核实提交，再在上游根目录逐条应用补丁并构建。

   ```sh
   git rev-parse HEAD
   git apply --check runtime.patch
   git apply runtime.patch
   pnpm install --frozen-lockfile
   pnpm check
   ```

   `git rev-parse HEAD` 应返回 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`。补丁只在配置了连接器摘要的运行实例中注册 Vela Source。域事件经 `Runtime.receive` 投递，停止调用该工单的 `Engine.stopTicket`。管理面板和普通 DSH 会话均不能代替此扩展。
3. 用凭据管理器生成至少 32 个随机字节的单用户凭证，编码成无填充 Base64URL。在独立安全环境计算该字符串的 SHA-256 小写十六进制摘要，不包含换行。将原始字符串只交给对应的 Vela 桌面进程。将下列三项放入启动 **服务端 DSH profile** 的环境。使用 tmux 或进程管理器时确保环境实际传入该进程。

   | 服务变量 | 取值 |
   |---|---|
   | `VELA_SOURCE_TOKEN_SHA256` | 64 位小写十六进制摘要，不传原始凭证 |
   | `VELA_SOURCE_ACTOR` | 此凭证唯一对应的提交者标识，1 至 64 位小写字母、数字、下划线或短横线 |
   | `VELA_SOURCE_PORT` | 专用回环端口，1024 至 65535，与 DSH 管理端口分开 |

4. 启动这个安装了补丁的 profile。确认上游 Setup 通过、账号指向预期仓库、Vela Source 已启用。在 **Eval → On each Source → Vela** 的允许名单中添加与 `VELA_SOURCE_ACTOR` 完全一致的标识。服务未就绪或执行暂停时不接新请求，保留已绑定工单的查询和停止能力。
5. 通过独立域名的 HTTPS 反向代理将且仅将 `/vela/v1/` 原样转发到同机 `127.0.0.1` 的专用端口。使用受信任的 TLS 证书，保留 Authorization 和 X-Vela-Binding 请求头，禁用缓存、重定向、跨域、请求体日志及凭证日志，限制来源、频率与请求大小。不要暴露 DSH 管理 API、Web profile 或 GPU / 终端服务。客户端和代理间、代理与进程间的访问边界均由部署者负责。单凭回环端口无法隔离同机用户。

## 桌面配置

由受信任的启动器为 **Vela 主进程** 设置下列环境变量，然后启动 Vela。不要写入代码仓库、前端构建变量、命令行参数或共用 shell 配置。

| 桌面变量 | 取值 |
|---|---|
| `VELA_SUPER_AGENT_URL` | 仅 HTTPS 服务根地址，如 `https://vela-bridge.example.org`，无路径、账号、查询和片段 |
| `VELA_SUPER_AGENT_REPOSITORY` | 单仓库名，如 `example/project`，本地 origin 必须为同名 github.com HTTPS 或 SSH 远端 |
| `VELA_SUPER_AGENT_TOKEN` | 与服务摘要对应的 32 至 256 字符 Base64URL 原始凭证 |

主进程启动后从进程环境移除专用 TOKEN，避免继续传给子进程。桌面连接标识绑定服务地址、服务实例、仓库、GitHub 账号及提交者。变更绑定前先核对未结工单。轮换同一人的凭证时保持上述身份不变，更新服务端摘要与桌面凭证并重启。不要把已授权的身份转交给其他人。

选择匹配仓库的项目会话，确认允许完全访问后选择「DeepSeek Super-agent · 远端」。检查系统确认框中的服务域名、自动化账号、仓库与正文。取消不会投递任务。原型可能拒绝任务或要求补充信息。评审中、等待询问和已完成属于不同状态。

## 对账与故障处理

- 请求按同一运行 ID 的 SHA-256 确定稳定路径，接口不接受客户端指定的用户身份。提交和补充各使用独立幂等键。同一个键改写正文会被拒绝。提交响应丢失，先在原会话查状态，避免以新的运行 ID 重发。查询中断不会自动重试提交。
- 补充只允许投递给原线程唯一订阅的活动工单。若线程订阅已变化，请去服务面板核对。回传为当前状态快照，序号只在观察到变化后递增。断线可读取最新状态，不提供完整远端消息重放。
- 停止只影响该工单，不调用全局暂停。评估中会记录撤回意图，在工单出现后尝试停止，不能保证撤回先于 Worker 的第一条操作。停止未确认时保留原请求，在服务面板检查执行记录和仓库活动。停止无法撤销已发布的消息、分支或 PR。
- 连接器停用前应先核对全部在途工单。客户端即使丢失服务身份或连接配置，也可以由服务管理员在受控环境中按工单核查和停止。

## 远端连接器的本地验证

在 Vela 仓库下运行 `node --experimental-strip-types --test integrations/deepseek-super-agent/bridge.test.mjs`，在 `apps/desktop` 下运行 `pnpm exec vitest run src/main/super-agent/`。前者用本地域接口替身验证接单、补充、撤回和回执，后者用模拟网络和 Git 验证认证约束、状态、取消和错误处理，并在内存中连通客户端和服务端协议。两者都不创建真实工单。

正式启用前需在授权的隔离仓库中执行上游构建与测试，再校验拒绝接单、真实 Worker、跨端补充、进程重启、凭证轮换、断连、单工单停止和实际写入范围。未验证这些行为前请保留实验性标记。
