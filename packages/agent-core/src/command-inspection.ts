/** This is narrower than smart approval: tests and package scripts can modify repositories. */
export function isInspectionCommand(command: string): boolean {
  // No shell substitution, redirects, paths as executables, escapes or pipelines.
  if (/[<>$`\\\r\n\x00-\x1f\x7f(){}\[\]%!^#@|]/.test(command) || /(?<!&)&(?!&)/.test(command)) return false;
  return command.split(/&&|;/).every((segment) => {
    const text = segment.trim();
    if (/^(?:node|python|python3|npm|pnpm)\s+--version$/.test(text)) return true;
    if (/^node\s+-v$/.test(text) || /^python3?\s+-V$/.test(text)) return true;
    if (/^(?:true|pwd)$/.test(text)) return true;
    // Echo only literal words; no option handling or quote concatenation.
    return /^echo(?:\s+[\p{L}\p{N}_.:/=+-]+)*$/u.test(text);
  });
}
