import type { AbilityProbe, CuaMouseButton, CuaScreenshotResult } from "./system-abilities";

export interface CuaBounds { x: number; y: number; width: number; height: number }
export interface CuaApplication {
  id: string;
  name: string;
  pid?: number;
}
export interface CuaWindow {
  id: string;
  title: string;
  bounds: CuaBounds;
}
export interface CuaElement {
  id: number;
  role: string;
  label: string;
  value?: string;
  bounds?: CuaBounds;
  actions: string[];
  editable?: boolean;
}
export interface CuaCapabilities { semantic: boolean; background: boolean }
export interface CuaAppsResult { ok: boolean; apps: CuaApplication[]; error?: string }
export interface CuaAppState extends CuaScreenshotResult {
  /** Independent window-local DIP position, never the OS pointer. */
  pointer?: { x: number; y: number };
  screenshotError?: string;
  app?: CuaApplication;
  window?: CuaWindow;
  text?: string;
  elements?: CuaElement[];
  snapshotId?: string;
  capabilities?: CuaCapabilities;
}

/** Coordinates are relative to the last observed window, in DIP. Never reuse an old snapshot. */
export interface CuaAppAction {
  type: "click" | "move" | "type" | "key" | "scroll" | "drag";
  snapshotId: string;
  elementId?: number;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  text?: string;
  key?: string;
  button?: CuaMouseButton;
  clickCount?: 1 | 2;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
}

export interface ComputerUseSessionState {
  /** A run-scoped control id; a stale stop request must never stop its replacement. */
  id: string;
  sessionId: string;
  runId: string;
  title: string;
  app?: CuaApplication;
  phase: "observing" | "acting" | "waiting" | "stopping";
  action?: string;
  pointer?: { x: number; y: number; width: number; height: number };
  previewId?: string;
  startedAt: number;
  updatedAt: number;
}
export interface ComputerUseState {
  enabled: boolean;
  sessions: ComputerUseSessionState[];
  lastError?: string;
}
export type CuaPermissionStatus = "granted" | "denied" | "not-required" | "unknown";
export interface ComputerUseProbe extends AbilityProbe {
  accessibility: CuaPermissionStatus;
  screenRecording: CuaPermissionStatus;
  capabilities?: CuaCapabilities;
}

export interface MentionApp extends CuaApplication {
  icon?: string;
}

export interface MentionTabs {
  browser: string;
  tabs: Array<{ title: string; url?: string }>;
  error?: "unsupported" | "access";
}
