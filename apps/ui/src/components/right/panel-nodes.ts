import type { GitFileChange } from "@vela/shared";

export interface FileTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children: FileTreeNode[];
}

export interface ChangeNode {
  name: string;
  path: string;
  isDir: boolean;
  change?: GitFileChange;
  children: ChangeNode[];
}
