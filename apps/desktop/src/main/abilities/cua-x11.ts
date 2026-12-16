/** Linux/X11 only. XSendEvent is window-directed. XTest and pointer warps
 * would affect the user's desktop. Some toolkits ignore synthetic messages. */
export const X11_INPUT = String.raw`
import ctypes as c, json, os
def done(ok, error=None):
    print(json.dumps({"ok": ok, "error": error}))
    raise SystemExit

req = json.loads(os.environ["VELA_CUA_NATIVE_REQUEST"])
P, U, L, I = c.c_void_p, c.c_uint, c.c_ulong, c.c_int
try:
    x = c.CDLL("libX11.so.6")
except OSError:
    done(False, "缺少 libX11")
x.XOpenDisplay.restype = P
display = P(x.XOpenDisplay(None))
if not display: done(False, "无法连接 X11")
if req["operation"] == "probe": done(True)
wid = L(int(req["windowId"]))
if wid.value <= 1: done(False, "无效的窗口编号")
atom = x.XInternAtom(display, b"_NET_WM_PID", True)
actual, fmt, count, remain, data = L(), I(), L(), L(), P()
if not atom or x.XGetWindowProperty(display, wid, L(atom), 0, 1, False, 6, c.byref(actual), c.byref(fmt), c.byref(count), c.byref(remain), c.byref(data)) != 0 or count.value != 1 or fmt.value != 32 or not data or c.cast(data,c.POINTER(L))[0] != req["expectedPid"]:
    done(False, "窗口所属进程已变化")
class Event(c.Structure):
    _fields_ = [("type",I),("serial",L),("synthetic",I),("display",P),("window",L),("root",L),("child",L),("time",L),("x",I),("y",I),("rx",I),("ry",I),("state",U),("detail",U),("same",I),("pad",L*24)]
frame = req["expectedWindow"]["bounds"]
a = req["action"]
e = Event(display=display,window=wid.value,root=x.XDefaultRootWindow(display),same=1)
def send(kind, mask, detail=0, state=0, px=None, py=None):
    e.type, e.state, e.detail = kind, state, detail
    e.x = int(a.get("x",0) if px is None else px)
    e.y = int(a.get("y",0) if py is None else py)
    e.rx, e.ry = frame["x"] + e.x, frame["y"] + e.y
    if not x.XSendEvent(display, wid, False, L(mask), c.byref(e)): done(False, "无法投递后台事件")
kind = a["type"]
if kind in ("click","scroll","drag","move"):
    send(6,64)
    if kind == "drag":
        send(4,4,1)
        for step in range(1,13):
            send(6,64|256|8192,0,256,a["x"]+(a["toX"]-a["x"])*step/12,a["y"]+(a["toY"]-a["y"])*step/12)
        send(5,8,1,256,a["toX"],a["toY"])
    elif kind != "move":
        button, times = {"right":3,"middle":2}.get(a.get("button"),1), a.get("clickCount",1)
        if kind == "scroll":
            button = {"up":4,"left":6,"right":7}.get(a.get("direction"),5)
            times = max(1,min(30,round(abs(a["delta"])/100)))
        for _ in range(times):
            send(4,4,button)
            send(5,8,button,1 << (7+button) if button <= 5 else 0)
elif kind in ("key","type"):
    combo = req.get("combo") or {}
    keys = [combo["key"]] if kind=="key" else list(a["text"])
    mods = sum({"ctrl":4,"alt":8,"shift":1,"meta":64}[m] for m in set(combo.get("modifiers",[])))
    names={"esc":"Escape","escape":"Escape","return":"Return","enter":"Return","tab":"Tab","space":"space","delete":"BackSpace","backspace":"BackSpace","pageup":"Page_Up","pagedown":"Page_Down","\n":"Return","\t":"Tab"}
    events=[]
    for key in keys:
        if len(key)==1 and ord(key)>=32:
            sym=ord(key) if ord(key)<=255 else 0x1000000+ord(key)
        else: sym=x.XStringToKeysym(names.get(key,key.title()).encode())
        code=x.XKeysymToKeycode(display,L(sym)) if sym else 0
        level=next((i for i in range(2) if code and x.XkbKeycodeToKeysym(display,code,0,i)==sym),None)
        if level is None: done(False, "当前键盘布局无法后台输入该字符，请手动接管")
        events.append((code,mods|level))
    for code,state in events:
        send(2,1,code,state)
        send(3,2,code,state)
else: done(False, "不支持该后台操作")
x.XSync(display,False)
done(True)
`;
