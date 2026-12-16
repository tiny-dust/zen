import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";

import { inspectImageFile, readImageBase64 } from "@vela/tools-fs";
import type { CuaAppState, ProviderProtocol } from "@vela/shared";
import type { AgentSessionConfig } from "./agent-config";
import { protocolCarriesToolImages } from "./agent-image-tool";

function appModelOutput(workspaceRoot: string, protocol: ProviderProtocol) {
  return async ({ output }: { output: CuaAppState }) => {
    if (!output.ok || !output.path) return { type: "text" as const, value: JSON.stringify(output) };
    if (!protocolCarriesToolImages(protocol)) {
      return { type: "text" as const, value: JSON.stringify({ ...output, note: "当前模型协议无法接收工具截图图片；可依据控件树操作，不得声称看到了截图。视觉验证需支持工具图片的模型协议。" }) };
    }
    try {
      const image = await inspectImageFile(workspaceRoot, output.path);
      const base64 = await readImageBase64(image.absolutePath);
      const { path: _path, ...metadata } = output;
      return { type: "content" as const, value: [
        { type: "text" as const, text: JSON.stringify(metadata) + "\nCoordinates are relative to this window in DIP. Use the latest snapshotId for every action." },
        { type: "file" as const, mediaType: image.mediaType, data: { type: "data" as const, data: base64 } },
      ] };
    } catch {
      return { type: "text" as const, value: JSON.stringify({ ...output, ok: false, error: "无法读取应用截图，请重新观察目标应用后重试" }) };
    }
  };
}

const appActionSchema = z.object({
  type: z.enum(["click", "move", "type", "key", "scroll", "drag"]),
  snapshotId: z.string().min(1).max(256).describe("snapshotId from the latest observation; never reuse a snapshot after an action"),
  elementId: z.number().int().min(0).optional().describe("Element id from the latest accessibility tree; preferred for click/type"),
  x: z.number().optional(), y: z.number().optional(), toX: z.number().optional(), toY: z.number().optional(),
  text: z.string().max(16_000).optional().describe("For type with elementId, replaces the control's entire value; without elementId, simulates keyboard input into the focused control"), key: z.string().max(120).optional(),
  button: z.enum(["left", "right", "middle"]).optional(), clickCount: z.union([z.literal(1), z.literal(2)]).optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(), amount: z.number().int().min(1).max(1000).optional(),
});

/** Desktop tools keep legacy protocol names while the host owns control scope. */
export function createCuaTools(workspaceRoot: string, config: AgentSessionConfig): ToolSet {
  const toolSet: ToolSet = {};
  // CUA 桌面自动化（desktop 注入 cuaBridge 时注册；权限系统按 exec 风险逐次确认）
  const cuaBridge = config.cuaBridge;
  if (cuaBridge) {
    const listApps = cuaBridge.listApps?.bind(cuaBridge);
    const selectApp = cuaBridge.selectApp?.bind(cuaBridge);
    const observe = cuaBridge.observe?.bind(cuaBridge);
    const act = cuaBridge.act?.bind(cuaBridge);
    const stop = cuaBridge.stop?.bind(cuaBridge);
    const toModelOutput = appModelOutput(workspaceRoot, config.protocol);
    if (listApps) toolSet.cuaApps = tool({
      description: "List available desktop apps and their exact ids. This is read-only and does not launch apps. Prefer an app's structured connector or built-in browser when available.",
      inputSchema: z.object({}), execute: async () => listApps(),
    });
    if (selectApp) toolSet.cuaSelectApp = tool({
      description: "Select the specific desktop app to control (may launch it), using an id from cuaApps. Returns its accessibility tree, fresh snapshotId and window screenshot. All later actions stay in this app. Use another app only when the task requires it.",
      inputSchema: z.object({ appId: z.string().min(1).max(1024) }),
      execute: async ({ appId }) => config.planReadOnly ? { ok: false, error: "计划阶段只读，不能启动或选择桌面控制应用" } : selectApp(appId),
      toModelOutput,
    });
    if (observe) toolSet.cuaObserve = tool({
      description: "Observe the selected app without input or changing focus. Returns accessibility text, a fresh snapshotId and screenshot where supported. Read the returned state before each action. The pointer is private to this run and window.",
      inputSchema: z.object({}), execute: async () => observe(), toModelOutput,
    });
    if (act) toolSet.cuaAct = tool({
      description: "Act only in the selected app using the latest snapshotId. Prefer elementId for semantic click/type. type with elementId replaces the control's entire value; without elementId it simulates keyboard input into the focused control. Text is limited to 16000 UTF-16 code units. x/y and drag toX/toY are window-relative DIP. key uses modifiers joined by '+'. Scroll requires direction and amount. Returns a fresh post-action state to verify the effect; do not reuse prior element ids. Inputs target only this app in the background. Delivery does not prove that the app accepted input. If ignored, try a semantic action or ask for manual takeover. Never use system input as a fallback.",
      inputSchema: appActionSchema,
      execute: async input => config.planReadOnly ? { ok: false, error: "计划阶段只读，不能操作桌面应用" } : act(input),
      toModelOutput,
    });
    if (stop) toolSet.cuaStop = tool({
      description: "Stop this run's desktop control and release its application. Stops further queued desktop actions. Do not automatically select an app again after the user stops control.",
      inputSchema: z.object({}), execute: async () => stop(),
    });
    toolSet.cuaStatus = tool({
      description:
        "Check desktop automation availability (backend: macOS Accessibility / Windows window messages / X11 XSendEvent).",
      inputSchema: z.object({}),
      execute: async () => cuaBridge.status(),
    });
    toolSet.cuaScreenshot = tool({
      description:
        "Capture the selected app window before choosing mouse coordinates and after an action to verify its effect. Select an app with cuaSelectApp first. " +
        "Screenshot pixels match window-relative DIP coordinates used by CUA tools. " +
        (protocolCarriesToolImages(config.protocol)
          ? "The screenshot is attached as an image to this tool result."
          : "This model protocol cannot receive images in tool results; the returned path alone does not let you see the desktop."),
      inputSchema: z.object({}),
      execute: async () => cuaBridge.screenshot(),
      toModelOutput: async ({ output }) => {
        if (!output.ok || !output.path) return { type: "json", value: { ok: false, error: output.error ?? "Screenshot unavailable" } };
        if (!protocolCarriesToolImages(config.protocol)) {
          return { type: "json", value: { ...output, note: "当前模型协议无法接收工具截图图片；仅有路径不能看到桌面，请切换支持工具图片的模型协议后重试。" } };
        }
        try {
          const image = await inspectImageFile(workspaceRoot, output.path);
          const base64 = await readImageBase64(image.absolutePath);
          return { type: "content", value: [
            { type: "text", text: `Screenshot: ${output.width} × ${output.height} DIP pixels. Coordinates are relative to the selected application window.` },
            { type: "file", mediaType: image.mediaType, data: { type: "data", data: base64 } },
          ] };
        } catch {
          return { type: "json", value: { ok: false, error: "无法读取桌面截图，请重新截图后重试" } };
        }
      },
    });
    toolSet.cuaScreenSize = tool({
      description:
        "Get selected window size in DIP pixels (or primary display size if no app is selected). Prefer cuaObserve for fresh app coordinates.",
      inputSchema: z.object({}),
      execute: async () => cuaBridge.screenSize(),
    });
    toolSet.cuaMouseMove = tool({
      description: "Move inside the selected app at window-relative (x, y) DIP coordinates. Prefer cuaAct with a fresh snapshotId.",
      inputSchema: z.object({
        x: z.number().describe("X coordinate"),
        y: z.number().describe("Y coordinate"),
      }),
      execute: async ({ x, y }) => cuaBridge.mouseMove(x, y),
    });
    toolSet.cuaMouseClick = tool({
      description:
        "Click inside the selected app. Defaults to left button. Supply window-relative DIP x/y or reuse the last virtual pointer in this window. Prefer cuaAct with a fresh snapshotId.",
      inputSchema: z.object({
        button: z.enum(["left", "right", "middle"]).optional().describe("Default left"),
        x: z.number().optional(),
        y: z.number().optional(),
      }),
      execute: async ({ button, x, y }) => cuaBridge.mouseClick(button, x, y),
    });
    toolSet.cuaKeyboardType = tool({
      description: "Simulate keyboard text input in the selected app's focused control (maximum 16000 UTF-16 code units). Prefer cuaAct with an editable elementId from a fresh snapshot when replacing the control's entire value.",
      inputSchema: z.object({ text: z.string().max(16_000) }),
      execute: async ({ text }) => cuaBridge.keyboardType(text),
    });
    toolSet.cuaKey = tool({
      description:
        'Press a key or hotkey, e.g. "enter", "tab", "esc", "ctrl+c", "cmd+shift+3".',
      inputSchema: z.object({
        key: z
          .string()
          .describe(
            'Key name, optionally with modifiers joined by "+": ctrl/alt/shift/cmd(meta/win) + key name.',
          ),
      }),
      execute: async ({ key }) => cuaBridge.keyboardKey(key),
    });
  }

  return toolSet;
}
