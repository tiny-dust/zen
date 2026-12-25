import { runTeamDiscussion } from "./team-discussion";
import { jsonSchema, tool } from "ai";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { relative, isAbsolute, sep } from "node:path";
import { z } from "zod";

import { readSkillById } from "@vela/skills";
import {
  formatConsoleForPrompt,
  formatExtractForPrompt,
  formatPerformanceForPrompt,
  formatSnapshotForPrompt,
} from "@vela/tools-browser";
import {
  editWorkspaceFile,
  listWorkspaceDir,
  readWorkspaceFile,
  resolveWorkspacePath,
  searchWorkspaceFiles,
  writeWorkspaceFile,
} from "@vela/tools-fs";
import { resolveDefaultShell, terminateAgentCommands } from "@vela/tools-terminal";

import type { ToolSet } from "ai";
import type {
  AgentStreamEvent,
  AskUserOption,
  AskUserQuestionEvent,
  McpAppToolOutput,
  TaskItem,
} from "@vela/shared";
import { isAskUserOptionPriority, MCP_TOOL_NAME_MAX, mcpToolWireName } from "@vela/shared";
import type { LockLabel, ResourceLock } from "./resource-lock";
import type { AgentSessionConfig } from "./agent-config";
import { createViewImageTool, protocolCarriesToolImages } from "./agent-image-tool";
import { uuidLike } from "./agent-parts";
import { runWebFetch } from "./agent-webfetch";
import { searchWeb } from "./agent-websearch";
import { truncateOutput } from "./agent-model";
import { isInspectionCommand } from "./command-inspection";
import { assertTaskPath, taskAllowsTool } from "./task-tool-scope";
import { createCuaTools } from "./cua-tools";

/** 工具文本结果统一输出上限：避免大输出每步重复挤占上下文 */
export const MAX_TOOL_RESULT_CHARS = 30_000;

function capToolResultText(result: string): string {
  if (result.length <= MAX_TOOL_RESULT_CHARS) {
    return result;
  }
  const note =
    `\n\n[工具输出已截断：原始 ${result.length} 字符，仅保留前 ${MAX_TOOL_RESULT_CHARS}；` +
    `请缩小查询范围或分次读取获取完整信息]`;
  return result.slice(0, MAX_TOOL_RESULT_CHARS) + note;
}

type ToolExecute = (input: unknown, options: unknown) => Promise<unknown>;

export interface ToolHooks {
  /** askUser 工具挂起等待用户回答 */
  waitForUserAnswer(question: AskUserQuestionEvent, toolCallId: string): Promise<string>;
  emitAskEvent(question: AskUserQuestionEvent): void;
  emitAskResolved(askId: string, toolCallId: string, answer: string): void;
}

export interface ToolSetRuntime {
  explicitSkillNames?: ReadonlySet<string>;
  resourceLock?: ResourceLock;
  ownerLabel?: string;
  multiAgentTools?: ToolSet;
  onDiscussionState?: (state: "running" | "awaiting_answers" | "completed" | "failed", openQuestions?: string[]) => void;
  onDiscussionAnswer?: (question: string, fallbackQuestion?: string) => { matched: boolean; pending: string[] };
  /** 测试注入：shell 环境快照（默认用进程内缓存的真实快照） */
  shellEnv?: () => Promise<Record<string, string>>;
}

async function exclusive<T>(
  runtime: ToolSetRuntime | undefined,
  kind: LockLabel,
  fn: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  onWait?: (waiting: boolean) => void,
): Promise<T> {
  const lock = runtime?.resourceLock;
  const owner = runtime?.ownerLabel ?? "agent";
  if (!lock) {
    return await fn(signal);
  }
  // 等锁阶段可被 abort / 等锁上限中断：否则持锁任务卡死时，后续独占工具永久排队，会话假死
  return lock.run(owner, kind, fn, signal, onWait ? { onWait } : undefined);
}

/**
 * 从用户回答里挑出命中的选项：单选是整段文本，多选按「、/，/；」拼接，
 * 因此逐段精确匹配，避免把一个选项当成另一个选项的子串。
 */
function pickedOptionsOf(answer: string, options: AskUserOption[]): AskUserOption[] {
  const tokens = new Set([answer.trim(), ...answer.split(/[、,，;；]/).map((part) => part.trim())]);
  return options.filter((option) => tokens.has(option.label));
}

/** 模型偶尔把任务描述输出成键名、值为空串；仅在字段唯一时恢复为 label。 */
function normalizeTaskItem(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input) || "label" in input) {
    return input;
  }
  const entries = Object.entries(input);
  if (entries.length !== 3) {
    return input;
  }
  const id = entries.find(([key]) => key === "id")?.[1];
  const done = entries.find(([key]) => key === "done")?.[1];
  const description = entries.find(([key]) => key !== "id" && key !== "done");
  if (typeof id !== "string" || typeof done !== "boolean" ||
      !description || !description[0].trim() || description[1] !== "") {
    return input;
  }
  return { id, label: description[0], done };
}

export function buildToolSet(
  workspaceRoot: string,
  emit: (event: AgentStreamEvent) => void,
  sessionId: string,
  config: AgentSessionConfig,
  hooks: ToolHooks,
  runtime?: ToolSetRuntime,
): ToolSet {
  /** shell 环境快照来源：默认进程内缓存的真实快照，测试可注入（模拟永不 resolve） */
  const resolveShellEnv = runtime?.shellEnv ?? getShellEnvSnapshot;
  const requestedSkills = runtime?.explicitSkillNames ?? new Set(config.explicitSkillNames);

  /**
   * 等锁可见性：排队时把工具进度写成 waiting-lock:<label>（带 waitingLock 字段），
   * 拿到锁后补一条不带该字段的进度让标记消失。锁空闲时不发事件（零噪音）。
   */
  const reportLockWait =
    (kind: LockLabel, toolCallId: string, toolName: string) => (waiting: boolean) => {
      emit({
        type: "tool_progress",
        sessionId,
        event: {
          toolCallId,
          toolName,
          message: waiting ? `waiting-lock:${kind}` : "运行中",
          ...(waiting ? { waitingLock: kind } : {}),
        },
      });
    };

  function sessionPath(path: string): string {
    const absolute = resolveWorkspacePath(workspaceRoot, path || ".");
    if (!config.sourceWorkspaceRoot) return absolute;
    const source = resolveWorkspacePath(config.sourceWorkspaceRoot, ".");
    const location = relative(source, absolute);
    if (location === "" || (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`)))
      return resolveWorkspacePath(workspaceRoot, location || ".");
    return absolute;
  }

  async function resolveReadPath(path: string): Promise<string> {
    const absolute = sessionPath(path);
    await assertTaskPath(config.taskScope, absolute);
    if (config.mutationBridge?.resolvePath) {
      const resolved = await config.mutationBridge.resolvePath(absolute);
      await assertTaskPath(config.taskScope, resolved);
      return resolved;
    }
    return config.sourceWorkspaceRoot ? absolute : path;
  }

  async function mutateFile<T>(path: string, action: (target: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const absolute = sessionPath(path);
    await assertTaskPath(config.taskScope, absolute);
    const location = relative(resolveWorkspacePath(workspaceRoot, "."), absolute);
    const authorizedExternal = location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location);
    // This execution is reached only after the tool approval boundary has authorized the path.
    const prepared = await config.mutationBridge?.prepare?.([absolute], "file", authorizedExternal ? { authorizedExternal: true } : undefined);
    const token = prepared?.token ?? await (authorizedExternal
      ? config.mutationBridge?.begin([absolute], "file", { authorizedExternal: true })
      : config.mutationBridge?.begin([absolute], "file"));
    const target = prepared?.paths?.[0] ?? (config.sourceWorkspaceRoot ? absolute : path);
    let success = false;
    try {
      if (config.taskScope) await assertTaskPath(config.taskScope, resolveWorkspacePath(workspaceRoot, target));
      if (signal?.aborted) throw new Error("已中断（暂停或取消）");
      const result = await action(target);
      success = true;
      return result;
    } finally {
      if (token) await config.mutationBridge?.finish(token, success);
    }
  }

  const toolSet: ToolSet = {
    readFile: tool({
      description:
        "Read a UTF-8 text file. Prefer paths relative to the workspace root; absolute paths " +
        "(including files outside the workspace, e.g. ~/.agents/skills) are also allowed — " +
        "~ expands to the home directory.",
      inputSchema: z.object({
        path: z
          .string()
          .describe("Path relative to the workspace root, or an absolute path (~/... allowed)."),
      }),
      execute: async ({ path }) => {
        const result = await readWorkspaceFile(workspaceRoot, await resolveReadPath(path));
        if (result.content.length <= MAX_TOOL_RESULT_CHARS) {
          return result.content;
        }
        const note =
          `\n\n[文件内容已截断：原始 ${result.content.length} 字符，仅保留前 ${MAX_TOOL_RESULT_CHARS}；` +
          `完整文件仍在 ${path}，可用 searchFiles content 模式按片段检索]`;
        // 后缀计入上限：readFile 自身截断后总输出不超上限，通用包装层对它就是 no-op
        return result.content.slice(0, MAX_TOOL_RESULT_CHARS - note.length) + note;
      },
    }),
    writeFile: tool({
      description:
        "Create or overwrite a UTF-8 text file. Relative paths resolve against the workspace root; " +
        "absolute paths (including outside the workspace, ~/... allowed) are also supported.",
      inputSchema: z.object({
        path: z
          .string()
          .describe("Path relative to the workspace root, or an absolute path (~/... allowed)."),
        content: z.string().describe("Full file content to write."),
      }),
      execute: async ({ path, content }, { toolCallId, abortSignal }) => {
        return exclusive(
          runtime,
          "write",
          async (signal) => mutateFile(path, async (target) => {
            // 检查点只是回退保障，备份失败不应让写入本身中断
            let checkpointId: string | null = null;
            try {
              checkpointId = (await config.checkpointBridge?.backupFile(target)) ?? null;
            } catch {
              // 忽略备份错误
            }
            if ((signal ?? abortSignal)?.aborted) throw new Error("已中断（暂停或取消）");
            const result = await writeWorkspaceFile(workspaceRoot, target, content);
            // 写入成功后补改后副本（撤销后可重新套用）；失败不影响写入结果
            try {
              await config.checkpointBridge?.afterFile?.(target, checkpointId);
            } catch {
              // 忽略改后副本错误
            }
            return result;
          }, signal ?? abortSignal),
          abortSignal,
          reportLockWait("write", toolCallId, "writeFile"),
        );
      },
    }),
    editFile: tool({
      description:
        "Edit a file by exact string replacement. oldString must match exactly (and uniquely unless replaceAll=true). Prefer this over writeFile for small changes.",
      inputSchema: z.object({
        path: z
          .string()
          .describe("Path relative to the workspace root, or an absolute path (~/... allowed)."),
        oldString: z.string().describe("Exact text to replace."),
        newString: z.string().describe("Replacement text."),
        replaceAll: z.boolean().optional().describe("Replace every occurrence (default false)."),
      }),
      execute: async ({ path, oldString, newString, replaceAll }, { toolCallId, abortSignal }) => {
        return exclusive(runtime, "write", async (signal) => mutateFile(path, async (target) => {
          // 检查点只是回退保障，备份失败不应让写入本身中断
          let checkpointId: string | null = null;
          try {
            checkpointId = (await config.checkpointBridge?.backupFile(target)) ?? null;
          } catch {
            // 忽略备份错误
          }
          if ((signal ?? abortSignal)?.aborted) throw new Error("已中断（暂停或取消）");
          const result = await editWorkspaceFile(
            workspaceRoot,
            target,
            oldString,
            newString,
            replaceAll ?? false,
          );
          if (result.replacements === 0) {
            throw new Error(
              `oldString not found in ${path}; read the file first and copy exact text${result.hint ? ` (${result.hint})` : ""}`,
            );
          }
          // 写入成功后补改后副本（撤销后可重新套用）；失败不影响写入结果
          try {
            await config.checkpointBridge?.afterFile?.(target, checkpointId);
          } catch {
            // 忽略改后副本错误
          }
          return result;
        }, signal ?? abortSignal), abortSignal, reportLockWait("write", toolCallId, "editFile"));
      },
    }),
    listDir: tool({
      description:
        "List one directory level (no recursion). Relative paths resolve against the workspace root; " +
        "absolute paths (including outside the workspace) are also allowed. Omit or '' for the workspace root.",
      inputSchema: z.object({
        path: z
          .string()
          .optional()
          .describe("Directory path relative to the workspace root or absolute. Omit or '' for root."),
      }),
      execute: async ({ path }) => {
        const result = await listWorkspaceDir(workspaceRoot, await resolveReadPath(path ?? ""));
        const lines = result.entries.map((entry) => `${entry.isDir ? "d" : "-"} ${entry.name}`);
        if (result.truncated) {
          lines.push(`[条目过多：仅显示前 ${result.entries.length} 项]`);
        }
        return lines.join("\n");
      },
    }),
    searchFiles: tool({
      description:
        "Search the workspace by file name or file content. Returns path/line/snippet hits.",
      inputSchema: z.object({
        query: z.string().describe("Text to search for."),
        mode: z.enum(["name", "content"]).describe("name = file names, content = file contents."),
      }),
      execute: async ({ query, mode }) => {
        const sourceResult = await searchWorkspaceFiles(workspaceRoot, query, mode);
        const allMappings = await config.mutationBridge?.mappings?.() ?? [];
        const within = (root: string, path: string) => {
          const rel = relative(root, path);
          return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
        };
        const mappings = allMappings.filter(mapping => !allMappings.some(parent => parent !== mapping && within(parent.source, mapping.source)));
        const hits = sourceResult.hits.filter(hit => !mappings.some(mapping => within(mapping.source, resolveWorkspacePath(workspaceRoot, hit.path))));
        let truncated = sourceResult.truncated;
        for (const mapping of mappings) {
          const result = await searchWorkspaceFiles(mapping.target, query, mode);
          truncated ||= result.truncated;
          hits.push(...result.hits.map(hit => ({ ...hit, path: relative(workspaceRoot, resolveWorkspacePath(mapping.source, hit.path)).split(sep).join("/") })));
        }
        if (!hits.length) {
          return "no matches";
        }
        const lines = hits
          .slice(0, 40)
          .map((hit) => (hit.line > 0 ? `${hit.path}:${hit.line}: ${hit.snippet}` : `${hit.path}`));
        if (truncated) {
          lines.push("[结果已截断：命中过多或扫描范围达上限，请用更精确的查询缩小范围]");
        }
        return lines.join("\n");
      },
    }),
    runTerminal: tool({
      description:
        "Run a shell command. Include progressLabel for long or multi-step tasks. Set cwd to the repository directory in multi-repository workspaces. For long-running services set workspaceService=true so the user can see status and logs in Workspace Management. Recognized development servers are shared automatically. Only the user can answer interactive service prompts there. Other commands are non-interactive. Output is truncated.",
      inputSchema: z.object({
        progressLabel: z.string().optional().describe(
          "Short public action phrase in the user's language describing what you are doing and why, e.g. '检查登录测试以定位超时原因'. Omit commands, arguments, paths, secrets, private reasoning and outcome claims.",
        ),
        command: z.string().describe("The shell command to run."),
        workspaceService: z.boolean().optional().describe("Set true to start a long-running service in Workspace Management with live status and logs. Use a single project launch command, without shell wrappers or redirection."),
        cwd: z.string().optional().describe("Repository directory, relative to workspace root or absolute. Defaults to workspace root."),
        timeoutMs: z
          .number()
          .optional()
          .describe("Timeout in ms (default 120000, max 300000)."),
      }),
      execute: async ({ command, timeoutMs, cwd, workspaceService }, { toolCallId, abortSignal }) => {
        // 上限保持 120s / 300s：问题不在数值，而是计时器原先要等 spawn 之后才装
        const limitMs = Math.min(Math.max(timeoutMs ?? 120_000, 1000), 300_000);
        return exclusive(
          runtime,
          "terminal",
          async (lockSignal) => {
            // 锁转发的 signal 覆盖「等锁前就 abort」的情况；无锁时退回工具自带的
            const signal = lockSignal ?? abortSignal;
            if (signal?.aborted) return { ok: false, exitCode: -1, output: "已中断（暂停或取消）" };
            // Only a simple leading cd is normalized. Shell expressions remain untouched.
            const leadingCd = !cwd ? /^\s*cd\s+(?:"([^"`$]+)"|'([^']+)'|([^\s;&|<>`$]+))\s*&&\s*([\s\S]+)$/.exec(command) : null;
            const logicalCwd = sessionPath(cwd ?? leadingCd?.[1] ?? leadingCd?.[2] ?? leadingCd?.[3] ?? ".");
            await assertTaskPath(config.taskScope, logicalCwd);
            const actualCommand = leadingCd?.[4] ?? command;
            if (config.sourceWorkspaceRoot) {
              // Shell programs are opaque: do not rewrite their payloads or silently write the old checkout.
              const normalize = (value: string) => {
                const normalized = value.replaceAll("\\\\", "\\").replaceAll("\\", "/");
                return process.platform === "win32" ? normalized.toLowerCase() : normalized;
              };
              const source = normalize(resolveWorkspacePath(config.sourceWorkspaceRoot, "."));
              if (normalize(actualCommand).includes(source))
                throw new Error(`会话已移交至工作树 ${workspaceRoot}，请用相对路径或 cwd；命令不能引用原工作区绝对路径。`);
            }
            const serviceCwd = config.mutationBridge?.resolvePath ? await config.mutationBridge.resolvePath(logicalCwd) : logicalCwd;
            await assertTaskPath(config.taskScope, serviceCwd);
            const shared = await config.managedServicesBridge?.tryAcquireCommand?.({
              command: actualCommand, cwd: serviceCwd, ...(workspaceService ? { workspaceService: true } : {}),
            });
            if (shared) {
              if (!shared.ok) {
                const records = shared.instanceId ? await config.managedServicesBridge?.instances?.().catch(() => undefined) : undefined;
                const failed = records?.ok && records.value.find(item => item.id === shared.instanceId && item.cwd === serviceCwd && item.status === "failed");
                return { ok: false, exitCode: -1, output: failed
                  ? `工作区服务 ${failed.name} (${failed.id}) 启动失败：${shared.error}\n${failed.output?.slice(-4000) ?? ""}` : shared.error };
              }
              const instance = shared.value;
              const ports = instance.ports.map(port => `:${port}`).join(" ");
              const status = instance.terminal === "waiting" ? "等待用户在工作区管理中选择"
                : !ports && instance.status === "ready" ? "进程已启动，尚未确认监听端口" : instance.status;
              return { ok: true, exitCode: 0, output: `工作区服务 ${instance.name} (${instance.id})：${status} ${ports}\n实时状态和日志见工作区管理。\n${instance.output?.slice(-8000) ?? ""}` };
            }
            if (workspaceService) return { ok: false, exitCode: -1, output: "工作区管理未识别此目录下的启动命令。请核对项目启动脚本或已保存的服务配方。未启动独立进程。" };
            const location = relative(resolveWorkspacePath(workspaceRoot, "."), logicalCwd);
            const authorizedExternal = location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location);
            // Version/diagnostic probes do not need a writable repository snapshot.
            const inspection = isInspectionCommand(actualCommand);
            const prepared = inspection ? undefined : await config.mutationBridge?.prepare?.([logicalCwd], "command", authorizedExternal ? { authorizedExternal: true } : undefined);
            const commandCwd = prepared?.cwd ?? prepared?.paths?.[0] ?? serviceCwd;
            const mutationToken = inspection ? undefined : prepared?.token ?? await (authorizedExternal
              ? config.mutationBridge?.begin([logicalCwd], "command", { authorizedExternal: true })
              : config.mutationBridge?.begin([logicalCwd], "command"));
            return await new Promise<{ ok: boolean; exitCode: number; output: string }>(
              (resolve, reject) => {
                // 持续运行的命令（dev server / watch）：边跑边收输出尾部，
                // 节流推送 tool_progress.outputTail 供「进程」节实时刷新；仅保留尾部限量
                const TAIL_LIMIT = 8000;
                const OUTPUT_LIMIT = 1024 * 1024;
                let tail = "";
                let stdoutText = "";
                let stderrText = "";
                let lastEmitAt = 0;
                // settle 兜底：close 回调 / 超时 / abort 可能竞态，只取第一个结果；
                // 暂停/取消先停止整组命令，再释放工具与资源锁，避免旧命令继续写盘
                let settled = false;
                let interrupted = false;
                let child: ReturnType<typeof spawn> | null = null;
                let childPid = 0;
                let timedOut = false;
                let exitCode: number | null = null;
                let drainTimer: ReturnType<typeof setTimeout> | null = null;
                let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
                /** deadline 覆盖「环境准备 + 命令执行」：只有命令阶段才杀死进程 */
                let phase: "env" | "command" = "env";
                const appendChunk = (chunk: string, isStderr: boolean) => {
                  if (settled) {
                    return; // 已结算后不再刷进度：close 前的残留数据只入缓存，不发无效 tool_progress
                  }
                  tail = (tail + chunk).slice(-TAIL_LIMIT);
                  if (isStderr) {
                    stderrText = (stderrText + chunk).slice(-OUTPUT_LIMIT);
                  } else {
                    stdoutText = (stdoutText + chunk).slice(-OUTPUT_LIMIT);
                  }
                  const now = Date.now();
                  if (now - lastEmitAt < 500) {
                    return;
                  }
                  lastEmitAt = now;
                  emit({
                    type: "tool_progress",
                    sessionId,
                    event: {
                      toolCallId,
                      toolName: "runTerminal",
                      message: "运行中",
                      outputTail: tail,
                    },
                  });
                };
                const combinedSoFar = () =>
                  `${stdoutText}${stderrText ? `\n[stderr]\n${stderrText}` : ""}`.trim();
                const settle = (value: { ok: boolean; exitCode: number; output: string }, stopShell = false) => {
                  if (settled) return;
                  // close / deadline 竞态只启动一次结算，真正 resolve 要等清理验收。
                  settled = true;
                  if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
                  if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
                  void (async () => {
                    try {
                      if (stopShell) await killShell();
                      if (childPid > 0) {
                        const finalize = async (aborted: boolean) => {
                          if (config.servicesBridge) {
                            await config.servicesBridge.settle(childPid, aborted ? { interrupted: true } : undefined);
                          } else if (aborted) {
                            // 无 Electron host 的调用同样必须确认整组停止，不能只发TERM就释放锁。
                            await terminateAgentCommands([childPid]);
                          }
                        };
                        const wasInterrupted = interrupted;
                        try {
                          await finalize(wasInterrupted);
                        } catch (error) {
                          // 普通交接失败不能跳过已经请求的中断清理；中断清理本身失败则直接上报。
                          if (wasInterrupted || !interrupted) throw error;
                        }
                        // 交接期间收到取消，无论普通交接成功或失败，都要确认整组停止。
                        if (!wasInterrupted && interrupted) await finalize(true);
                      }
                      if (mutationToken) {
                        await config.mutationBridge?.finish(mutationToken, value.ok && !interrupted,
                          !interrupted && childPid > 0 ? childPid : undefined);
                      }
                      resolve(interrupted ? { ok: false, exitCode: -1, output: "已中断（暂停或取消）" } : value);
                    } catch (error) {
                      reject(error);
                    } finally {
                      signal?.removeEventListener("abort", onAbort);
                    }
                  })();
                };
                // 正常超时仅停止shell，孙进程保留为服务；必须等shell真实exit才允许交接。
                const killShell = async (): Promise<void> => {
                  const proc = child;
                  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
                  await new Promise<void>((resolveStopped, rejectStopped) => {
                    let escalation: ReturnType<typeof setTimeout> | undefined;
                    let deadline: ReturnType<typeof setTimeout> | undefined;
                    const finish = (error?: unknown) => {
                      clearTimeout(escalation); clearTimeout(deadline);
                      proc.removeListener("exit", onExit);
                      if (error) rejectStopped(error); else resolveStopped();
                    };
                    const onExit = () => finish();
                    proc.once("exit", onExit);
                    escalation = setTimeout(() => {
                      try { proc.kill("SIGKILL"); } catch (error) { finish(error); }
                    }, 2000);
                    deadline = setTimeout(() => finish(new Error("命令shell尚未确认停止，不能继续执行终端操作")), 3500);
                    try { proc.kill(); } catch (error) { finish(error); }
                  });
                };
                const onAbort = () => {
                  interrupted = true;
                  settle({ ok: false, exitCode: -1, output: "已中断（暂停或取消）" });
                };
                // 进入 execute 就装 deadline（含下面的 shell 环境快照）。
                // env 准备挂住时也要结算：否则计时器永远等不到装的那一刻，工具永久「运行中」
                deadlineTimer = setTimeout(() => {
                  if (phase === "env") {
                    settle({
                      ok: false,
                      exitCode: -1,
                      output: `timeout:env_prepare：shell 环境准备超过 ${limitMs}ms 未完成，命令未执行`,
                    });
                    return;
                  }
                  timedOut = true;
                  // 孙进程可能一直持有stdio；仅等待shell退出，再把孙进程交给服务登记表。
                  settle({
                    ok: false,
                    exitCode: exitCode ?? -1,
                    output: truncateOutput(combinedSoFar() || "(no output)"),
                  }, true);
                }, limitMs);
                if (signal?.aborted) {
                  onAbort();
                  return;
                }
                signal?.addEventListener("abort", onAbort, { once: true });
                void (async () => {
                  let shellEnv: Record<string, string> = {};
                  try {
                    // 用户 shell 环境快照（PATH 等）：GUI 启动的进程缺 ~/.zshrc 等交互配置，
                    // 直接继承 process.env 会高频 command not found；首调捕获一次，进程内缓存
                    shellEnv = await resolveShellEnv();
                  } catch {
                    // 快照失败回退 process.env（与旧行为一致）
                  }
                  if (settled) {
                    return; // deadline / abort 已结算：不再 spawn
                  }
                  phase = "command";
                  // spawn（而非 exec）：detached 让 shell 真正成为进程组长（pgid = pid，
                  // exec 不转发 detached），正常超时保留服务，明确中断则整组终止并验收。
                  // stdin = ignore：等待输入的命令立刻 EOF 退出，而不是挂到超时
                  const proc = spawnAgentCommand(commandCwd, actualCommand, shellEnv);
                  child = proc;
                  childPid = proc.pid ?? 0;
                  if (childPid > 0) {
                    config.servicesBridge?.track({
                      sessionId,
                      command: actualCommand,
                      cwd: commandCwd,
                      pid: childPid,
                    });
                  }
                  // spawn 异步失败（shell 不存在/cwd 失效）必须兜底结算：
                  // 无 error 监听会变成 unhandled 'error' 事件直接崩进程
                  proc.on("error", (error) => {
                    settle({
                      ok: false,
                      exitCode: -1,
                      output: `failed to start command: ${error.message}`,
                    });
                  });
                  proc.on("exit", (code) => {
                    exitCode = code;
                    if (settled) return;
                    // shell 退出 ≠ close：孙进程可能仍持有管道。给一个短暂收尾窗口把已产出
                    // 的输出收完，窗口过后仍未 close 则按已收输出结算——否则 close 永不触发，
                    // 工具与 exclusive 锁一起挂死（「运行中」无下文的根因）
                    drainTimer = setTimeout(() => {
                      settle({
                        ok: !timedOut && code === 0,
                        exitCode: code ?? 1,
                        output: truncateOutput(combinedSoFar() || "(no output)"),
                      });
                    }, 1000);
                  });
                  proc.on("close", (code) => {
                    // 与原 exec 契约一致：stdout 在前，stderr 以 [stderr] 标记拼接
                    const combined =
                      `${stdoutText}${stderrText ? `\n[stderr]\n${stderrText}` : ""}`.trim();
                    settle({
                      ok: !timedOut && code === 0,
                      exitCode: code ?? 1,
                      output: truncateOutput(combined || "(no output)"),
                    });
                  });
                  proc.stdout?.on("data", (chunk) => appendChunk(String(chunk), false));
                  proc.stderr?.on("data", (chunk) => appendChunk(String(chunk), true));
                })();
              },
            );
          },
          abortSignal,
          reportLockWait("terminal", toolCallId, "runTerminal"),
        );
      },
    }),
    askUser: tool({
      description:
        "Ask the user one question with optional preset options; shown above the chat input. " +
        "Every option carries a recommendation level so the user sees your preference at a glance: " +
        "strong = strongly recommend doing this, recommended = recommend, neutral = viable but no strong " +
        "preference, avoid = not recommended. Mark levels honestly instead of labelling everything strong. " +
        "Options render as a vertical list sorted by level (strong first, avoid last); single-select by default " +
        "(one tap answers), and the picked option's level is echoed in the result. " +
        "Set multiSelect=true when the options are not mutually exclusive (the user picks several and submits together). " +
        "Multiple questions may be pending at once (from this agent or parallel sub-agents); the user can answer them in any order and revise earlier answers before submitting. " +
        "Use when the requirement has branches, key info is missing, or several implementations are reasonable. Never ask what you can find out from the code.",
      inputSchema: z.object({
        question: z.string().describe("One concrete question."),
        options: z
          .array(
            z.object({
              label: z
                .string()
                .describe("Option text; the picked label is returned to you as the answer."),
              priority: z
                .enum(["strong", "recommended", "neutral", "avoid"])
                .describe(
                  "Recommendation level shown as a badge: strong = strongly recommend, " +
                    "recommended = recommend, neutral = viable but no strong preference, avoid = not recommended.",
                ),
            }),
          )
          .optional()
          .describe("2-6 preset answers with recommendation levels; empty for free text only."),
        multiSelect: z
          .boolean()
          .optional()
          .describe("Set true when several options may be chosen at once; default single-select."),
        allowFreeText: z.boolean().optional().describe("Whether free text is allowed (default true)."),
        discussionQuestion: z.string().optional().describe(
          "When answering a discussion openQuestions item, copy that item exactly here. The development gate opens after every listed question has been answered.",
        ),
      }),
      execute: async ({ question, options, multiSelect, allowFreeText, discussionQuestion }, { toolCallId }) => {
        const askId = uuidLike();
        // 个别供应商不按 schema 校验参数：等级缺失/非法时按 neutral 兜底，空文案选项丢弃
        const resolvedOptions: AskUserOption[] = (options ?? [])
          .slice(0, 6)
          .map((option) => ({
            label: option.label.trim(),
            priority: isAskUserOptionPriority(option.priority) ? option.priority : "neutral",
          }))
          .filter((option) => option.label.length > 0);
        const event: AskUserQuestionEvent = {
          askId,
          toolCallId,
          question,
          options: resolvedOptions,
          multiSelect: multiSelect === true,
          allowFreeText: allowFreeText !== false,
        };
        // 先登记 askId 再通知界面；用户立刻点击答案时也必须能路由到等待者。
        const answerPromise = hooks.waitForUserAnswer(event, toolCallId);
        hooks.emitAskEvent(event);
        const answer = await answerPromise;
        const discussionGate = runtime?.onDiscussionAnswer?.(discussionQuestion?.trim() || question, question);
        if (discussionGate && !discussionGate.matched && discussionGate.pending.length) {
          emit({ type: "tool_progress", sessionId, event: { toolCallId, toolName: "askUser",
            message: `已收到回答，但未匹配讨论待定问题；仍有 ${discussionGate.pending.length} 个待确认问题` } });
        }
        hooks.emitAskResolved(askId, toolCallId, answer);
        // 结果把选中选项的等级回给模型：方便它接着按用户的选择走（多选答案按「、」拼接）
        return { answer, picked: pickedOptionsOf(answer, resolvedOptions),
          ...(discussionGate?.pending.length ? { discussionQuestionsPending: discussionGate.pending } : {}) };
      },
    }),
    loadSkill: tool({
      description:
        "Load SKILL.md for a matching listed skill or one explicitly requested by the user (e.g. /skill:name).",
      inputSchema: z.object({
        skillId: z
          .string()
          .describe('Skill name (e.g. "coder").'),
      }),
      execute: async ({ skillId }) => {
        // 已列出的技能按目录直接读取，避免每次按名称调用都重扫全部技能。
        const key = skillId.trim();
        const listed = config.skills?.find((skill) => skill.name === key || skill.id === key);
        const found = await readSkillById(listed?.id ?? skillId, config.skillExtraPaths ?? [], requestedSkills);
        // 本轮清单外只允许用户点名，目录别名和绝对路径也按解析后的技能名判断。
        if (!found || (config.skills && found.name !== listed?.name && !requestedSkills.has(found.name))) {
          throw new Error(`skill not found or not allowed: ${skillId}`);
        }
        return found;
      },
    }),
    ...(config.teamBridge && config.collaborationEnabled !== false
      ? {
          createTeam: tool({
            description: "Create a session-local team for a real judgement call. Choose 2–5 enabled expert ids, or define 2–5 temporary roles. Does not edit global experts, expand permissions or start work. Reuse listTeams first; use the returned teamId with discuss.",
            inputSchema: z.object({
              name: z.string().min(1).max(40),
              memberIds: z.array(z.string()).min(2).max(5).optional(),
              roles: z.array(z.object({ name: z.string().min(1).max(40), role: z.string().min(1).max(2000) })).min(2).max(5).optional(),
            }),
            execute: async (input) => config.teamBridge!.create(input),
          }),
          listTeams: tool({
            description: "List teams created for this session. Reuse an appropriate team instead of creating duplicates.",
            inputSchema: z.object({}),
            execute: async () => config.teamBridge!.list(),
          }),
        }
      : {}),
    ...(config.discussionBridge && config.collaborationEnabled !== false
      ? {
          discuss: tool({
            description:
              "Convene a short panel of experts when the task hinges on a judgement call (architecture trade-off, " +
              "risk review, competing approaches). Members only discuss — they cannot run tools or touch files — and " +
              "you get back a structured conclusion (consensus / disagreements / actions / open questions) that you " +
              "must integrate into the current task. Members must be enabled experts from the 【专家配置】 list " +
              "(ids or names), 2–5 members, up to 5 adaptive rounds; stop early on clear consensus. Do not use it for simple or mechanical work; one " +
              "discussion can run per session at a time, and it can take minutes.",
            inputSchema: z.object({
              topic: z
                .string()
                .describe("The concrete question or trade-off the panel should settle."),
              teamId: z.string().optional().describe("A team id returned by createTeam/listTeams in this session; use instead of memberIds."),
              memberIds: z
                .array(z.string())
                .optional()
                .describe("2–5 enabled expert ids or names (from 【专家配置】)."),
              hostId: z
                .string()
                .optional()
                .describe("The host, must be one of memberIds; defaults to the first member."),
              rounds: z
                .number()
                .int()
                .min(1)
                .max(5)
                .optional()
                .describe("Maximum discussion rounds, 1–5 (default 5); clear consensus ends the discussion early."),
            }),
            execute: async ({ topic, memberIds, teamId, hostId, rounds }, { toolCallId, abortSignal }) => {
              const bridge = config.discussionBridge;
              if (!bridge) {
                throw new Error("discussion is not available in this session");
              }
              const members = (memberIds ?? []).map((item) => item.trim()).filter(Boolean);
              const question = topic.trim();
              if (!question) {
                throw new Error("discuss 需要明确的议题");
              }
              if (!teamId?.trim() && (members.length < 2 || members.length > 5)) {
                throw new Error("discuss 需要 2–5 位成员");
              }
              runtime?.onDiscussionState?.("running");
              try {
                const result = await runTeamDiscussion(bridge, {
                topic: question,
                memberIds: members,
                ...(teamId?.trim() ? { teamId: teamId.trim() } : {}),
                ...(hostId?.trim() ? { hostId: hostId.trim() } : {}),
                ...(rounds ? { rounds } : {}),
                }, abortSignal, (text) => emit({ type: "tool_progress", sessionId, event: { toolCallId, toolName: "discuss", message: text } }));
                if (result.conclusion?.consensus.some((item) => item.trim()) && (result.status === "completed" || result.status === "summarized_early")) {
                  const questions = result.conclusion.openQuestions.filter((item) => item.trim());
                  runtime?.onDiscussionState?.(questions.length ? "awaiting_answers" : "completed", questions);
                } else {
                  runtime?.onDiscussionState?.("failed");
                  return { ...result, ok: false, output: result.error || "团队讨论未形成有效共同结论；已有发言已保留，请重新总结或明确待确认问题" };
                }
                return result;
              } catch (error) {
                runtime?.onDiscussionState?.("failed");
                throw error;
              }
            },
          }),
        }
      : {}),
    ...(config.memoryBridge
      ? {
          updateMemory: tool({
            description:
              "Append one durable note to long-term memory (survives across sessions). " +
              "scope=device records device facts worth reusing (paths, tool locations, environment quirks); " +
              "scope=user records stable user preferences and working habits. " +
              "Only save long-lived information. Do not store credentials, tokens or one-off task details. " +
              "For user habits, save when the user explicitly asks to remember, or states a clear durable preference.",
            inputSchema: z.object({
              scope: z
                .enum(["device", "user"])
                .describe("device = environment facts; user = user preferences/habits."),
              text: z
                .string()
                .trim()
                .min(1)
                .max(500)
                .describe("One concise note (a single sentence or bullet)."),
              category: z
                .enum(["project", "hardware", "env", "tool", "other"])
                .optional()
                .describe(
                  "device scope only: group the note (project/hardware/env/tool/other). Omit to let Vela infer it.",
                ),
            }),
            execute: async ({ scope, text, category }) => {
              const result = await config.memoryBridge?.appendNote(scope, text, category);
              if (!result?.ok) {
                throw new Error(result?.error ?? "memory write failed");
              }
              return { ok: true };
            },
          }),
          ...(config.memoryBridge.readNotes
            ? {
                readMemory: tool({
                  description:
                    "Read long-term memory note bodies. The system prompt only carries a category index for device notes " +
                    "(project / hardware / env / tool / other, counts + short previews). Before relying on concrete paths, " +
                    "commands or project facts, call this to read the notes of the relevant category instead of guessing.",
                  inputSchema: z.object({
                    scope: z
                      .enum(["device", "user"])
                      .default("device")
                      .describe("device = environment facts (grouped); user = preferences/habits (flat list)."),
                    category: z
                      .enum(["project", "hardware", "env", "tool", "other"])
                      .optional()
                      .describe("device scope only; omit to read every note of that scope."),
                  }),
                  execute: async ({ scope, category }) => {
                    const notes = await config.memoryBridge?.readNotes?.(scope, category);
                    if (!notes) {
                      throw new Error("memory read failed");
                    }
                    return { count: notes.length, notes };
                  },
                }),
              }
            : {}),
        }
      : {}),
    updateTasks: tool({
      description:
        "Create or update the session task/plan list shown in the UI sidebar and chat timeline. " +
        "REQUIRED for any multi-step work (3+ steps or any plan). Call once up front with startNew=true, " +
        "then call again after completing or revising items — always send the FULL list. " +
        "Do not only write markdown checklists in prose; use this tool so the UI can track progress.",
      inputSchema: z.object({
        currentTaskId: z.string().optional().describe(
          "ID of the unfinished item you are actively working on now, for the live chat status. Omit when there is no single current item.",
        ),
        startNew: z
          .boolean()
          .optional()
          .describe("Set true to start a new task-list version instead of updating the current one."),
        tasks: z
          .array(
            z.preprocess(normalizeTaskItem, z.object({
              id: z.string().describe("Stable task id, e.g. t1"),
              label: z.string().describe("Required short task description. Always use the literal key label, never the description as a key."),
              done: z.boolean().describe("Whether the task is complete"),
            })),
          )
          .describe("Full list of tasks for this version."),
      }),
      execute: async ({ startNew, tasks }) => {
        const items: TaskItem[] = tasks.map((item) => ({
          id: item.id,
          label: item.label,
          done: item.done,
        }));
        // version 号由渲染层按会话累计；这里只传 items，startNew 用负数哨兵不优雅，
        // 改为在 AgentSession 侧维护计数并直接 emit 完整事件。
        emit({
          type: "tasks_updated",
          sessionId,
          version: startNew ? -1 : 0,
          items,
        });
        return { ok: true, count: items.length };
      },
    }),
    webSearch: tool({
      description:
        "Search the web. Tries configured API providers (Tavily/Bocha/Serper) first, then falls back to free scraping " +
        "(DuckDuckGo, Bing). Returns top results with title/url/snippet and which provider produced them; results are " +
        "also listed in the UI References section. Follow up with webFetch to read a promising result.",
      inputSchema: z.object({
        query: z.string().describe("Search query in the user's language when possible."),
      }),
      execute: async ({ query }) => {
        const outcome = await searchWeb(query, { apiKeys: config.webSearchApiKeys });
        for (const reference of outcome.results) {
          emit({
            type: "reference_found",
            sessionId,
            reference: { ...reference, source: "web" },
          });
        }
        if (!outcome.results.length) {
          return { query, provider: outcome.provider, results: [], note: "no results" };
        }
        return {
          query,
          provider: outcome.provider,
          results: outcome.results.map((item) => ({
            title: item.title,
            url: item.url,
            snippet: item.snippet,
          })),
        };
      },
    }),
    webFetch: tool({
      description:
        "Fetch a web page and return its main content as markdown (paginated). Use after webSearch to read a result. " +
        "Long pages return a slice plus nextStartIndex — pass it back as startIndex to continue reading. " +
        "Do not fetch login-walled or paywalled pages; PDFs/images are not supported (use browser tools instead).",
      inputSchema: z.object({
        url: z.string().describe("http(s) URL to fetch"),
        startIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Character offset from a previous read's nextStartIndex."),
        maxChars: z
          .number()
          .int()
          .min(500)
          .max(50_000)
          .optional()
          .describe("Max characters to return (default 10000)."),
      }),
      execute: async ({ url, startIndex, maxChars }) => runWebFetch(url, { startIndex, maxChars }),
    }),
  };

  // 视觉通道：仅当协议能把图片放进工具结果时注册（openai-chat 的工具结果只能是字符串）
  if (protocolCarriesToolImages(config.protocol)) {
    toolSet.viewImage = createViewImageTool(workspaceRoot);
  }

  if (runtime?.multiAgentTools) {
    Object.assign(toolSet, runtime.multiAgentTools);
  }

  const managedServices = config.managedServicesBridge;
  if (managedServices?.list) {
    const list = managedServices.list.bind(managedServices);
    toolSet.listManagedServices = tool({
      description: "List saved managed service definitions for this session's workspace. Use definition IDs from this catalog when acquiring a service.",
      inputSchema: z.object({}),
      execute: async () => list(),
    });
  }
  if (managedServices?.instances) {
    const instances = managedServices.instances.bind(managedServices);
    toolSet.listManagedServiceInstances = tool({
      description: "List current running and historical service instances across this workspace, including health and validation protection. Instance IDs are used for control/protection; definition IDs are used for acquireManagedService.",
      inputSchema: z.object({}),
      execute: async () => instances(),
    });
  }
  if (managedServices?.protect) {
    const protect = managedServices.protect.bind(managedServices);
    toolSet.protectManagedService = tool({
      description: "Temporarily protect a running service and its dependencies while this session validates them. Host renews run protection while active and releases it on completion, pause, cancellation or failure. A validation-protected refusal is recoverable data; continue other work.",
      inputSchema: z.object({ instanceId: z.string().min(1), reason: z.string().max(500).optional() }),
      execute: async ({ instanceId, reason }) => protect(instanceId, reason),
    });
  }
  if (managedServices?.renewValidation) {
    const renewValidation = managedServices.renewValidation.bind(managedServices);
    toolSet.renewManagedServiceValidation = tool({
      description: "Renew this session's expiring service-validation protection using its protection ID. This does not lock files or ordinary commands.",
      inputSchema: z.object({ id: z.string().min(1) }),
      execute: async ({ id }) => renewValidation(id),
    });
  }
  if (managedServices?.releaseValidation) {
    const releaseValidation = managedServices.releaseValidation.bind(managedServices);
    toolSet.releaseManagedServiceValidation = tool({
      description: "Release this session's service-validation protection as soon as verification is finished. Releasing an already ended protection succeeds; another session's protection cannot be released.",
      inputSchema: z.object({ id: z.string().min(1) }),
      execute: async ({ id }) => releaseValidation(id),
    });
  }
  if (managedServices?.stop) {
    const stop = managedServices.stop.bind(managedServices);
    toolSet.stopManagedService = tool({
      description: "Explicitly stop a workspace service instance. Other sessions may be using it. If another session is validating it or a dependency, returns validation-protected without stopping anything; continue ordinary tools and other services.",
      inputSchema: z.object({ instanceId: z.string().min(1) }),
      execute: async ({ instanceId }) => stop(instanceId),
    });
  }
  if (managedServices?.restart) {
    const restart = managedServices.restart.bind(managedServices);
    toolSet.restartManagedService = tool({
      description: "Explicitly restart a workspace service instance, preserving consumers. Another session's validation protection refuses this control with validation-protected; do not bypass it with terminal kill or port cleanup, and continue other work.",
      inputSchema: z.object({ instanceId: z.string().min(1) }),
      execute: async ({ instanceId }) => restart(instanceId),
    });
  }
  if (managedServices) {
    toolSet.acquireManagedService = tool({
      description: "Acquire a saved managed service definition and dependencies for this session. Only existing user-configured definitions are accepted; this cannot create or trust scripts.",
      inputSchema: z.object({ definitionId: z.string().min(1) }),
      execute: async ({ definitionId }) => managedServices.acquire(definitionId),
    });
    toolSet.releaseManagedService = tool({
      description: "Release this session's managed service lease. Other consumers keep their service running.",
      inputSchema: z.object({ instanceId: z.string().min(1) }),
      execute: async ({ instanceId }) => managedServices.release(instanceId),
    });
  }

  // 内嵌 WebContentsView + CDP：AI 浏览器工具（UI 对照 / 交互验证 / console / 性能）
  const browserBridge = config.browserBridge;
  if (browserBridge) {
    toolSet.browserStatus = tool({
      description:
        "Get the product browser status (Electron WebContentsView + CDP). Shows Chromium version bundled with Vela (updates via app update), URL/title.",
      inputSchema: z.object({}),
      execute: async () => browserBridge.status(),
    });
    toolSet.browserOpen = tool({
      description:
        "Open a URL in the product browser (embedded WebContentsView). Prefer the pageUrl from [页面元素]. " +
        "Local dev servers: use http://127.0.0.1:<port> or http://[::1]:<port> if localhost fails (IPv6-only listeners). " +
        "After open succeeds, use browserClick with the selector from [页面元素].",
      inputSchema: z.object({ url: z.string().describe("http(s) URL to open") }),
      execute: async ({ url }, { abortSignal }) =>
        exclusive(runtime, "browser", () => browserBridge.open(url), abortSignal),
    });
    toolSet.browserSnapshot = tool({
      description:
        "Snapshot the current browser page: title, outline of key UI nodes, visible text, links. Use for UI对照 and understanding structure.",
      inputSchema: z.object({}),
      execute: async () => formatSnapshotForPrompt(await browserBridge.snapshot()),
    });
    toolSet.browserExtract = tool({
      description:
        "Extract page content for AI: visible text, links, buttons, form inputs with selectors. Prefer this when you need actionable selectors.",
      inputSchema: z.object({}),
      execute: async () => formatExtractForPrompt(await browserBridge.extract()),
    });
    toolSet.browserClick = tool({
      description: "Click an element in the browser by CSS selector (from extract/element pick).",
      inputSchema: z.object({ selector: z.string() }),
      execute: async ({ selector }, { abortSignal }) =>
        exclusive(runtime, "browser", () => browserBridge.click(selector), abortSignal),
    });
    toolSet.browserType = tool({
      description: "Type text into a browser form field by CSS selector.",
      inputSchema: z.object({
        selector: z.string(),
        text: z.string(),
        submit: z.boolean().optional().describe("Submit the form after typing"),
      }),
      execute: async ({ selector, text, submit }, { abortSignal }) =>
        exclusive(runtime, "browser", () => browserBridge.type(selector, text, { submit }), abortSignal),
    });
    toolSet.browserConsole = tool({
      description:
        "Read recent browser console logs (errors/warnings/log) for UI debugging and交互验证.",
      inputSchema: z.object({ limit: z.number().optional() }),
      execute: async ({ limit }) => formatConsoleForPrompt((await browserBridge.console(limit)).entries),
    });
    toolSet.browserPerformance = tool({
      description:
        "Collect browser performance metrics (navigation timing, FCP, heap, layout counts) for performance分析.",
      inputSchema: z.object({}),
      execute: async () => formatPerformanceForPrompt(await browserBridge.performance()),
    });
    toolSet.browserScreenshot = tool({
      description: "Capture a PNG screenshot of the current browser page to local disk.",
      inputSchema: z.object({}),
      execute: async (_, { abortSignal }) =>
        exclusive(runtime, "browser", () => browserBridge.screenshot(), abortSignal),
    });
    toolSet.browserEvaluate = tool({
      description:
        "Evaluate a JS expression in the browser page context and return the value. Use sparingly.",
      inputSchema: z.object({ expression: z.string() }),
      execute: async ({ expression }, { abortSignal }) =>
        exclusive(runtime, "browser", () => browserBridge.evaluate(expression), abortSignal),
    });
  }

  Object.assign(toolSet, createCuaTools(workspaceRoot, config));

  // MCP 工具动态桥接：mcp__<server>__<tool>（Anthropic 等协议要求工具名匹配
  // ^[a-zA-Z0-9_-]+$，点号非法；描述里保留 [MCP server.tool] 原名供展示）
  const usedMcpNames = new Set<string>();
  for (const bridge of config.mcpTools ?? []) {
    let wireName = mcpToolWireName(bridge.serverName, bridge.name);
    // 净化/截断可能撞名：序号后缀去重，避免后注册的静默覆盖前者
    for (let seq = 2; usedMcpNames.has(wireName); seq += 1) {
      const suffix = `_${seq}`;
      wireName = wireName.slice(0, MCP_TOOL_NAME_MAX - suffix.length) + suffix;
    }
    usedMcpNames.add(wireName);
    toolSet[wireName] = tool({
      description: bridge.description
        ? `[MCP ${bridge.serverName}.${bridge.name}] ${bridge.description}`
        : `[MCP ${bridge.serverName}.${bridge.name}] ${bridge.name}`,
      inputSchema: jsonSchema(bridge.inputSchema),
      execute: async (input: unknown, { abortSignal }) => {
        const { callMcpTool } = await importMcpRuntime();
        const result = await callMcpTool(bridge.serverName, bridge.name, input, abortSignal);
        if (!result.ok) {
          throw new Error(result.error ?? "MCP tool failed");
        }
        // MCP Apps（SEP-1865）：结果带 HTML 资源时返回 { output, html } 对象，
        // 渲染层据此用沙箱 iframe 展示交互 UI；output 字段仍是给模型看的文本
        if (result.html) {
          return { output: capToolResultText(result.text), html: capMcpAppHtml(result.html) } satisfies McpAppToolOutput;
        }
        return result.text;
      },
    });
  }

  // 统一输出上限：在工具集完全组装完（multiAgent/browser/MCP 都已并入）后包装 execute，
  // 超长 string 截断并附说明；非 string 结果（对象）原样放行
  for (const name of Object.keys(toolSet)) {
    if (config.taskScope && !taskAllowsTool(config.taskScope, name, !config.framework || config.framework === "vela")) {
      delete toolSet[name];
      continue;
    }
    const toolDef = toolSet[name] as { execute?: ToolExecute };
    const originalExecute = toolDef.execute;
    if (!originalExecute) {
      continue;
    }
    toolDef.execute = async (input, options) => {
      const result = await originalExecute(input, options);
      return typeof result === "string" ? capToolResultText(result) : result;
    };
  }

  return toolSet;
}

async function importMcpRuntime(): Promise<{
  callMcpTool(
    serverName: string,
    toolName: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; text: string; error?: string; html?: string }>;
}> {
  const mod = await import("./mcp-runtime");
  return mod.importMcpRuntime();
}

/**
 * 用户 shell 环境快照：GUI 启动的 Electron 主进程继承的是 launchd/systemd 环境，
 * 缺 ~/.zshrc 等交互配置里的 PATH（nvm/homebrew/自定义 bin），runTerminal 因此
 * 高频 "command not found"。用登录+交互 shell 跑一次 env，取白名单键，进程内缓存。
 * 快照失败/超时一律返回空对象（回退 process.env，行为不劣于旧实现）。
 */
const SHELL_ENV_KEYS = new Set([
  "PATH",
  "MANPATH",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);
let shellEnvSnapshot: Promise<Record<string, string>> | null = null;

function captureShellEnv(): Promise<Record<string, string>> {
  if (process.platform === "win32") {
    // Windows GUI 进程从注册表拿到用户 PATH，无需快照
    return Promise.resolve({});
  }
  const shell = resolveDefaultShell();
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: Record<string, string>) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell.path, ["-l", "-i", "-c", "env"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      finish({});
      return;
    }
    // 病态 profile 可能挂住（如等待输入）：5s 超时放弃，回退默认 env
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({});
    }, 5000);
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < 1024 * 1024) {
        out += chunk.toString("utf8");
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish({});
    });
    child.on("close", () => {
      clearTimeout(timer);
      const env: Record<string, string> = {};
      for (const line of out.split("\n")) {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
        const key = match?.[1];
        if (match && key && SHELL_ENV_KEYS.has(key)) {
          env[key] = match[2] ?? "";
        }
      }
      finish(env);
    });
  });
}

function getShellEnvSnapshot(): Promise<Record<string, string>> {
  if (!shellEnvSnapshot) {
    shellEnvSnapshot = captureShellEnv().catch(() => ({}));
  }
  return shellEnvSnapshot;
}

/**
 * runTerminal 命令 spawn：POSIX 用用户登录 shell（$SHELL）-c 执行——shell:true
 * 固定 /bin/sh，bashism/用户别名全部失效；PATH 等来自 shell 环境快照。
 * shell 路径逐级回退（$SHELL → /bin/zsh|bash → /bin/sh），Windows 保持 cmd shell:true。
 */
function spawnAgentCommand(
  cwd: string,
  command: string,
  shellEnv: Record<string, string>,
): ReturnType<typeof spawn> {
  const env = Object.keys(shellEnv).length ? { ...process.env, ...shellEnv } : process.env;
  const stdio: Array<"ignore" | "pipe"> = ["ignore", "pipe", "pipe"];
  if (process.platform !== "win32") {
    const fallbacks =
      process.platform === "darwin"
        ? [resolveDefaultShell().path, "/bin/zsh", "/bin/bash", "/bin/sh"]
        : [resolveDefaultShell().path, "/bin/bash", "/bin/sh"];
    const shellPath = fallbacks.find((candidate) => candidate && existsSync(candidate));
    if (shellPath) {
      return spawn(shellPath, ["-c", command], {
        cwd,
        detached: true,
        windowsHide: true,
        env,
        stdio,
      });
    }
  }
  return spawn(command, { cwd, shell: true, detached: true, windowsHide: true, env, stdio });
}

/** MCP Apps HTML 上限：超长 UI 截断（事件/持久化都不会被巨幅 HTML 撑爆） */
const MAX_MCP_APP_HTML_CHARS = 100_000;

function capMcpAppHtml(html: string): string {
  if (html.length <= MAX_MCP_APP_HTML_CHARS) {
    return html;
  }
  return `${html.slice(0, MAX_MCP_APP_HTML_CHARS)}\n<!-- zen: MCP App HTML 超长已截断（原始 ${html.length} 字符） -->`;
}
