/** Fixed destinations only. Never treat a second instance's argv as a URL or command. */
export type LegacyTarget = "workbench" | "workIntegration" | "lark";

export function legacyTarget(value: unknown): LegacyTarget | undefined {
  return value === "workbench" || value === "workIntegration" || value === "lark" ? value : undefined;
}

export function launchTarget(args: readonly string[]): LegacyTarget | undefined {
  const flag = "--vela-legacy=";
  const arg = args.find((entry) => entry.startsWith(flag));
  return legacyTarget(arg?.slice(flag.length));
}

/**
 * During cold launch or a renderer reload, did-finish-load can precede Vue's
 * subscriptions. Deliver the latest explicit destination once the main app
 * subscribes. A normal launch never navigates away from the restored state.
 */
export class LegacyNavigation {
  private send?: (target: LegacyTarget) => void;

  constructor(private pending?: LegacyTarget) {}

  connect(send: (target: LegacyTarget) => void) {
    this.send = send;
    if (this.pending) {
      const next = this.pending;
      this.pending = undefined;
      send(next);
    }
  }

  disconnect() {
    this.send = undefined;
  }

  request(target: LegacyTarget) {
    if (this.send) this.send(target);
    else this.pending = target;
  }
}
