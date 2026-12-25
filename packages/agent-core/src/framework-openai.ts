import { Agent, Runner, assistant, tool, user } from "@openai/agents";
import type { AgentInputItem } from "@openai/agents";
import { aisdk } from "@openai/agents-extensions/ai-sdk";
import { z } from "zod";
import { buildProviderOptions, createLanguageModel } from "./agent-model";
import { errorMessage, uuidLike } from "./agent-parts";
import type { FrameworkTurn } from "./framework-run";

const SPECIALISTS = [
  ["analyzeLogs", "日志分析员", "只读检查日志，定位失败的原因，提供证据和不确定项。"],
  ["reviewCode", "代码审查员", "只读审查实现，列出可验证的问题及相关文件，给出验证建议。"],
] as const;

export async function run(turn: FrameworkTurn): Promise<string> {
  const { config, signal } = turn;
  const model = createLanguageModel(config);
  if (typeof model === "string") throw new Error("该运行框架需要已配置的模型实例");
  const adapted = aisdk(model);
  const settings = { providerData: { providerOptions: buildProviderOptions(config) } };
  const runner = new Runner({ tracingDisabled: true });

  async function execute(input: AgentInputItem[], specialist?: typeof SPECIALISTS[number], parentId?: string) {
    const tools = (await turn.definitions(Boolean(specialist))).map(def => tool({
      name: def.name,
      description: def.description,
      strict: false,
      parameters: {
        ...def.parameters,
        type: "object" as const,
        properties: def.parameters.properties ?? {},
        required: def.parameters.required ?? [],
        additionalProperties: true as const,
      },
      errorFunction: null,
      execute: (args, _ctx, details) => def.invoke(args, details?.toolCall?.callId),
    }));
    const experts = specialist ? [] : SPECIALISTS.map(spec => tool({
      name: spec[0], description: spec[2], parameters: z.object({ task: z.string().min(1) }),
      errorFunction: null,
      execute: async ({ task }, _ctx, details): Promise<string> => {
        await turn.boundary();
        const id = details?.toolCall?.callId ?? uuidLike();
        turn.toolStart(spec[0], id, { task });
        try {
          const result = await execute([user(task)], spec, id);
          turn.toolEnd(spec[0], id, result.answer, "ok");
          return result.answer;
        } catch (error) {
          turn.toolEnd(spec[0], id, errorMessage(error), "error");
          throw error;
        }
      },
    }));
    const agent = new Agent({
      name: specialist?.[1] ?? "Vela",
      instructions: specialist ? specialist[2] + "仅回传有依据的结论，不得修改文件或执行命令。"
        : turn.host.instructions + "\n按需要用 analyzeLogs 和 reviewCode 收集独立只读证据，亲自负责修改、验证和最终答复。",
      model: adapted,
      modelSettings: settings,
      tools: [...tools, ...experts],
    });
    await turn.boundary();
    const result = await runner.run(agent, input, { signal, stream: true, maxTurns: 128 });
    for await (const event of result) {
      await turn.boundary();
      if (event.type !== "raw_model_stream_event") continue;
      const data = event.data;
      if (data.type === "response_started" && !specialist) turn.beginStep();
      if (data.type === "output_text_delta" && !specialist) turn.text(data.delta);
      if (data.type === "response_done") {
        const usage = data.response.usage;
        const details = usage?.inputTokensDetails;
        const cached = Array.isArray(details) ? details[0]?.cached_tokens : details?.cached_tokens;
        if (usage) turn.usage({
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          ...(typeof cached === "number" ? { cachedInputTokens: cached } : {}),
        }, parentId);
      }
    }
    await result.completed;
    signal.throwIfAborted();
    if (!result.finalOutput) throw new Error("OpenAI Agents 未返回最终结果");
    return { answer: result.finalOutput, history: result.history };
  }

  const history = turn.history();
  const state = await config.modelHistoryStore?.loadFrameworkState?.();
  const input: AgentInputItem[] = state
    ? [...JSON.parse(state) as AgentInputItem[], user(history.at(-1)!.content)]
    : history.map(message => message.role === "user" ? user(message.content) : assistant(message.content));
  const result = await execute(input);
  signal.throwIfAborted();
  // Store only the SDK's completed transcript, never the Agent instance or its model credentials.
  await config.modelHistoryStore?.saveFrameworkState?.(JSON.stringify(result.history));
  return result.answer;
}
