# Permission consistency and composer control

User-authorized scope: preserve existing work; fix the mismatch between selected global permission and execution; expose a compact permission selector in the composer footer.

Observed failures: the screenshot's missing nvm directory is ENOENT and reading the Node executable as UTF-8 is a binary-format rejection. These must remain distinct from permission denials. External paths are already supported and the local login shell can run Node.

Confirmed execution gaps: active API workers retain their constructor policy; Claude/Codex one-way CLI invocations omit global permission mapping; original-vendor resume uses a separate CLI launch path. Settings changes must reach all current workers, invalidate old grants, preserve plan/askUser boundaries, and stop old-policy CLIs without replaying tools. New and resumed CLI runs must use explicit verified policy arguments.

Implementation owners: composer UI and tests; core live-policy/approval logic; filesystem recovery messages and CLI adapters; root IPC, worker ordering, all-run synchronization and integration verification.

Validation: red/green regressions at affected seams; initialization ordering and approval checkpoint races; full-policy tools execute without application approvals, lower-policy queued mutations cannot reuse stale grants; user questions and plan read-only remain protected; real Electron worker test; isolated dev UI and main IPC check; whole UI/core/desktop suites, type checks and build. Platform-specific OS consent remains outside application approval controls.
