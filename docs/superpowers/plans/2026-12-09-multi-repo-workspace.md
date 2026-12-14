# Multi-repository Workspace Implementation Plan

> **For agentic workers:** Use subagent-driven-development in parallel on the disjoint owners below. User explicitly approved direct implementation and preserving the existing checkout changes; no further plan approval is required.

**Goal:** Deliver a usable multi-repository workspace with enforced cross-session mutation coordination, shared managed services, session evidence and an independent management page.

**Architecture:** Electron main owns one persistent repository coordinator and managed service manager. Workers and all application mutation entry points request authorization before modifying files; renderer observes and acts through typed IPC. Existing Agent isolation/UI changes remain intact.

**Tech Stack:** Electron, AI SDK, TypeScript, Vue3, Pinia, better-sqlite3, Vitest.

**Spec:** ../specs/2026-12-09-multi-repo-workspace-design.md (approved 2026-12-09)

## Global Constraints

- Preserve all previous uncommitted changes; implement on `codex/multi-repo-workspace` in this checkout. No reset, stash, user branch changes, real services or user DB use for validation.
- macOS, Windows and Linux paths/processes must be supported; actual platform coverage reported honestly.
- Scope is real enforcement and service sharing, not a display-only facade. No automatic replay, forced Git operations, service takeover or OS sandbox claim.
- Root owns shared exports, preload/API types, index wiring, coordinator/store/IPC, aggregate worktrees and integration validation.
- Each implementer writes focused failing regressions first, implements, verifies and reports. No subagent commits or nested delegation.

## Review Focus

- Authorization failures must propagate before writes; checkpoint error swallowing cannot bypass protection.
- Dirty claims survive run cancellation/restart, cleanup-unconfirmed blocks replacement; canonical checkout identity spans nested workspaces and aliases.
- Shared auth has two consumers but one independently owned process; releasing one cannot kill the other or lose logs.
- Scope changes and old async results cannot overwrite another workspace/session; old UI/Git entry points must enforce the same host rules.
- Shell changes have observed evidence, never false exact attribution; actual workcopy paths must match CLI, terminal and file tools.

## Tasks

### 1. Root: coordinator, persistence, workspaces and typed public boundary

Files: new `workspace-control.ts`, `workspace-control-store.ts`, `workspace-management-ipc.ts` and tests; shared `types/workspace-management.ts`; preload, UI API declarations and main registration.

Interfaces: `MutationRequest {ownerId, workspaceRoot, paths?, kind?}`; `getWorkspaceCoordinator().begin(request):Promise<string>`, `.finish(token,success):Promise<void>`, `.release(ownerId,repoPath?):Promise<void>`, `.pinCheckout(path,id):Promise<void>`, `.unpinCheckout(path,id):void`; `withWorkspaceMutation(request, action)`; `createMutationBridge(ownerId,root)` exposes begin(paths?,kind?) / finish(token,success).

- [x] RED: two sessions same checkout rejected before action; distinct repos allowed; aliases/nested roots resolve; failed operation and preexisting dirt not credited; dirty ownership retained; branch pin; stale/crash recovery.
- [x] GREEN: canonical paths, atomic acquire, bounded Git snapshot, SQLite claims and successful/observed change records; explicit release refuses active work.
- [x] Register workspace overview/release and managed service IPC in preload/types/main. Overview has explicit workspace scope and per-session evidence.
- [x] Add aggregate per-repo workcopy mapping preserving relative paths, connect effective execution root including CLI, retain single-repo compatibility.

### 2. Mutation implementer: enforce every existing write path

Files: agent config/tools/runner/process-types, Git write/remote IPC, workspace writes, checkpoint IPC hooks via root handoff, workflow, terminal and CLI execution; focused tests.

Consumes task 1 interfaces. Worker config gains `mutationBridge?: {begin(paths?:string[],kind?:"file"|"command"):Promise<string>;finish(token:string,success:boolean):Promise<void>}`.

- [x] RED: rejected authorization does not write, spawn or call destructive Git; finish only after real cleanup; direct IPC cannot bypass another session's claim.
- [x] GREEN: bracket writes in mandatory begin/finally finish; keep checkpoints separate; unknown command/CLI/PTY conservatively coordinates whole actual root throughout process life.
- [x] Protect old Git and file APIs with host coordination. Report any root-owned index/lifecycle glue for root to integrate.
- [x] Verify core/desktop focused tests and type checks; retain prior cancellation semantics.

### 3. Service implementer: managed instance + consumer lifecycle

Files: new `managed-services*.ts` and tests, shared `types/managed-services.ts`; no index/preload/shared-index edits.

Produces `registerManagedServicesIpc(broadcast)`, `shutdownManagedServices()`, manager definitions/list/save/remove/acquire/release/stop APIs. Channels `managed-services:definitions/list/save/remove/acquire/release/stop`, event `managed-services:changed`. Definitions and instances defined in shared type file first and sent to UI owner.

- [x] RED: concurrent acquire starts once; shared dependency release doesn't stop other consumer; failed startup rolls back only new leases; real occupied port rejected; health deadline and cleanup failure visible.
- [x] GREEN: persisted definitions/instance metadata, bounded TCP/HTTP health, atomic keys and port reservations, dependency validation, manager-owned cross-platform process groups and ongoing instance logs.
- [x] Runtime/codegen/unknown trust contracts; branch pins and source writer coordination use task 1. Preserve external/legacy service ownership.
- [x] Expose Agent/CLI/workflow-friendly explicit service bridge (no arbitrary script auto-trust), session release and archive lifecycle hooks; report root glue.

### 4. UI implementer: independent workspace management page

Files: new workspace management page/store/tests, workbench routing, sidebar/context entry, session summary and service scoping; no preload/API declaration edits.

Consumes typed `window.vela.workspaceManagement` and `.managedServices`, root will provide types. Public methods agreed with service/root owners before integration.

- [x] RED: correct workspace/session filtering; late data discarded; shared consumers and errors visible; view selection doesn't change Agent root.
- [x] GREEN: repositories/session changes/services tabs, safe branch actions, inline diff, service definition form (explicit source policy), acquire/release and dependencies; claims/recovery affordances and workcopy creation.
- [x] Verify component/store tests and Vue typecheck, then real-component desktop/narrow visual preview without user data.

### 5. Root: integration, independent review and verification

- [x] Add fault/race regressions at seams. Review all write routes and service lifetime (worker cancellation vs manager processes), fix findings.
- [x] Run relevant desktop/core/UI/skills regression, all affected types, formal Electron build and actual isolated multi-session/service smoke using temporary folders and local servers.
- [x] Preserve earlier Agent smoke verification. Refresh coder index, run heuristic check and diff whitespace check; record platform/permission limitations and final counts.

## Execution ledger

Preflight: tasks 1/2 share mutation interface only (root owns coordinator, writer owns consumers); tasks 1/3 share pin/begin/finish interface; task 4 consumes root/service typed IPC. Shared index/preload/main edits reserved to root. Task 2 reports index checkpoint glue instead of concurrent editing. All agree on failure-before-side-effect tests.

Ruling: continue in existing checkout on a new feature branch, preserving prior dirty changes, because the user explicitly requested retaining them and implementing here. A clean separate worktree would omit the already implemented Agent isolation this feature depends on. Prior tracked diff saved to `/tmp/zen-before-workspace.patch`; previous untracked files remain untouched.


## Delivered and verified — 2026-12-09

The implementation is in `codex/multi-repo-workspace`, preserving the earlier Agent isolation, computer-use, Skills and composer changes. No commit, reset, stash, deployment, real user service startup or user database migration was executed during validation.

| Check | Result |
| --- | --- |
| Full desktop Vitest | 155 files, 1910 passed, 6 skipped |
| Full Agent core Vitest | 31 files, 475 passed |
| Full UI Vitest | 210 files, 1725 passed |
| Skills regression | 1 file, 30 passed |
| Types | desktop, Vue UI, agent-core, shared and terminal passed |
| Production build | electron-vite build passed, including worker and management UI |
| Actual Electron worker | Real host coordinator + private RPC: session A writes, session B is denied before target file creation; model/browser/history/cancel/crash scenarios pass |
| Service runtime | Real temporary local server, owned listener PID/group verification, concurrent consumers, ongoing logs and verified termination; TCP/UDP conflicts and health deadlines |
| Visual preview | Real Vue components with synthetic fixtures: desktop, 390px narrow, dark/light, service definition form; temporary preview removed |
| Independent review | All reported mutation ownership, shared-service generation/dependency and workcopy lifecycle findings resolved and regression-tested |
| Index and whitespace | coder refreshed; git diff --check passed; heuristic report remains 132 size / 16 enum candidates (existing large modules/build artifacts, no unrelated cleanup) |

Six skipped desktop cases are the four unavailable PowerShell AST checks and two existing history tests; no new test was skipped. Native runtime validation was on macOS. Windows/Linux paths, listener inventories and process handling have injected platform coverage but were not run on those operating systems. Linux listener verification requires `ss` or `lsof`; inability to verify ownership is an explicit failure, never permission to adopt an external listener.

Important integration rulings: dirty ownership lives on claims rather than individual tickets; version changes exclude all overlapping active operations including the same manual actor; unknown shell/CLI activity conservatively owns the whole execution root and cannot change a service-pinned checkout. Known managed runtime recipes are explicit user-trusted contracts. Managed services survive a worker or one consumer's completion, not application shutdown; shutdown aborts startup and verifies all groups under one batch budget.

Aggregate workcopy configuration is serialized with legacy worktrees, and both cannot be bound together. Root resolution waits for configuration; failure never falls back to source. Partial removal checkpoints remaining worktrees after each verified removal and remains retryable. Both desktop and mobile archive await the same managed-consumer release helper.

## Using the feature

1. Bind the parent directory containing console/conductor/BI/auth repositories as a workspace. Open its menu → **管理工作区**.
2. **仓库** shows each checkout's branch, dirty files, writer and service pins. Selecting a row only inspects it. Branch operations are explicit and host-checked; release/transfer is explicit and refused while effects are active.
3. **会话变更** distinguishes confirmed file writes from observed command changes. Existing unrelated dirt is not credited to the current session.
4. In **服务与依赖**, save explicit service recipes (command, actual directory, ports, health, dependencies, runtime/codegen trust). Two sessions acquiring the same auth reuse one manager-owned process. Releasing one consumer does not stop the other; global stop displays affected consumers.
5. For concurrent edits to the same repository, explicitly create the session's physical workcopy and include needed local source dependencies. Workcopies begin from Git commits, not another session's uncommitted files. Configuration and dependency installation remain explicit. Safe removal refuses dirty, untracked or ignored content.

Application coordination does not prevent IDE/system-terminal writes or arbitrary out-of-scope shell behavior, and workcopies do not isolate external databases or ports. Services started outside the explicit manager are not automatically adopted as shared owned instances. Old PID metadata requires explicit recovery confirmation, with port checks and no signals to unverified PIDs.
