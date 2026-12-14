import { Capacitor, registerPlugin } from "@capacitor/core";
import { ref } from "vue";

interface AndroidUpdate {
  versionCode: number;
  versionName: string;
  url: string;
  sha256: string;
  notes: string;
}

interface VelaUpdaterPlugin {
  appInfo(): Promise<{ versionCode: number; versionName: string }>;
  install(options: { url: string; sha256: string; versionCode: number }): Promise<{ ok: boolean; error?: string }>;
  addListener(
    event: "downloadProgress",
    listener: (progress: { percent: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const plugin = registerPlugin<VelaUpdaterPlugin>("VelaUpdater");
const supported = Capacitor.getPlatform() === "android";
const key = "zen.remote.skippedUpdate";

function parseUpdate(value: unknown): AndroidUpdate | null {
  if (!value || typeof value !== "object") return null;
  const manifest = value as Partial<AndroidUpdate>;
  if (!Number.isInteger(manifest.versionCode) || manifest.versionCode! <= 0) return null;
  if (typeof manifest.versionName !== "string" || !manifest.versionName) return null;
  if (typeof manifest.url !== "string" || !manifest.url.startsWith("https://")) return null;
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256)) return null;
  return {
    versionCode: manifest.versionCode!,
    versionName: manifest.versionName,
    url: manifest.url,
    sha256: manifest.sha256,
    notes: typeof manifest.notes === "string" ? manifest.notes : "",
  };
}

export const appUpdate = {
  current: ref(""),
  next: ref<AndroidUpdate | null>(null),
  percent: ref<number | null>(null),
  busy: ref(false),
  error: ref(""),
};

let updateOrigin: string | null = null;
let sourceVersion = 0;
let checking: AbortController | null = null;

/** 从当前中继读取版本清单；只提示比本机更新的版本，用户跳过过的版本不再打扰。 */
export async function checkAppUpdate(origin: string | null): Promise<void> {
  if (origin !== updateOrigin) {
    updateOrigin = origin;
    sourceVersion++;
    checking?.abort();
    checking = null;
    appUpdate.next.value = null;
    appUpdate.error.value = "";
    appUpdate.percent.value = null;
    appUpdate.busy.value = false;
  }
  if (!supported || !origin || checking) return;
  const controller = new AbortController();
  checking = controller;
  const timer = setTimeout(() => {
    controller.abort();
    // 原生版本查询不消费 AbortSignal，超时后也要允许同源重试。
    if (checking === controller) checking = null;
  }, 8_000);
  try {
    const response = await fetch(`${origin}/update/android.json`, {
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    if (!response.ok || controller.signal.aborted) return;
    const update = parseUpdate(await response.json().catch(() => null));
    if (!update || controller.signal.aborted) return;
    const { versionCode, versionName } = await plugin.appInfo();
    if (controller.signal.aborted) return;
    appUpdate.current.value = versionName;
    if (localStorage.getItem(key) === String(update.versionCode)) return;
    appUpdate.next.value = update.versionCode > versionCode ? update : null;
  } catch (cause) {
    // 更新检查失败不影响主流程，下次打开再试。
    if (!controller.signal.aborted) console.warn("[vela-update] 检查更新失败", cause);
  } finally {
    clearTimeout(timer);
    if (checking === controller) checking = null;
  }
}

export function postponeUpdate(): void {
  const next = appUpdate.next.value;
  if (next) localStorage.setItem(key, String(next.versionCode));
  appUpdate.next.value = null;
}

export async function installAppUpdate(): Promise<void> {
  const next = appUpdate.next.value;
  if (!supported || !next || appUpdate.busy.value) return;
  const source = sourceVersion;
  appUpdate.busy.value = true;
  appUpdate.error.value = "";
  appUpdate.percent.value = 0;
  const listener = await plugin
    .addListener("downloadProgress", ({ percent }) => {
      if (source !== sourceVersion) return;
      appUpdate.percent.value = Math.max(0, Math.min(100, Math.round(percent)));
    })
    .catch(() => null);
  try {
    if (source !== sourceVersion) return;
    const result = await plugin.install({ url: next.url, sha256: next.sha256, versionCode: next.versionCode });
    if (source !== sourceVersion) return;
    if (!result.ok) {
      appUpdate.error.value = result.error || "更新失败，请稍后重试。";
      return;
    }
    appUpdate.percent.value = null;
  } catch (error) {
    if (source === sourceVersion) {
      appUpdate.error.value = error instanceof Error ? error.message : "更新失败，请稍后重试。";
    }
  } finally {
    await listener?.remove().catch(() => undefined);
    if (source === sourceVersion) {
      appUpdate.busy.value = false;
      appUpdate.percent.value = null;
    }
  }
}
