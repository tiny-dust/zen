export default {
  "zh-CN": {
    title: "Computer Use", active: "正在控制 {app}", desktop: "桌面应用", more: "另有 {count} 个任务",
    stop: "停止使用 {app}", stopAll: "停止全部桌面控制", openSession: "查看所属会话", stopping: "正在停止…",
    unavailable: "桌面控制状态暂不可用，请重试。", stopFailed: "未能停止桌面控制，请重试。",
    enabled: "允许 Agent 操作桌面应用", description: "通过应用控件树和窗口截图定位目标。活动任务会显示在系统菜单栏和软件顶栏，可随时停止。",
    policy: "桌面操作沿用当前会话权限；操作前绑定目标应用，停止后不会自动恢复控制。",
    accessibility: "辅助功能", screenRecording: "屏幕录制", openScreenRecording: "打开系统屏幕录制授权",
    openSettingsFailed: "无法打开系统权限设置，请手动前往系统设置 → 隐私与安全性。",
    permission: { granted: "已授权", denied: "未授权", unknown: "尚未确认", "not-required": "无需授权" },
    phase: { observing: "正在观察", acting: "正在操作", waiting: "等待操作", stopping: "正在停止" },
  },
  "en-US": {
    title: "Computer Use", active: "Controlling {app}", desktop: "Desktop app", more: "{count} more tasks",
    stop: "Stop using {app}", stopAll: "Stop all desktop control", openSession: "Open owning chat", stopping: "Stopping…",
    unavailable: "Desktop control status is unavailable. Please retry.", stopFailed: "Could not stop desktop control. Please retry.",
    enabled: "Allow the Agent to use desktop apps", description: "Locate targets using app accessibility trees and window screenshots. Active tasks appear in the system menu bar and app titlebar, where you can stop them at any time.",
    policy: "Desktop actions follow the chat's permissions and stay bound to the selected app. Stopped control does not resume automatically.",
    accessibility: "Accessibility", screenRecording: "Screen Recording", openScreenRecording: "Open Screen Recording authorization",
    openSettingsFailed: "Could not open permissions. Go to System Settings → Privacy & Security manually.",
    permission: { granted: "Granted", denied: "Not granted", unknown: "Not checked", "not-required": "Not required" },
    phase: { observing: "Observing", acting: "Acting", waiting: "Waiting", stopping: "Stopping" },
  },
};
