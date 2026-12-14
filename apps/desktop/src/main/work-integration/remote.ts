import type { RemoteWorkAutoAdvance } from "@vela/shared";

import { isCollecting } from "./collector";
import { dayPolicyNoteOf } from "./legal-days";
import { readWorkIntegrationSettings } from "./settings";
import { lastRun } from "./store";

/** 只认原因码（run_failed / lark_timeout 之类）；自由文本可能带本机路径，一律丢弃 */
const RUN_ERROR_CODE = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * 手机端自动化概况：只给布尔、最近一次结果与原因码。
 * 不下发 settings 原体（含授权目录）、认证快照与批次明细。
 */
export function readRemoteAutoAdvance(ownerOpenId: string): RemoteWorkAutoAdvance {
  const settings = readWorkIntegrationSettings();
  const run = lastRun(ownerOpenId);
  return {
    autoAdvance: settings.autoAdvance === true,
    hasWorkspace: typeof settings.workspacePath === "string" && settings.workspacePath.length > 0,
    collecting: isCollecting(),
    lastRun: run
      ? {
          at: run.finishedAt ?? run.startedAt,
          ok: run.ok,
          itemsNew: run.itemsNew,
          error: run.error ? (RUN_ERROR_CODE.test(run.error) ? run.error : "run_failed") : null,
        }
      : null,
    dayPolicyNote: dayPolicyNoteOf(Date.now(), settings.accessDayPolicy),
  };
}
