import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { NativeCuaRequest } from "./cua-native";
import { parseKeyCombo } from "./commands";
import { X11_INPUT } from "./cua-x11";

const exec = promisify(execFile);
const unavailable = (error: string) => ({ ok: false, error });

/** Static script, JSON arrives through an environment variable, never PowerShell source. */
export const CUA_NATIVE_WINDOWS_SOURCE = String.raw`param()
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
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder b,int n);
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
 [StructLayout(LayoutKind.Sequential)] struct POINT { public int x,y; }
 [StructLayout(LayoutKind.Sequential)] struct GUI { public int size,flags; public IntPtr active,focus,capture,menu,move,caret; public RECT area; }
 [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GUI info);
 [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent,IntPtr child);
 [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h,POINT pt,uint flags);
 [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h,ref POINT pt);
 [DllImport("user32.dll",SetLastError=true)] static extern bool PostMessageW(IntPtr h,uint msg,IntPtr w,IntPtr l);
 static void Send(IntPtr h,uint pid,uint msg,int w,int l) {
   uint owner;
   if(h==IntPtr.Zero || GetWindowThreadProcessId(h,out owner)==0 || pid!=owner || !PostMessageW(h,msg,new IntPtr(w),new IntPtr(l)))
     throw new InvalidOperationException("后台输入被拒绝或目标窗口已失效");
 }
 static POINT Local(IntPtr h, POINT p) {
   if(!ScreenToClient(h,ref p))throw new InvalidOperationException("无法定位目标窗口");
   return p;
 }
 static int Pack(POINT p) { return (p.x & 65535) | (p.y << 16); }
 public static void Pointer(IntPtr h,uint pid,string kind,int x,int y,int endX,int endY,string button,int count,int delta,bool horizontal) {
   POINT p=new POINT{x=x,y=y};
   for(int i=0;i<16;i++) {
     IntPtr child=ChildWindowFromPointEx(h,Local(h,p),7);
     if(child==IntPtr.Zero) throw new InvalidOperationException("只能操作窗口客户区");
     if(child==h)break;
     h=child;
   }
   int start=Pack(Local(h,p));
   if(kind=="scroll"){Send(h,pid,horizontal?0x20eu:0x20au,(horizontal?-delta:delta)<<16,Pack(p));return;}
   Send(h,pid,0x200,0,start);
   if(kind=="move")return;
   uint down=kind=="drag"?0x201u:button=="right"?0x204u:button=="middle"?0x207u:0x201u;
   int bit=down==0x201?1:down==0x204?2:16;
   for(int i=0;i<(kind=="click" && count==2?2:1);i++) {
     Send(h,pid,i==0?down:down+2,bit,start);
     try {
       if(kind=="drag")for(int j=1;j<=12;j++) {
         p.x=x+(endX-x)*j/12; p.y=y+(endY-y)*j/12;
         Send(h,pid,0x200,bit,Pack(Local(h,p)));
       }
     } finally {Send(h,pid,down+1,0,Pack(Local(h,p)));}
   }
 }
 public static void Keyboard(IntPtr h,uint pid,string kind,string text,int key) {
   uint owner; uint tid=GetWindowThreadProcessId(h,out owner);
   GUI info=new GUI(); info.size=Marshal.SizeOf(typeof(GUI));
   if(tid==0 || owner!=pid || !GetGUIThreadInfo(tid,ref info) || (info.focus!=h && !IsChild(h,info.focus)))
     throw new InvalidOperationException("无法确认后台输入控件，请使用目标控件或手动接管");
   if(kind=="type")foreach(char c in text)Send(info.focus,pid,0x102,c,1);
   else {Send(info.focus,pid,0x100,key,1);Send(info.focus,pid,0x101,key,unchecked((int)0xc0000001));}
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
    @{ok=$true;app=@{id=$r.appId;name=$process.ProcessName;pid=$wantedPid};windowId=$h.ToInt64().ToString();title=$title;bounds=$b;elements=@();text="Windows background window: $title. Semantic controls are unavailable; use window-relative coordinates.";capabilities=@{semantic=$false;background=$true}} | ConvertTo-Json -Compress -Depth 8; exit 0
  }
  if ($r.expectedWindow -and ($title -ne $r.expectedWindow.title -or [math]::Abs($b.x-$r.expectedWindow.bounds.x) -gt 1 -or [math]::Abs($b.y-$r.expectedWindow.bounds.y) -gt 1 -or [math]::Abs($b.width-$r.expectedWindow.bounds.width) -gt 1 -or [math]::Abs($b.height-$r.expectedWindow.bounds.height) -gt 1)) { throw "目标窗口已变化，请重新观察" }
  if([VelaNativeWindow]::IsIconic($h)) { throw "目标窗口已最小化，请手动恢复后重试" }
  $a=$r.action
  if ($a.type -in @("click","move","drag","scroll")) {
    [VelaNativeWindow]::Pointer($h,$actualPid,$a.type,($rect.Left+$a.x*$scale),($rect.Top+$a.y*$scale),($rect.Left+$a.toX*$scale),($rect.Top+$a.toY*$scale),$a.button,$a.clickCount,$a.delta,[bool]$a.horizontal)
  } elseif ($a.type -in @("key","type")) {
    if($a.modifiers.Count -gt 0){throw "后台窗口无法可靠接收组合键，请使用窗口控件或手动接管"}
    [VelaNativeWindow]::Keyboard($h,$actualPid,$a.type,$a.text,$a.virtualKey)
  } else {throw "请使用窗口坐标"}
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
  return { ok: true, app: { id, name, pid: Number(pid) }, windowId, title: name, bounds: frame, elements: [], text: `X11 background window: ${name}. Semantic controls are unavailable; use window-relative coordinates.`, capabilities: { semantic: false, background: true } };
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
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { signal, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, VELA_CUA_NATIVE_REQUEST: JSON.stringify({ ...request, action }) } });
    return JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
  }
  if (process.platform !== "linux") return unavailable("当前系统不支持桌面控制");
  if (process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY || !process.env.DISPLAY) return unavailable("应用级桌面控制需要 X11 和 xdotool；Wayland 请使用内嵌浏览器或切换 X11");
  if (request.operation === "probe") {
    try { await linuxCommand(["getactivewindow"], signal); return await x11Input(request, signal); }
    catch (error) { return unavailable(error instanceof Error && "code" in error && error.code === "ENOENT" ? "需要 xdotool、Python 3 和 libX11" : "无法连接可交互的 X11 桌面"); }
  }
  if (request.operation === "apps") {
    let ids: string[];
    try { ids = (await linuxCommand(["search", "--onlyvisible", "--name", ".*"], signal)).split("\n").filter(id => /^\d+$/.test(id)).slice(0, 100); }
    catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return unavailable("需要 xdotool、Python 3 和 libX11桌面控制");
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
  if (!Number.isSafeInteger(state.app.pid) || state.app.pid <= 0) return unavailable("无法验证窗口所属进程");
  return x11Input({ ...request, expectedPid: state.app.pid, windowId: state.windowId, expectedWindow: { title: state.title, bounds: state.bounds } }, signal);
}

// X11: xdotool is used for discovery only. Never move the X server pointer or change its keyboard map.
async function x11Input(request: NativeCuaRequest, signal?: AbortSignal) {
  const action = request.action;
  const combo = action?.type === "key" ? parseKeyCombo(String(action.key ?? "")) : null;
  if (action?.type === "key" && !combo) return unavailable("不支持的按键");
  const { stdout } = await exec("python3", ["-I", "-c", X11_INPUT], {
    signal, timeout: 8000, maxBuffer: 65536,
    env: { ...process.env, VELA_CUA_NATIVE_REQUEST: JSON.stringify({ ...request, combo }) },
  });
  return JSON.parse(stdout);
}
