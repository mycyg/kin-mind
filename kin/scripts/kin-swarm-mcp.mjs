#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const { KIN_SWARM_MCP_URL: origin, KIN_SWARM_MCP_TOKEN: token } = process.env
if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(origin) || !token || /[\r\n]/.test(token)) {
  console.error('kin_swarm requires a loopback URL and a session credential')
  process.exit(1)
}

const string = { type: 'string', minLength: 1 }
const strings = { type: 'array', items: string }
function tool(name, path, description, properties, required = Object.keys(properties)) {
  return { path, definition: { name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false } } }
}
const tools = new Map([
  tool('ask_kin', '/ask', 'Proactively ask Kin when missing files, extra context, or confirmation. List needed file names or paths in files; Kin decides whether and how to provide them.', { question: string, files: strings, wechat: strings }, ['question']),
  tool('peer_ask', '/ask', 'Ask Kin to consult another specialist on your behalf.', { question: string, to: string }),
  tool('report_step', '/step', 'Report current task progress.', { text: string }),
  tool('read_output', '/output', 'Read previously published task output in pages.', {
    runId: string, offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  }, ['runId']),
  tool('permission', '/permit', 'Submit a tool permission decision request to the host.', {
    tool_use_id: string, tool_name: string, input: { type: 'object' },
  }),
].map(item => [item.definition.name, item]))

let initialized = false
let negotiated = false
// Separate connections let cancellation overtake a held poll. Never follow redirects.
function http(path, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, origin), {
      agent: false, method: body ? 'POST' : 'GET', signal,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        ...(initialized && { 'mcp-protocol-version': '2025-06-18' }) },
    }, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { raw += chunk })
      res.on('error', reject)
      res.on('end', () => {
        let value
        try { value = JSON.parse(raw) } catch { value = { error: 'invalid-response' } }
        resolve({ status: res.statusCode, value })
      })
    })
    req.on('error', reject)
    req.end(body && JSON.stringify(body))
  })
}

const pending = new Map()
const cancellations = new Set()
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
let stopping = false
function write(frame) {
  if (!stopping) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
}
const error = (id, code, message) => write({ id, error: { code, message } })
const result = (id, result) => write({ id, result })
const content = (value, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], isError })
const object = value => value && typeof value === 'object' && !Array.isArray(value)

function cancel(id) {
  const call = pending.get(id)
  if (!call) return
  pending.delete(id)
  call.controller.abort()
  if (!call.body) return
  const task = http(call.path, { ...call.body, cancel: true }, AbortSignal.timeout(2000))
    .catch(() => console.error('kin_swarm cancellation could not reach the host'))
    .finally(() => cancellations.delete(task))
  cancellations.add(task)
}

async function shutdown() {
  if (stopping) return
  stopping = true
  for (const id of pending.keys()) cancel(id)
  input.close()
  process.stdin.destroy()
  await Promise.allSettled(cancellations)
  process.exitCode = 0
}
input.on('close', shutdown)
process.stdin.on('error', shutdown)
process.stdout.on('error', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

async function forward(id, call) {
  const { signal } = call.controller
  let retryMs = 100
  let failures = 0
  while (!signal.aborted) {
    let reply
    try {
      reply = await http(call.path, call.body, signal)
      failures = 0
    } catch (err) {
      if (signal.aborted) return
      if (!call.body) return error(id, -32603, 'Tool discovery unavailable')
      failures++
      const refused = err && typeof err === 'object' && err.code === 'ECONNREFUSED'
      if (failures >= (refused ? 4 : 8)) {
        return result(id, content({ status: 410, error: 'host-unavailable' }, true))
      }
      await sleep(retryMs, undefined, { signal })
      retryMs = Math.min(2000, retryMs * 2)
      continue
    }
    if (signal.aborted) return
    const { status, value } = reply
    if (!call.body) {
      if (status !== 200 || !Array.isArray(value?.tools)) return error(id, -32603, 'Tool discovery unavailable')
      const defs = [...tools.values()].map(t => t.definition).filter(t => value.tools.includes(t.name)).map(def => {
        if (!value.neutral || def.name !== 'ask_kin') return def
        const { wechat: _omit, ...properties } = def.inputSchema.properties
        return { ...def, inputSchema: { ...def.inputSchema, properties } }
      })
      return result(id, { tools: defs })
    }
    if (status === 202 && typeof value?.waitId === 'string' && value.waitId &&
        (value.requestId === undefined || value.requestId === call.body.request_id) &&
        (!call.body.wait_id || call.body.wait_id === value.waitId)) {
      call.body.wait_id = value.waitId
      retryMs = 100
      continue
    }
    if (status !== 200) return result(id, content({ status, error: value?.error ?? 'request-failed' }, true))
    if (call.path === '/permit') {
      return result(id, content(value?.decision === 'allow'
        ? { behavior: 'allow', updatedInput: call.body.input }
        : { behavior: 'deny', message: 'Action not approved.' }))
    }
    return result(id, content(value, !!value?.cancelled))
  }
}

function dispatch(frame) {
  if (!object(frame) || frame.jsonrpc !== '2.0' || typeof frame.method !== 'string')
    return error(null, -32600, 'Invalid Request')
  const { id, method, params } = frame
  if (id === undefined) {
    if (method === 'notifications/cancelled') cancel(params?.requestId)
    if (method === 'notifications/initialized') initialized = negotiated
    return
  }
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return error(null, -32600, 'Invalid Request')
  if (pending.has(id)) return error(id, -32600, 'Duplicate request id')
  if (method === 'initialize') {
    negotiated = true
    return result(id, {
      protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'kin_swarm', version: '1.0.0' },
    })
  }
  if (method === 'ping') return result(id, {})
  const call = { path: '/tools', controller: new AbortController() }
  if (method === 'tools/call') {
    const name = params?.name
    const tool = tools.get(name)
    const args = params?.arguments ?? {}
    if (!tool || !object(args) || Object.keys(args).some(key => !Object.hasOwn(tool.definition.inputSchema.properties, key)))
      return error(id, -32602, 'Invalid tool or arguments')
    call.path = tool.path
    call.body = { request_id: randomUUID(), ...args }
    if (tool.path === '/ask') call.body.kind = name
    if (tool.path === '/permit') call.body = { request_id: call.body.request_id,
      actionId: args.tool_use_id, tool: args.tool_name, input: args.input }
  } else if (method !== 'tools/list') return error(id, -32601, 'Method not found')
  pending.set(id, call)
  forward(id, call).catch(() => {
    if (!call.controller.signal.aborted) error(id, -32603, 'Host unavailable')
  }).finally(() => {
    if (pending.get(id) === call) pending.delete(id)
  })
}

input.on('line', line => {
  if (stopping || !line.trim()) return
  let frame
  try { frame = JSON.parse(line) } catch { return error(null, -32700, 'Parse error') }
  dispatch(frame)
})
