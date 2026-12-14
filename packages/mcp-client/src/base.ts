import type { McpServerConfig, McpToolInfo } from "@vela/shared";

/** tools/call 结果：文本内容拼接（MCP content blocks 里的 text）+ 错误 + MCP Apps HTML 资源 */
export interface McpCallResult {
  ok: boolean;
  text: string;
  error?: string;
  /**
   * MCP Apps（SEP-1865）：工具结果里的交互式 HTML 资源——
   * content 里 type=resource 且 mimeType 为 text/html 的块，或顶层 _meta.ui 声明。
   */
  html?: string;
}

/** JSON-RPC 2.0 消息（请求/响应/通知共用） */
export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/** 三种传输方式的统一客户端面（mcp-ipc 只依赖这里） */
export interface McpClient {
  readonly name: string;
  readonly isConnected: boolean;
  readonly error: string | null;
  /** 最近一次 401 的 WWW-Authenticate 挑战（stdio 恒为 null） */
  readonly authChallenge: string | null;
  /** 远程服务返回 401，需要 OAuth 浏览器授权 */
  readonly requiresAuth: boolean;
  connect(): Promise<void>;
  listTools(): Promise<McpToolInfo[]>;
  /** signal 中止时只取消这一次调用：结束等待并通知服务端，同一连接上的其他请求不受影响 */
  callTool(toolName: string, args: unknown, signal?: AbortSignal): Promise<McpCallResult>;
  shutdown(): void;
}

const REQUEST_TIMEOUT_MS = 30_000;

/** HTML 类 MIME（text/html 或形如 application/xhtml+xml 的 +html 变体） */
function isHtmlMime(mimeType: string | undefined): boolean {
  return typeof mimeType === "string" && /text\/html|\+html/i.test(mimeType);
}

/**
 * MCP Apps：从 tools/call 结果里提取交互式 HTML。
 * 两处来源：content 里 type=resource 且 mimeType 为 HTML 的块（resource.text）；顶层 _meta.ui 声明
 * （字符串直取，或 { html } 对象）。取第一个命中的非空结果。
 */
function mcpAppHtml(result: {
  content?: Array<{ type: string; resource?: { mimeType?: string; text?: string } }>;
  _meta?: { ui?: unknown };
}): string | undefined {
  for (const block of result.content ?? []) {
    if (block?.type === "resource" && isHtmlMime(block.resource?.mimeType)) {
      const text = block.resource?.text;
      if (typeof text === "string" && text.trim()) {
        return text;
      }
    }
  }
  const ui = result._meta?.ui;
  if (typeof ui === "string" && ui.trim()) {
    return ui;
  }
  if (ui && typeof ui === "object") {
    const html = (ui as { html?: unknown }).html;
    if (typeof html === "string" && html.trim()) {
      return html;
    }
  }
  return undefined;
}

/**
 * JSON-RPC 公共底座：id 分配、pending 表、超时与结果分发。
 * 子类只负责 sendRaw（把序列化消息发出去）与把入站消息喂给 handleResponse。
 */
export abstract class McpBaseClient implements McpClient {
  protected readonly config: McpServerConfig;
  private nextId = 1;
  private readonly pending = new Map<number, (message: JsonRpcMessage) => void>();

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  get name(): string {
    return this.config.name;
  }

  abstract get isConnected(): boolean;
  abstract get error(): string | null;
  abstract get authChallenge(): string | null;
  abstract get requiresAuth(): boolean;
  abstract connect(): Promise<void>;
  abstract shutdown(): void;

  /** signal 只属于这一条消息对应的请求；传输层可用它中止自己的网络请求 */
  protected abstract sendRaw(payload: string, signal?: AbortSignal): void;

  /** 入站 JSON-RPC 消息（响应按 id 分发；服务端通知当前忽略） */
  protected handleResponse(message: JsonRpcMessage): void {
    // 服务器可能回 202 + JSON 体 "null"（mobbin 实测），JSON.parse 得到 null；非对象直接忽略
    if (!message || typeof message !== "object") {
      return;
    }
    if (typeof message.id === "number") {
      const resolver = this.pending.get(message.id);
      if (resolver) {
        this.pending.delete(message.id);
        resolver(message);
      }
    }
  }

  protected request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`MCP ${method} 已取消`));
        return;
      }
      const id = this.nextId;
      this.nextId += 1;
      const onAbort = (): void => {
        clearTimeout(timer);
        // 删掉挂起记录后，迟到的响应在 handleResponse 里查不到 id，自然被丢弃
        this.pending.delete(id);
        reject(new Error(`MCP ${method} 已取消`));
        // 规范：initialize 请求不得取消，只在本地结束等待
        if (method !== "initialize") {
          this.notifyCancelled(id);
        }
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        reject(new Error(`MCP ${method} 超时（30s）`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (message.error) {
          reject(new Error(`MCP ${method}: ${message.error.message}`));
        } else {
          resolve(message.result);
        }
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.sendRaw(JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal);
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** 取消通知的序列化报文（notifications/cancelled） */
  protected cancelledPayload(requestId: number): string {
    return JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId, reason: "Request cancelled by client" },
    });
  }

  /** 取消通知尽力而为：发不出去不能影响同一连接上的其他请求 */
  protected notifyCancelled(requestId: number): void {
    try {
      this.sendRaw(this.cancelledPayload(requestId));
    } catch {
      // 传输已不可用（如进程已退出），无人可通知
    }
  }

  protected notify(method: string, params: unknown): void {
    this.sendRaw(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  protected rejectAllPending(reason: string): void {
    for (const [id, resolver] of this.pending) {
      resolver({ jsonrpc: "2.0", id, error: { code: -32000, message: reason } });
    }
    this.pending.clear();
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = (await this.request("tools/list", {})) as {
      tools?: Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }>;
    };
    return (result.tools ?? []).map((tool) => ({
      serverId: this.config.id,
      name: tool.name ?? "",
      description: tool.description,
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    }));
  }

  async callTool(toolName: string, args: unknown, signal?: AbortSignal): Promise<McpCallResult> {
    try {
      const result = (await this.request("tools/call", {
        name: toolName,
        arguments: args ?? {},
      }, signal)) as {
        content?: Array<{
          type: string;
          text?: string;
          resource?: { mimeType?: string; text?: string };
        }>;
        isError?: boolean;
        _meta?: { ui?: unknown };
      };
      const text = (result.content ?? [])
        .filter((block) => block.type === "text" && block.text)
        .map((block) => block.text)
        .join("\n");
      return {
        ok: result.isError !== true,
        text,
        error: result.isError ? text : undefined,
        html: mcpAppHtml(result),
      };
    } catch (error) {
      return { ok: false, text: "", error: error instanceof Error ? error.message : String(error) };
    }
  }
}

/**
 * SSE 流解析：把字节流切成事件，交给 onEvent(event, data)。
 * 处理跨块多字节字符、CRLF、多行 data 与注释心跳。
 */
export function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";

  return new Promise((resolve, reject) => {
    const reader = body.getReader();
    const pump = (): void => {
      reader
        .read()
        .then(({ done, value }) => {
          if (done) {
            resolve();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          // 事件以空行分隔；兼容 \r\n
          for (;;) {
            const separator = /\r?\n\r?\n/.exec(buffer);
            if (!separator) {
              break;
            }
            const raw = buffer.slice(0, separator.index);
            buffer = buffer.slice(separator.index + separator[0].length);
            dispatchEventBlock(raw, onEvent);
          }
          pump();
        })
        .catch((error: unknown) => {
          reject(error instanceof Error ? error : new Error(String(error)));
        });
    };
    pump();
  });
}

function dispatchEventBlock(
  block: string,
  onEvent: (event: string, data: string) => void,
): void {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(":")) {
      continue; // 注释/心跳
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      event = value || "message";
    } else if (field === "data") {
      dataLines.push(value);
    }
    // id / retry 等字段当前用不到
  }
  if (dataLines.length) {
    onEvent(event, dataLines.join("\n"));
  }
}
