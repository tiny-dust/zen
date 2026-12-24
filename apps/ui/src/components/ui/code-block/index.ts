// reka-nova CodeBlock composition with Vela's shared code theme and highlighters.
export { default as CodeBlock } from "./CodeBlock.vue";
export { default as CodeBlockActions } from "./CodeBlockActions.vue";
export { default as CodeBlockContent } from "./CodeBlockContent.vue";
export { default as CodeBlockCopyButton } from "./CodeBlockCopyButton.vue";
export { default as CodeBlockHeader } from "./CodeBlockHeader.vue";
export { default as CodeBlockLine } from "./CodeBlockLine.vue";
export { default as CodeBlockTitle } from "./CodeBlockTitle.vue";
export { codeLines } from "./lines";

export function codeLineVariant(line: string, language: string) {
  if ((language !== "diff" && language !== "patch") || /^(--- |\+\+\+ )/.test(line)) return;
  if (line.startsWith("+")) return "added";
  if (line.startsWith("-")) return "removed";
  if (line.startsWith("@@")) return "highlighted";
}
