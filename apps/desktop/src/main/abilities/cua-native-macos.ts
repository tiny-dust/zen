/** macOS AX and process-directed events only, including cancellation cleanup. */
export const CUA_NATIVE_MACOS_SOURCE = String.raw`import Foundation
import AppKit
import ApplicationServices

let inputLock = NSLock()
var destination: NSRunningApplication?
var destinationWindow: Int64?
func deliver(_ event: CGEvent?, pointer: Bool = false) {
    guard let event = event, let app = destination, !app.isTerminated else { return }
    if pointer, let id = destinationWindow {
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: id)
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: id)
    }
    event.postToPid(app.processIdentifier)
}
// Build an AppKit event with an explicit destination window. A screen
// point alone cannot route a click to a covered background window.
func pointerEvent(_ kind: CGEventType, _ point: CGPoint, _ count: Int64) -> CGEvent? {
    guard let id = destinationWindow, let type = NSEvent.EventType(rawValue: UInt(kind.rawValue)),
          let rect = frame, let left = rect["x"], let top = rect["y"], let height = rect["height"] else { return nil }
    let local = NSPoint(x: point.x - left, y: height - (point.y - top))
    let event = NSEvent.mouseEvent(with: type, location: local, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                   windowNumber: Int(id), context: nil, eventNumber: 0, clickCount: Int(count), pressure: 1)?.cgEvent
    event?.location = point
    return event
}
var heldMouse: (CGMouseButton, CGPoint)?
var heldKey: CGKeyCode?
func releaseInput() {
    inputLock.lock()
    let mouse = heldMouse; let key = heldKey
    heldMouse = nil; heldKey = nil
    inputLock.unlock()
    if let (button, point) = mouse {
        let kind: CGEventType = button == .right ? .rightMouseUp : button == .center ? .otherMouseUp : .leftMouseUp
        deliver(pointerEvent(kind, point, 1), pointer: true)
    }
    if let key = key { deliver(CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false)) }
}
signal(SIGTERM, SIG_IGN)
let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global())
termination.setEventHandler { releaseInput(); exit(130) }
termination.resume()
func finish(_ value: [String: Any]) -> Never {
    releaseInput()
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    exit(0)
}
func fail(_ message: String) -> Never { finish(["ok": false, "error": message]) }
let data = FileHandle.standardInput.readDataToEndOfFile()
guard let input = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let operation = input["operation"] as? String else { fail("Invalid native request") }
if operation == "probe" { finish(["ok": true, "accessibility": AXIsProcessTrusted()]) }

func appId(_ app: NSRunningApplication) -> String { app.bundleIdentifier ?? "pid:\(app.processIdentifier)" }
func appRecord(_ app: NSRunningApplication) -> [String: Any] {
    return ["id": appId(app), "name": app.localizedName ?? appId(app), "pid": Int(app.processIdentifier)]
}
if operation == "apps" {
    let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && !$0.isTerminated }
    finish(["ok": true, "apps": apps.map(appRecord)])
}
guard let wanted = input["appId"] as? String else { fail("缺少目标应用") }
var selected = NSWorkspace.shared.runningApplications.first(where: { appId($0) == wanted && !$0.isTerminated || $0.bundleURL?.path == wanted && !$0.isTerminated })
if operation == "select", selected == nil {
    let url = wanted.hasPrefix("/") ? URL(fileURLWithPath: wanted) : NSWorkspace.shared.urlForApplication(withBundleIdentifier: wanted)
    guard let targetURL = url, targetURL.pathExtension == "app", FileManager.default.fileExists(atPath: targetURL.path) else { fail("找不到目标应用，请提供应用 bundle id 或绝对 .app 路径") }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = false
    var completed = false
    NSWorkspace.shared.openApplication(at: targetURL, configuration: configuration) { running, error in
        selected = running
        completed = true
    }
    let limit = Date().addingTimeInterval(4)
    while !completed && Date() < limit { RunLoop.current.run(until: Date().addingTimeInterval(0.03)) }
}
guard let application = selected else { fail("目标应用未运行，请重新列出应用并选择") }
if let expectedPid = input["expectedPid"] as? Int, expectedPid != Int(application.processIdentifier) { fail("目标应用已经重启，请重新观察后操作") }
guard AXIsProcessTrusted() else { fail("请在系统设置 → 隐私与安全性 → 辅助功能中允许 Vela 及其桌面控制组件") }
let applicationElement = AXUIElementCreateApplication(application.processIdentifier)
AXUIElementSetMessagingTimeout(applicationElement, 0.4)
let deadline = Date().addingTimeInterval(5)
func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    if Date() > deadline { return nil }
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}
func string(_ element: AXUIElement, _ key: String) -> String {
    guard let value = attribute(element, key) else { return "" }
    if let text = value as? String { return String(text.prefix(1200)) }
    if let number = value as? NSNumber { return number.stringValue }
    return ""
}
func children(_ element: AXUIElement) -> [AXUIElement] {
    return attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
}
func bounds(_ element: AXUIElement) -> [String: Double]? {
    guard let rawPosition = attribute(element, kAXPositionAttribute),
          let rawSize = attribute(element, kAXSizeAttribute),
          CFGetTypeID(rawPosition) == AXValueGetTypeID(), CFGetTypeID(rawSize) == AXValueGetTypeID()
    else { return nil }
    var position = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(rawPosition, to: AXValue.self), .cgPoint, &position),
          AXValueGetValue(unsafeBitCast(rawSize, to: AXValue.self), .cgSize, &size) else { return nil }
    return ["x": position.x, "y": position.y, "width": size.width, "height": size.height]
}
func actions(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
    return names as? [String] ?? []
}
func fingerprint(_ element: AXUIElement) -> String {
    let identity = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXDescriptionAttribute]
        .map { string(element, $0) }
    let frame = bounds(element) ?? [:]
    let parts = identity + ["x", "y", "width", "height"].map { String(frame[$0] ?? -1) }
    return parts.joined(separator: "\u{001f}")
}
// Some inactive apps expose AXMainWindow or the root AXChildren before
// AXWindows becomes available. Only accept windows owned by the selected PID.
func ownedWindow(_ raw: CFTypeRef?) -> AXUIElement? {
    guard let raw = raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    let candidate = unsafeBitCast(raw, to: AXUIElement.self)
    var pid: pid_t = 0
    guard AXUIElementGetPid(candidate, &pid) == .success, pid == application.processIdentifier,
          string(candidate, kAXRoleAttribute) == kAXWindowRole else { return nil }
    return candidate
}
func discoverWindows() -> [AXUIElement] {
    var result: [AXUIElement] = []
    func append(_ raw: CFTypeRef?) {
        guard let element = ownedWindow(raw), !result.contains(where: { CFEqual($0, element) }) else { return }
        result.append(element)
    }
    append(attribute(applicationElement, kAXFocusedWindowAttribute))
    append(attribute(applicationElement, kAXMainWindowAttribute))
    let listed = attribute(applicationElement, kAXWindowsAttribute) as? [AnyObject] ?? []
    for item in listed { append(item) }
    if listed.isEmpty || result.isEmpty {
        for item in children(applicationElement) { append(item) }
    }
    return result
}
func resolveWindows() -> ([AXUIElement], [String: Double]?) {
    let until = Date().addingTimeInterval(operation == "select" ? 1.6 : 0.6)
    while true {
        guard !application.isTerminated else { fail("目标应用已退出，请重新选择") }
        let candidates = discoverWindows()
        let rect = candidates.first.flatMap(bounds)
        if let rect = rect, (rect["width"] ?? 0) > 0, (rect["height"] ?? 0) > 0 {
            return (candidates, rect)
        }
        // Do not wait for a different window to appear while delivering an action.
        if operation == "act" || Date() >= until { return (candidates, nil) }
        RunLoop.current.run(until: Date().addingTimeInterval(0.08))
    }
}
let (windows, frame) = resolveWindows()
let window = windows.first
var roots: [AXUIElement] = window.map { [$0] } ?? []
if let menu = attribute(applicationElement, kAXMenuBarAttribute), CFGetTypeID(menu) == AXUIElementGetTypeID() {
    roots.append(unsafeBitCast(menu, to: AXUIElement.self))
}
// Capture the identity before the AX walk can exhaust its time budget.
let windowTitle = window.map { string($0, kAXTitleAttribute) } ?? ""
func windowId() -> String? {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    let own = list.filter { ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == application.processIdentifier && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 }
    let matches = own.filter { candidate in
        guard let frame = frame, let rect = candidate[kCGWindowBounds as String] as? [String: Double] else { return false }
        return abs((rect["X"] ?? .infinity) - (frame["x"] ?? 0)) < 2 && abs((rect["Y"] ?? .infinity) - (frame["y"] ?? 0)) < 2 && abs((rect["Width"] ?? 0) - (frame["width"] ?? 0)) < 2 && abs((rect["Height"] ?? 0) - (frame["height"] ?? 0)) < 2
    }
    let unique = matches.count == 1 ? matches : (matches.isEmpty ? own : matches).filter {
        !windowTitle.isEmpty && ($0[kCGWindowName as String] as? String) == windowTitle
    }
    guard unique.count == 1 else { return nil }
    return (unique[0][kCGWindowNumber as String] as? NSNumber)?.stringValue
}
let observedWindowId = windowId()
func response(_ nodes: [[String: Any]] = [], _ text: String = "") -> [String: Any] {
    var value: [String: Any] = ["ok": true, "app": appRecord(application), "elements": nodes, "text": text,
                              "capabilities": ["semantic": true, "background": true]]
    value["title"] = windowTitle
    if let id = observedWindowId { value["windowId"] = id }
    if let rect = frame { value["bounds"] = rect }
    return value
}
if operation == "observe" || operation == "select" {
    var nodes: [[String: Any]] = []
    var lines: [String] = []
    var seen = Set<CFHashCode>()
    func visit(_ element: AXUIElement, _ path: [Int], _ depth: Int) {
        guard depth < 18, nodes.count < 400, Date() < deadline else { return }
        let hash = CFHash(element)
        guard !seen.contains(hash) else { return }
        seen.insert(hash)
        let role = string(element, kAXRoleAttribute)
        let subrole = string(element, kAXSubroleAttribute)
        let title = string(element, kAXTitleAttribute)
        let description = string(element, kAXDescriptionAttribute)
        let label = !title.isEmpty ? title : description
        let secure = subrole == kAXSecureTextFieldSubrole || role == "AXSecureTextField"
        let value = secure ? "" : string(element, kAXValueAttribute)
        let enabled = (attribute(element, kAXEnabledAttribute) as? NSNumber)?.boolValue ?? true
        let available = actions(element)
        let id = nodes.count
        var node: [String: Any] = ["id": id, "path": path, "role": role, "label": label,
                                   "enabled": enabled, "actions": available, "fingerprint": fingerprint(element)]
        var settable = DarwinBoolean(false)
        node["editable"] = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue && enabled
        if !value.isEmpty { node["value"] = value }
        if let rect = bounds(element) { node["bounds"] = rect }
        nodes.append(node)
        let valueText = value.isEmpty ? "" : " = \(value)"
        lines.append(String(repeating: "  ", count: depth) + "\(id) \(role) \(label)\(valueText)" + (enabled ? "" : " [disabled]"))
        for (index, child) in children(element).enumerated() { visit(child, path + [index], depth + 1) }
    }
    for (index, element) in roots.enumerated() { visit(element, [index], 0) }
    if Date() >= deadline || nodes.count >= 400 { lines.append("[控件树已限制大小；请刷新以获取当前界面]") }
    finish(response(nodes, lines.joined(separator: "\n")))
}
guard operation == "act", let action = input["action"] as? [String: Any], let kind = action["type"] as? String else { fail("Unsupported native operation") }
if let expectedWindow = input["windowId"] as? String, observedWindowId != expectedWindow { fail("目标窗口已变化，请刷新应用状态") }
if let expected = input["expectedWindow"] as? [String: Any], let expectedFrame = expected["bounds"] as? [String: Double] {
    guard let currentFrame = frame, ["x", "y", "width", "height"].allSatisfy({ abs((currentFrame[$0] ?? .infinity) - (expectedFrame[$0] ?? 0)) < 1 }),
          (expected["title"] as? String ?? "") == windowTitle else { fail("目标窗口内容或位置已变化，请刷新应用状态") }
}
func selectedElement() -> AXUIElement {
    guard let path = input["elementPath"] as? [Int], let first = path.first, first >= 0, first < roots.count else { fail("控件已失效，请刷新应用状态") }
    var element = roots[first]
    for index in path.dropFirst() {
        let items = children(element)
        guard index >= 0, index < items.count else { fail("控件已失效，请刷新应用状态") }
        element = items[index]
    }
    guard let expected = input["fingerprint"] as? String, fingerprint(element) == expected else { fail("界面已变化，旧控件编号不可继续使用，请刷新应用状态") }
    return element
}
destination = application
destinationWindow = (input["windowId"] as? String).flatMap { Int64($0) }
func verifyTarget() {
    // Inactive apps can legitimately have no AXFocusedWindow. In that case
    // accept pointer events only for their sole, still-identical window.
    let current = attribute(applicationElement, kAXFocusedWindowAttribute)
    let pointer = ["click", "move", "scroll", "drag"].contains(kind)
    guard !application.isTerminated, let id = destinationWindow, let window = window,
          current.map({ CFEqual(window, $0) }) ?? (pointer && windows.count == 1 && windowId() == String(id)),
          let previous = frame, let now = bounds(window),
          ["x", "y", "width", "height"].allSatisfy({ now[$0] == previous[$0] }) else {
        fail("无法确认后台目标窗口，请重新观察或使用控件编号")
    }
}
func coordinate(_ xKey: String, _ yKey: String) -> CGPoint {
    guard let rect = frame, let x = action[xKey] as? Double, let y = action[yKey] as? Double,
          x.isFinite, y.isFinite, x >= 0, y >= 0, x < (rect["width"] ?? 0), y < (rect["height"] ?? 0)
    else { fail("坐标必须位于目标窗口内，且以窗口左上角为原点") }
    return CGPoint(x: (rect["x"] ?? 0) + x, y: (rect["y"] ?? 0) + y)
}
func mouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton = .left, _ count: Int64 = 1) {
    verifyTarget()
    guard let event = pointerEvent(type, point, count) else { fail("无法创建鼠标事件") }
    inputLock.lock()
    if type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown || type == .leftMouseDragged { heldMouse = (button, point) }
    if type == .leftMouseUp || type == .rightMouseUp || type == .otherMouseUp { heldMouse = nil }
    event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.rawValue))
    event.setIntegerValueField(.mouseEventClickState, value: count)
    event.flags = []
    deliver(event, pointer: true)
    inputLock.unlock()
}
// Some background web views discard the first native mouse-down. Hit-test
// within the selected application and press the live control exactly once.
func pressAt(_ point: CGPoint) -> Bool {
    verifyTarget()
    var hit: AXUIElement?
    guard let window = window,
          AXUIElementCopyElementAtPosition(applicationElement, Float(point.x), Float(point.y), &hit) == .success,
          var element = hit else { return false }
    for _ in 0..<8 {
        guard !CFEqual(element, window), let owner = attribute(element, kAXWindowAttribute),
              CFEqual(window, owner), let box = bounds(element),
              let x = box["x"], let y = box["y"], let width = box["width"], let height = box["height"],
              CGRect(x: x, y: y, width: width, height: height).contains(point) else { return false }
        if actions(element).contains(kAXPressAction) {
            guard (attribute(element, kAXEnabledAttribute) as? NSNumber)?.boolValue != false,
                  AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
            else { fail("控件未确认后台点击，请重新观察") }
            return true
        }
        guard let parent = attribute(element, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
        element = unsafeBitCast(parent, to: AXUIElement.self)
    }
    return false
}
switch kind {
case "press":
    let element = selectedElement()
    guard (attribute(element, kAXEnabledAttribute) as? NSNumber)?.boolValue != false else { fail("目标控件不可用") }
    let requested = action["action"] as? String ?? kAXPressAction
    let permitted = [kAXPressAction, kAXShowMenuAction, kAXIncrementAction, kAXDecrementAction, kAXConfirmAction, kAXCancelAction]
    guard permitted.contains(requested), actions(element).contains(requested),
          AXUIElementPerformAction(element, requested as CFString) == .success else { fail("控件不支持该操作；请改用窗口坐标并验证结果") }
case "setValue":
    let element = selectedElement()
    guard let value = action["text"] as? String else { fail("缺少输入文字") }
    guard (attribute(element, kAXEnabledAttribute) as? NSNumber)?.boolValue != false else { fail("目标控件不可用") }
    var settable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue,
          AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString) == .success else { fail("目标控件不支持直接设置文字") }
case "click", "move":
    let point = coordinate("x", "y")
    if kind == "move" { mouse(.mouseMoved, point) }
    else {
        let button = action["button"] as? String ?? "left"
        let pair: (CGEventType, CGEventType, CGMouseButton) = button == "right" ? (.rightMouseDown, .rightMouseUp, .right) : button == "middle" ? (.otherMouseDown, .otherMouseUp, .center) : (.leftMouseDown, .leftMouseUp, .left)
        let count = action["clickCount"] as? Int ?? 1
        if button == "left" && count == 1 && pressAt(point) { break }
        for index in 1...max(1, min(count, 2)) { mouse(pair.0, point, pair.2, Int64(index)); mouse(pair.1, point, pair.2, Int64(index)) }
    }
case "drag":
    let from = coordinate("x", "y")
    let to = coordinate("toX", "toY")
    mouse(.leftMouseDown, from)
    for index in 1...12 {
        let fraction = Double(index) / 12
        mouse(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * fraction, y: from.y + (to.y - from.y) * fraction))
        Thread.sleep(forTimeInterval: 0.01)
    }
    mouse(.leftMouseUp, to)
case "scroll":
    let point = coordinate("x", "y")
    guard let delta = action["delta"] as? Double, delta.isFinite, abs(delta) <= 3000 else { fail("滚动距离不合法") }
    verifyTarget()
    let horizontal = action["horizontal"] as? Bool ?? false
    guard let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: horizontal ? 0 : Int32(delta), wheel2: horizontal ? Int32(delta) : 0, wheel3: 0) else { fail("无法创建滚动事件") }
    wheel.location = point
    wheel.flags = []
    deliver(wheel, pointer: true)
case "type":
    guard let text = action["text"] as? String else { fail("缺少输入文字") }
    let utf16 = Array(text.utf16)
    var offset = 0
    while offset < utf16.count {
        var end = min(offset + 20, utf16.count)
        if end < utf16.count && utf16[end - 1] >= 0xD800 && utf16[end - 1] <= 0xDBFF && utf16[end] >= 0xDC00 && utf16[end] <= 0xDFFF { end -= 1 }
        let part = Array(utf16[offset..<end])
        for down in [true, false] {
            verifyTarget()
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else { fail("无法创建键盘事件") }
            event.flags = []
            part.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: part.count, unicodeString: $0.baseAddress) }
            inputLock.lock(); heldKey = down ? 0 : nil
            deliver(event)
            inputLock.unlock()
        }
        offset = end
    }
case "key":
    guard let code = input["keyCode"] as? Int, code >= 0, code <= 255 else { fail("不支持的按键") }
    let modifiers = input["modifiers"] as? [String] ?? []
    var flags: CGEventFlags = []
    for item in modifiers { switch item { case "meta": flags.insert(.maskCommand); case "ctrl": flags.insert(.maskControl); case "alt": flags.insert(.maskAlternate); case "shift": flags.insert(.maskShift); default: break } }
    for down in [true, false] {
        verifyTarget()
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(code), keyDown: down) else { fail("无法创建键盘事件") }
        event.flags = flags
        inputLock.lock(); heldKey = down ? CGKeyCode(code) : nil
        deliver(event); inputLock.unlock()
    }
default: fail("不支持的桌面操作")
}
finish(["ok": true])
`;
