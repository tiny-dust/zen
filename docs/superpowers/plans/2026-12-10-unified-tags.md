# Unified tags

Approved scope: preserve existing changes and migrate all semantic pills to one Vue Tag primitive. Navigation, file-tree labels and ordinary buttons retain their own roles.

- Tag owns compact/default/attachment minimum heights (20/24/28px), horizontal padding (6/6/8px), 12px font, 16px line height, 14px icon box and 4px gap. Only the label truncates. Colors use existing theme tokens.
- Optional icon, label, meta and remove anatomy; preview and remove are sibling buttons. Badge remains an alias to this implementation. Semantic wrappers only map labels and colors.
- Editor keeps its atomic noneditable wrapper, source prefixes, data attributes, selection/clipboard and composition lifecycle. It mounts the same Tag with Vue render, without an extra app.
- Parallel ownership: editor/attachments/message references; settings/agent/trace; remaining component surfaces. Root owns primitive, remaining chat/remote surfaces, integration and verification.
- Regression: component behavior; editor source round trips, copy/cut/delete/arrows/composition; attachments and skill/MCP references; whole UI tests, type check, production build; live Electron geometry at normal and scaled/narrow layouts. Native Chinese IME is reported separately from synthetic composition coverage.
