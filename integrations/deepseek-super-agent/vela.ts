/** Install in src/sources/vela.ts of dsh-superagent. See docs/deepseek-super-agent.md in Vela. */
import { z } from 'zod'
import type { Runtime } from '../app/runtime.ts'
import { key } from '../core/index.ts'
import type { SourceKind } from './kind.ts'
import { bridgeServer, createBridge } from './bridge.ts'

export function installVelaSource(runtime: Runtime): () => void {
  const actor = process.env.VELA_SOURCE_ACTOR
  const tokenHash = process.env.VELA_SOURCE_TOKEN_SHA256
  const port = Number(process.env.VELA_SOURCE_PORT)
  if (!actor || !/^[a-z0-9_-]{1,64}$/.test(actor) || !tokenHash || !/^[a-f0-9]{64}$/.test(tokenHash) ||
    !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid Vela Source deployment settings')
  const kind: SourceKind = {
    kind: 'vela', title: { zh: 'Vela', en: 'Vela' },
    description: { zh: '接收指定账号提交的远端任务。', en: 'Accept remote tasks from the bound Vela account.' },
    schema: z.object({}).strict(), fields: [], health: ['vela'],
    policy: {
      schema: z.object({
        allowed: z.array(z.object({ id: z.string().min(1), name: z.string().optional() }).strict()).default([]),
      }).strict(),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '允许的账号', en: 'Allowed senders' }, columns: [
        { key: 'id', type: 'text', label: { zh: '账号', en: 'Account' } },
        { key: 'name', type: 'text', optional: true, label: { zh: '名称', en: 'Name' } },
      ] }],
      explicit: { zh: '授权用户确认发送的任务。', en: 'Requests explicitly confirmed by the authorized user.' },
    },
    channel: {
      async send(_host, message) { return bridge.deliver(message) },
      link(address) {
        const label = `Vela ${address.run?.slice(0, 12)}`
        return { url: '', label: { zh: label, en: label } }
      },
    },
    threadContext: {
      messageId: trigger => trigger.id,
      async read(_commands, trigger) {
        return { body: {}, messages: [{ id: trigger.id, from: trigger.actor.id, at: trigger.at, text: trigger.text }] }
      },
    },
  }
  const unregister = runtime.sources.register(kind)
  const bridge = createBridge(runtime, actor, key)
  const source = runtime.context(kind)
  const server = bridgeServer(bridge.dispatch, tokenHash)
  const report = (state: 'error' | 'ready', detail: string) => {
    if (!runtime.lifetime.aborted) source.report('vela', { state, detail, at: new Date().toISOString() })
  }
  server.on('error', () => report('error', 'Vela Source listener failed'))
  server.listen(port, '127.0.0.1', () => report('ready', 'Vela Source listening'))
  const timer = setInterval(() => {
    if (runtime.lifetime.aborted || !runtime.configured()) return
    try { bridge.reconcileStops() }
    catch { report('error', 'Vela Source could not confirm pending stops') }
  }, 2000)
  timer.unref()
  return () => {
    clearInterval(timer)
    server.close()
    server.closeAllConnections()
    unregister()
  }
}
