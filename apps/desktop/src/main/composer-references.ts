import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";
import type { MentionApp, MentionTabs } from "@vela/shared";
import { NativeCuaBackend } from "./abilities/cua-native";

const run = promisify(execFile);
const limits = { timeout: 10_000, maxBuffer: 2_000_000, windowsHide: true };
type Entry = MentionApp & { path?: string };

// macOS uses the same bundle IDs as cuaSelectApp. Listing does not activate any app.
const macApps = String.raw`
ObjC.import("AppKit");
function run() {
  const fm = $.NSFileManager.defaultManager, rows = [], seen = new Set();
  function add(path, id, name) {
    if (!path || !id || !name || seen.has(id)) return;
    seen.add(id);
    rows.push({path, id, name:name.replace(/\.app$/i, "")});
  }
  for (const a of ObjC.unwrap($.NSWorkspace.sharedWorkspace.runningApplications)) {
    if (a.activationPolicy !== 0 || a.bundleURL.isNil()) continue;
    add(ObjC.unwrap(a.bundleURL.path), ObjC.unwrap(a.bundleIdentifier), ObjC.unwrap(a.localizedName));
  }
  for (const dir of ["/Applications", "/System/Applications", ObjC.unwrap($.NSHomeDirectory()) + "/Applications", "/Applications/Utilities", "/System/Applications/Utilities", "/System/Library/CoreServices"]) {
    const files = ObjC.deepUnwrap(fm.contentsOfDirectoryAtPathError(dir, null)) || [];
    for (const file of files) {
      if (!file.endsWith(".app") || (dir.endsWith("CoreServices") && file !== "Finder.app")) continue;
      const path = dir + "/" + file;
      const bundle = $.NSBundle.bundleWithPath(path);
      if (bundle.isNil()) continue;
      add(path, ObjC.unwrap(bundle.bundleIdentifier), ObjC.unwrap(fm.displayNameAtPath(path)));
    }
  }
  return JSON.stringify(rows);
}`;

// Electron getFileIcon treats .app bundles as one file type. AppKit resolves the
// actual icon, including system applications whose artwork lives in Assets.car.
const macIcons = String.raw`
ObjC.import("AppKit");
function icon(path) {
  const image = $.NSWorkspace.sharedWorkspace.iconForFile(path);
  const size = $.NSMakeSize(20,20);
  const destination = $.NSMakeRect(0,0,20,20);
  const thumbnail = $.NSImage.alloc.initWithSize(size);
  thumbnail.lockFocus;
  try {
    image.drawInRectFromRectOperationFraction(destination, $.NSZeroRect, 2, 1);
    const bitmap = $.NSBitmapImageRep.alloc.initWithFocusedViewRect(destination);
    const png = bitmap.representationUsingTypeProperties(4, $({}));
    return ObjC.unwrap(png.base64EncodedStringWithOptions(0));
  } finally { thumbnail.unlockFocus; }
}
function run(paths) {
  return JSON.stringify(paths.map(path => {
    try { return icon(path); } catch (_) { return ""; }
  }));
}`;

const windowsApps = String.raw`
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$rows = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
  @{id="win:$($_.Id):$($_.MainWindowHandle.ToInt64())";name=$_.ProcessName;path=$_.Path}
})
ConvertTo-Json -InputObject $rows -Compress`;

async function appEntries(): Promise<Entry[]> {
  if (process.platform === "darwin") {
    try {
      return JSON.parse((await run("osascript", ["-l", "JavaScript", "-e", macApps], limits)).stdout);
    } catch { /* Fall back to the running applications below. */ }
  }
  if (process.platform === "win32") {
    return JSON.parse((await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsApps], limits)).stdout);
  }
  const result = await new NativeCuaBackend().listApps(AbortSignal.timeout(10_000));
  if (!result.ok) throw new Error("Application list unavailable");
  return Promise.all(result.apps.map(async (row) => {
    if (process.platform !== "linux" || !row.pid) return row;
    const path = await readlink(`/proc/${row.pid}/exe`).catch(() => "");
    return path ? { ...row, name: basename(path), path } : row;
  }));
}

const icons = new Map<string, string>();
export async function mentionApps(): Promise<MentionApp[]> {
  const entries = (await appEntries()).slice(0, 512);
  if (process.platform === "darwin") {
    const paths = [...new Set(entries.flatMap(({ path }) => path && !icons.has(path) ? [path] : []))];
    if (icons.size + paths.length > 512) {
      const current = new Set(entries.map(entry => entry.path));
      for (const key of icons.keys()) if (!current.has(key)) icons.delete(key);
    }
    // Bound each thumbnail batch. A failed read must not hide the application list.
    for (let i = 0; i < paths.length; i += 100) {
      const batch = paths.slice(i, i + 100);
      try {
        const { stdout } = await run("osascript", ["-l", "JavaScript", "-e", macIcons, ...batch], limits);
        const data: string[] = JSON.parse(stdout);
        batch.forEach((path, j) => {
          if (data[j]) icons.set(path, "data:image/png;base64," + data[j]);
        });
      } catch { /* Use the platform fallback below. */ }
    }
  }
  const result: MentionApp[] = [];
  for (let i = 0; i < entries.length; i += 12) {
    result.push(...await Promise.all(entries.slice(i, i + 12).map(async ({ id, name, path }) => {
      if (!path) return { id, name };
      if (!icons.has(path)) {
        const icon = await app.getFileIcon(path, { size: "normal" })
          .then(image => image.isEmpty() ? "" : image.resize({ width: 32 }).toDataURL()).catch(() => "");
        if (icons.size >= 512) icons.clear();
        icons.set(path, icon);
      }
      return { id, name, icon: icons.get(path) };
    })));
  }
  return result;
}

// Query only after explicit category selection. Never inspect browser profiles or history.
const macTabs = String.raw`
function run(args) {
  const browser = Application(args[0]), rows = [];
  if (!browser.running()) return "[]";
  for (const win of browser.windows()) {
    for (const tab of win.tabs()) {
      try {
        const url = tab.url();
        const title = args[0] === "com.apple.Safari" ? tab.name() : tab.title();
        rows.push({title, url});
      } catch (_) {}
    }
  }
  return JSON.stringify(rows);
}`;

// UI Automation and AT-SPI expose titles without opening each tab or changing focus.
const windowsTabs = String.raw`
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root=[System.Windows.Automation.AutomationElement]::RootElement
$test=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::TabItem)
$rows=@(foreach($win in $root.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)) {
  if ((Get-Process -Id $win.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName -eq $env:VELA_TAB_APP) {
    foreach($tab in $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,$test)) { @{title=$tab.Current.Name} }
  }
})
ConvertTo-Json -InputObject $rows -Compress`;

const linuxTabs = String.raw`
import json,sys,pyatspi as ax
rows=[]
def visit(node, depth):
    if depth > 12 or len(rows) >= 500: return
    if node.getRole() == ax.ROLE_PAGE_TAB:
        rows.append(dict(title=node.name))
    elif node.getRole() != ax.ROLE_DOCUMENT_WEB:
        for child in node:
            if child: visit(child, depth+1)
for application in ax.Registry.getDesktop(0):
    if sys.argv[1] in (application.name or '').lower(): visit(application, 0)
print(json.dumps(rows))`;

export function tabRows(rows: unknown, requireUrl: boolean): MentionTabs["tabs"] {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 500).flatMap(row => {
    const title = typeof row?.title === "string" ? row.title.trim().slice(0, 512) : "";
    if (!row?.url) return !requireUrl && title ? [{ title }] : [];
    try {
      const url = new URL(row.url);
      if (!["http:", "https:"].includes(url.protocol)) return [];
      url.username = url.password = "";
      return [{ title: title || url.hostname, url: url.href }];
    } catch { return []; }
  });
}

export async function defaultBrowserTabs(): Promise<MentionTabs> {
  let browser = "";
  try {
    let stdout: string;
    if (process.platform === "linux") {
      browser = (await run("xdg-settings", ["get", "default-web-browser"], limits)).stdout.trim().replace(/\.desktop$/, "");
      const name = /firefox|chromium|chrome|brave|vivaldi|edge/i.exec(browser)?.[0];
      if (!name) return { browser, tabs: [], error: "unsupported" };
      ({ stdout } = await run("python3", ["-c", linuxTabs, name.toLowerCase()], limits));
    } else {
      const info = await app.getApplicationInfoForProtocol("https://example.com");
      browser = info.name;
      if (process.platform === "darwin") {
        const ids: Record<string,string> = {
          Safari: "com.apple.Safari", "Google Chrome": "com.google.Chrome", Chromium: "org.chromium.Chromium",
          "Microsoft Edge": "com.microsoft.edgemac", "Brave Browser": "com.brave.Browser",
          Arc: "company.thebrowser.Browser", Vivaldi: "com.vivaldi.Vivaldi",
        };
        const id = ids[basename(info.path, ".app")];
        if (typeof id !== "string") return { browser, tabs: [], error: "unsupported" };
        ({ stdout } = await run("osascript", ["-l", "JavaScript", "-e", macTabs, id], limits));
      } else {
        const name = basename(info.path, ".exe");
        if (!/^(chrome|msedge|brave|firefox|vivaldi|opera|chromium)$/i.test(name)) return { browser, tabs: [], error: "unsupported" };
        ({ stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsTabs],
          { ...limits, env: { ...process.env, VELA_TAB_APP: name } }));
      }
    }
    return { browser, tabs: tabRows(JSON.parse(stdout), process.platform === "darwin") };
  } catch {
    return { browser, tabs: [], error: "access" };
  }
}
