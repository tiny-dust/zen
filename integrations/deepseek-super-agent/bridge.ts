/**
 * Copy to dsh-superagent/src/sources/bridge.ts alongside vela.ts.
 * All DSH imports here are type-only so node:test can exercise the connector without running DSH.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { Runtime } from '../app/runtime.ts'
import type { OutboundMessage, Ticket, Trigger } from '../core/index.ts'
import type { Key } from '../kv.ts'

interface Snapshot {
  id: string
  sequence: number
  state: 'received' | 'running' | 'waiting' | 'review' | 'completed' | 'failed' | 'stopped' | 'stopping' | 'unknown' | 'rejected'
  ticketId?: string
  text?: string
}

interface Entry {
  trigger: string
  lastMessage?: string
  reply?: string
  snapshot?: Snapshot
}

class Refusal extends Error {
  status: number
  constructor(status: number) {
    super('Vela Source refused the request')
    this.status = status
  }
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const requestId = /^[a-f0-9]{64}$/
const refusals = new Set(['ignore', 'stop'])
const bodyLimit = 32_768

// A credential has exactly one identity, one source and one repository. Never accept actor IDs from a client.
export function createBridge(runtime: Runtime, actor: string, key: (...parts: string[]) => string) {
  const { store, engine } = runtime
  const source = runtime.context({ kind: 'vela', health: ['vela'] })
  function identity() {
    if (runtime.lifetime.aborted || !runtime.configured()) throw new Refusal(503)
    const repository = runtime.deployment.repository.toLowerCase()
    const account = runtime.deployment.github.login
    const binding = digest(JSON.stringify([runtime.masterId, repository, account, actor]))
    const settings = store.settings()
    const ready = runtime.health.runtime?.state === 'ready' && !settings.paused &&
      source.config('vela') !== undefined && settings.policy.sources.vela?.allowed.some(person => person.id === actor) === true
    return { protocol: 'vela-source/1', repository, account, binding, ready }
  }

  const row = (binding: string, id: string) => `vela:run:${binding}:${id}` as Key<Entry>
  const stopPrefix = (binding: string) => `vela:stop:${binding}:`
  const stopKey = (binding: string, id: string) => (stopPrefix(binding) + id) as Key<boolean>
  const threadOf = (binding: string, id: string) => `${binding}:${id}`

  function ticketFor(entry: Entry): Ticket | undefined {
    const disposition = store.triggers.disposition(entry.trigger)
    const decision = disposition?.decisionId ? store.decisions.get(disposition.decisionId) : undefined
    if (!decision?.ticketId) return
    const ticket = store.tickets.get(decision.ticketId)
    // A route to another thread is not authority to query, follow up or stop that thread's ticket.
    if (!ticket || ticket.origin.triggerId !== entry.trigger) throw new Refusal(409)
    return ticket
  }

  function snapshot(binding: string, id: string): Snapshot {
    const record = row(binding, id)
    const entry = store.get(record)
    if (!entry && store.get(stopKey(binding, id))) return { id, state: 'stopped', sequence: 1 }
    if (!entry) throw new Refusal(404)
    const disposition = store.triggers.disposition(entry.trigger)
    const decision = disposition?.decisionId ? store.decisions.get(disposition.decisionId) : undefined
    let ticket = ticketFor(entry)
    const stopping = store.get(stopKey(binding, id))
    if (stopping && ticket && !ticket.ended) ticket = engine.stopTicket(ticket.id, 'Vela: explicit user cancellation')
    let state: Snapshot['state'] = 'received'
    let text = entry.reply
    if (ticket) {
      const assignment = ticket.assignments.at(-1)
      const report = assignment?.report
      const outcome = ticket.ended?.outcome
      text = ticket.attention?.question || report?.summary || entry.reply
      if (outcome === 'stopped') state = 'stopped'
      else if (outcome === 'completed' || outcome === 'merged') state = 'completed'
      else if (outcome) state = 'failed'
      else if (stopping) state = 'stopping'
      else if (ticket.undelivered.length || (report && assignment?.deliveredAt && assignment.deliveredAt >= report.at)) state = 'running'
      else if (ticket.attention || report?.state === 'waiting' || report?.state === 'blocked' || report?.state === 'failed') state = 'waiting'
      else if (report?.state === 'ready') state = 'review'
      else if (report?.state === 'dropped') state = 'failed'
      else state = 'running'
    } else if (disposition?.filtered || (decision && refusals.has(decision.kind))) {
      state = 'rejected'
      text = '请求未通过服务端评估。'
    } else if (decision) state = 'unknown'
    else if (stopping) state = 'stopping'
    if (stopping && (ticket?.ended || state === 'rejected')) store.delete(stopKey(binding, id))
    const next: Snapshot = {
      id, state, sequence: entry.snapshot?.sequence ?? 0,
      ...(ticket ? { ticketId: ticket.id } : {}),
      ...(text ? { text: text.slice(0, 12_000) } : {}),
    }
    if (JSON.stringify(next) !== JSON.stringify(entry.snapshot)) {
      next.sequence++
      store.set(record, { ...entry, snapshot: next })
    }
    return next
  }

  // Engine mutations and Vela receipts share the prototype's atomic store. No direct database writes.
  function dispatch(method: string, path: string, bound: string | undefined, input?: unknown) {
    const info = identity()
    if (method === 'GET' && path === '/vela/v1/state') return info
    if (info.binding !== bound) throw new Refusal(409)
    const match = /^\/vela\/v1\/runs\/([a-f0-9]{64})(?:\/(stop|messages\/([a-f0-9]{64})))?$/.exec(path)
    if (!match) throw new Refusal(404)
    const id = match[1]!
    const messageId = match[3]
    const record = row(bound, id)
    return store.atomic(() => {
      const entry = store.get(record)
      if (method === 'GET' && !match[2]) return snapshot(bound, id)
      if (method === 'POST' && match[2] === 'stop') {
        // Tombstone ahead of a late PUT. Before admission, retain intent and reconcile on every pass.
        store.set(stopKey(bound, id), true)
        if (!entry) return { id, state: 'stopped', sequence: 1 }
        return snapshot(bound, id)
      }
      if (method !== 'PUT' || match[2] === 'stop') throw new Refusal(405)
      if (!info.ready) throw new Refusal(403)
      if (!input || typeof input !== 'object' || !('prompt' in input) || typeof input.prompt !== 'string' ||
        !input.prompt.trim() || Buffer.byteLength(input.prompt) > bodyLimit) throw new Refusal(400)
      const triggerId = key('vela', bound, id, messageId ?? 'origin')
      const old = store.triggers.get(triggerId)
      if (old) {
        if (old.text !== input.prompt) throw new Refusal(409)
        return snapshot(bound, id)
      }
      if (store.get(stopKey(bound, id))) throw new Refusal(409)
      const thread = threadOf(bound, id)
      if (messageId) {
        const ticket = entry && ticketFor(entry)
        const current = source.threads.get(`vela:${thread}`)
        if (!ticket || ticket.ended || !('ticketId' in input) || input.ticketId !== ticket.id ||
          current?.subscriptions.length !== 1 || current.subscriptions[0] !== ticket.id ||
          current.context?.includes(ticket.id)) throw new Refusal(409)
      } else if (entry || 'ticketId' in input) throw new Refusal(409)
      const trigger: Trigger = {
        id: triggerId, source: 'vela', threads: [{ source: 'vela', id: thread }],
        actor: { source: 'vela', id: actor }, human: true, addressed: 'direct',
        at: new Date().toISOString(), text: input.prompt, meta: { binding: bound },
        channel: { source: 'vela', thread: `vela:${thread}`, address: { run: id, binding: bound } },
      }
      store.set(record, entry ?? { trigger: triggerId })
      runtime.receive(trigger)
      return snapshot(bound, id)
    })
  }

  function deliver(message: OutboundMessage): 'sent' | 'gone' {
    const { binding, run } = message.channel.address
    if (!run || !requestId.test(run) || binding !== identity().binding) return 'gone'
    const record = row(binding, run)
    const entry = store.get(record)
    if (!entry || (message.ticketId && ticketFor(entry)?.id !== message.ticketId)) return 'gone'
    if (entry.lastMessage !== message.id) {
      store.set(record, { ...entry, lastMessage: message.id, reply: message.text.slice(0, 12_000) })
    }
    return 'sent'
  }

  function reconcileStops() {
    const { binding } = identity()
    const prefix = stopPrefix(binding)
    for (const name of store.keys(prefix)) {
      const id = name.slice(prefix.length)
      if (store.get(row(binding, id))) store.atomic(() => snapshot(binding, id))
    }
  }

  return { dispatch, deliver, reconcileStops }
}

// Bind only to loopback behind an operator-controlled HTTPS reverse proxy, never the DSH management API.
export function bridgeServer(dispatch: ReturnType<typeof createBridge>['dispatch'], tokenHash: string) {
  if (!requestId.test(tokenHash)) throw new Error('Invalid Vela credential digest')
  const expected = Buffer.from(tokenHash, 'hex')
  return createServer({ requestTimeout: 12_000, headersTimeout: 8_000 }, async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    try {
      const authorization = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization ?? '')
      if (req.headers.origin || !authorization || !timingSafeEqual(expected, Buffer.from(digest(authorization[1]!), 'hex'))) {
        throw new Refusal(403)
      }
      const binding = req.headers['x-vela-binding']
      if (Array.isArray(binding)) throw new Refusal(400)
      const chunks: Buffer[] = []
      let count = 0
      for await (const chunk of req) {
        count += chunk.length
        if (count > 220_000) throw new Refusal(413)
        chunks.push(chunk)
      }
      const input: unknown = count ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
      const result = dispatch(req.method ?? '', req.url ?? '', binding, input)
      res.end(JSON.stringify(result))
    } catch (err) {
      res.statusCode = err instanceof Refusal ? err.status : err instanceof SyntaxError ? 400 : 500
      res.end('{}')
    }
  })
}
