import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// 本地插件未注册时，JS 会静默返回 false。在没有移动 SDK 的 CI 上也检查两端桥接契约。
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const client = read('../../ui/src/remote/notify.ts')
const methods = new Set([...client.matchAll(/\bplugin\.(\w+)\(/g)].map(match => match[1]))
methods.delete('addListener') // Capacitor 自带

test('iOS 编译并注册 VelaNotify，导出前端使用的方法', () => {
  const project = read('../ios/App/App.xcodeproj/project.pbxproj')
  const scene = read('../ios/App/App/SceneDelegate.swift')
  const plugin = read('../ios/App/App/VelaNotifyPlugin.swift')
  assert.match(project.split('/* Begin PBXSourcesBuildPhase section */')[1], /VelaNotifyPlugin\.swift in Sources/)
  assert.match(scene, /registerPluginInstance\(VelaNotifyPlugin\(\)\)/)
  assert.match(plugin, /jsName = "VelaNotify"/)
  assert.ok(methods.has('hasPermission'))
  for (const method of methods) {
    assert.ok(plugin.includes(`CAPPluginMethod(name: "${method}"`), method)
    assert.ok(plugin.includes(`@objc func ${method}(`), method)
  }
})

test('Android 注册 VelaNotify，导出前端使用的方法', () => {
  const base = '../android/app/src/main/java/com/vela/mobile/'
  const plugin = read(base + 'VelaNotifyPlugin.java')
  assert.match(read(base + 'MainActivity.java'), /registerPlugin\(VelaNotifyPlugin\.class\)/)
  assert.match(plugin, /@CapacitorPlugin\(name = "VelaNotify"/)
  assert.match(client, /registerPlugin<VelaNotifyPlugin>\("VelaNotify"\)/)
  for (const method of methods) {
    assert.match(plugin, new RegExp(`@PluginMethod\\s+public void ${method}\\(`))
  }
})
