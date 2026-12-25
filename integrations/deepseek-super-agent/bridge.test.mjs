import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { bridgeServer, createBridge } from './bridge.ts'
import { fixture, actor, key } from './fixture.mjs'

const id = 'a'.repeat(64)
const path = '/vela/v1/runs/' + id
const input = { prompt: 'Check login' }

test('authenticated transport refuses browser origins, missing credentials, and requests outside the namespace', async () => {
  const { bridge } = fixture()
  const token = 'a'.repeat(48)
  const server = bridgeServer(bridge.dispatch, createHash('sha256').update(token).digest('hex'))
  function request(url, auth, origin) {
    return new Promise(resolve => {
      const req = Object.assign(Readable.from([]), { url, method: 'GET', headers: { authorization: auth, origin } })
      const res = { statusCode: 200, setHeader() {}, end: body => resolve([res.statusCode, body]) }
      server.emit('request', req, res)
    })
  }
  const header = 'Bearer ' + token
  assert.equal((await request('/vela/v1/state', header))[0], 200)
  assert.equal((await request('/vela/v1/state', header, 'https://app.invalid'))[0], 403)
  assert.equal((await request('/vela/v1/state', 'Bearer ' + 'b'.repeat(32)))[0], 403)
  assert.equal((await request('/vela/v1/state'))[0], 403)
  assert.notEqual((await request('/orchestrator/api/state', header))[0], 200)
})

test('one immutable request ID creates one actor-scoped Trigger and no automatic Ticket', () => {
  const { send, triggers, origin, info, bridge, policy } = fixture()
  assert.equal(info.ready, true)
  const received = send('PUT', '', { ...input, actor: 'untrusted' })
  assert.deepEqual(received, { state: 'received', sequence: 1, id })
  assert.deepEqual(send('PUT', '', input), received)
  assert.equal(triggers.size, 1)
  assert.equal(origin().actor.id, actor)
  assert.equal(origin().addressed, 'direct')
  assert.throws(() => send('PUT', '', { prompt: 'changed' }), { status: 409 })
  assert.throws(() => bridge.dispatch('PUT', path, 'wrong', input), { status: 409 })
  policy.sources.vela.allowed = []
  assert.throws(() => send('PUT', '', input), { status: 403 })
  assert.deepEqual(send('GET'), received)
})

test('distinct lifecycle states and outbound delivery use the bound Ticket', () => {
  const { send, admit, origin, bridge } = fixture()
  send('PUT', '', input)
  const ticket = admit()
  assert.deepEqual(send('GET'), { state: 'running', sequence: 2, id, ticketId: ticket.id })
  const reply = { channel: origin().channel, id: 'reply', ticketId: ticket.id, text: 'Working' }
  assert.equal(bridge.deliver({ ...reply, ticketId: 'other' }), 'gone')
  assert.equal(bridge.deliver(reply), 'sent')
  assert.equal(send('GET').text, 'Working')
  assert.equal(bridge.deliver(reply), 'sent')
  assert.equal(send('GET').sequence, 3)
  ticket.attention = { question: 'What branch?' }
  assert.equal(send('GET').state, 'waiting')
  delete ticket.attention
  ticket.assignments.push({ report: { state: 'ready', summary: 'PR #15' } })
  assert.equal(send('GET').state, 'review')
  ticket.ended = { outcome: 'merged' }
  assert.deepEqual(send('GET'), { state: 'completed', sequence: 6, id, ticketId: ticket.id, text: 'PR #15' })
})

test('follow-ups are deduplicated and cannot fan out across multiple tickets', () => {
  const { send, admit, subscriptions, triggers } = fixture()
  send('PUT', '', input)
  const ticket = admit()
  const body = { prompt: 'Use main', ticketId: ticket.id }
  const suffix = '/messages/' + 'b'.repeat(64)
  assert.throws(() => send('PUT', suffix, { ...body, ticketId: 'other' }), { status: 409 })
  send('PUT', suffix, body)
  send('PUT', suffix, body)
  assert.equal(triggers.size, 2)
  assert.equal(new Set([...triggers.values()].map(t => t.channel.thread)).size, 1)
  subscriptions.push('ticket-2')
  assert.throws(() => send('PUT', '/messages/' + 'c'.repeat(64), body), { status: 409 })
})

test('pre-admission cancellation survives restart and stops the matching ticket only', () => {
  const { send, admit, runtime } = fixture()
  send('PUT', '', input)
  assert.equal(send('POST', '/stop').state, 'stopping')
  const ticket = admit()
  createBridge(runtime, actor, key).reconcileStops()
  assert.equal(ticket.ended.outcome, 'stopped')
  assert.equal(send('GET').state, 'stopped')
  assert.equal(send('POST', '/stop').state, 'stopped')
})

test('cancellation arriving ahead of the original request prevents a late launch', () => {
  const { send, triggers } = fixture()
  assert.equal(send('POST', '/stop').state, 'stopped')
  assert.throws(() => send('PUT', '', input), { status: 409 })
  assert.equal(send('GET').state, 'stopped')
  assert.equal(triggers.size, 0)
})

test('a rejected or unavailable admission is never reported as success', () => {
  const { send, decisions, origin } = fixture()
  send('PUT', '', input)
  decisions.set(origin().id, { kind: 'ignore' })
  assert.equal(send('GET').state, 'rejected')
  decisions.set(origin().id, { kind: 'unavailable' })
  assert.equal(send('GET').state, 'unknown')
})
