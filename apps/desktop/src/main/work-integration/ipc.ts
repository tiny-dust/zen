import { ipcMain } from "electron";

import type {
  WorkCollectEvent,
  WorkCollectRun,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkItemStatus,
} from "@zen/shared";

import { readLarkAuthSnapshot } from "../lark/auth";
import { advanceItem } from "./advance";
import { collectNow, isCollecting } from "./collector";
import { dayPolicyNoteOf, isLegalDay } from "./legal-days";
import { readWorkIntegrationSettings, writeWorkIntegrationSettings } from "./settings";
import { countItems, listItems, listRuns, updateItem } from "./store";

type Broadcast = (channel: string, payload: unknown) => void;

let broadcastFn: Broadcast | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let lastTickAt = 0;

function emitChanged(): void {
  void buildStatus().then((status) => broadcastFn?.("wi:changed", status));
  broadcastFn?.("wi:items-changed", { at: Date.now() });
}

async function currentOwner(): Promise<string | null> {
  const auth = await readLarkAuthSnapshot();
  return auth.available ? auth.userOpenId : null;
}

async function buildStatus(): Promise<WorkIntegrationStatus> {
  const auth = await readLarkAuthSnapshot();
  const settings = readWorkIntegrationSettings();
  const owner = auth.available ? auth.userOpenId : null;
  return {
    auth,
    settings,
    lastRun: owner ? (listRuns(owner, 1)[0] ?? null) : null,
    counts: owner ? countItems(owner) : { today: 0, week: 0, pendingConfirm: 0, todo: 0 },
    running: isCollecting(),
    // 日期策略的受限说明：年度数据未覆盖时告诉用户为什么自动收集没跑
    dayPolicyNote: dayPolicyNoteOf(Date.now(), settings.accessDayPolicy),
  };
}

const TICK_MS = 30_000;

function startTicker(): void {
  if (timer) {
    return;
  }
  timer = setInterval(() => {
    const settings = readWorkIntegrationSettings();
    if (!settings.enabled) {
      return;
    }
    const now = Date.now();
    // 日期门禁放在间隔判断之前：日期不匹配时连「上次收集时间」都不推进，
    // 等进入匹配的日期就能按既有间隔正常收集。手动「立即收集」不走这里。
    if (!isLegalDay(now, settings.accessDayPolicy)) {
      return;
    }
    if (now - lastTickAt < settings.intervalMinutes * 60_000) {
      return;
    }
    lastTickAt = now;
    void collectNow({
      trigger: "auto",
      onEvent: (event: WorkCollectEvent) => broadcastFn?.("wi:run-event", event),
    }).then(() => emitChanged());
  }, TICK_MS);
  timer.unref?.();
}

export function shutdownWorkIntegration(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function registerWorkIntegrationIpc(broadcast: Broadcast): void {
  broadcastFn = broadcast;
  startTicker();

  ipcMain.handle("wi:status", async (): Promise<WorkIntegrationStatus> => buildStatus());

  ipcMain.handle(
    "wi:settings:set",
    async (_event, patch: Partial<WorkIntegrationSettings>): Promise<WorkIntegrationSettings> => {
      const next = writeWorkIntegrationSettings(patch ?? {});
      emitChanged();
      return next;
    },
  );

  ipcMain.handle("wi:run-now", async (): Promise<{ ok: boolean; error?: string }> => {
    const result = await collectNow({
      trigger: "manual",
      onEvent: (event: WorkCollectEvent) => broadcastFn?.("wi:run-event", event),
    });
    emitChanged();
    return { ok: result.ok, error: result.error };
  });

  ipcMain.handle("wi:runs:list", async (_event, limit?: number): Promise<WorkCollectRun[]> => {
    const owner = await currentOwner();
    return owner ? listRuns(owner, Math.min(200, Math.max(1, limit ?? 50))) : [];
  });

  ipcMain.handle(
    "wi:items:list",
    async (
      _event,
      filter?: { from?: number; to?: number; status?: WorkItemStatus },
    ): Promise<WorkItem[]> => {
      const owner = await currentOwner();
      return owner ? listItems({ ownerOpenId: owner, ...filter }) : [];
    },
  );

  ipcMain.handle(
    "wi:items:set-status",
    async (_event, input: { itemId: string; status: WorkItemStatus }): Promise<WorkItem | null> => {
      const owner = await currentOwner();
      if (!owner) {
        return null;
      }
      const item = updateItem(owner, input.itemId, { status: input.status });
      emitChanged();
      return item;
    },
  );

  ipcMain.handle(
    "wi:items:assign-workspace",
    async (_event, input: { itemId: string; workspacePath: string }): Promise<WorkItem | null> => {
      const owner = await currentOwner();
      if (!owner) {
        return null;
      }
      const item = updateItem(owner, input.itemId, {
        workspacePath: input.workspacePath,
        blockedReason: null,
      });
      emitChanged();
      return item;
    },
  );

  ipcMain.handle(
    "wi:items:advance",
    async (
      _event,
      input: { itemId: string },
    ): Promise<{ ok: boolean; sessionId?: string; reason?: string }> => {
      const owner = await currentOwner();
      if (!owner) {
        return { ok: false, reason: "lark_not_logged_in" };
      }
      const result = await advanceItem({
        ownerOpenId: owner,
        itemId: input.itemId,
        send: (event) => broadcastFn?.("agent:event", event),
      });
      emitChanged();
      return result;
    },
  );
}
