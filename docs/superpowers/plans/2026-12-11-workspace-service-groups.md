# Workspace Service Groups Implementation Plan

> **For agentic workers:** Implement the tasks below in parallel where file ownership is independent, then integrate and verify them together.

**Goal:** Organize workspace projects into shared development groups while keeping running service instances visible and unique.

**Architecture:** Project scanning and service ownership remain unchanged. A workspace-scoped SQLite preference document stores group membership, pin order, and collapse state using relative project paths. The renderer derives each group's view from that document and the existing shared service instance store.

**Tech Stack:** Electron IPC, better-sqlite3, Vue 3, TypeScript, Vitest.

**Spec:** Approved design in this conversation, following Figma workspace service reference node `24:404`.

## Global Constraints

- Keep existing service conflict, reuse, validation protection, and launch behavior.
- Support macOS, Windows, and Linux; store relative project paths and use no platform-specific shell commands.
- Use UI tokens from `docs/design/UI_STYLE.md`.
- Preserve the pre-existing `apps/desktop/package.json` modification.

## Review Focus

- The same auth project in two groups must display one running instance, not start two processes.
- Two windows saving stale preferences must receive a revision conflict, not silently lose a group.
- Running services must stay visible when their group or “other projects” section is collapsed.
- Missing scanned projects must not crash a saved group.
- A group change in one window must refresh the other window.

---

### Task 1: Workspace-scoped organization storage and IPC

**Files:** `packages/shared/src/types/workspace-management.ts`, `apps/desktop/src/main/workspace-project-organization.ts`, `apps/desktop/src/main/workspace-management-ipc.ts`, `apps/desktop/src/main/index.ts`, `apps/desktop/src/preload/workspace-management.ts`, storage tests.

**Interfaces:** `WorkspaceProjectOrganization` contains `revision`, `groups`, `pinnedProjectPaths`, and `otherCollapsed`. `projectOrganization(workspaceId)`, `saveProjectOrganization(workspaceId, value)`, and `onProjectOrganizationChange(handler)` expose the document to UI.

- [x] Write tests for default storage, persistence, stale revision, and invalid project paths.
- [x] Implement the SQLite document and validation.
- [x] Add typed IPC/preload methods and workspace change broadcast.
- [x] Run the focused tests and desktop typecheck.

### Task 2: Grouped project catalog

**Files:** `apps/ui/src/components/workspace/WorkspaceProjectCatalog.vue`, component tests.

**Interfaces:** Consume Task 1 API. Group membership uses `WorkspaceProject.relativePath`; service state comes from `useManagedServicesStore` by instance ID.

- [x] Add tests for running summary, duplicate project references, group editing, pinning, and collapse behavior.
- [x] Add always-visible running instances and group sections.
- [x] Add group creation, editing, membership selection, pinning, and persistent collapse behavior.
- [x] Keep existing script launch, trust, conflict, and plugin flows.
- [x] Run component tests and UI typecheck.

### Task 3: Integration and regression

**Files:** Only focused fixes found by integration.

- [x] Run focused desktop and UI tests.
- [x] Run full typechecks and builds.
- [x] Verify cross-window update and stale-save behavior from the implementation tests.
- [x] Refresh and check the coder index, inspect the final diff, and commit focused files on `main`.
