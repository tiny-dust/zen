# Permission consistency regression — 2026-12-10

## Findings and changes

The attached screenshot was reproduced with the real filesystem tools: the nvm directory does not exist, and the Node path resolves to an executable binary. Neither error is an application approval denial. Existing absolute/outside-workspace support remains; binary text reads remain rejected. Missing external paths now point to their parent directory; executable-format failures direct the agent to terminal command-location/version checks. System instructions identify the actual policy and distinguish application approval, OS authorization, missing paths and unsupported formats.

Confirmed permission defects were fixed:

- Settings changes previously updated persisted config and renderer only. All owned API workers now receive the new policy over the private RPC, including existing child agents. Policy changes clear remembered grants and rebuild the cached instruction prefix only when policy changes.
- Initialization queues policy changes before the first model step. Settings writes are serialized and wait for propagation acknowledgement. Failed propagation retires the affected worker instead of silently continuing under an old policy.
- Full permission resumes pending tool approvals only after complete approval checkpoints exist. It can also release a hanging automatic reviewer. Plan read-only restrictions and user questions remain intact.
- Queued tools recheck automatic authorization after execution barriers when policy generation changes. Downgrading blocks stale grants for operations that have not started; running side effects are not pretended to be undone. Explicit one-call human approvals remain valid.
- Claude/Codex new and resumed CLI runs explicitly map the selected policy. Unverified one-way adapters return a clear unsupported result. Existing CLI processes stop on a policy change without automatically replaying tools. ACP completion now waits for actual process-group cleanup rather than only a logical protocol result.
- The composer footer exposes the same global permission setting through an anchored radio menu, with saving/error feedback and compact layout. Changing policy preserves the draft and does not send a message. `/mode` remains available.

CLI parameters were checked against local installed `--help` output and the official [Claude CLI reference](https://code.claude.com/docs/en/cli-reference) and [Codex CLI reference](https://developers.openai.com/codex/cli/reference). Application permission does not override OS or managed system restrictions.

## Automated regression

- UI: **217 files, 1784 tests passed** (`/tmp/vela-permissions-ui-full.log`).
- Desktop: **163 files, 2063 tests passed, 6 skipped** (`/tmp/vela-permissions-desktop-final2.log`).
- Agent core: **31 files, 495 tests passed** (`/tmp/vela-permission-core-review-full.log`).
- Filesystem: **26 tests passed** (standalone Node test runner).
- Desktop/UI/core/filesystem type checks passed; final main/preload/renderer production build passed (`/tmp/vela-permissions-build-final.log`).
- Real Electron worker smoke passed, including a default-policy write that becomes approved and completes after a full-policy RPC update, ordered persistence, disk-write rejection, mutation authorization, automatic isolation/merge, cancellation and worker crashes (`/tmp/vela-permissions-worker-smoke2.log`).
- Three-platform CLI discovery static fixtures passed all 24 cases. `git diff --check` passed. Coder index refreshed and checked; unrelated heuristic candidates remain outside this change.

New regressions were run red before fixes for missing CLI arguments, IPC acknowledgement/invalid modes, current-worker updates, approval checkpoint/reviewer races, stale queued grants, and logical ACP completion before physical exit. A discovery-only fixture was updated to isolate the newly imported process cleanup module; the final full suite passed afterwards.

## Live main IPC and composer

A freshly built isolated Vela Dev runs against `/tmp/vela-permissions-live-20261210`, CDP 9340, with a loopback-only fixture model. It never reads production database/config or uses real model credentials.

1. Created two public-area sessions A/B and set default permission. Both emitted writeFile approval requests, with no file written.
2. Chose full permission from the real composer footer. Both current workers emitted approval_resolved, wrote their own `hot-policy.txt` with exact expected content, and reached `done:stop`. Each fixture made one tool call, then one result response; no run restart or duplicate write was needed.
3. A fresh full-policy session wrote `full-direct.txt` without an approval request.
4. Under the same full policy, reading the actual fixture Node executable returned the binary-format guidance, and listing a missing absolute directory returned parent-path guidance. Both stayed distinct from approvals and permission denials.
5. Reloaded the renderer: the footer still reflected persisted full permission. Switched to smart using the footer; the backend returned smart, Chinese draft plus a file reference stayed exact, and no agent event/send occurred. Restored full.
6. Verified footer/menu at 1920×1050 and 1100×800. Menu stayed within the viewport and the page had no horizontal overflow. Restored the wide viewport. Browser error buffer was empty.

Evidence is stored in [the permissions artifact directory](/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/permissions), including menu/footer screenshots, global update events, error classification, draft retention and narrow-layout measurements.

## Scope and remaining limits

Existing changes, including unified tags and prior session-file deletions, were preserved. No production app installation, production user config, business repository or shared business service was modified. The new development instance uses an isolated fixture profile. Existing older application processes need a restart/rebuild to load changed main/worker code.

Runtime verification was on macOS. Windows/Linux were covered by static platform paths and simulated discovery tests, not native execution. Unverified Cursor/Pi one-way permission mappings and original-Gemini-session resume explicitly report unsupported rather than silently promising full access; ACP-based adapters still use their approval callback.
