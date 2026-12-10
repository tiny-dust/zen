# Unified Tag regression — 2026-12-10

## Implementation

`apps/ui/src/components/ui/tag/Tag.vue` owns semantic pill geometry. 59 Vue consumers directly import the primitive (127 template Tag sites); semantic wrappers and the editor's render adapter share it. Badge remains a compatibility export of the same component. FileTag adds file context-menu semantics without geometry. Existing work and the four pre-existing deleted session files were preserved.

Sizes: compact 20px / default 24px / attachment 28px minimum height; 12px font / 16px line box; 14px icon; 4px gap. Preview and removal are sibling buttons. Source prefixes, atomic editor boundaries and Vue view cleanup remain intact.

Navigation, tabs, connector ports, status dots and unframed file rows retain their roles. The unused generic ai-elements inline Attachment is an unframed attachment row rather than a semantic pill. Static session-export HTML remains independent of the Vue runtime.

## Automated checks

- Full UI suite: **217 files, 1780 tests passed**, exit 0. Log: `/tmp/zen-unified-tags-final-tests.log`.
- `vue-tsc --noEmit`: exit 0. Log: `/tmp/zen-unified-tags-types.log`.
- Electron main/preload/renderer production build: exit 0. Log: `/tmp/zen-unified-tags-build.log`.
- Full Vue SFC parse: 343 files passed. `git diff --check`: passed.
- Added regression coverage: canonical anatomy / button actions / Badge alias; five token kinds copy/cut and backward/forward deletion; all source-offset caret positions; composition node stability; file-menu source preservation and cleanup; attachment actions; skill/MCP icon and meta structure.
- AST migration boundary checks reject legacy Badge imports, caller geometry overrides and icons in Tag label slots.
- Coder index refreshed and checked; heuristic reports existing size/enum candidates without extending this UI change into unrelated cleanup.

## Live Electron: alignment

Dedicated Vela Dev CDP 9335, isolated validation profile; no production profile or business service restart.

Measured file attachment, body file reference, skill and MCP tags at 1920×1050 and 1100×850. Normal and 125% composer zoom: icon/label center difference **0px**, label/tag center difference **0px**. Parent typography changed to 20px/40px: tags retain 12px/16px and remain centered. Long CJK/English file labels ellipsize at narrow widths; icons stay square; no page horizontal overflow.

Raw measurements: `/tmp/zen-unified-tags-geometry-wide.json`, `/tmp/zen-unified-tags-geometry-narrow.json`.

Screenshots:

- [Desktop file + skill + MCP](/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/unified-tags/desktop.png)
- [Narrow layout](/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/unified-tags/narrow.png)
- [Restored draft and workspace panel](/Users/reynold/.codex/visualizations/2026/12/09/01a2591f-1e7d-75b1-8d6d-cc701f81635c/unified-tags/restored-workspace.png)

## Live Electron: input and attachment behavior

Chromium Input.imeSetComposition / Input.insertText exercised a real composition session: compositionstart, compositionupdate and insertCompositionText events were trusted; token DOM nodes remained identical, committed Chinese text matched the full expected source, and caret remained outside atomic nodes. This is Chromium protocol coverage, not a manual test of a specific macOS/Windows/Linux IME candidate window.

File, skill and MCP clipboard-handler checks copied full source including hidden prefixes, not only displayed basenames. Actual Chromium arrow/backspace key events crossed and removed each whole token without losing adjacent text. Raw report: `/tmp/zen-unified-tags-native-input.json`. Copy-handler checks used isolated DataTransfer objects and did not overwrite the system clipboard.

Uploaded an owned temporary text fixture through the real file input; clicked its preview, removed only that fixture, confirmed the draft source and other attachments stayed unchanged and removal did not trigger preview. Restored the original validation draft, original two attachments, viewport, and workspace management panel.

## Platform scope

New behavior uses Vue, CSS, existing cross-platform file menu and Chromium editor APIs; no platform-specific paths, shell commands or shortcuts were introduced in product code. Runtime checks ran on macOS; Windows and Linux were statically checked but not executed here.
