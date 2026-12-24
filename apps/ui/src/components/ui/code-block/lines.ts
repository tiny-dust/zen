// Keep oversized blocks as plain text. The highlighter and the renderer must
// make the same decision before either starts creating tokens or line nodes.
export function codeLines(source: string) {
  if (source.length > 60000) return;
  const rows = source.split("\n", 1201);
  if (rows.length <= 1200 && rows.every((line) => line.length <= 16000)) return rows;
}
