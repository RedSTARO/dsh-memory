import { z } from 'zod'
import { MODES } from './config.js'
import { registeredWorkspace } from './workspace.js'

const endpoint = 'dsh-memory.workspace'
const maxBytes = 4096
const json = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu
const id = z.string().regex(/^[a-zA-Z0-9][\w.:-]{0,127}$/u)
const preferences = {
  mode: z.enum([...MODES, 'inherit']),
  history: z.boolean(),
  revision: z.string().max(128).regex(/^\d+(?::\d+)*$/u),
}
const envelope = z.strictObject({
  type: z.literal('client-request'), rpcId: id, method: z.literal(endpoint),
  payload: z.union([
    z.strictObject({ workspaceId: id }),
    z.strictObject({ workspaceId: id, ...preferences }),
  ]),
})
// Project the response too: additional storage fields must never reach the Client.
const result = z.object({ ...preferences, effectiveMode: z.enum(MODES) })
const messages = {
  INVALID_REQUEST: '工作区设置请求无效。',
  WORKSPACE_UNAVAILABLE: '工作区不可用，请重新选择。',
  MEMORY_CONFLICT: '工作区设置已变化，请重新读取后再保存。',
  UNAVAILABLE: '暂时无法访问记忆设置，请稍后重试。',
}
class WorkspaceUnavailable extends Error {}

function respond(rpcId, result, status = 200) {
  return Response.json({ type: 'server-response', rpcId, result }, { status, headers: { 'cache-control': 'no-store' } })
}

function failure(code, rpcId = 'invalid-request', status) {
  return respond(rpcId, { ok: false, error: { code, message: messages[code], details: {} } }, status)
}

async function handle(request, ctx, memory, signal) {
  const { headers } = request
  if (!json.test(headers.get('content-type')) || (headers.get('content-encoding') ?? 'identity') !== 'identity') {
    return failure('INVALID_REQUEST', undefined, 415)
  }
  const length = headers.get('content-length')
  if (!request.body || (length !== null && !/^\d+$/u.test(length))) return failure('INVALID_REQUEST', undefined, 400)
  if (Number(length) > maxBytes) return failure('INVALID_REQUEST', undefined, 413)
  let body
  try {
    const bytes = new Uint8Array(maxBytes)
    let size = 0
    // DSH's HTTP bridge closes an unread streaming request after sending the
    // response. Cancelling the iterator here would destroy the socket first.
    for await (const chunk of request.body.values({ preventCancel: true })) {
      if (size + chunk.byteLength > maxBytes) return failure('INVALID_REQUEST', undefined, 413)
      bytes.set(chunk, size)
      size += chunk.byteLength
    }
    if (length !== null && Number(length) !== size) return failure('INVALID_REQUEST', undefined, 400)
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
  } catch {
    return failure('INVALID_REQUEST', undefined, 400)
  }
  const parsed = envelope.safeParse(body)
  if (!parsed.success) return failure('INVALID_REQUEST', id.safeParse(body?.rpcId).data)

  const { rpcId, payload: { workspaceId, ...change } } = parsed.data
  const check = () => {
    if (signal.aborted || request.signal.aborted) throw new Error()
    if (!registeredWorkspace(ctx.workspaceRegistry, workspaceId)) throw new WorkspaceUnavailable()
  }
  try {
    check()
    const value = await memory.workspacePreferences(workspaceId, change.mode === undefined ? undefined : change, check)
    check()
    return respond(rpcId, { ok: true, value: { workspaceId, ...result.parse(value) } })
  } catch (error) {
    if (error instanceof WorkspaceUnavailable) return failure('WORKSPACE_UNAVAILABLE', rpcId)
    return failure(error?.code === 'MEMORY_CONFLICT' ? 'MEMORY_CONFLICT' : 'UNAVAILABLE', rpcId)
  }
}

export function registerWorkspaceSettings(ctx, memory, lifetimeSignal) {
  if (!ctx.inject) return
  ctx.inject(['connection'], local => {
    const binding = new AbortController()
    const signal = AbortSignal.any([lifetimeSignal, binding.signal])
    // Only exact Fetch routes have Connection's owner gate. Registration is
    // owned by this injection, including on Connection replacement.
    local.connection.fetch.register({
      path: `/api/${endpoint}`, methods: ['POST'], requestBody: 'streaming',
      fetch: request => handle(request, ctx, memory, signal),
    })
    return () => binding.abort()
  })
}
