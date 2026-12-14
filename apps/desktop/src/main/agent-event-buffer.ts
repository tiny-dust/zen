import type { AgentStreamEvent } from "@vela/shared";

type Delta = Extract<AgentStreamEvent, { type: "delta" | "reasoning_delta" }>;

/** Keep token bursts from monopolizing the Electron host's message/event loop. */
export class AgentEventBuffer {
  private pending: Delta | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly emit: (event: AgentStreamEvent) => void) {}

  push(event: AgentStreamEvent): void {
    if (event.type !== "delta" && event.type !== "reasoning_delta") {
      this.flush();
      this.emit(event);
      return;
    }
    if (this.pending && (this.pending.type !== event.type || this.pending.sessionId !== event.sessionId
      || this.pending.text.length + event.text.length > 32_768)) this.flush();
    if (this.pending) this.pending.text += event.text;
    else this.pending = { ...event };
    this.timer ??= setTimeout(() => this.flush(), 16);
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const event = this.pending;
    this.pending = null;
    if (event) this.emit(event);
  }
}
