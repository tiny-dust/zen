import Foundation
import Capacitor
import UserNotifications

/**
 系统通知（iOS）：申请通知权限、发本地通知、撤销通知。
 与 Android VelaNotifyPlugin 保持同一套 JS 接口；按钮操作暂不支持，showActions 退化为普通通知。
 */
@objc(VelaNotifyPlugin)
public class VelaNotifyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VelaNotifyPlugin"
    public let jsName = "VelaNotify"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "requestPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hasPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "show", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showActions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumeAction", returnType: CAPPluginReturnPromise)
    ]

    @objc func requestPermission(_ call: CAPPluginCall) {
        checkPermission(call, requestIfNeeded: true)
    }

    /// 启动时仅查询，弹窗由用户主动申请时触发。
    @objc func hasPermission(_ call: CAPPluginCall) {
        checkPermission(call, requestIfNeeded: false)
    }

    private func checkPermission(_ call: CAPPluginCall, requestIfNeeded: Bool) {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                self.resolvePermission(call, granted: true)
            case .notDetermined where requestIfNeeded:
                center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                    self.resolvePermission(call, granted: granted)
                }
            default:
                self.resolvePermission(call, granted: false)
            }
        }
    }

    @objc func show(_ call: CAPPluginCall) {
        post(call)
    }

    /// iOS 暂不支持通知按钮，忽略 actions，按普通通知发送。
    @objc func showActions(_ call: CAPPluginCall) {
        post(call)
    }

    @objc func cancel(_ call: CAPPluginCall) {
        guard let id = call.getInt("id") else {
            call.resolve()
            return
        }
        let identifier = String(id)
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
        call.resolve()
    }

    /// iOS 没有通知按钮回传，保留接口给 JS 统一调用，始终返回空对象。
    @objc func consumeAction(_ call: CAPPluginCall) {
        call.resolve([:])
    }

    private func post(_ call: CAPPluginCall) {
        guard let id = call.getInt("id") else {
            call.resolve()
            return
        }
        let content = UNMutableNotificationContent()
        content.title = call.getString("title") ?? ""
        content.body = call.getString("body") ?? ""
        content.sound = .default
        content.userInfo = ["velaNotifyId": id]

        let request = UNNotificationRequest(identifier: String(id), content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { error in
            DispatchQueue.main.async {
                var ret = JSObject()
                ret["shown"] = error == nil
                if let error = error {
                    ret["reason"] = error.localizedDescription
                }
                call.resolve(ret)
            }
        }
    }

    private func resolvePermission(_ call: CAPPluginCall, granted: Bool) {
        DispatchQueue.main.async {
            call.resolve(["granted": granted])
        }
    }
}
