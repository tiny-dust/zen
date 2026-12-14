import { consumeSseStream, McpBaseClient } from "./base";

import type { McpServerConfig } from "@vela/shared";

const ENDPOINT_TIMEOUT_MS = 10_000;

/**
 * 远程 MCP 客户端，双协议：
 * - "http"：Streamable HTTP（2025-03-26 新版协议），POST 到 url，响应为 JSON 或 SSE 流，
 *   会话经 mcp-session-id 头维持。
 * - "sse"：HTTP+SSE（2024-11-05 旧版协议），GET url 打开 SSE 流，endpoint 事件给出上报地址，
 *   请求 POST 上报，响应经 SSE 流回传。
 */
export class McpHttpClient extends McpBaseClient {
  private connected = false;
  private lastError: string | null = null;
  /** legacy SSE：GET 流的中止器与上报地址 */
  private getAbort: AbortController | null = null;
  private postUrl: string | null = null;
  private endpointReady: (() => void) | null = null;
  /** streamable：服务器下发的会话 id */
  private sessionId: string | null = null;
  /** 401 授权挑战（needs-auth 判定 + OAuth 发现入口） */
  private authRequired = false;
  private challenge: string | null = null;

  constructor(config: McpServerConfig) {
    super(config);
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get error(): string | null {
    return this.lastError;
  }

  get requiresAuth(): boolean {
    return this.authRequired;
  }

  get authChallenge(): string | null {
    return this.challenge;
  }

  /** 任何 401 都记为需要授权；WWW-Authenticate 是 OAuth 发现的入口 */
  private markAuthRequired(response: Response): void {
    if (response.status !== 401) {
      return;
    }
    this.authRequired = true;
    this.connected = false;
    this.challenge = response.headers.get("www-authenticate");
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }
    if (!this.config.url) {
      throw new Error("远程 server 缺少 url");
    }
    this.authRequired = false;
    this.challenge = null;
    if (this.config.transport === "sse") {
      await this.openSseStream();
      await this.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "vela-desktop", version: "0.1.0" },
      });
    } else {
      await this.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "vela-desktop", version: "0.1.0" },
      });
    }
    this.notify("notifications/initialized", {});
    this.connected = true;
  }

  shutdown(): void {
    this.rejectAllPending("MCP client 关闭");
    this.getAbort?.abort();
    this.getAbort = null;
    this.endpointReady = null;
    this.postUrl = null;
    this.sessionId = null;
    this.connected = false;
  }

  protected sendRaw(payload: string, signal?: AbortSignal): void {
    void this.postMessage(payload, signal).catch((error: unknown) => {
      // 本请求自己被取消导致的中止不是连接故障：不能连带拒绝其他挂起请求，也不记为连接出错
      if (signal?.aborted) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      this.rejectAllPending(message);
    });
  }

  /** 取消通知的 POST 失败只吞掉：走 sendRaw 会因这条通知失败而拒绝全部挂起请求 */
  protected override notifyCancelled(requestId: number): void {
    void this.postMessage(this.cancelledPayload(requestId)).catch(() => undefined);
  }

  // ---------- 旧版协议：GET SSE 流等待 endpoint 事件 ----------

  private async openSseStream(): Promise<void> {
    const controller = new AbortController();
    this.getAbort = controller;
    let response: Response;
    try {
      response = await fetch(this.config.url!, {
        headers: { ...this.config.headers, Accept: "text/event-stream" },
        signal: controller.signal,
      });
    } catch (error) {
      throw new Error(`MCP SSE 连接失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok || !response.body) {
      this.markAuthRequired(response);
      throw new Error(`MCP SSE 连接失败（HTTP ${response.status}）`);
    }
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("MCP SSE 端点事件超时（10s）"));
      }, ENDPOINT_TIMEOUT_MS);
      this.endpointReady = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    void consumeSseStream(response.body, (event, data) => this.onSseEvent(event, data)).catch(
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.connected = false;
        this.lastError = message;
        this.rejectAllPending(message);
      },
    );
    try {
      await ready;
    } catch (error) {
      controller.abort();
      this.getAbort = null;
      throw error;
    } finally {
      this.endpointReady = null;
    }
  }

  // ---------- 入站分发 ----------

  private onSseEvent(event: string, data: string): void {
    if (event === "endpoint") {
      // 旧协议：上报地址可能是相对路径
      try {
        this.postUrl = new URL(data, this.config.url ?? undefined).toString();
      } catch {
        this.postUrl = data;
      }
      this.endpointReady?.();
      this.endpointReady = null;
      return;
    }
    this.dispatchData(data);
  }

  private dispatchData(data: string): void {
    const trimmed = data.trim();
    if (!trimmed) {
      return;
    }
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    this.handleResponse(message);
  }

  // ---------- 出站 ----------

  private async postMessage(payload: string, signal?: AbortSignal): Promise<void> {
    if (this.config.transport === "sse") {
      await this.postLegacy(payload, signal);
    } else {
      await this.postStreamable(payload, signal);
    }
  }

  /** 旧版协议：POST 到 endpoint 事件给出的地址，响应统一走 SSE 通道 */
  private async postLegacy(payload: string, signal?: AbortSignal): Promise<void> {
    if (!this.postUrl) {
      throw new Error("MCP SSE 上报地址未就绪");
    }
    const response = await fetch(this.postUrl, {
      method: "POST",
      headers: { ...this.config.headers, "Content-Type": "application/json" },
      body: payload,
      signal,
    });
    if (!response.ok) {
      this.markAuthRequired(response);
      throw new Error(`MCP HTTP ${response.status}`);
    }
    // 个别实现直接在 POST 响应里回 JSON，做兼容分发；其余响应体（202 等）直接丢弃
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const text = await response.text();
      this.dispatchData(text);
    } else {
      void response.body?.cancel().catch(() => undefined);
    }
  }

  /** 新版协议：POST 到服务地址，响应为 JSON 或 SSE 流；记录会话 id */
  private async postStreamable(payload: string, signal?: AbortSignal): Promise<void> {
    const headers: Record<string, string> = {
      ...this.config.headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["MCP-Session-Id"] = this.sessionId;
    }
    const response = await fetch(this.config.url!, { method: "POST", headers, body: payload, signal });
    if (!response.ok) {
      this.markAuthRequired(response);
      const text = await response.text().catch(() => "");
      throw new Error(`MCP HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    }
    const sessionHeader = response.headers.get("mcp-session-id");
    if (sessionHeader) {
      this.sessionId = sessionHeader;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream") && response.body) {
      await consumeSseStream(response.body, (event, data) => {
        if (!event || event === "message") {
          this.dispatchData(data);
        }
      });
    } else if (contentType.includes("application/json")) {
      const text = await response.text();
      this.dispatchData(text);
    }
    // 202 / 空响应：通知类，无需处理
  }
}
