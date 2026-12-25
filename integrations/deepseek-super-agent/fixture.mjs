import { createBridge } from './bridge.ts'

export const actor = 'authorized-owner'
export const key = (...parts) => parts.join('.')
// The store, intake, and admission port are local doubles. No HTTP listener or subprocess is started.
export function fixture(id = 'a'.repeat(64)) {
  const path = '/vela/v1/runs/' + id
  const rows = new Map()
  const triggers = new Map()
  const subscriptions = []
  const decisions = new Map()
  const tickets = new Map()
  const policy = { sources: { vela: { allowed: [{ id: actor }] } } }
  const origin = () => [...triggers.values()][0]
  const runtime = {
    lifetime: new AbortController().signal,
    context: () => ({ config: () => ({}), threads: { get: () => ({ subscriptions }) } }),
    masterId: 'master', configured: () => true,
    health: { runtime: { state: 'ready' } },
    deployment: { repository: 'org/project', github: { login: 'bot' } },
    store: {
      get: name => rows.get(name), set: (name, value) => rows.set(name, value),
      keys: prefix => [...rows.keys()].filter(name => name.startsWith(prefix)),
      delete: name => rows.delete(name), settings: () => ({ policy }), atomic: fn => fn(),
      triggers: {
        get: id => triggers.get(id), disposition: id => decisions.has(id) ? { decisionId: id } : {},
      },
      decisions, tickets,
    },
    receive: trigger => { triggers.set(trigger.id, trigger) },
    engine: {
      stopTicket: id => {
        const ticket = tickets.get(id)
        ticket.ended = { outcome: 'stopped' }
        return ticket
      },
    },
  }
  const bridge = createBridge(runtime, actor, key)
  const info = bridge.dispatch('GET', '/vela/v1/state')
  const send = (method, suffix = '', body) => bridge.dispatch(method, path + suffix, info.binding, body)
  function admit() {
    const ticket = { id: 'ticket-1', assignments: [], undelivered: [], origin: { triggerId: origin().id } }
    tickets.set(ticket.id, ticket)
    decisions.set(origin().id, { kind: 'accept', ticketId: ticket.id })
    subscriptions.push(ticket.id)
    return ticket
  }
  return { send, bridge, info, runtime, policy, triggers, subscriptions, decisions, origin, admit }
}
