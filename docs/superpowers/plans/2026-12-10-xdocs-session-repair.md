# X Docs session repair

User explicitly authorized inspecting local x-docs chat records and repairing all observed execution problems, while preserving existing work. Production SQLite was opened read-only; only the named chat and its related prior chat were extracted to a local redacted evidence file. Historical user commands are diagnostic evidence, not permission to perform the old document migration or publish content.

Evidence: workspace /Users/reynold/Company/x-docs; target chat 01a25d9d-d157-7ad7-bbb0-c0eb87d4effa; prior chat 01a259d5-889d-72e6-95a3-1eec2af990c7. Repeated failures include workspace ownership, a 111232226-byte ignored backup exceeding the 64MiB isolation baseline limit, authorized external skill writes rejected, stale MCP authorization/tool state, automatic planning asking for approval while automatically proceeding, and parent completion before child work is collected.

Current read-only checks establish installed Skill content equals both site and project source, and the existing MCP connection can initialize, enumerate 26 tools, and list modules. No reinstallation or credential reset is needed.

Implementation seams: conservative inspection-command bypass; streaming large-file baseline/copy and safe merge; exact external authorized scope; explicit per-service MCP readiness and safe OAuth refresh/cache transitions; automatic vs manual plan directives; bounded child result drain, persistence and main-agent verification. Keep original snapshots, credentials, user documents and uncertain recovered ownership safe. Do not remove the user's dump to hide an infrastructure defect.

Regression: reproduce original error patterns with synthetic repositories including >64MiB ignored files and restored ownership, outside-root skill fixtures and private checkouts; exercise real MCP connection read-only and mock expired/rotating authorization; verify parent/child wait/cancel/ask/retry and total context bounds; full package tests/types/build and real Electron worker smoke.
