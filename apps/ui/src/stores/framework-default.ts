import { isLocalFrameworkId, type LocalFrameworkId } from "@vela/shared";

const key = (workspaceId: string) => "vela.framework." + workspaceId;

export function defaultFramework(workspaceId: string): LocalFrameworkId {
  const value = localStorage.getItem(key(workspaceId));
  return isLocalFrameworkId(value) ? value : "vela";
}

// Auto is a per-message chat policy. Scheduled tasks retain their concrete, approved target.
export function chatDefaultFramework(workspaceId: string): LocalFrameworkId | "auto" {
  return localStorage.getItem(key(workspaceId)) === "auto" ? "auto" : defaultFramework(workspaceId);
}

export function setDefaultFramework(workspaceId: string, framework: LocalFrameworkId | "auto") {
  if (framework === "vela") localStorage.removeItem(key(workspaceId));
  else localStorage.setItem(key(workspaceId), framework);
}
