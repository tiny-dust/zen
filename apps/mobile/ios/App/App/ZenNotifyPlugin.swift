import Foundation
import Capacitor
import UserNotifications

/**
 系统通知（iOS）：申请通知权限、发本地通知、撤销通知。
 与 Android ZenNotifyPlugin 保持同一套 JS 接口；按钮操作暂不支持，showActions 退化为普通通知。
 */
@objc(ZenNotifyPlugin)
public class ZenNotifyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ZenNotifyPlugin"
    public let jsName = "ZenNotify"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "requestPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "show", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showActions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumeAction", returnType: CAPPluginReturnPromise)
    ]

    @objc func requestPermission(_ call: CAPPluginCall) {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                self.resolvePermission(call, granted: true)
            case .denied:
                self.resolvePermission(call, granted: false)
            default:
                center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                    self.resolvePermission(call, granted: granted)
                }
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
        content.userInfo = ["zenNotifyId": id]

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
