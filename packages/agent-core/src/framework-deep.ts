import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BindToolsInput } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { DynamicStructuredTool, type ToolRunnableConfig } from "@langchain/core/tools";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { DeltaChannel, getConfig, MemorySaver, messagesDeltaReducer } from "@langchain/langgraph";
import { createDeepAgent, StateBackend } from "deepagents";
import { jsonSchema, streamText, tool } from "ai";
import type { ModelMessage, ToolSet } from "ai";

import { buildProviderOptions, createLanguageModel } from "./agent-model";
import { usageFromPart, uuidLike } from "./agent-parts";
import type { FrameworkTurn } from "./framework-run";

function asModelMessages(messages: BaseMessage[]): ModelMessage[] {
  return messages.map((message): ModelMessage => {
    if (message instanceof ToolMessage) {
      return { role: "tool", content: [{
        type: "tool-result", toolName: message.name ?? "tool", toolCallId: message.tool_call_id,
        output: { type: "text", value: message.text },
      }] };
    }
    if (message instanceof AIMessage) {
      return { role: "assistant", content: [
        ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
        ...(message.tool_calls ?? []).map(call => ({
          type: "tool-call" as const, toolCallId: call.id!, toolName: call.name, input: call.args,
        })),
      ] };
    }
    return { role: "user", content: message.text };
  });
}

/** One generation per LangGraph model node. The graph alone invokes and schedules tools.
 * Provider options are bound in private fields, never in LangChain's serializable config.
 */
class VelaChatModel extends BaseChatModel {
  readonly #turn: FrameworkTurn;
  readonly #agentId?: string;
  readonly #tools: ToolSet;

  constructor(turn: FrameworkTurn, agentId?: string, tools: ToolSet = {}) {
    super({ callbacks: [], disableStreaming: true });
    this.#turn = turn;
    this.#agentId = agentId;
    this.#tools = tools;
  }

  override _llmType() { return "vela"; }

  override bindTools(tools: BindToolsInput[]) {
    const defs: ToolSet = {};
    for (const entry of tools) {
      const { name, description, parameters } = convertToOpenAITool(entry).function;
      defs[name] = tool({ description, inputSchema: jsonSchema(parameters as Parameters<typeof jsonSchema>[0]) });
    }
    return new VelaChatModel(this.#turn, this.#agentId, defs);
  }

  override async _generate(messages: BaseMessage[], options: this["ParsedCallOptions"]): Promise<ChatResult> {
    const turn = this.#turn;
    const sourceId = this.#agentId && getConfig().metadata?.lc_subagent_tool_call_id;
    const child = typeof sourceId === "string" ? sourceId : this.#agentId;
    await turn.boundary();
    for (const message of messages) {
      if (!(message instanceof ToolMessage)) continue;
      const name = turn.host.openTools.get(message.tool_call_id);
      if (name && !Object.hasOwn(turn.host.tools, name)) {
        turn.toolEnd(name, message.tool_call_id, message.text, message.status === "error" ? "error" : "ok");
      }
    }
    if (!child) turn.beginStep();
    const signal = options.signal ? AbortSignal.any([turn.signal, options.signal]) : turn.signal;
    const answer = streamText({
      model: createLanguageModel(turn.config), tools: this.#tools,
      providerOptions: buildProviderOptions(turn.config) as never,
      abortSignal: signal, onError: () => {},
      instructions: messages.filter(message => message.type === "system").map(message => message.text).join("\n\n"),
      messages: asModelMessages(messages.filter(message => message.type !== "system")),
    });
    const calls: NonNullable<AIMessage["tool_calls"]> = [];
    let text = "";
    for await (const part of answer.fullStream) {
      await turn.boundary();
      if (part.type === "error") throw part.error;
      if (part.type === "text-delta") {
        text += part.text;
        if (!child) turn.text(part.text);
      }
      if (part.type === "tool-call") {
        if (part.invalid || !part.input || typeof part.input !== "object") {
          throw new Error("Deep Agents 返回了无效的工具参数");
        }
        // Graph-owned virtual files and delegation have no host tool callback.
        // Pair each call with the tool message returned by the next graph node.
        if (!Object.hasOwn(turn.host.tools, part.toolName)) turn.toolStart(part.toolName, part.toolCallId, part.input);
        calls.push({ type: "tool_call", name: part.toolName, id: part.toolCallId, args: part.input as Record<string, unknown> });
      }
      if (part.type === "finish-step") {
        const usage = usageFromPart(part);
        if (usage) turn.usage(usage, child);
      }
      if (part.type === "finish" && ["interrupted", "error", "length"].includes(part.finishReason)) {
        throw new Error("Deep Agents 模型响应不完整，请重试");
      }
    }
    signal.throwIfAborted();
    return { generations: [{ text, message: new AIMessage({ content: text, tool_calls: calls }) }] };
  }
}

async function hostTools(turn: FrameworkTurn, readOnly = false) {
  return (await turn.definitions(readOnly)).map(definition => new DynamicStructuredTool({
    name: definition.name,
    description: definition.description,
    schema: definition.parameters,
    func: async (input: unknown, _manager, config?: ToolRunnableConfig) => definition.invoke(input, config?.toolCall?.id),
  }));
}

/** Use only LangGraph's serialized checkpoint and metadata. No run config,
 * callbacks, credentials, or host tool functions are included in the snapshot. */
class SessionSaver extends MemorySaver {
  constructor(private readonly turn: FrameworkTurn) {
    super();
  }

  async load(): Promise<boolean> {
    const raw = await this.turn.config.modelHistoryStore?.loadFrameworkState?.();
    if (!raw) return false;
    const { id, value, metadata } = JSON.parse(raw);
    if (typeof id !== "string" || typeof value !== "string" || typeof metadata !== "string") {
      throw new Error("Deep Agents 检查点不可用，请显式开始新会话");
    }
    this.storage[this.turn.sessionId] = { "": {
      [id]: [Buffer.from(value, "base64"), Buffer.from(metadata, "base64"), undefined],
    } };
    return true;
  }

  override async put(...args: Parameters<MemorySaver["put"]>) {
    const result = await super.put(...args);
    const { signal, config: { modelHistoryStore }, sessionId } = this.turn;
    const id = args[1].id;
    const checkpoint = this.storage[sessionId]?.[""]?.[id];
    if (!signal.aborted && checkpoint && modelHistoryStore?.saveFrameworkState) {
      // A LangGraph checkpoint normally omits delta channels; retaining only
      // that blob would silently discard earlier messages. Consolidate the
      // parent writes at each durable boundary instead of saving the entire DAG.
      const [, metadata] = checkpoint;
      const entry = args[1];
      const channel = new DeltaChannel(messagesDeltaReducer, { initialValueFactory: () => [] });
      const history = await this.getDeltaChannelHistory({ config: result, channels: ["messages"] });
      const messages = channel.fromCheckpoint(history.messages?.seed as BaseMessage[] | undefined);
      messages.replayWrites(history.messages?.writes ?? []);
      const all = messages.get();
      const last = all.at(-1);
      // On restart a new user turn can see committed tool results but must
      // never implicitly repeat an interrupted mutation.
      if (!last || (last instanceof AIMessage && last.tool_calls?.length)) return result;
      const [, value] = await this.serde.dumpsTyped({
        ...entry, channel_values: { ...entry.channel_values, messages: all },
      });
      await modelHistoryStore.saveFrameworkState(JSON.stringify({
        id, value: Buffer.from(value).toString("base64"), metadata: Buffer.from(metadata).toString("base64"),
      }));
    }
    return result;
  }
}

export async function run(turn: FrameworkTurn): Promise<string> {
  // Do not inherit an ambient LangSmith tracer configured for a different application.
  if (process.env.LANGCHAIN_TRACING || process.env.LANGCHAIN_TRACING_V2 || process.env.LANGSMITH_TRACING) {
    throw new Error("检测到 LangSmith 外部跟踪配置，已阻止此次运行");
  }
  const checkpoint = new SessionSaver(turn);
  const resume = await checkpoint.load();
  const history = turn.history();
  const messages = (resume ? history.slice(-1) : history).map(message =>
    message.role === "user" ? new HumanMessage(message.content) : new AIMessage(message.content));
  const agent = createDeepAgent({
    model: new VelaChatModel(turn),
    tools: await hostTools(turn),
    systemPrompt: turn.host.instructions + "\n用 updateTasks 追踪任务。内置下划线文件工具只操作本会话的虚拟笔记，项目文件必须使用 Vela 的 readFile、writeFile 等已授权工具。禁止把笔记写入当作修改项目。",
    subagents: [{
      name: "general-purpose",
      description: "独立的只读检索与分析助手",
      systemPrompt: "只读检查并回传证据。虚拟文件只用于临时笔记，获取项目材料使用 Vela 授权的工具。",
      model: new VelaChatModel(turn, "research-" + uuidLike()),
      tools: await hostTools(turn, true),
    }],
    backend: new StateBackend(),
    checkpointer: checkpoint,
  });
  await turn.boundary();
  const result = await agent.invoke({ messages }, {
    configurable: { thread_id: turn.sessionId },
    signal: turn.signal, recursionLimit: 256, callbacks: [], durability: "sync",
  });
  const answer = result.messages.at(-1);
  return answer instanceof AIMessage ? answer.text : "";
}
