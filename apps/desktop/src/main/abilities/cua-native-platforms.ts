import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { NativeCuaRequest } from "./cua-native";
import { buildXdotoolKeyArg, parseKeyCombo } from "./commands";

const exec = promisify(execFile);
const unavailable = (error: string) => ({ ok: false, error });

/** Static script, JSON arrives through an environment variable, never PowerShell source. */
export const CUA_NATIVE_WINDOWS_SOURCE = String.raw`
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
try {
  $r = $env:VELA_CUA_NATIVE_REQUEST | ConvertFrom-Json
  Add-Type -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class VelaNativeWindow {
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left,Top,Right,Bottom; }
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out RECT r);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder b,int n);
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool SetPhysicalCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,uint d,UIntPtr e);
 [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx,dy;public uint mouseData,dwFlags,time;public UIntPtr extra; }
 [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort vk,scan; public uint flags,time; public UIntPtr extra; }
 [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)]public MOUSEINPUT mouse;[FieldOffset(0)]public KEYBDINPUT key; }
 [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type;public INPUTUNION value; }
 [DllImport("user32.dll",SetLastError=true)] public static extern uint SendInput(uint n,INPUT[] input,int size);
 static INPUT UnicodeKey(char c,bool up) {var i=new INPUT();i.type=1;i.value.key.scan=c;i.value.key.flags=(uint)(4|(up?2:0));return i;}
 static INPUT VirtualKey(ushort c,bool up) {var i=new INPUT();i.type=1;i.value.key.vk=c;i.value.key.flags=(up?2u:0u)|((c>=33&&c<=46||c==91||c==92)?1u:0u);return i;}
 public static void PressKey(IntPtr h,ushort key,string[] modifiers) {
  if(GetForegroundWindow()!=h)throw new InvalidOperationException("前台窗口已切换，已取消按键");
  var codes=new List<ushort>();foreach(var m in modifiers){switch(m){case "ctrl":codes.Add(17);break;case "alt":codes.Add(18);break;case "shift":codes.Add(16);break;case "meta":codes.Add(91);break;}}
  var events=new List<INPUT>();foreach(var c in codes)events.Add(VirtualKey(c,false));events.Add(VirtualKey(key,false));events.Add(VirtualKey(key,true));codes.Reverse();foreach(var c in codes)events.Add(VirtualKey(c,true));
  if(SendInput((uint)events.Count,events.ToArray(),Marshal.SizeOf(typeof(INPUT)))!=events.Count) {
   var release=new List<INPUT>();release.Add(VirtualKey(key,true));foreach(var c in codes)release.Add(VirtualKey(c,true));SendInput((uint)release.Count,release.ToArray(),Marshal.SizeOf(typeof(INPUT)));
   throw new InvalidOperationException("按键被系统拒绝，请检查目标权限");
  }
 }
 public static void TypeUnicode(IntPtr h,string text) {
  for(int j=0;j<text.Length;j++) {
   if(GetForegroundWindow()!=h)throw new InvalidOperationException("前台窗口已切换，文字可能已部分输入，请重新观察");
   var events=new List<INPUT>();char c=text[j];events.Add(UnicodeKey(c,false));events.Add(UnicodeKey(c,true));
   if(char.IsHighSurrogate(c)&&j+1<text.Length&&char.IsLowSurrogate(text[j+1])) {c=text[++j];events.Add(UnicodeKey(c,false));events.Add(UnicodeKey(c,true));}
   if(SendInput((uint)events.Count,events.ToArray(),Marshal.SizeOf(typeof(INPUT)))!=events.Count)throw new InvalidOperationException("文字输入被系统拒绝，请检查目标权限");
  }
 }
}
'@
  [void][VelaNativeWindow]::SetProcessDPIAware()
  if ($r.operation -eq "probe") {
    if ([VelaNativeWindow]::GetForegroundWindow() -eq [IntPtr]::Zero) {throw "未连接可交互的 Windows 桌面"}
    @{ok=$true} | ConvertTo-Json -Compress; exit 0
  }
  if ($r.operation -eq "apps") {
    $apps = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 100 | ForEach-Object {
      @{id="win:$($_.Id):$($_.MainWindowHandle.ToInt64())";name="$($_.ProcessName) · $($_.MainWindowTitle)";pid=$_.Id}
    })
    @{ok=$true;apps=$apps} | ConvertTo-Json -Compress -Depth 8; exit 0
  }
  if ($r.appId -notmatch '^win:(\d+):(\d+)$') { throw "请先打开目标应用并从运行窗口列表选择" }
  $wantedPid = [uint32]$Matches[1]; $h = [IntPtr]([int64]$Matches[2]); $actualPid=[uint32]0
  [void][VelaNativeWindow]::GetWindowThreadProcessId($h,[ref]$actualPid)
  if ($actualPid -ne $wantedPid) { throw "目标窗口已退出或被替换，请重新选择" }
  if ($null -ne $r.expectedPid -and $r.expectedPid -ne $actualPid) { throw "目标应用已重启，请重新观察后操作" }
  $process = Get-Process -Id $wantedPid
  $buffer = New-Object System.Text.StringBuilder 2048
  [void][VelaNativeWindow]::GetWindowText($h,$buffer,$buffer.Capacity)
  $title=$buffer.ToString(); $rect=New-Object VelaNativeWindow+RECT
  if (-not [VelaNativeWindow]::GetWindowRect($h,[ref]$rect)) { throw "无法读取目标窗口" }
  $scale=[VelaNativeWindow]::GetDpiForWindow($h)/96.0; if ($scale -le 0) {$scale=1}
  $b=@{x=$rect.Left/$scale;y=$rect.Top/$scale;width=($rect.Right-$rect.Left)/$scale;height=($rect.Bottom-$rect.Top)/$scale}
  if ($r.operation -ne "act") {
    @{ok=$true;app=@{id=$r.appId;name=$process.ProcessName;pid=$wantedPid};windowId=$h.ToInt64().ToString();title=$title;bounds=$b;elements=@();text="Windows foreground window: $title. Semantic controls are unavailable; use window-relative coordinates.";capabilities=@{semantic=$false;background=$false}} | ConvertTo-Json -Compress -Depth 8; exit 0
  }
  if ($r.expectedWindow -and ($title -ne $r.expectedWindow.title -or [math]::Abs($b.x-$r.expectedWindow.bounds.x) -gt 1 -or [math]::Abs($b.y-$r.expectedWindow.bounds.y) -gt 1 -or [math]::Abs($b.width-$r.expectedWindow.bounds.width) -gt 1 -or [math]::Abs($b.height-$r.expectedWindow.bounds.height) -gt 1)) { throw "目标窗口已变化，请重新观察" }
  if([VelaNativeWindow]::IsIconic($h)) {
    [void][VelaNativeWindow]::ShowWindow($h,9)
    throw "目标窗口已从最小化恢复，请重新观察后输入"
  }
  [void][VelaNativeWindow]::SetForegroundWindow($h)
  for ($i=0;$i -lt 10 -and [VelaNativeWindow]::GetForegroundWindow() -ne $h;$i++){Start-Sleep -Milliseconds 30}
  if ([VelaNativeWindow]::GetForegroundWindow() -ne $h) { throw "无法确认目标窗口位于前台，已取消操作" }
  $now=New-Object VelaNativeWindow+RECT
  if(-not [VelaNativeWindow]::GetWindowRect($h,[ref]$now) -or $now.Left -ne $rect.Left -or $now.Top -ne $rect.Top -or $now.Right -ne $rect.Right -or $now.Bottom -ne $rect.Bottom){throw "目标窗口激活后位置已变化，请重新观察"}
  $a=$r.action; $held=0
  try {
    if ($a.type -in @("click","move","drag","scroll")) {
      if (-not [VelaNativeWindow]::SetPhysicalCursorPos([int]($rect.Left+$a.x*$scale),[int]($rect.Top+$a.y*$scale))) {throw "鼠标定位失败"}
      if ($a.type -eq "click") {
        $down=2; $up=4
        if($a.button -eq "right"){$down=8;$up=16}; if($a.button -eq "middle"){$down=32;$up=64}
        $count=1;if($a.clickCount -eq 2){$count=2}
        for($i=0;$i -lt $count;$i++) {if([VelaNativeWindow]::GetForegroundWindow() -ne $h){throw "前台窗口已切换"};$held=$up;[VelaNativeWindow]::mouse_event($down,0,0,0,[UIntPtr]::Zero);[VelaNativeWindow]::mouse_event($up,0,0,0,[UIntPtr]::Zero);$held=0}
      } elseif($a.type -eq "drag") {
        $held=4;[VelaNativeWindow]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
        [void][VelaNativeWindow]::SetPhysicalCursorPos([int]($rect.Left+$a.toX*$scale),[int]($rect.Top+$a.toY*$scale))
        [VelaNativeWindow]::mouse_event(4,0,0,0,[UIntPtr]::Zero);$held=0
      } elseif($a.type -eq "scroll") {
        $flags=2048;if($a.horizontal){$flags=4096}
        $wheel=[int32]$a.delta;if($a.horizontal){$wheel=-$wheel}
        $wheelBits=[BitConverter]::ToUInt32([BitConverter]::GetBytes($wheel),0)
        [VelaNativeWindow]::mouse_event($flags,0,0,$wheelBits,[UIntPtr]::Zero)
      }
    } elseif($a.type -eq "type") {
      if([VelaNativeWindow]::GetForegroundWindow() -ne $h){throw "前台窗口已切换"}
      [VelaNativeWindow]::TypeUnicode($h,[string]$a.text)
    } elseif($a.type -eq "key") {
      if([VelaNativeWindow]::GetForegroundWindow() -ne $h){throw "前台窗口已切换"}
      [VelaNativeWindow]::PressKey($h,[uint16]$a.virtualKey,[string[]]$a.modifiers)
    } else {throw "该系统不支持语义控件操作，请使用窗口坐标"}
  } finally {if($held -ne 0){[VelaNativeWindow]::mouse_event($held,0,0,0,[UIntPtr]::Zero)}}
  @{ok=$true} | ConvertTo-Json -Compress
} catch { @{ok=$false;error=$_.Exception.Message} | ConvertTo-Json -Compress }
`;

async function linuxCommand(args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec("xdotool", args, { signal, timeout: 8000, maxBuffer: 1024 * 1024 }); return stdout.trim();
}
async function linuxWindow(id: string, signal?: AbortSignal) {
  if (!/^x11:\d+$/.test(id)) throw new Error("请先打开目标应用并从运行窗口列表选择");
  const windowId = id.slice(4);
  const [name, pid, raw] = await Promise.all([linuxCommand(["getwindowname", windowId], signal), linuxCommand(["getwindowpid", windowId], signal), linuxCommand(["getwindowgeometry", "--shell", windowId], signal)]);
  const values = Object.fromEntries(raw.split("\n").map(line => line.split("=")));
  const frame = { x: Number(values.X), y: Number(values.Y), width: Number(values.WIDTH), height: Number(values.HEIGHT) };
  if (!Object.values(frame).every(Number.isFinite) || frame.width <= 0 || frame.height <= 0) throw new Error("无法读取目标窗口尺寸");
  return { ok: true, app: { id, name, pid: Number(pid) }, windowId, title: name, bounds: frame, elements: [], text: `X11 foreground window: ${name}. Semantic controls are unavailable; use window-relative coordinates.`, capabilities: { semantic: false, background: false } };
}

export async function executePortableCua(request: NativeCuaRequest, signal?: AbortSignal): Promise<unknown> {
  const cancellation = new AbortController();
  const abort = () => cancellation.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 15_000); timer.unref();
  try { return await executePortableRequest(request, cancellation.signal); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

async function executePortableRequest(request: NativeCuaRequest, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  if (process.platform === "win32") {
    const action = request.action ? { ...request.action } : undefined;
    if (action?.type === "key") {
      const combo = parseKeyCombo(String(action.key ?? ""));
      if (!combo) return unavailable("不支持的按键");
      const codes: Record<string, number> = { enter: 13, return: 13, tab: 9, esc: 27, escape: 27, space: 32, up: 38, down: 40, left: 37, right: 39, delete: 8, backspace: 8, home: 36, end: 35, pageup: 33, pagedown: 34, ";": 186, "=": 187, ",": 188, "-": 189, ".": 190, "/": 191, "`": 192, "[": 219, "\\": 220, "]": 221, "'": 222 };
      const functionKey = /^f([1-9]|1[0-2])$/.exec(combo.key);
      const code = codes[combo.key] ?? (/^[a-z0-9]$/.test(combo.key) ? combo.key.toUpperCase().charCodeAt(0) : functionKey ? 111 + Number(functionKey[1]) : undefined);
      if (code === undefined) return unavailable("不支持的按键");
      action.virtualKey = code; action.modifiers = [...new Set(combo.modifiers)];
    }
    const encoded = Buffer.from(CUA_NATIVE_WINDOWS_SOURCE, "utf16le").toString("base64");
    try {
      const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { signal, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, VELA_CUA_NATIVE_REQUEST: JSON.stringify({ ...request, action }) } });
      return JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
    } catch (error) {
      if (request.operation === "act" && (action?.type === "drag" || action?.type === "click")) {
        const releaseFlag = action.type === "drag" || action.button !== "right" && action.button !== "middle" ? 4 : action.button === "right" ? 16 : 64;
        const cleanup = `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,uint d,UIntPtr e);' -Name Release -Namespace VelaCua;[VelaCua.Release]::mouse_event(${releaseFlag},0,0,0,[UIntPtr]::Zero)`;
        await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(cleanup, "utf16le").toString("base64")], { timeout: 1500, maxBuffer: 65536 }).catch(() => undefined);
      }
      throw error;
    }
  }
  if (process.platform !== "linux") return unavailable("当前系统不支持桌面控制");
  if (process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY || !process.env.DISPLAY) return unavailable("应用级桌面控制需要 X11 和 xdotool；Wayland 请使用内嵌浏览器或切换 X11");
  if (request.operation === "probe") {
    try { await linuxCommand(["getactivewindow"], signal); return { ok: true }; }
    catch (error) { return unavailable(error instanceof Error && "code" in error && error.code === "ENOENT" ? "未找到 xdotool，请安装后重试" : "无法连接可交互的 X11 桌面"); }
  }
  if (request.operation === "apps") {
    let ids: string[];
    try { ids = (await linuxCommand(["search", "--onlyvisible", "--name", ".*"], signal)).split("\n").filter(id => /^\d+$/.test(id)).slice(0, 100); }
    catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return unavailable("未找到 xdotool，请安装后重试桌面控制");
      return { ok: true, apps: [] };
    }
    const apps = [];
    for (const id of ids) { try { apps.push((await linuxWindow(`x11:${id}`, signal)).app); } catch (error) { if (signal?.aborted) throw error; } }
    return { ok: true, apps };
  }
  if (!request.appId) return unavailable("缺少目标应用");
  const state = await linuxWindow(request.appId, signal);
  if (request.operation !== "act") return state;
  if (request.expectedPid !== undefined && request.expectedPid !== state.app.pid) return unavailable("目标应用已重启，请重新观察后操作");
  const expected = request.expectedWindow;
  if (expected && (expected.title !== state.title || Object.entries(state.bounds).some(([key, value]) => value !== expected.bounds[key as keyof typeof state.bounds]))) return unavailable("目标窗口已变化，请重新观察");
  await linuxCommand(["windowactivate", "--sync", state.windowId], signal);
  const verify = async () => { if ((await linuxCommand(["getactivewindow"], signal)) !== state.windowId) throw new Error("无法确认目标窗口位于前台，已取消输入"); };
  await verify();
  const activeState = await linuxWindow(request.appId, signal);
  if (activeState.app.pid !== state.app.pid || Object.entries(state.bounds).some(([key, value]) => value !== activeState.bounds[key as keyof typeof state.bounds])) return unavailable("目标窗口激活后位置已变化，请重新观察");
  const action = request.action ?? {};
  const point = [String(state.bounds.x + Number(action.x)), String(state.bounds.y + Number(action.y))];
  if (["click", "move", "scroll", "drag"].includes(String(action.type))) await linuxCommand(["mousemove", "--sync", ...point], signal);
  await verify();
  if (action.type === "click") {
    const button = action.button === "right" ? "3" : action.button === "middle" ? "2" : "1";
    try { await linuxCommand(["click", "--repeat", String(action.clickCount === 2 ? 2 : 1), button], signal); }
    finally { await exec("xdotool", ["mouseup", button], { timeout: 1500, maxBuffer: 65536 }).catch(() => undefined); }
  }
  else if (action.type === "drag") {
    try {
      await linuxCommand(["mousedown", "1", "mousemove", "--sync", String(state.bounds.x + Number(action.toX)), String(state.bounds.y + Number(action.toY)), "mouseup", "1"], signal);
    } finally {
      // The original helper may have been aborted between down/up. Releasing
      // our button has a separate short budget and must not inherit that abort.
      await exec("xdotool", ["mouseup", "1"], { timeout: 1500, maxBuffer: 65536 }).catch(() => undefined);
    }
  } else if (action.type === "scroll") {
    const direction = action.direction === "up" ? "4" : action.direction === "left" ? "6" : action.direction === "right" ? "7" : "5";
    await linuxCommand(["click", "--repeat", String(Math.max(1, Math.min(30, Math.round(Math.abs(Number(action.delta)) / 100)))), direction], signal);
  } else if (action.type === "type") {
    const characters = Array.from(String(action.text ?? ""));
    for (let index = 0; index < characters.length; index += 8) {
      signal?.throwIfAborted();
      await verify();
      await linuxCommand(["type", "--clearmodifiers", "--delay", "0", "--", characters.slice(index, index + 8).join("")], signal);
      await verify();
    }
  }
  else if (action.type === "key") {
    const built = buildXdotoolKeyArg(String(action.key ?? ""));
    if ("error" in built) return unavailable(built.error);
    await linuxCommand(["key", "--clearmodifiers", built.arg], signal);
  } else if (action.type !== "move") return unavailable("该系统不支持语义控件操作，请使用窗口坐标");
  return { ok: true };
}
