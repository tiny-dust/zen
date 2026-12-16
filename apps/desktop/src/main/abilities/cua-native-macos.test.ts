import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { CUA_NATIVE_MACOS_SOURCE } from "./cua-native-macos";

const swift = process.platform === "darwin" && spawnSync("swift", ["--version"]).status === 0;

it.skipIf(!swift)("resolves inactive or late AX windows without activating a desktop application", () => {
  // Run the actual Swift lookup against in-memory AX attributes. No NSWorkspace,
  // TCC permission request, real application lookup, or synthesized input.
  const start = CUA_NATIVE_MACOS_SOURCE.indexOf("func ownedWindow(");
  const end = CUA_NATIVE_MACOS_SOURCE.indexOf("let (windows, frame) = resolveWindows()");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const fixture = String.raw`
import Foundation
import CoreFoundation
typealias AXUIElement = NSNumber
let application = (processIdentifier: pid_t(42), isTerminated: false)
let applicationElement: AXUIElement = 100
let kAXRoleAttribute = "role", kAXWindowRole = "window", kAXFocusedWindowAttribute = "focused"
let kAXMainWindowAttribute = "main", kAXWindowsAttribute = "windows"
let main: AXUIElement = 10, sheet: AXUIElement = 11, foreign: AXUIElement = 12, menu: AXUIElement = 13
var attrs = [String: AnyObject](), scans = 0, operation = "select"
var root: [AXUIElement] = [menu]
var afterScan: (() -> Void)?
func fail(_ reason: String) -> Never { fatalError(reason) }
func AXUIElementGetTypeID() -> CFTypeID { CFNumberGetTypeID() }
enum Lookup { case success }
func AXUIElementGetPid(_ item: AXUIElement, _ pid: inout pid_t) -> Lookup {
    pid = item == foreign ? 99 : 42
    return .success
}
func string(_ item: AXUIElement, _ attr: String) -> String { item == menu ? "menu" : "window" }
func attribute(_ item: AXUIElement, _ key: String) -> CFTypeRef? { attrs[key] }
func children(_ item: AXUIElement) -> [AXUIElement] {
    let current = root
    scans += 1
    afterScan?()
    return current
}
func bounds(_ item: AXUIElement) -> [String: Double]? { ["width": 200, "height": 300] }
${CUA_NATIVE_MACOS_SOURCE.slice(start, end)}
attrs = ["focused": sheet, "main": main, "windows": [main, sheet] as NSArray]
precondition(discoverWindows() == [sheet, main])
attrs = ["focused": sheet]
precondition(discoverWindows() == [sheet])
attrs = ["main": main]
precondition(discoverWindows() == [main])
attrs = ["windows": [menu, foreign, main] as NSArray]
precondition(discoverWindows() == [main])
attrs = [:]
root = [menu, foreign]
scans = 0
afterScan = { root = [menu, foreign, main] }
precondition(resolveWindows().0 == [main] && scans == 2)
operation = "act"
root = [menu, foreign]
scans = 0
precondition(resolveWindows().0.isEmpty && scans == 1)
print("ok")
`;
  expect(execFileSync("swift", ["-module-cache-path", tmpdir() + "/vela-cua-swift-modules", "-"], {
    input: fixture, encoding: "utf8", timeout: 25_000,
  }).trim()).toBe("ok");
}, 30_000);
