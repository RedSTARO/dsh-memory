import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { Memory } from '../lib/memory.js'
import { registerWorkspaceSettings } from '../lib/workspace-settings.js'

const method = 'dsh-memory.workspace'
const origin = 'http://dsh.test'
const url = `${origin}/api/${method}`
const workspaceId = randomUUID()
const workspace = { id: workspaceId, path: '/private/fixture', title: 'private title' }
const read = { workspaceId }
const save = { workspaceId, mode: 'readonly', history: true, revision: '0' }
const envelope = { type: 'client-request', method, rpcId: randomUUID(), payload: read }
const json = { 'content-type': 'application/json' }

function fixture(memory, registry = { get: () => workspace }) {
  const lifetime = new AbortController()
  let route
  registerWorkspaceSettings({
    workspaceRegistry: registry,
    inject(keys, apply) {
      assert.deepEqual(keys, ['connection'])
      apply({ connection: { fetch: { register: r => { route = r } } } })
    },
  }, memory, lifetime.signal)

  async function send(body, headers = json, signal, status = 200) {
    const request = new Request(url, { method: 'POST', body, headers, signal, duplex: 'half' })
    const response = await route.fetch(request)
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const reply = await response.json()
    assert.equal(reply.type, 'server-response')
    assert.ok([envelope.rpcId, 'invalid-request'].includes(reply.rpcId))
    return reply.result
  }
  const call = (payload, signal) => send(JSON.stringify({ ...envelope, payload }), json, signal)
  return { call, send, lifetime }
}

function failed(result, code) {
  assert.equal(typeof result.error?.message, 'string')
  assert.doesNotMatch(result.error.message, /private|fixture|\//)
  assert.deepEqual(result, { ok: false, error: { code, message: result.error.message, details: {} } })
}

test('the settings request is bounded in bytes before JSON parsing, even without Content-Length', async () => {
  let calls = 0
  const { send } = fixture({ workspacePreferences() { calls++ } })
  const body = JSON.stringify(envelope)
  for (const [value, headers, status] of [
    [body, {}, 415], [body, { 'content-type': 'text/plain' }, 415],
    [body, { 'content-type': 'application/json; charset=utf-16' }, 415],
    [body, { ...json, 'content-encoding': 'gzip' }, 415],
    [null, json, 400], ['{', json, 400], [Uint8Array.of(255), json, 400],
    [body, { ...json, 'content-length': '1' }, 400], [body, { ...json, 'content-length': '4097' }, 413],
    [new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(body))
      controller.enqueue(new TextEncoder().encode('字'.repeat(1400)))
      controller.close()
    } }), json, 413],
  ]) failed(await send(value, headers, undefined, status), 'INVALID_REQUEST')
  assert.equal(calls, 0)
})

test('only the exact client RPC envelope and a complete workspace read or write are accepted', async () => {
  let calls = 0
  const { send, call } = fixture({ workspacePreferences() { calls++ } })
  for (const patch of [
    { type: 'server-response' }, { rpcId: null }, { rpcId: '' }, { rpcId: 'a'.repeat(129) },
    { method: 'memory' }, { payload: undefined }, { extra: true },
  ]) failed(await send(JSON.stringify({ ...envelope, ...patch })), 'INVALID_REQUEST')
  for (const payload of [
    null, [], {}, { workspaceId: '' }, { workspaceId: 1 }, { workspaceId: workspace.path },
    { ...read, history: true }, { ...save, mode: undefined }, { ...save, history: undefined },
    { ...save, mode: 'readOnly' }, { ...save, history: 'true' }, { ...save, revision: undefined },
    { ...save, revision: '' }, { ...save, revision: 0 }, { ...save, revision: 'private' },
    { ...save, owner: true }, { ...save, effectiveMode: 'off' }, { ...read, ['__proto__']: {} },
  ]) failed(await call(payload), 'INVALID_REQUEST')
  assert.equal(calls, 0)
})

test('reject unknown workspaces before queuing; project only preferences and mask backend errors', async () => {
  const calls = []
  const preferences = { mode: 'inherit', effectiveMode: 'auto', history: false, revision: '0:1' }
  const memory = { async workspacePreferences(id, change) {
    calls.push({ id, change })
    return { ...preferences, workspaceId: 'other', path: workspace.path, entries: ['private note'] }
  } }
  const { call, send } = fixture(memory, { get: id => id === workspaceId ? workspace : undefined })
  failed(await call({ ...save, workspaceId: 'unknown' }), 'WORKSPACE_UNAVAILABLE')
  const reply = await send(JSON.stringify(envelope), { 'content-type': 'Application/JSON; charset=UTF-8' })
  assert.deepEqual(reply, { ok: true, value: { workspaceId, ...preferences } })
  await call(save)
  assert.deepEqual(calls, [
    { id: workspaceId, change: undefined },
    { id: workspaceId, change: { mode: 'readonly', history: true, revision: '0' } },
  ])
  memory.workspacePreferences = async () => ({ ...preferences, revision: 'private note' })
  failed(await call(read), 'UNAVAILABLE')
  memory.workspacePreferences = async () => { throw new Error(workspace.path) }
  failed(await call(read), 'UNAVAILABLE')
  memory.workspacePreferences = async () => { throw Object.assign(new Error(workspace.path), { code: 'MEMORY_CONFLICT' }) }
  failed(await call(save), 'MEMORY_CONFLICT')
})

function store() {
  const writes = [], books = new Map()
  const memory = new Memory({ table: () => ({
    get: key => books.get(key),
    put(key, value) { writes.push(key); books.set(key, value) },
  }) }, { defaultMode: 'manual' })
  return { memory, writes }
}

test('queued saves recheck registration, request cancellation and plugin lifetime before commit', async () => {
  for (const revoke of ['workspace', 'request', 'plugin']) {
    const { memory, writes } = store()
    const controller = new AbortController()
    let project = workspace
    const { call, lifetime } = fixture({ workspacePreferences(...args) {
      const queued = memory.workspacePreferences(...args)
      if (revoke === 'workspace') project = undefined
      if (revoke === 'request') controller.abort()
      if (revoke === 'plugin') lifetime.abort()
      return queued
    } }, { get: () => project })
    failed(await call(save, controller.signal), revoke === 'workspace' ? 'WORKSPACE_UNAVAILABLE' : 'UNAVAILABLE')
    assert.deepEqual(writes, [])
  }
})

test('a workspace removed during an asynchronous read cannot supply preferences', async () => {
  let project = workspace
  const { call } = fixture({ async workspacePreferences() {
    project = undefined
    return { mode: 'auto', effectiveMode: 'auto', history: true, revision: '1' }
  } }, { get: () => project })
  failed(await call(read), 'WORKSPACE_UNAVAILABLE')
})

const { DSH_INSTALL_DIR } = process.env
test('DSH: owner-only Client RPC → shared Fetch handler → atomic Memory write; disable removes the route', {
  skip: !DSH_INSTALL_DIR && 'Needs an installed DSH runtime',
}, async t => {
  const require = createRequire(join(DSH_INSTALL_DIR, 'package.json'))
  const { Context } = require('@deepseek-ai/cordis')
  const { installConnection } = require('@deepseek-ai/dsh-client-connection/client')
  const host = new Context(), client = new Context()
  t.after(async () => { await client.fiber.dispose(); await host.fiber.dispose() })
  const { memory, writes } = store()
  host.provide('workspaceRegistry', { get: id => id === workspaceId ? workspace : undefined })
  const mount = () => host.plugin({ inject: ['workspaceRegistry'], apply(ctx) {
    const lifetime = new AbortController()
    ctx.effect(() => () => lifetime.abort())
    registerWorkspaceSettings(ctx, memory, lifetime.signal)
  } })
  const plugin = await mount()
  await host.plugin(require('@deepseek-ai/dsh-client-connection'))
  const connection = host.get('connection')
  const handler = connection.createSharedFetchHandler('/api')
  const owner = connection.createPeer({ principal: { kind: 'owner' } })
  const guest = connection.createPeer({ principal: { kind: 'guest' } })
  // Use both real wire adapters without installing WebServer or opening a socket.
  installConnection(client, { transport: {
    fetch: (path, init) => handler.fetch(new Request(new URL(path, origin), init), owner),
  } })
  const call = payload => client.get('connection').rpc.call('/api', method, payload, new AbortController().signal)
  const request = payload => new Request(url, { method: 'POST', headers: json, body: JSON.stringify({ ...envelope, payload }) })
  assert.equal(handler.requestBodyMode({ method: 'POST', url: new URL(url) }), 'streaming')
  assert.equal((await handler.fetch(new Request(url), owner)).status, 404)
  for (const payload of [read, save]) assert.equal((await handler.fetch(request(payload), guest)).status, 403)
  const initial = { ...read, mode: 'inherit', effectiveMode: 'manual', history: false, revision: '0' }
  assert.deepEqual(await call(read), { ok: true, value: initial })
  assert.deepEqual(writes, [])
  const saved = { ...save, revision: '1', effectiveMode: 'readonly' }
  assert.deepEqual(await call(save), { ok: true, value: saved })
  failed(await call({ ...read, history: false }), 'INVALID_REQUEST')
  failed(await call({ ...save, mode: 'off', history: false }), 'MEMORY_CONFLICT')
  assert.deepEqual(writes, [`project_${workspaceId}`])
  await plugin.dispose()
  assert.equal((await handler.fetch(request(read), owner)).status, 404)
  await mount()
  assert.deepEqual(await call(read), { ok: true, value: saved })
  assert.deepEqual(await call({ ...read, mode: 'inherit', history: false, revision: '1' }), {
    ok: true, value: { ...initial, revision: '2' },
  })
})
