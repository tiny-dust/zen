import { asSchema } from "ai";
import type { ModelMessage, ToolSet } from "ai";
import type { AgentStreamEvent } from "@vela/shared";
import type { AgentSessionConfig } from "./agent-config";
import { errorMessage, isFailedToolOutput, summarizeToolOutput, uuidLike } from "./agent-parts";
import type { ModelWait } from "./model-wait";

async function loadAdapter(framework: AgentSessionConfig["framework"]) {
  switch (framework) {
    case "openai-agents": return import("./framework-openai");
    case "deep-agents": return import("./framework-deep");
    case "deepseek-superagent-local": return import("./super-agent/local");
    default: throw new Error("不支持的运行框架");
  }
}

interface FrameworkHost {
  config: AgentSessionConfig;
  instructions: string;
  tools: ToolSet;
  wait: ModelWait;
  signal: AbortSignal;
  openTools: Map<string, string>;
  messages: ModelMessage[];
  review(call: { toolCallId: string; toolName: string; input: unknown }): Promise<string | undefined>;
}

type Usage = Extract<AgentStreamEvent, { type: "usage" }>;
const READ_TOOLS = new Set(["readFile", "listDir", "searchFiles"]);
const IMAGE_TOOLS = new Set(["viewImage", "browserScreenshot", "cuaScreenshot", "cuaObserve"]);

/** One host boundary for all local adapters. Only Vela owns credentials, grants, mutations and the UI event stream. */
export class FrameworkTurn {
  private serial = Promise.resolve();
  private paused?: { resume: () => void; ready: Promise<void> };
  private step = 0;
  private delta = false;
  private readonly calls = new Set<string>();

  constructor(readonly host: FrameworkHost) {}

  get config() { return this.host.config; }
  get signal() { return this.host.signal; }
  get sessionId() { return this.config.sessionId; }

  pause(): void {
    if (this.paused) return;
    const release = this.host.wait.suspend();
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => { resume = () => { release(); resolve(); }; });
    this.paused = { resume, ready };
  }

  resume(): void {
    this.paused?.resume();
    this.paused = undefined;
  }

  async boundary(): Promise<void> {
    while (this.paused) await this.host.wait.wait(this.paused.ready);
    this.signal.throwIfAborted();
    this.host.wait.touch();
  }

  beginStep(): void {
    this.config.emit({ type: "step_start", sessionId: this.sessionId, step: ++this.step });
  }

  text(text: string): void {
    if (!text || this.signal.aborted) return;
    this.delta = true;
    this.config.emit({ type: "status", sessionId: this.sessionId, status: "answering" });
    this.config.emit({ type: "delta", sessionId: this.sessionId, text });
  }

  usage(value: Pick<Usage, "inputTokens" | "outputTokens" | "cachedInputTokens">, agentId?: string): void {
    if (this.signal.aborted) return;
    this.config.emit({
      type: "usage", sessionId: this.sessionId, providerId: this.config.providerId,
      modelId: this.config.model, ...(agentId ? { agentId } : {}), ...value,
    });
  }

  // Only portable user/assistant text is used when a framework has no native state.
  // No foreign tool outputs, approvals or hidden reasoning are replayed.
  history() {
    return this.host.messages.flatMap(message => {
      if (message.role !== "user" && message.role !== "assistant") return [];
      const content = typeof message.content === "string" ? message.content
        : message.content.map(item => item.type === "text" ? item.text : "").join("");
      return content ? [{ role: message.role, content }] : [];
    });
  }

  async definitions(readOnly = false) {
    return Promise.all(Object.entries(this.host.tools)
      .filter(([name, value]) => value.execute && !IMAGE_TOOLS.has(name) && (!readOnly || READ_TOOLS.has(name)))
      .map(async ([name, value]) => {
        const schema = asSchema(value.inputSchema);
        const parameters = await schema.jsonSchema;
        return {
          name, description: typeof value.description === "string" ? value.description : name, parameters,
          invoke: (input: unknown, id?: string) => this.execute(name, input, id, async () => {
            const result = await schema.validate?.(input);
            if (result && !result.success) throw result.error;
            return result ? result.value : input;
          }),
        };
      }));
  }

  private execute(name: string, raw: unknown, id: string | undefined, validate: () => Promise<unknown>) {
    // Serialize the approval and execution pair, including calls made by a specialist.
    // A later invocation must never consume a previous invocation's approval.
    const run = this.serial.then(async () => {
      await this.boundary();
      const callId = id || uuidLike();
      if (this.calls.has(callId)) throw new Error("框架重复提交工具调用，已阻止执行");
      this.calls.add(callId);
      const tool = this.host.tools[name];
      if (!tool?.execute) throw new Error("工具不可用");
      const release = this.host.wait.suspend();
      this.toolStart(name, callId, raw);
      try {
        const input = await validate();
        const denied = await this.host.review({ toolName: name, toolCallId: callId, input });
        await this.boundary();
        if (denied) {
          this.toolEnd(name, callId, denied, "denied");
          return "用户拒绝执行工具，请勿绕过。 " + denied;
        }
        const output = await tool.execute(input, {
          toolCallId: callId, abortSignal: this.signal, messages: this.host.messages, context: undefined,
        });
        this.signal.throwIfAborted();
        const text = typeof output === "string" ? output : JSON.stringify(output) ?? "";
        this.toolEnd(name, callId, output, isFailedToolOutput(output) ? "error" : "ok");
        return text;
      } catch (error) {
        this.signal.throwIfAborted();
        const message = errorMessage(error);
        this.toolEnd(name, callId, message, "error");
        return "工具执行失败。 " + message;
      } finally {
        release();
      }
    });
    this.serial = run.then(() => undefined, () => undefined);
    return run;
  }

  toolStart(toolName: string, toolCallId: string, args: unknown) {
    this.host.openTools.set(toolCallId, toolName);
    this.config.emit({ type: "tool_start", sessionId: this.sessionId, toolName, toolCallId, args });
    this.config.emit({ type: "status", sessionId: this.sessionId, status: "tool-running" });
  }

  toolEnd(toolName: string, toolCallId: string, output: unknown, state: "ok" | "error" | "denied") {
    if (this.signal.aborted) return;
    this.host.openTools.delete(toolCallId);
    this.config.emit({
      type: "tool_end", sessionId: this.sessionId, toolName, toolCallId, output, state, ok: state === "ok",
      summary: summarizeToolOutput({ output }),
    });
  }

  async run(): Promise<string> {
    await this.boundary();
    const adapter = await loadAdapter(this.config.framework);
    await this.boundary();
    const result = await adapter.run(this);
    await this.boundary();
    if (!result.trim()) throw new Error("框架未返回完整答复");
    if (!this.delta) this.text(result);
    return result;
  }
}
