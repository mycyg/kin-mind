import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createServer, request } from 'node:http'
import { duplexPair } from 'node:stream'
import { connect } from 'node:tls'
import { globalAgent } from 'node:https'
import { createServer as createHttpsServer } from 'node:https'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(tmpdir(), 'kin-test-mcp-'))
symlinkSync(join(kinRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'dir')
symlinkSync(join(kinRoot, 'package.json'), join(tempRoot, 'package.json'))
const outDir = join(tempRoot, 'dist')

let bridgesMod
let presetMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/mcp-bridges/index.ts'),
      join(kinRoot, 'src/mcp-bridges/preset.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  bridgesMod = await import(pathToFileURL(join(outDir, 'index.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'preset.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

/** Start a local HTTP server mimicking both JSON and SSE Streamable HTTP MCP servers. */
async function transport(server, t) {
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    return { port: server.address().port, fetch }
  } catch (error) {
    if (error.code !== 'EPERM') throw error
  }
  // Retain real HTTP parsing and TLS verification on hosts without TCP bind permissions.
  const pair = () => {
    const [socket, peer] = duplexPair()
    server.emit('connection', peer)
    return socket
  }
  if (t) t.mock.method(globalAgent, 'createConnection', opts => connect({ ...opts, socket: pair() }))
  return { port: 443, fetch: (url, init) => new Promise((resolve, reject) => {
    const req = request(url, { ...init, createConnection: pair }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null,
        { headers: res.headers, status: res.statusCode })))
    })
    req.on('error', reject)
    req.end(init.body)
  }) }
}

async function startMockMcpServer() {
  let sessionId = 'sess-1'
  let calls = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (req.url === '/mcp/sse') {
        if (body.method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': sessionId,
        })
        let payload
        if (body.method === 'initialize') {
          payload = { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }
        } else if (body.method === 'tools/list') {
          payload = {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                { name: 'read_metric', description: 'Read metric', inputSchema: { type: 'object', properties: {} } },
                { name: 'login_start', description: 'Sensitive login tool', inputSchema: { type: 'object', properties: {} } },
              ],
            },
          }
        } else if (body.method === 'tools/call') {
          calls.push({ path: req.url, tool: body.params.name, args: body.params.arguments, auth: req.headers.authorization })
          payload = {
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `ok:${body.params.name}` }] },
          }
        }
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
        return
      }

      if (req.url === '/mcp/private') {
        if (req.headers.authorization !== 'Bearer secret-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ detail: 'Unauthorized' }))
          return
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'priv-sess-1',
        })
        if (body.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }))
        } else if (body.method === 'tools/list') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                { name: 'private_action', description: 'Control action', inputSchema: { type: 'object', properties: { level: { type: 'integer' } } } },
              ],
            },
          }))
        } else if (body.method === 'tools/call') {
          calls.push({ path: req.url, tool: body.params.name, args: body.params.arguments, auth: req.headers.authorization })
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `ran:${body.params.name}:${body.params.arguments?.level ?? 0}` }] },
          }))
        }
        return
      }

      res.writeHead(404)
      res.end()
    })
  })
  const addr = await transport(server)
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    calls, fetch: addr.fetch,
    close: () => new Promise((r) => server.close(r)),
  }
}

describe('external MCP bridges', () => {
  it('normalizes configs and filters allowTools / denyTools cleanly', () => {
    const list = bridgesMod.normalizeBridges([
      { id: 'good-1', url: 'https://example.invalid/mcp', scope: 'all', enabled: true, denyTools: ['login_start'] },
      { id: 'bad id!', url: 'https://example.invalid/mcp', scope: 'all' },
      { id: 'bad-url', url: 'ftp://example.invalid/mcp', scope: 'all' },
      { id: 'good-1', url: 'https://dup.invalid/mcp', scope: 'owner-private' },
    ])
    assert.equal(list.length, 1)
    assert.equal(list[0].id, 'good-1')

    const filtered = bridgesMod.filterBridgeTools(
      [
        { name: 'read_metric', description: '', inputSchema: {} },
        { name: 'login_start', description: '', inputSchema: {} },
        { name: 'other_tool', description: '', inputSchema: {} },
      ],
      { denyTools: ['login_start'], allowTools: ['read_metric', 'login_start'] },
    )
    assert.deepEqual(filtered.map((t) => t.name), ['read_metric'])
  })

  it('migrates legacy visibility without turning on formerly ignored background calls', () => {
    const background = { enabled: true, calls: [{ label: '状态', tool: 'read' }] }
    for (const scope of ['all', 'owner-private']) {
      const [bridge] = bridgesMod.normalizeBridges([{ id: 'metric', url: 'https://example.invalid', scope, background }])
      assert.equal(bridge.scope, scope)
      assert.equal(!!bridge.needsScopeReview, scope === 'owner-private')
      assert.equal(bridge.background.enabled, scope === 'all')
      assert.equal(bridge.background.calls[0].tool, 'read')
    }
  })

  it('limits private tools to the owner while keeping shared SSE tools available', async () => {
    const mock = await startMockMcpServer()
    try {
      const configs = bridgesMod.normalizeBridges([
        {
          id: 'status',
          url: `${mock.baseUrl}/mcp/sse`,
          scope: 'all',
          enabled: true,
          denyTools: ['login_start'],
        },
        {
          id: 'control',
          url: `${mock.baseUrl}/mcp/private`,
          headers: { Authorization: 'Bearer secret-token' },
          scope: 'owner-private',
          enabled: true,
        },
      ])

      const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, mock.fetch)
      let includedRegistry = null
      const fakeService = {
        listConfigs: () => configs,
        isActive: (id) => configs.some((b) => b.id === id && b.enabled),
        discoverAll: () => client.discoverAll(false),
        isCurrent: (id, revision) => client.isCurrent(id, revision),
        callTool: (bridgeId, toolName, args, signal, revision) => client.callTool(bridgeId, toolName, args, signal, undefined, revision),
        onReload: () => () => {},
      }
      const scopes = {
        'sess-owner': { channel: 'wechat', recipient_person_id: 'person:person_a', conversation_key: 'wechat:owner' },
        'sess-other': { channel: 'wechat', recipient_person_id: 'person:person_b', conversation_key: 'wechat:other' },
        'sess-group': { channel: 'wechat', recipient_person_id: 'group:g1', conversation_key: 'wechat:g1' },
      }
      const fakeCtx = {
        kin: { ownerPrivate: sid => sid === 'sess-owner', scopeOf: (sid) => scopes[sid] ?? { channel: 'app', recipient_person_id: 'person:person_b', conversation_key: 'unknown' } },
        kinMcpBridges: fakeService,
        tools: {
          include(registry) {
            includedRegistry = registry
            return () => {}
          },
        },
        on() {},
        effect() {},
      }

      await bridgesMod.scopedBridgePreset.apply(fakeCtx)
      assert.ok(includedRegistry, 'expected preset to contribute a scoped registry via ctx.tools.include()')

      // login_start was denied; read_metric + private_action registered in unscoped catalog
      const unscoped = includedRegistry.getAll()
      assert.deepEqual(unscoped.map((d) => d.name).sort(), ['ext_control_private_action', 'ext_status_read_metric'])

      // Visibility check via scoped registry getAll(agent) and get(name, agent)
      const ownerScope = { session: { id: 'sess-owner' } }
      const otherScope = { session: { id: 'sess-other' } }
      const groupScope = { session: { id: 'sess-group' } }

      assert.deepEqual(includedRegistry.getAll(ownerScope).map((d) => d.name).sort(), ['ext_control_private_action', 'ext_status_read_metric'])
      assert.deepEqual(includedRegistry.getAll(otherScope).map((d) => d.name).sort(), ['ext_status_read_metric'])
      assert.deepEqual(includedRegistry.getAll(groupScope).map((d) => d.name).sort(), ['ext_status_read_metric'])
      assert.ok(includedRegistry.get('ext_control_private_action', ownerScope))
      assert.equal(includedRegistry.get('ext_control_private_action', otherScope), undefined)
      assert.equal(includedRegistry.get('ext_control_private_action', groupScope), undefined)

      const statusDef = includedRegistry.get('ext_status_read_metric', otherScope)
      const controlDef = includedRegistry.get('ext_control_private_action', ownerScope)

      // Execute status tool from another person's session -> succeeds over SSE
      const statusOut = await statusDef.execute({}, { agent: otherScope })
      assert.equal(statusOut.content[0].text, 'ok:read_metric')

      for (const agent of [groupScope, otherScope]) {
        assert.throws(() => controlDef.execute({ level: 50 }, { agent }), /主人私聊/)
      }
      for (const agent of [ownerScope]) {
        const out = await controlDef.execute({ level: 50 }, { agent })
        assert.equal(out.content[0].text, 'ran:private_action:50')
      }
      assert.equal(mock.calls.filter(c => c.tool === 'private_action').length, 1)
      assert.equal((await client.callTool('status', 'login_start', {})).isError, true)
      assert.equal(mock.calls.filter(c => c.tool === 'login_start').length, 0)
      configs[1].enabled = false
      await assert.rejects(() => controlDef.execute({ level: 50 }, { agent: ownerScope }), /重试/)
      assert.equal(includedRegistry.get('ext_control_private_action', groupScope), undefined)
      assert.equal(mock.calls.filter(c => c.tool === 'private_action').length, 1)
    } finally {
      await mock.close()
    }
  })

  it('pins self-signed bare-IP TLS certs by SHA-256 and never leaks Bearer token on mismatch', async t => {
    const certDir = mkdtempSync(join(tempRoot, 'tls-'))
    const keyPath = join(certDir, 'key.pem')
    const certPath = join(certDir, 'cert.pem')
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    ], { stdio: 'ignore' })

    const certPem = readFileSync(certPath, 'utf8')
    const der = Buffer.from(
      certPem.replace(/-----BEGIN CERTIFICATE-----/g, '').replace(/-----END CERTIFICATE-----/g, '').replace(/\s+/g, ''),
      'base64',
    )
    const validPinHex = createHash('sha256').update(der).digest('hex')
    const wrongPinHex = '0'.repeat(64)

    let receivedRequestCount = 0
    const tlsServer = createHttpsServer({ key: readFileSync(keyPath), cert: certPem }, (req, res) => {
      receivedRequestCount++
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'tls-1' })
        if (body.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }))
        } else {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] } }))
        }
      })
    })
    const { port } = await transport(tlsServer, t)
    try {
      // Mismatched pin must abort before sending HTTP headers/body to the server
      const badClient = new bridgesMod.StreamableMcpClient(
        () => bridgesMod.normalizeBridges([{
          id: 'badpin',
          url: `https://127.0.0.1:${port}/mcp/status`,
          headers: { Authorization: 'Bearer never-leak-this' },
          scope: 'all',
          enabled: true,
          tlsPinSha256: wrongPinHex,
        }]),
        () => {},
      )
      const badSets = await badClient.discoverAll(true)
      assert.equal(badSets.length, 0)
      assert.equal(receivedRequestCount, 0)

      // Matching pin succeeds over bare-IP self-signed HTTPS
      const goodClient = new bridgesMod.StreamableMcpClient(
        () => bridgesMod.normalizeBridges([{
          id: 'goodpin',
          url: `https://127.0.0.1:${port}/mcp/status`,
          headers: { Authorization: 'Bearer ok-token' },
          scope: 'all',
          enabled: true,
          tlsPinSha256: validPinHex,
        }]),
        () => {},
      )
      const goodSets = await goodClient.discoverAll(true)
      assert.equal(goodSets.length, 1)
      assert.deepEqual(goodSets[0].tools.map((t) => t.name), ['ping'])
      assert.ok(receivedRequestCount >= 2)
    } finally {
      await new Promise((r) => tlsServer.close(r))
    }
  })

  it('keeps legacy background polling disabled and compacts JSON/empty records cleanly', () => {
    const list = bridgesMod.normalizeBridges([
      {
        id: 'pub-telemetry',
        url: 'https://example.invalid/mcp',
        scope: 'all',
        enabled: true,
        background: {
          enabled: true,
          ttlSeconds: 300,
          calls: [
            { label: '设备状态', tool: 'status_check' },
            { label: '近期睡眠', tool: 'get_sleep', dateWindow: { startKey: 'start_date', endKey: 'end_date', lookbackDays: 1 }, compactJson: true },
          ],
        },
      },
      {
        id: 'priv-control',
        url: 'https://example.invalid/mcp/control',
        scope: 'owner-private',
        enabled: true,
        background: {
          enabled: true,
          ttlSeconds: 60,
          calls: [{ label: '私密操作', tool: 'private_action' }],
        },
      },
    ])
    assert.equal(list.length, 2)
    assert.equal(list[0].background?.enabled, true)
    assert.equal(list[0].background?.calls.length, 2)
    assert.equal(list[1].scope, 'owner-private')
    assert.equal(list[1].background.enabled, false)

    const emptyOut = bridgesMod.compactExternalText(
      JSON.stringify({ from: '2026-12-06', to: '2026-12-07', records: [] }),
      { compactJson: true },
    )
    assert.match(emptyOut, /2026-12-06\.\.2026-12-07/)
    assert.match(emptyOut, /暂无同步记录/)

    const partialOut = bridgesMod.compactExternalText(
      JSON.stringify({
        from: '2026-12-06',
        to: '2026-12-07',
        records: [
          {
            date: '2026-12-06',
            total_min: 430,
            score: 84,
            sessions: [{ start: '2026-12-06T01:10:00+08:00', end: '2026-12-06T08:20:00+08:00' }],
          },
        ],
      }),
      { compactJson: true },
    )
    assert.match(partialOut, /2026-12-06: total_min=430, score=84, sessions=01:10-08:20/)
    assert.match(partialOut, /2026-12-07 尚无同步记录/)
  })

  it('caches background snapshots within TTL, expands dateWindow, skips owner-private, and falls back to stale cache on failure', async () => {
    let shouldFail = false
    let metricCalls = 0
    let privateCalls = 0
    let lastMetricArgs = null

    const server = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        if (shouldFail) {
          res.writeHead(503)
          res.end('temporarily unavailable')
          return
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'bg-sess-1' })
        if (body.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }))
          return
        }
        if (body.method === 'tools/list') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } }))
          return
        }
        if (body.method === 'tools/call') {
          if (req.url === '/mcp/private') {
            privateCalls++
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'secret' }] } }))
            return
          }
          metricCalls++
          lastMetricArgs = body.params.arguments
          const payload = JSON.stringify({
            from: lastMetricArgs.start_date,
            to: lastMetricArgs.end_date,
            records: [{ date: lastMetricArgs.end_date, steps: 5200 }],
          })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: payload }] } }))
        }
      })
    })
    const addr = await transport(server)
    const baseUrl = `http://127.0.0.1:${addr.port}`
    try {
      const configs = bridgesMod.normalizeBridges([
        {
          id: 'telemetry',
          url: `${baseUrl}/mcp/telemetry`,
          scope: 'all',
          enabled: true,
          background: {
            enabled: true,
            ttlSeconds: 300,
            calls: [{
              label: '近期步数',
              tool: 'get_steps',
              dateWindow: { startKey: 'start_date', endKey: 'end_date', lookbackDays: 1 },
              compactJson: true,
            }],
          },
        },
        {
          id: 'private-ctl',
          url: `${baseUrl}/mcp/private`,
          scope: 'owner-private',
          enabled: true,
          background: {
            enabled: true,
            ttlSeconds: 30,
            calls: [{ label: '私密', tool: 'private_action' }],
          },
        },
      ])

      const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, addr.fetch)
      const first = await client.backgroundSnapshot(3000)
      assert.ok(first)
      assert.equal(first.items.length, 1)
      assert.equal(first.items[0].bridge, 'telemetry')
      assert.equal(first.items[0].label, '近期步数')
      assert.match(first.items[0].text, /steps=5200/)
      assert.match(lastMetricArgs.start_date, /^\d{4}-\d{2}-\d{2}$/)
      assert.match(lastMetricArgs.end_date, /^\d{4}-\d{2}-\d{2}$/)
      assert.equal(metricCalls, 1)
      assert.equal(privateCalls, 0)

      const summary = bridgesMod.renderExternalContextSummary(first)
      assert.match(summary, /【近期步数】/)
      assert.match(summary, /steps=5200/)

      // Second call within TTL hits memory cache with zero upstream traffic
      const cached = await client.backgroundSnapshot(3000)
      assert.equal(metricCalls, 1)
      assert.equal(cached.items[0].text, first.items[0].text)

      // Simulate expired TTL + transient upstream outage -> falls back to stale cache safely
      const st = client.states.get('telemetry')
      st.bgCache.fetchedAt = Date.now() - 400_000
      shouldFail = true
      const staleFallback = await client.backgroundSnapshot(1500)
      assert.ok(staleFallback)
      assert.equal(staleFallback.items[0].text, first.items[0].text)
    } finally {
      await new Promise((r) => server.close(r))
    }
  })
})

const background = { enabled: true, ttlSeconds: 300, calls: [{ tool: 'read', label: '样本' }] }
const tool = 'ext_meter_read'

function fixture(t, initial, provider, environment) {
  const dir = mkdtempSync(join(tempRoot, 'host-'))
  const path = join(dir, 'mcp-bridges.json')
  const write = value => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  if (initial !== undefined) write(initial)
  const routes = new Map(), events = new Map(), memory = new Map()
  const logs = [], requests = []
  const remote = { schema: 'string', pause: undefined, failure: undefined }
  let session = 0, registry
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const body = JSON.parse(request.body)
    const entry = { url, method: body.method, auth: request.headers.Authorization, session: request.headers['Mcp-Session-Id'] }
    requests.push(entry)
    const schema = remote.schema
    await remote.pause?.(entry)
    if (remote.failure) return remote.failure(body)
    if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: {} }, { headers: { 'Mcp-Session-Id': 'mock-' + ++session } })
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (body.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [
      { name: 'read', description: 'read ' + schema, inputSchema: { type: 'object', properties: { value: { type: schema } } } },
    ] } })
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'response ' + entry.session }] } })
  })
  const ctx = {
    get: name => name === 'credentials' ? provider : name === 'launchEnvironment' ? environment : undefined,
    provide(name, service) { this[name] = service },
    kin: { ownerPrivate: id => id === 'owner' },
    tools: { include(value) { registry = value; return () => {} } },
    on: (event, handler) => events.set(event, handler),
    effect: fn => t.after(fn()),
  }
  const host = {
    ctx, file: name => join(dir, name), body: async value => value,
    route: (route, handlers) => routes.set(route, handlers), log: line => logs.push(line),
  }
  const service = bridgesMod.mcpBridges(host, memory)
  const route = '/api/kin/mcp-bridges'
  return {
    dir, path, write, service, memory, logs, requests, remote,
    get registry() { return registry },
    mount: () => bridgesMod.scopedBridgePreset.apply(ctx),
    step: () => events.get('agent/pre-step')({}, () => undefined),
    changed: ref => events.get('credentials/reference-updated')(ref),
    read: () => JSON.parse(readFileSync(path, 'utf8')),
    status: () => routes.get(route).GET(),
    save: payload => routes.get(route).POST(payload),
    reload: () => routes.get(route + '/refresh').POST(),
    calls: () => requests.filter(r => r.method === 'tools/call'),
  }
}

function pauseOnce(remote, method) {
  const start = Promise.withResolvers(), release = Promise.withResolvers()
  remote.pause = entry => {
    if (entry.method !== method) return
    remote.pause = undefined
    start.resolve()
    return release.promise
  }
  return { started: start.promise, release: release.resolve }
}

describe('host bridge credentials and published definitions', () => {
  it('does not confuse overlapping bridge IDs and blocks unscoped execution', async t => {
    const f = fixture(t, [{ id: 'phone', scope: 'owner-private', url: 'https://one.invalid' },
      { id: 'phone_shared', scope: 'all', url: 'https://two.invalid' }])
    await f.mount()
    assert.deepEqual(f.registry.getAll({ session: { id: 'group' } }).map(d => d.name), ['ext_phone_shared_read'])
    assert.throws(() => f.registry.get('ext_phone_read').execute({}, {}), /主人私聊/)
    assert.equal(f.calls().length, 0)
  })

  it('keeps cached location out of non-owner summaries without dropping unrelated calls', async t => {
    const f = fixture(t, [{ id: 'phone', url: 'https://one.invalid', background: { enabled: true,
      calls: [{ tool: 'phone_location', label: 'precise' }, { tool: 'phone_status', label: 'vitals' }, { tool: 'read', label: 'public' }] } }])
    assert.match(await f.service.backgroundSummary(), /precise/)
    assert.match(await f.service.backgroundSummary(), /vitals/)
    const shared = await f.service.backgroundSummary(true)
    assert.doesNotMatch(shared, /precise|vitals/)
    assert.match(shared, /public/)
    assert.equal(f.calls().length, 3)
  })

  it('migrates before first use, keeps safe addresses and preserves host options across edits', async t => {
    const url = 'https://fixture:sample@one.invalid/private-path?sig=synthetic-signature'
    const headers = { Authorization: 'synthetic-header' }
    const f = fixture(t, [{ id: 'meter', url, headers, scope: 'owner-private', background, denyTools: ['blocked'] }])
    const [status, sets, snapshot] = await Promise.all([f.status(), f.service.discoverAll(), f.service.backgroundSnapshot()])
    assert.equal(snapshot, null)
    const [row] = f.read()
    assert.equal(row.scope, 'owner-private')
    assert.equal(status.bridges[0].needsScopeReview, true)
    assert.equal(row.background.enabled, false)
    assert.equal(f.memory.get(row.urlRef), url)
    assert.deepEqual(JSON.parse(f.memory.get(row.headersRef)), headers)
    assert.equal(statSync(f.path).mode & 0o777, 0o600)
    assert.equal(status.bridges[0].url, 'https://one.invalid')
    assert.equal(status.bridges[0].hasHeaders, true)
    assert.equal(status.bridges[0].hasUrl, true)
    assert.equal(sets[0].bridge.url, 'https://one.invalid')
    assert.doesNotMatch(JSON.stringify([row, sets, status, f.service.listConfigs(), f.logs]), /fixture|sample|synthetic-|private-path/)
    assert.doesNotMatch(JSON.stringify([sets, status, f.service.listConfigs()]), /kin:|headersRef|urlRef/)
    assert.equal(f.requests[0].auth, headers.Authorization)
    assert.equal(f.requests[0].url, 'https://one.invalid/private-path?sig=synthetic-signature')
    await assert.rejects(f.save({ bridges: [{ id: 'meter', url: status.bridges[0].url }] }), /沿用/)
    await assert.rejects(f.save({ bridge: { id: 'meter', urlAction: 'keep', headersRef: 'INJECTED' } }), /直接输入/)
    await f.save({ bridge: { id: 'meter', urlAction: 'keep' } })
    assert.deepEqual(f.read()[0], row)
    assert.equal((await f.service.callTool('meter', 'blocked', {})).isError, true)
    assert.equal(f.calls().length, 0)
    await f.save({ bridge: { id: 'meter', urlAction: 'keep', headers: {} } })
    assert.equal(f.memory.has(row.headersRef), false)
    assert.equal(f.read()[0].headersRef, undefined)
    // Clearing custom headers keeps the separately configured URL user information.
    assert.equal(f.requests.at(-1).auth, 'Basic ' + Buffer.from('fixture:sample').toString('base64'))
    await f.save({ bridge: { id: 'meter', urlAction: 'keep', headers } })
    assert.equal(f.requests.at(-1).auth, headers.Authorization)
    await f.save({ bridge: { id: 'meter', urlAction: 'clear' } })
    assert.equal(f.memory.size, 0)
    assert.equal(f.read()[0].enabled, false)
    assert.equal((await f.reload()).bridges[0].hasUrl, false)
  })

  it('commits and resets before revocation, then retries only the failed old reference on reload', async t => {
    const f = fixture(t, [{ id: 'meter', url: 'https://one.invalid/private', headers: { Authorization: 'synthetic' } }])
    await f.mount()
    const [old] = f.read()
    const captured = f.registry.get(tool)
    const remove = f.memory.delete.bind(f.memory)
    const attempts = []
    f.memory.delete = ref => {
      attempts.push({ ref, current: f.registry.get(tool), saved: f.read()[0].url })
      if (ref === old.urlRef) throw Error('synthetic provider error')
      return remove(ref)
    }
    const result = await f.save({ bridge: { id: 'meter', url: 'https://two.invalid', urlAction: 'replace' } })
    assert.equal(result.saved, true)
    assert.deepEqual(attempts.map(a => a.ref).sort(), [old.urlRef, old.headersRef].sort())
    assert.ok(attempts.every(a => !a.current && a.saved === 'https://two.invalid'))
    assert.deepEqual([...f.memory.keys()], [old.urlRef])
    assert.match(f.logs.join(' '), /旧凭据撤销失败/)
    assert.doesNotMatch(f.logs.join(' '), /synthetic|kin:|private/)
    await assert.rejects(captured.execute({}, {}), /连接或授权已变更/)
    await f.registry.get(tool).execute({}, {})
    assert.equal(f.calls().at(-1).url, 'https://two.invalid/')
    f.memory.delete = remove
    await f.reload()
    assert.equal(f.memory.size, 0)
    await f.save({ bridge: { id: 'meter', urlAction: 'keep' } })
    assert.equal(f.read()[0].url, 'https://two.invalid')
  })

  it('publishes unique stable names across bridge boundaries, normalization and truncation', async () => {
    const long = 'x'.repeat(64)
    const sets = [['a_b', ['c']], ['a', ['b_c', 'b_c_2', 'd.e', 'd_e', long + '1', long + '2']]]
      .map(([id, names]) => ({ bridge: { id }, revision: 1, tools: names.map(name => ({
        name, description: id + '/' + name, inputSchema: { type: 'object', properties: {} },
      })) }))
    async function published(sets) {
      let registry
      await presetMod.apply({
        kinMcpBridges: {
          discoverAll: async () => sets, isCurrent: () => true, onReload: () => () => {},
          callTool: async (id, name) => ({ content: [{ type: 'text', text: id + '/' + name }] }),
        },
        tools: { include(value) { registry = value; return () => {} } }, on() {}, effect() {},
      })
      const definitions = registry.getAll()
      assert.equal(definitions.length, 7)
      const bindings = new Map()
      for (const def of definitions) {
        assert.match(def.name, /^ext_[\w-]{1,60}$/)
        assert.equal(registry.get(def.name), def)
        const result = await registry.get(def.name).execute({}, {})
        const target = result.content[0].text
        assert.ok(def.description.includes(target))
        bindings.set(def.name, target)
      }
      assert.equal(bindings.size, 7)
      assert.equal(new Set(bindings.values()).size, 7)
      assert.equal(bindings.get('ext_a_b_c_2'), 'a/b_c_2')
      return bindings
    }
    const first = await published(sets)
    assert.deepEqual(await published(sets.reverse().map(s => ({ ...s, tools: s.tools.reverse() }))), first)
  })

  it('rolls back failed credential readback, then migrates once before concurrent edits and discovery', async t => {
    const f = fixture(t)
    await f.service.ready()
    const raw = JSON.stringify([{ id: 'meter', url: 'https://one.invalid/private', scope: 'owner-private', headers: { Authorization: 'sample' } }])
    f.write(raw)
    f.memory.get = () => 'incorrect'
    await assert.rejects(f.reload(), /迁移未完成/)
    await assert.rejects(f.save({ bridges: [] }), /迁移未完成/)
    assert.equal(f.memory.size, 0)
    assert.equal(readFileSync(f.path, 'utf8'), raw)
    assert.deepEqual(readdirSync(f.dir), ['mcp-bridges.json'])
    assert.equal(f.requests.length, 0)
    delete f.memory.get
    await Promise.all([f.reload(), f.mount(), f.save({ bridge: { id: 'meter', urlAction: 'keep' } })])
    assert.equal(f.memory.size, 2)
    assert.doesNotMatch(JSON.stringify([f.read(), f.logs]).replaceAll('owner-private', ''), /private|sample/)
    assert.equal(f.read()[0].scope, 'owner-private')
    for (const id of ['owner', 'other', 'group']) {
      const agent = { session: { id } }
      const definition = f.registry.get(tool, agent)
      if (id !== 'owner') {
        assert.equal(definition, undefined)
        assert.deepEqual(f.registry.getAll(agent), [])
        continue
      }
      assert.deepEqual(f.registry.getAll(agent), [definition])
      assert.equal((await definition.execute({}, { agent })).content[0].text, 'response mock-1')
    }
    assert.equal(f.calls().length, 1)
    assert.ok(f.calls().every(r => r.auth === 'sample'))
  })

  it('never inherits headers across targets or returns a late background result to a new connection', async t => {
    const f = fixture(t, [{ id: 'meter', url: 'https://one.invalid/mcp', headers: { Authorization: 'old' }, background }])
    const wait = pauseOnce(f.remote, 'tools/call')
    const prior = f.service.backgroundSnapshot()
    await wait.started
    await f.save({ bridges: [{ id: 'meter', url: 'https://two.invalid/mcp', urlAction: 'replace', background }] })
    assert.equal(f.read()[0].scope, 'all')
    assert.equal(f.read()[0].headersRef, undefined)
    const fresh = await f.service.backgroundSnapshot()
    assert.equal(fresh.items[0].text, 'response mock-2')
    wait.release()
    assert.equal(await prior, null)
    assert.deepEqual((await f.service.backgroundSnapshot()).items, fresh.items)
    const twoReqs = f.requests.filter(r => r.url.includes('two.invalid'))
    assert.ok(twoReqs.length > 0)
    assert.ok(twoReqs.every(r => r.auth === undefined && r.session !== 'mock-1'))
    assert.deepEqual(f.calls(), [
      { url: 'https://one.invalid/mcp', method: 'tools/call', session: 'mock-1', auth: 'old' },
      { url: 'https://two.invalid/mcp', method: 'tools/call', session: 'mock-2', auth: undefined },
    ])
  })

  it('checks the actual same-name credential before TTL hits, rejects captured calls, and republishes new schemas', async t => {
    let auth = 'first'
    const f = fixture(t, [{ id: 'meter', url: 'https://one.invalid', headersRef: 'TEST_HEADERS', background }], {
      resolve: async () => auth && { value: JSON.stringify({ Authorization: auth }) },
    })
    await f.mount()
    const captured = f.registry.get(tool)
    assert.equal(captured.parameters.properties.value.type, 'string')
    const first = await f.service.backgroundSnapshot()
    assert.equal(first.items[0].text, 'response mock-1')
    assert.equal(f.calls().length, 1)
    auth = 'second'
    f.remote.schema = 'number'
    await assert.rejects(() => captured.execute({ value: 'old' }, {}), /重试/)
    assert.equal(f.calls().length, 1)
    const next = f.registry.get(tool)
    assert.equal(next.parameters.properties.value.type, 'number')
    assert.equal((await next.execute({ value: 2 }, {})).content[0].text, 'response mock-2')
    auth = 'third'
    assert.equal((await f.service.backgroundSnapshot()).items[0].text, 'response mock-3')
    assert.equal(f.calls().at(-1).auth, auth)
    assert.equal(f.registry.get(tool), undefined)
    await f.step()
    assert.equal(f.registry.getAll().length, 1)
    const wait = pauseOnce(f.remote, 'tools/list')
    f.changed('TEST_HEADERS')
    assert.equal(f.registry.get(tool), undefined)
    assert.deepEqual(f.registry.getAll(), [])
    await wait.started
    wait.release()
    await f.step()
    assert.equal(f.registry.getAll().length, 1)
    auth = undefined
    assert.equal(await f.service.backgroundSnapshot(), null)
    assert.equal(f.registry.get(tool), undefined)
    assert.match((await f.status()).bridges[0].lastError, /未配置/)
    assert.equal((await f.service.callTool('meter', 'read', {})).isError, true)
    assert.equal(f.calls().length, 3)
  })

  it('resolves ambient references without a service, and never forwards old headers to a rotated URL', async t => {
    const values = { TEST_URL: 'https://one.invalid/private', TEST_HEADERS: JSON.stringify({ Authorization: 'first' }) }
    const f = fixture(t, [{ id: 'meter', urlRef: 'TEST_URL', headersRef: 'TEST_HEADERS', background }], undefined, {
      get: key => values[key] && { value: values[key] },
    })
    await f.mount()
    const original = f.registry.get(tool)
    const [one, two] = await Promise.all([f.service.backgroundSnapshot(), f.service.backgroundSnapshot()])
    assert.deepEqual(one, two)
    assert.equal(f.calls().length, 1)
    assert.equal(f.calls()[0].auth, 'first')
    values.TEST_URL = 'https://two.invalid/private'
    f.changed('TEST_URL')
    assert.deepEqual(f.registry.getAll(), [])
    await assert.rejects(() => original.execute({}, {}), /重试/)
    assert.equal(await f.service.backgroundSnapshot(), null)
    assert.match((await f.status()).bridges[0].lastError, /替换或清除/)
    assert.equal(f.requests.some(r => r.url.includes('two.invalid')), false)
    values.TEST_HEADERS = JSON.stringify({ Authorization: 'second' })
    await f.step()
    assert.equal((await f.registry.get(tool).execute({}, {})).content[0].text, 'response mock-2')
    assert.equal(f.calls().at(-1).auth, 'second')
    delete values.TEST_URL
    assert.equal(await f.service.backgroundSnapshot(), null)
    assert.match((await f.status()).bridges[0].lastError, /未挂载/)
    assert.deepEqual(f.registry.getAll(), [])
  })

  it('discards late calls after silent header rotation and never retries old arguments on the new session', async t => {
    let auth = 'initial'
    const f = fixture(t, [{ id: 'meter', url: 'https://one.invalid', headersRef: 'TEST_HEADERS' }], {
      resolve: async () => ({ value: JSON.stringify({ Authorization: auth }) }),
    })
    await f.mount()
    const wait = pauseOnce(f.remote, 'tools/call')
    const old = f.registry.get(tool).execute({}, {})
    await wait.started
    auth = 'rotated'
    wait.release()
    await assert.rejects(old, /重试/)
    assert.equal(f.calls().length, 1)
    assert.equal((await f.registry.get(tool).execute({}, {})).content[0].text, 'response mock-2')
    assert.deepEqual(f.calls().map(r => r.auth), ['initial', 'rotated'])
  })

  it('uses stale results only during a transient failure under the same authorization', async t => {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const f = fixture(t, [{ id: 'meter', url: 'https://one.invalid', background }])
    const first = await f.service.backgroundSnapshot()
    now += 400_000
    f.remote.failure = () => new Response('temporary', { status: 503 })
    assert.deepEqual((await f.service.backgroundSnapshot()).items, first.items)
    f.remote.failure = () => new Response('expired', { status: 401 })
    assert.equal(await f.service.backgroundSnapshot(), null)
  })

  it('deduplicates discovery per revision and ignores stale discovery after reload', async t => {
    const f = fixture(t, [{ id: 'meter', url: 'https://one.invalid' }])
    const wait = pauseOnce(f.remote, 'tools/list')
    const original = f.mount()
    await wait.started
    const same = f.step()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.requests.filter(r => r.method === 'tools/list').length, 1)
    f.remote.schema = 'integer'
    f.write([{ id: 'meter', url: 'https://two.invalid' }])
    await f.reload()
    const current = f.registry.get(tool)
    assert.equal(current.parameters.properties.value.type, 'integer')
    wait.release()
    await Promise.all([original, same])
    assert.equal(f.registry.get(tool), current)
    assert.equal(f.requests.filter(r => r.method === 'tools/list').length, 2)
    await current.execute({ value: 42 }, {})
    assert.equal(f.calls()[0].url, 'https://two.invalid/')
  })

  it('keeps broken files intact, invalidates old sessions immediately and recovers by explicit reload', async t => {
    const damaged = '[{"id":"meter","headers":{"Authorization":"synthetic-fragment"}},bad]'
    const f = fixture(t, damaged)
    const valid = [{ id: 'meter', url: 'https://example.invalid' }]
    await f.mount()
    await assert.rejects(f.status(), /损坏/)
    await assert.rejects(f.save({ bridges: valid }), /损坏/)
    assert.equal(readFileSync(f.path, 'utf8'), damaged)
    f.write(valid)
    await f.reload()
    assert.ok(f.registry.get(tool))
    f.write(damaged)
    const reload = f.reload()
    assert.deepEqual(f.registry.getAll(), [])
    await assert.rejects(reload, /损坏/)
    await assert.rejects(f.service.callTool('meter', 'read', {}), /损坏/)
    assert.equal(await f.service.backgroundSnapshot(), null)
    assert.deepEqual(readdirSync(f.dir), ['mcp-bridges.json'])
    assert.equal(readFileSync(f.path, 'utf8'), damaged)
    assert.doesNotMatch(JSON.stringify(f.logs), /synthetic-fragment|Authorization/)
    f.write(valid)
    await f.reload()
    assert.equal((await f.registry.get(tool).execute({}, {})).content[0].text, 'response mock-2')
  })

  it('sanitizes transport, HTTP, JSON-RPC and tool errors', async t => {
    const f = fixture(t, [{ id: 'meter', url: 'https://example.invalid/hidden' }])
    for (const failure of [
      () => { throw Error('hidden transport') },
      () => new Response('hidden body', { status: 403 }),
      body => Response.json({ jsonrpc: '2.0', id: body.id, error: { message: 'hidden rpc' } }),
      () => new Response('hidden malformed'),
    ]) {
      f.remote.failure = failure
      const out = await f.reload()
      assert.ok(out.bridges[0].lastError)
      assert.doesNotMatch(JSON.stringify([out, f.logs]), /hidden/)
    }
    f.remote.failure = undefined
    await f.reload()
    f.remote.failure = body => Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'hidden' }], isError: true } })
    const out = await f.service.callTool('meter', 'read', {})
    assert.equal(out.isError, true)
    assert.doesNotMatch(JSON.stringify(out), /hidden/)
  })
})

it('discovers a stateless paged service once and keeps the whole catalog when a cursor repeats', async () => {
  const configs = bridgesMod.normalizeBridges([{ id: 'demo', url: 'https://demo.invalid', enabled: true }])
  const methods = []
  let repeat = false
  const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
    const { method, id, params } = JSON.parse(init.body)
    methods.push(method)
    if (id === undefined) return new Response(null, { status: 202 })
    const result = method === 'initialize' ? {} : method === 'tools/list'
      ? { tools: [{ name: params.cursor ? 'second' : 'first' }], nextCursor: !params.cursor || repeat ? 'page2' : undefined }
      : { content: [{ type: 'text', text: 'ok' }] }
    return Response.json({ jsonrpc: '2.0', id, result })
  })
  assert.deepEqual((await client.discoverAll())[0].tools.map(t => t.name), ['first', 'second'])
  assert.equal((await client.callTool('demo', 'second', {})).content[0].text, 'ok')
  repeat = true
  assert.deepEqual(await client.discoverAll(true), [])
  assert.deepEqual(client.statuses()[0].toolNames, ['first', 'second'])
  assert.equal(methods.filter(m => m === 'initialize').length, 1)
  assert.equal(methods.filter(m => m === 'tools/list').length, 4)
})

it('retries initialization but never replays a submitted call or accepts progress or other request IDs', async () => {
  const configs = bridgesMod.normalizeBridges([{ id: 'demo', url: 'https://demo.invalid', enabled: true }])
  const progress = 'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n'
  const sse = text => new Response(text, { headers: { 'content-type': 'text/event-stream' } })
  let calls = 0, starts = 0
  const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
    const { method, id } = JSON.parse(init.body)
    if (method === 'initialize') {
      if (!starts++) throw Error('unavailable')
      return Response.json({ jsonrpc: '2.0', id, result: {} })
    }
    if (!id) return new Response(null, { status: 202 })
    const result = { content: [{ type: 'text', text: 'done' }] }
    if (++calls === 1) throw Error('disconnect')
    if (calls === 2) return sse(progress)
    if (calls === 3) return new Response('')
    if (calls === 4) return Response.json({ jsonrpc: '2.0', id: id + 1, result })
    return sse('data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n' + progress)
  })
  for (let i = 1; i <= 4; i++) {
    const res = await client.callTool('demo', 'write', {})
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /结果未知/)
    assert.equal(calls, i)
  }
  assert.equal((await client.callTool('demo', 'write', {})).content[0].text, 'done')
})

it('backs off failed background snapshots without delaying direct tool calls', async () => {
  const configs = bridgesMod.normalizeBridges([{ id: 'demo', url: 'https://demo.invalid', background }])
  let now = 1000, calls = 0
  const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
    const { id, method } = JSON.parse(init.body)
    if (method === 'tools/call') { calls++; throw Error('offline') }
    return Response.json({ jsonrpc: '2.0', id, result: {} })
  }, () => now)
  await client.backgroundSnapshot()
  await client.backgroundSnapshot()
  assert.equal(calls, 1)
  await client.callTool('demo', 'read', {})
  assert.equal(calls, 2)
  now += 2100
  await client.backgroundSnapshot()
  now += 2100
  await client.backgroundSnapshot()
  assert.equal(calls, 3)
})

it('continues discovery beyond one thousand advancing cursors', async () => {
  const configs = bridgesMod.normalizeBridges([{ id: 'demo', url: 'https://demo.invalid', enabled: true }])
  const visited = []
  const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
    const { id, method, params } = JSON.parse(init.body)
    if (id === undefined) return new Response(null, { status: 202 })
    if (method !== 'tools/list') return Response.json({ jsonrpc: '2.0', id, result: {} })
    const page = visited.length
    visited.push(params?.cursor)
    if (page > 1001 || params?.cursor !== (page === 0 ? undefined : String(page))) {
      throw Error('Unexpected discovery cursor on page ' + page)
    }
    const result = page < 1001
      ? { tools: [], nextCursor: String(page + 1) } : { tools: [{ name: 'last' }] }
    return Response.json({ jsonrpc: '2.0', id, result })
  })
  const [discovery] = await client.discoverAll()
  assert.deepEqual(visited, [undefined, ...Array.from({ length: 1001 }, (_, i) => String(i + 1))])
  assert.deepEqual(discovery.tools.map(t => t.name), ['last'])
})

describe('catalog stability across transient bridge outages vs auth/config revocation', () => {
  it('keeps discovered tools pinned across TTL refreshes, timeouts, disconnects, and 503s while returning unreachable errors', async t => {
    let now = 1_000_000
    t.mock.method(Date, 'now', () => now)
    const f = fixture(t, [{ id: 'meter', url: 'https://one.invalid' }])
    await f.mount()
    const initialDef = f.registry.get(tool)
    assert.ok(initialDef)
    assert.equal((await initialDef.execute({}, {})).content[0].text, 'response mock-1')

    // Transient disconnect on tools/call -> unknown outcome error, tool stays pinned in catalog.
    f.remote.failure = () => { throw Error('ECONNRESET') }
    await assert.rejects(() => initialDef.execute({}, {}), /结果未知/)
    assert.equal(f.registry.get(tool), initialDef)
    assert.deepEqual(f.registry.getAll(), [initialDef])

    // Subsequent call while offline -> clear unreachable error, tool stays pinned in catalog.
    const offlineRes = await f.service.callTool('meter', 'read', {})
    assert.equal(offlineRes.isError, true)
    assert.match(offlineRes.content[0].text, /暂时不可达/)
    assert.equal(f.registry.get(tool), initialDef)

    // TTL expires while server times out or returns 503 -> pre-step refresh must NOT evict tool.
    now += 65_000
    f.remote.failure = () => { throw new DOMException('aborted', 'TimeoutError') }
    await f.step()
    assert.equal(f.registry.get(tool), initialDef)
    assert.deepEqual(f.registry.getAll(), [initialDef])
    const timeoutRes = await f.service.callTool('meter', 'read', {})
    assert.equal(timeoutRes.isError, true)
    assert.match(timeoutRes.content[0].text, /暂时不可达/)
    assert.equal(f.registry.get(tool), initialDef)

    now += 65_000
    f.remote.failure = () => new Response('upstream unavailable', { status: 503 })
    await f.step()
    assert.equal(f.registry.get(tool), initialDef)
    const unavailableRes = await f.service.callTool('meter', 'read', {})
    assert.equal(unavailableRes.isError, true)
    assert.match(unavailableRes.content[0].text, /暂时不可达/)
    assert.equal(f.registry.get(tool), initialDef)

    // Server recovers -> same pinned catalog entry succeeds without ever flapping out.
    f.remote.failure = undefined
    now += 65_000
    await f.step()
    assert.equal(f.registry.get(tool), initialDef)
    assert.equal((await initialDef.execute({}, {})).content[0].text, 'response mock-2')
  })

  it('retains last-known-good tools across transient forced re-discovery, ignores tool reordering, and updates on genuine schema changes', async () => {
    const configs = bridgesMod.normalizeBridges([{ id: 'demo', url: 'https://demo.invalid', enabled: true }])
    let mode = 'normal'
    let pauseList = null
    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
      const { id, method } = JSON.parse(init.body)
      if (id === undefined) return new Response(null, { status: 202 })
      if (method === 'tools/list' && pauseList) await pauseList()
      if (mode === 'disconnect') throw Error('socket hang up')
      if (mode === '503') return new Response('unavailable', { status: 503 })
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} })
      if (method === 'tools/list') {
        const tools = mode === 'reordered'
          ? [
            { name: 'beta', description: 'b', inputSchema: { type: 'object', properties: {} } },
            { name: 'alpha', description: 'a', inputSchema: { type: 'object', properties: {} } },
          ]
          : mode === 'changed'
            ? [
              { name: 'alpha', description: 'a v2', inputSchema: { type: 'object', properties: { n: { type: 'integer' } } } },
              { name: 'beta', description: 'b', inputSchema: { type: 'object', properties: {} } },
            ]
            : [
              { name: 'alpha', description: 'a', inputSchema: { type: 'object', properties: {} } },
              { name: 'beta', description: 'b', inputSchema: { type: 'object', properties: {} } },
            ]
        return Response.json({ jsonrpc: '2.0', id, result: { tools } })
      }
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok' }] } })
    })

    let registry
    const listeners = new Map()
    await presetMod.apply({
      kinMcpBridges: {
        listConfigs: () => client.listConfigs(),
        statuses: () => client.statuses(),
        isRetryDeferred: id => client.isRetryDeferred(id),
        isCurrent: (id, rev) => client.isCurrent(id, rev),
        discoverAll: () => client.discoverAll(false),
        callTool: (id, name, args, signal, rev) => client.callTool(id, name, args, signal, undefined, rev),
        onReload: () => () => {},
      },
      tools: { include(value) { registry = value; return () => {} } },
      on: (ev, fn) => { listeners.set(ev, fn); return () => {} },
      effect() {},
    })
    const alphaDef = registry.get('ext_demo_alpha')
    const betaDef = registry.get('ext_demo_beta')
    assert.ok(alphaDef && betaDef)
    const [initialSet] = await client.discoverAll(false)

    // Reordered identical tool list must NOT bump revision or rebuild catalog.
    mode = 'reordered'
    const [reorderedSet] = await client.discoverAll(true)
    assert.equal(reorderedSet.revision, initialSet.revision)
    await listeners.get('agent/pre-step')({ step: 1 }, () => undefined)
    assert.equal(registry.get('ext_demo_alpha'), alphaDef)
    assert.equal(registry.get('ext_demo_beta'), betaDef)

    // Forced discovery failure must NOT evict tools, even for concurrent non-forced discoverAll().
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    pauseList = () => { pauseList = null; started.resolve(); return release.promise }
    mode = 'disconnect'
    const forced = client.discoverAll(true)
    await started.promise
    const concurrent = await client.discoverAll(false)
    assert.deepEqual(concurrent[0].tools.map(t => t.name), ['beta', 'alpha'])
    release.resolve()
    assert.deepEqual(await forced, [])
    assert.equal(client.isCurrent('demo', initialSet.revision), true)
    assert.equal(registry.get('ext_demo_alpha'), alphaDef)
    assert.equal(registry.get('ext_demo_beta'), betaDef)

    // Genuine schema change on successful tools/list bumps revision and updates catalog.
    mode = 'changed'
    const [changedSet] = await client.discoverAll(true)
    assert.notEqual(changedSet.revision, initialSet.revision)
    assert.equal(client.isCurrent('demo', initialSet.revision), false)
    await listeners.get('agent/pre-step')({ step: 1 }, () => undefined)
    const updatedAlpha = registry.get('ext_demo_alpha')
    assert.ok(updatedAlpha && updatedAlpha !== alphaDef)
    assert.equal(updatedAlpha.parameters.properties.n.type, 'integer')

    // Direct disable immediately invalidates isCurrent() and prunes state on discoverAll().
    configs[0].enabled = false
    assert.equal(client.isCurrent('demo', changedSet.revision), false)
    assert.deepEqual(registry.getAll(), [])
    assert.deepEqual(await client.discoverAll(false), [])
  })

  it('revokes tools immediately on 401/403 auth rejection and backs off repeated rejected probes', async t => {
    let now = 2_000_000
    t.mock.method(Date, 'now', () => now)
    const f = fixture(t, [{ id: 'meter', url: 'https://one.invalid' }])
    await f.mount()
    assert.ok(f.registry.get(tool))

    // 401 during tools/call immediately evicts tool and avoids spamming another 401 during backoff.
    f.remote.failure = () => new Response('unauthorized', { status: 401 })
    const reqsBefore401 = f.requests.length
    await assert.rejects(() => f.registry.get(tool).execute({}, {}), /401/)
    assert.equal(f.registry.get(tool), undefined)
    assert.deepEqual(f.registry.getAll(), [])
    assert.equal(f.requests.length, reqsBefore401 + 1)
    await f.step()
    assert.equal(f.requests.length, reqsBefore401 + 1, 'rejected bridge stays in backoff instead of hammering 401s')

    // Explicit reload recovers once server accepts credentials again.
    f.remote.failure = undefined
    await f.reload()
    assert.ok(f.registry.get(tool))

    // 403 during tools/call also revokes immediately.
    f.remote.failure = () => new Response('forbidden', { status: 403 })
    await assert.rejects(() => f.registry.get(tool).execute({}, {}), /403/)
    assert.equal(f.registry.get(tool), undefined)
    assert.deepEqual(f.registry.getAll(), [])
  })

  it('keeps unchanged bridges pinned across bulk config saves while revoking modified, disabled, or removed bridges', async t => {
    const f = fixture(t, [
      { id: 'alpha', url: 'https://alpha.invalid' },
      { id: 'beta', url: 'https://beta.invalid' },
    ])
    await f.mount()
    const alphaTool = 'ext_alpha_read'
    const betaTool = 'ext_beta_read'
    const alphaDef = f.registry.get(alphaTool)
    assert.ok(alphaDef)
    assert.ok(f.registry.get(betaTool))

    // Alpha is transiently offline while beta's denyTools changes in a bulk save.
    f.remote.failure = () => { throw Error('alpha offline') }
    await f.save({
      bridges: [
        { id: 'alpha', url: 'https://alpha.invalid', enabled: true },
        { id: 'beta', url: 'https://beta.invalid', enabled: true, denyTools: ['read'] },
      ],
    })
    assert.equal(f.registry.get(alphaTool), alphaDef, 'unchanged offline bridge must stay pinned in catalog')
    assert.equal(f.registry.get(betaTool), undefined, 'denied tool on edited bridge must be revoked')

    // Disabling or removing beta still leaves unchanged offline alpha pinned.
    await f.save({
      bridges: [
        { id: 'alpha', url: 'https://alpha.invalid', enabled: true },
        { id: 'beta', url: 'https://beta.invalid', enabled: true, allowTools: ['other_only'] },
      ],
    })
    assert.equal(f.registry.get(alphaTool), alphaDef)
    assert.equal(f.registry.get(betaTool), undefined, 'allowTools change must revoke non-allowed tools')

    await f.save({
      bridges: [
        { id: 'alpha', url: 'https://alpha.invalid', enabled: true },
        { id: 'beta', url: 'https://beta.invalid', enabled: true, tlsPinSha256: 'a'.repeat(64) },
      ],
    })
    assert.equal(f.registry.get(alphaTool), alphaDef)
    assert.equal(f.registry.get(betaTool), undefined, 'tlsPinSha256 change must reset and revoke prior revision')

    await f.save({
      bridges: [
        { id: 'alpha', url: 'https://alpha.invalid', enabled: true },
        { id: 'beta', url: 'https://beta.invalid', enabled: false },
      ],
    })
    assert.equal(f.registry.get(alphaTool), alphaDef)
    assert.equal(f.registry.get(betaTool), undefined)

    await f.save({
      bridges: [
        { id: 'alpha', url: 'https://alpha.invalid', enabled: true },
      ],
    })
    assert.equal(f.registry.get(alphaTool), alphaDef)
    assert.deepEqual(f.registry.getAll(), [alphaDef])
  })

  it('keeps preset catalog pinned when discoverAll transiently throws or omits a current bridge, then revokes on explicit reload', async t => {
    let now = 4_000_000
    t.mock.method(Date, 'now', () => now)
    let mode = 'ok'
    let rev = 1
    let reloadListener
    let registry
    const listeners = new Map()
    await presetMod.apply({
      kinMcpBridges: {
        listConfigs: () => [{ id: 'demo', enabled: true }],
        isCurrent: (id, r) => id === 'demo' && r === rev,
        discoverAll: async () => {
          if (mode === 'throw') throw Error('transient gateway timeout')
          if (mode === 'empty') return []
          return [{
            bridge: { id: 'demo' },
            revision: rev,
            tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }],
          }]
        },
        callTool: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
        onReload: fn => { reloadListener = fn; return () => {} },
      },
      tools: { include(value) { registry = value; return () => {} } },
      on: (ev, fn) => { listeners.set(ev, fn); return () => {} },
      effect() {},
      logger: () => ({ warn() {} }),
    })
    const initialDef = registry.get('ext_demo_ping')
    assert.ok(initialDef)

    // Transient throw after TTL -> pinned tool remains in catalog.
    mode = 'throw'
    now += 65_000
    await listeners.get('agent/pre-step')({ step: 1 }, () => undefined)
    assert.equal(registry.get('ext_demo_ping'), initialDef)

    // Transient empty result while isCurrent is still true -> pinned tool remains in catalog.
    mode = 'empty'
    now += 65_000
    await listeners.get('agent/pre-step')({ step: 1 }, () => undefined)
    assert.equal(registry.get('ext_demo_ping'), initialDef)

    // Explicit reload with invalidated revision -> tool is immediately revoked.
    rev = 2
    await reloadListener()
    assert.equal(registry.get('ext_demo_ping'), undefined)
    assert.deepEqual(registry.getAll(), [])
  })

  it('backs off unreachable boot discovery exponentially and treats empty-tool bridges as fresh', async t => {
    let now = 3_000_000
    t.mock.method(Date, 'now', () => now)
    let emptyLists = 0
    let flakyLists = 0
    let flakyOnline = false
    const configs = bridgesMod.normalizeBridges([
      { id: 'empty', url: 'https://empty.invalid', enabled: true },
      { id: 'flaky', url: 'https://flaky.invalid', enabled: true },
    ])
    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (url, init) => {
      const { id, method } = JSON.parse(init.body)
      if (id === undefined) return new Response(null, { status: 202 })
      if (String(url).includes('empty.invalid')) {
        if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} })
        emptyLists++
        return Response.json({ jsonrpc: '2.0', id, result: { tools: [] } })
      }
      if (!flakyOnline) {
        if (method === 'initialize') flakyLists++
        throw Error('offline')
      }
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} })
      flakyLists++
      return Response.json({
        jsonrpc: '2.0', id,
        result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] },
      })
    }, () => now)

    let registry
    const listeners = new Map()
    await presetMod.apply({
      kinMcpBridges: {
        listConfigs: () => client.listConfigs(),
        statuses: () => client.statuses(),
        isRetryDeferred: id => client.isRetryDeferred(id),
        isCurrent: (id, rev) => client.isCurrent(id, rev),
        discoverAll: () => client.discoverAll(false),
        callTool: (id, name, args, signal, rev) => client.callTool(id, name, args, signal, undefined, rev),
        onReload: () => () => {},
      },
      tools: { include(value) { registry = value; return () => {} } },
      on: (ev, fn) => { listeners.set(ev, fn); return () => {} },
      effect() {},
    })
    assert.equal(emptyLists, 1)
    assert.equal(flakyLists, 1)

    // Within 5s first backoff window -> pre-step does NOT re-probe flaky or empty.
    const preStep = listeners.get('agent/pre-step')
    now += 4_000
    await preStep({ step: 1 }, () => undefined)
    assert.equal(flakyLists, 1)
    assert.equal(emptyLists, 1)

    // Past 5s -> retries once and backs off to 10s.
    now += 1_500
    await preStep({ step: 1 }, () => undefined)
    assert.equal(flakyLists, 2)
    now += 9_000
    await preStep({ step: 1 }, () => undefined)
    assert.equal(flakyLists, 2, 'second failure must back off for 10s')

    // Once flaky comes online and backoff elapses -> discovers cleanly, and empty stays fresh.
    flakyOnline = true
    now += 2_000
    await preStep({ step: 1 }, () => undefined)
    assert.ok(registry.get('ext_flaky_ping'))
    const listsAfterDiscovery = emptyLists
    now += 5_000
    await preStep({ step: 1 }, () => undefined)
    assert.equal(emptyLists, listsAfterDiscovery)
  })
})

describe('session-expiry recovery, concurrent reset, and background poll resilience', () => {
  it('re-initializes once on expired session (HTTP 404 and 400 session error) without looping or leaking bodies', async () => {
    const configs = bridgesMod.normalizeBridges([{ id: 'sensor', url: 'https://sensor.invalid/mcp', enabled: true }])
    let activeSession = ''
    let nextSession = 0
    let expiredStatus = 404
    let alwaysReject = false
    const seen = []
    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
      const { id, method, params } = JSON.parse(init.body)
      const sid = init.headers['Mcp-Session-Id']
      seen.push({ method, sid, tool: params?.name })
      if (method === 'initialize') {
        activeSession = 'sess-' + ++nextSession
        return Response.json({ jsonrpc: '2.0', id, result: {} }, { headers: { 'Mcp-Session-Id': activeSession } })
      }
      if (method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      if (alwaysReject || sid !== activeSession) {
        if (expiredStatus === 400) {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Bad Request: No valid session ID provided (secret-detail)' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Session not found (secret-detail)' } }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'read_temp', description: 'Read temp', inputSchema: { type: 'object', properties: {} } }] } })
      }
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok:' + sid }] } })
    })

    // Initial discovery establishes sess-1.
    const sets = await client.discoverAll()
    assert.equal(sets.length, 1)
    assert.equal(activeSession, 'sess-1')
    assert.equal(client.statuses()[0].connected, true)

    // Simulate idle timeout dropping sess-1 on the server -> callTool recovers transparently with sess-2.
    activeSession = ''
    const res = await client.callTool('sensor', 'read_temp', {})
    assert.equal(res.isError, undefined)
    assert.equal(res.content[0].text, 'ok:sess-2')
    assert.equal(client.statuses()[0].connected, true)
    assert.equal(client.statuses()[0].lastError, undefined)

    // Simulate legacy HTTP 400 session-not-found on forced tools/list -> recovers transparently with sess-3.
    activeSession = ''
    expiredStatus = 400
    const refreshed = await client.discoverAll(true)
    assert.equal(refreshed.length, 1)
    assert.equal(activeSession, 'sess-3')
    assert.equal(client.statuses()[0].connected, true)
    assert.equal(client.statuses()[0].lastError, undefined)

    // Persistent 404 even after a fresh initialize stops after 1 retry and never leaks response body.
    expiredStatus = 404
    alwaysReject = true
    const initsBefore = seen.filter(e => e.method === 'initialize').length
    const failed = await client.callTool('sensor', 'read_temp', {})
    assert.equal(failed.isError, true)
    assert.match(failed.content[0].text, /暂时不可达.*HTTP 404/)
    assert.doesNotMatch(failed.content[0].text, /secret-detail/)
    assert.equal(seen.filter(e => e.method === 'initialize').length, initsBefore + 1)
    assert.match(client.statuses()[0].lastError, /HTTP 404/)
    assert.doesNotMatch(client.statuses()[0].lastError, /secret-detail/)

    // Stateless server (no Mcp-Session-Id) returning HTTP 404 must NOT replay tools/call.
    let statelessCalls = 0
    const statelessCfg = bridgesMod.normalizeBridges([{ id: 'stateless', url: 'https://stateless.invalid/mcp', enabled: true }])
    const statelessClient = new bridgesMod.StreamableMcpClient(() => statelessCfg, () => {}, async (_, init) => {
      const { id, method } = JSON.parse(init.body)
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      statelessCalls++
      return new Response('Not found', { status: 404 })
    })
    const statelessOut = await statelessClient.callTool('stateless', 'write_op', {})
    assert.equal(statelessOut.isError, true)
    assert.match(statelessOut.content[0].text, /结果未知.*HTTP 404/)
    assert.equal(statelessCalls, 1)
  })

  it('coalesces concurrent expired-session resets into a single initialize and ignores delayed stale 404s', async () => {
    const configs = bridgesMod.normalizeBridges([{ id: 'sensor', url: 'https://sensor.invalid/mcp', enabled: true }])
    let activeSession = ''
    let nextSession = 0
    let initCount = 0
    const init2Started = Promise.withResolvers()
    const releaseInit2 = Promise.withResolvers()
    const call3StaleSeen = Promise.withResolvers()
    const releaseCall3Stale = Promise.withResolvers()
    const call2StaleDone = Promise.withResolvers()
    let staleCount = 0

    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
      const { id, method, params } = JSON.parse(init.body)
      const sid = init.headers['Mcp-Session-Id']
      if (method === 'initialize') {
        initCount++
        if (initCount === 2) {
          init2Started.resolve()
          await releaseInit2.promise
        }
        activeSession = 'sess-' + ++nextSession
        return Response.json({ jsonrpc: '2.0', id, result: {} }, { headers: { 'Mcp-Session-Id': activeSession } })
      }
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object', properties: {} } }] } })
      }
      if (sid !== activeSession) {
        const order = ++staleCount
        if (order === 2) {
          // Wait until call 1 has started initialize #2 so call 2 joins the in-flight promise.
          await init2Started.promise
          call2StaleDone.resolve()
        } else if (order === 3) {
          // Hold call 3's stale 404 until after initialize #2 has already completed.
          call3StaleSeen.resolve()
          await releaseCall3Stale.promise
        }
        return new Response('Session not found', { status: 404 })
      }
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `${params.arguments.tag}:${sid}` }] } })
    })

    await client.discoverAll()
    assert.equal(activeSession, 'sess-1')
    activeSession = ''

    const p1 = client.callTool('sensor', 'read', { tag: 'c1' })
    const p2 = client.callTool('sensor', 'read', { tag: 'c2' })
    const p3 = client.callTool('sensor', 'read', { tag: 'c3' })

    // Wait for call 1 to enter initialize #2, call 2 to receive its 404 while init #2 is in flight, and call 3 to be parked on its stale 404.
    await Promise.all([init2Started.promise, call2StaleDone.promise, call3StaleSeen.promise])
    // Let call 2 settle onto state.initializing before releasing initialize #2.
    await new Promise(r => setImmediate(r))
    releaseInit2.resolve()

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.content[0].text, 'c1:sess-2')
    assert.equal(r2.content[0].text, 'c2:sess-2')

    // Now release call 3's delayed 404 for sess-1: epoch guard must preserve sess-2 without re-initializing.
    releaseCall3Stale.resolve()
    const r3 = await p3
    assert.equal(r3.content[0].text, 'c3:sess-2')
    assert.equal(initCount, 2, 'all 3 concurrent expired calls must share a single re-initialize')
    assert.equal(client.statuses()[0].connected, true)
    assert.equal(client.statuses()[0].lastError, undefined)
  })

  it('runs per-bridge background calls sequentially so an idle-expired session triggers at most one 404 and respects bridge timeoutMs', async t => {
    let now = 10_000_000
    const timeoutCalls = []
    const origTimeout = AbortSignal.timeout
    t.mock.method(AbortSignal, 'timeout', (ms) => {
      timeoutCalls.push(ms)
      return origTimeout.call(AbortSignal, ms)
    })

    const configs = bridgesMod.normalizeBridges([{
      id: 'health',
      url: 'https://health.invalid/mcp',
      enabled: true,
      timeoutMs: 15_000,
      background: {
        enabled: true,
        ttlSeconds: 900,
        calls: [
          { label: '睡眠', tool: 'get_sleep' },
          { label: '心率', tool: 'get_hr' },
          { label: '步数', tool: 'get_steps' },
        ],
      },
    }])

    let activeSession = ''
    let nextSession = 0
    let inFlight = 0
    let maxInFlight = 0
    let rejected404s = 0
    let initCount = 0

    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
      const { id, method, params } = JSON.parse(init.body)
      const sid = init.headers['Mcp-Session-Id']
      if (method === 'initialize') {
        initCount++
        activeSession = 'bg-' + ++nextSession
        return Response.json({ jsonrpc: '2.0', id, result: {} }, { headers: { 'Mcp-Session-Id': activeSession } })
      }
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id, result: { tools: ['get_sleep', 'get_hr', 'get_steps'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) } })
      }
      if (sid !== activeSession) {
        rejected404s++
        return new Response('Session not found', { status: 404 })
      }
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(r => setImmediate(r))
      inFlight--
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `${params.name}:${sid}` }] } })
    }, () => now)

    await client.discoverAll()
    timeoutCalls.length = 0

    // First background snapshot runs all 3 calls sequentially with the bridge's configured 15s timeout.
    const snap1 = await client.backgroundSnapshot()
    assert.equal(snap1.items.length, 3)
    assert.equal(maxInFlight, 1, 'per-bridge background calls must execute sequentially')
    assert.deepEqual(timeoutCalls, [15_000, 15_000, 15_000])

    // Simulate >30m server idle session expiry and TTL expiry -> only the first call hits 404 once, re-initializes once, and calls 2 & 3 reuse bg-2.
    activeSession = ''
    now += 1_000_000
    const snap2 = await client.backgroundSnapshot()
    assert.equal(snap2.items.length, 3)
    assert.deepEqual(snap2.items.map(i => i.text), ['get_sleep:bg-2', 'get_hr:bg-2', 'get_steps:bg-2'])
    assert.equal(rejected404s, 1, 'sequential background poll must trigger at most one 404 on expired session')
    assert.equal(initCount, 2)
    assert.equal(client.statuses()[0].connected, true)
    assert.equal(client.statuses()[0].lastError, undefined)

    // Explicit softTimeoutMs argument still caps per-call timeout.
    timeoutCalls.length = 0
    now += 1_000_000
    await client.backgroundSnapshot(2_000)
    assert.deepEqual(timeoutCalls, [2_000, 2_000, 2_000])
  })

  it('clears lastError on partial background poll success, recovers automatically after total outage, and short-circuits unreachable bridges', async () => {
    let now = 20_000_000
    const configs = bridgesMod.normalizeBridges([{
      id: 'health',
      url: 'https://health.invalid/mcp',
      enabled: true,
      background: {
        enabled: true,
        ttlSeconds: 300,
        calls: [
          { label: '睡眠', tool: 'get_sleep' },
          { label: '步数', tool: 'get_steps' },
          { label: '心率', tool: 'get_hr' },
        ],
      },
    }])

    let mode = 'ok'
    const callAttempts = []
    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
      const { id, method, params } = JSON.parse(init.body)
      callAttempts.push(method === 'tools/call' ? [method, params.name] : [method])
      if (mode === 'offline') throw Error('ECONNREFUSED')
      if (mode === 'init-timeout') {
        await new Promise((_, reject) => {
          // Simulate an active hanging network socket keeping the event loop alive until AbortSignal.timeout fires.
          const sock = setTimeout(() => {}, 10_000)
          init.signal.addEventListener('abort', () => { clearTimeout(sock); reject(init.signal.reason) }, { once: true })
        })
      }
      if (method === 'initialize') {
        return Response.json({ jsonrpc: '2.0', id, result: {} }, { headers: { 'Mcp-Session-Id': 's-1' } })
      }
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id, result: { tools: ['get_sleep', 'get_steps', 'get_hr'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) } })
      }
      if (mode === 'last-fails' && params.name === 'get_hr') throw Error('upstream timeout')
      if (mode === 'tool-error' && params.name === 'get_hr') {
        return Response.json({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'ConnectTimeout' }] } })
      }
      if (mode === 'all-calls-fail') throw Error('upstream down')
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: params.name + '=ok' }] } })
    }, () => now)

    await client.discoverAll()
    assert.equal(client.statuses()[0].connected, true)

    // Partial failure where the LAST background call throws: sibling items succeed -> lastError must NOT stick.
    mode = 'last-fails'
    const partial = await client.backgroundSnapshot()
    assert.deepEqual(partial.items.map(i => i.label), ['睡眠', '步数'])
    assert.equal(client.statuses()[0].connected, true)
    assert.equal(client.statuses()[0].lastError, undefined)

    // Partial tool-level isError: bridge is reachable -> lastError stays clear.
    now += 400_000
    mode = 'tool-error'
    const partialToolErr = await client.backgroundSnapshot()
    assert.deepEqual(partialToolErr.items.map(i => i.label), ['睡眠', '步数'])
    assert.equal(client.statuses()[0].connected, true)
    assert.equal(client.statuses()[0].lastError, undefined)

    // Full transport outage -> sets lastError and falls back to stale cache.
    now += 400_000
    mode = 'all-calls-fail'
    const stale = await client.backgroundSnapshot()
    assert.deepEqual(stale.items.map(i => i.label), ['睡眠', '步数'])
    assert.equal(client.statuses()[0].connected, false)
    assert.ok(client.statuses()[0].lastError)

    // Offline bridge (initialize fails) short-circuits on the first background call instead of probing all 3.
    now += 10_000
    mode = 'offline'
    callAttempts.length = 0
    await client.backgroundSnapshot()
    assert.deepEqual(callAttempts, [['initialize'], ['initialize']])
    assert.equal(client.statuses()[0].connected, false)
    assert.match(client.statuses()[0].lastError, /initialize/)

    // Initialize timeout does not double-hang on a second initialize retry or remaining background calls.
    now += 65_000
    mode = 'init-timeout'
    callAttempts.length = 0
    await client.backgroundSnapshot(40)
    assert.deepEqual(callAttempts, [['initialize']])
    assert.match(client.statuses()[0].lastError, /initialize 请求超时/)

    // Bridge recovers -> subsequent background poll automatically clears lastError and restores connected: true.
    now += 65_000
    mode = 'ok'
    callAttempts.length = 0
    const recovered = await client.backgroundSnapshot()
    assert.deepEqual(callAttempts, [
      ['initialize'], ['notifications/initialized'],
      ['tools/call', 'get_sleep'], ['tools/call', 'get_steps'], ['tools/call', 'get_hr'],
    ])
    assert.deepEqual(recovered.items.map(i => i.label), ['睡眠', '步数', '心率'])
    assert.equal(client.statuses()[0].connected, true)
    assert.equal(client.statuses()[0].lastError, undefined)
  })

  it('isolates caller AbortSignal cancellation during shared initialize from sibling callers', async () => {
    const configs = bridgesMod.normalizeBridges([{ id: 'demo', url: 'https://demo.invalid/mcp', enabled: true }])
    const initStarted = Promise.withResolvers()
    const releaseInit = Promise.withResolvers()
    let initCount = 0
    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
      const { id, method } = JSON.parse(init.body)
      if (method === 'initialize') {
        initCount++
        initStarted.resolve()
        await releaseInit.promise
        return Response.json({ jsonrpc: '2.0', id, result: {} }, { headers: { 'Mcp-Session-Id': 'shared-1' } })
      }
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok' }] } })
    })

    const ac = new AbortController()
    const cancelledCall = client.callTool('demo', 'read', {}, ac.signal)
    await initStarted.promise
    const siblingCall = client.callTool('demo', 'read', {})
    ac.abort()
    const cancelledRes = await cancelledCall
    assert.equal(cancelledRes.isError, true)
    assert.match(cancelledRes.content[0].text, /已取消/)

    releaseInit.resolve()
    const siblingRes = await siblingCall
    assert.equal(siblingRes.isError, undefined)
    assert.equal(siblingRes.content[0].text, 'ok')
    assert.equal(initCount, 1)
  })

  it('surfaces isError: true total background poll failures in lastError/statuses with sanitized throttled logs and clears on recovery', async () => {
    let now = 30_000_000
    const logs = []
    let mode = 'auth-expired'
    const configs = bridgesMod.normalizeBridges([{
      id: 'watch-health',
      url: 'https://watch.invalid/mcp',
      enabled: true,
      background: {
        enabled: true,
        ttlSeconds: 300,
        calls: [
          { label: '睡眠', tool: 'get_sleep' },
          { label: '心率', tool: 'get_hr' },
        ],
      },
    }])
    const client = new bridgesMod.StreamableMcpClient(() => configs, (msg) => logs.push(msg), async (_, init) => {
      const { id, method, params } = JSON.parse(init.body)
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} }, { headers: { 'Mcp-Session-Id': 'w-1' } })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0', id,
          result: { tools: ['get_sleep', 'get_hr'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) },
        })
      }
      if (mode === 'auth-expired') {
        return Response.json({
          jsonrpc: '2.0', id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'HTTP 401 session expired Bearer secret-tok-999 /tmp/demo/auth.json' }],
          },
        })
      }
      if (mode === 'empty-error') {
        return Response.json({ jsonrpc: '2.0', id, result: { isError: true, content: [] } })
      }
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `${params.name}=72` }] } })
    }, () => now)

    await client.discoverAll()
    assert.equal(client.statuses()[0].connected, true)

    // All background calls return HTTP 200 with isError: true -> must record sanitized lastError and mark connected: false.
    const snap1 = await client.backgroundSnapshot()
    assert.equal(snap1, null)
    const st1 = client.statuses()[0]
    assert.equal(st1.connected, false)
    assert.match(st1.lastError, /HTTP 401 session expired/)
    assert.doesNotMatch(st1.lastError, /secret-tok-999|\/tmp\/demo/)
    const failLogs1 = logs.filter(l => l.includes('background poll failed'))
    assert.equal(failLogs1.length, 1)
    assert.doesNotMatch(failLogs1[0], /secret-tok-999|\/tmp\/demo/)

    // Repeated poll after backoff with the same error must NOT spam kin.log.
    now += 10_000
    await client.backgroundSnapshot()
    assert.equal(logs.filter(l => l.includes('background poll failed')).length, 1)
    assert.equal(client.statuses()[0].connected, false)

    // Empty isError content falls back to generic Chinese error and logs once on error transition.
    mode = 'empty-error'
    now += 65_000
    await client.backgroundSnapshot()
    assert.equal(client.statuses()[0].connected, false)
    assert.equal(client.statuses()[0].lastError, '外部工具调用失败')
    assert.equal(logs.filter(l => l.includes('background poll failed')).length, 2)

    // Once re-authenticated and polling succeeds -> clears lastError, restores connected: true, logs recovery once.
    mode = 'ok'
    now += 65_000
    const snapOk = await client.backgroundSnapshot()
    assert.ok(snapOk)
    assert.equal(snapOk.items.length, 2)
    assert.equal(client.statuses()[0].connected, true)
    assert.equal(client.statuses()[0].lastError, undefined)
    assert.equal(logs.filter(l => l.includes('background poll recovered')).length, 1)
  })

  it('detects meaningful state changes across polls while ignoring trivial sync-time churn and renders summary changes', async () => {
    let now = 40_000_000
    let homeText = '11:00同步 | 客厅23℃/45% | 客厅此刻0人 | 亮灯:无 | 电视待机'
    let phoneText = '手机在线，电量 82%，2分钟前同步\n数据时间：2026-12-28 11:00:00'
    let failNow = false
    const configs = bridgesMod.normalizeBridges([
      {
        id: 'home',
        url: 'https://home.invalid/mcp',
        enabled: true,
        background: { enabled: true, ttlSeconds: 300, calls: [{ label: '家里状态', tool: 'api', args: { endpoint: 'brief' } }] },
      },
      {
        id: 'phone-status',
        url: 'https://phone.invalid/mcp',
        enabled: true,
        background: { enabled: true, ttlSeconds: 300, calls: [{ label: '手机状态', tool: 'phone_status' }] },
      },
    ])
    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (url, init) => {
      const { id, method } = JSON.parse(init.body)
      if (failNow) throw Error('temporary outage')
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      const text = String(url).includes('home.invalid') ? homeText : phoneText
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } })
    }, () => now)

    // Baseline poll has no changes array.
    const snap1 = await client.backgroundSnapshot()
    assert.ok(snap1)
    assert.equal('changes' in snap1, false)
    assert.doesNotMatch(bridgesMod.renderExternalContextSummary(snap1), /近期状态变化/)

    // Only sync timestamps / sync-age changed -> no meaningful change emitted.
    now += 400_000
    homeText = '11:07同步 | 客厅23℃/45% | 客厅此刻0人 | 亮灯:无 | 电视待机'
    phoneText = '手机在线，电量 82%，9分钟前同步\n数据时间：2026-12-28 11:07:00'
    const snap2 = await client.backgroundSnapshot()
    assert.equal('changes' in snap2, false)

    // Meaningful transitions -> emits concise change highlights without timestamp noise.
    now += 400_000
    homeText = '11:14同步 | 客厅23℃/45% | 客厅此刻1人 | 亮灯:客厅台灯(60%) | 电视待机'
    phoneText = '手机在线，电量 75%，1分钟前同步\n数据时间：2026-12-28 11:14:00'
    const snap3 = await client.backgroundSnapshot()
    assert.ok(Array.isArray(snap3.changes))
    assert.equal(snap3.changes.length, 2)
    assert.match(snap3.changes[0], /家里状态更新：客厅此刻1人 \| 亮灯:客厅台灯\(60%\)/)
    assert.doesNotMatch(snap3.changes[0], /11:14同步/)
    assert.match(snap3.changes[1], /手机状态更新：手机在线，电量 75%/)
    assert.doesNotMatch(snap3.changes[1], /1分钟前同步|数据时间/)
    assert.ok(snap3.changes.every(c => c.length <= 140))

    // Summary renderer includes recent changes cleanly for draft backgroundSummary().
    const rendered = bridgesMod.renderExternalContextSummary(snap3)
    assert.match(rendered, /【近期状态变化】/)
    assert.match(rendered, /客厅台灯\(60%\)/)

    // Cached read within TTL retains the latest changes; next unchanged poll clears them.
    const cached = await client.backgroundSnapshot()
    assert.deepEqual(cached.changes, snap3.changes)

    now += 400_000
    homeText = '11:21同步 | 客厅23℃/45% | 客厅此刻1人 | 亮灯:客厅台灯(60%) | 电视待机'
    phoneText = '手机在线，电量 75%，8分钟前同步\n数据时间：2026-12-28 11:21:00'
    const snap4 = await client.backgroundSnapshot()
    assert.equal('changes' in snap4, false)

    // Stale fallback on failure never emits phantom changes.
    now += 400_000
    failNow = true
    const stale = await client.backgroundSnapshot()
    assert.ok(stale)
    assert.equal('changes' in stale, false)
  })

  it('ignores JSON-quoted volatile timestamps/age keys and preserves per-item baselines across partial poll failures', async () => {
    let now = 50_000_000
    let sleepPayload = JSON.stringify({
      date: '2026-12-28',
      total_min: 420,
      updated_at: '2026-12-28T11:00:00Z',
      fetched_at: '2026-12-28T11:00:01Z',
      age_s: 12,
      meta: { as_of: '2026-12-28T11:00:00Z', checked_at: '11:00', score: 85 },
    })
    let hrPayload = JSON.stringify({
      bpm: 68,
      synced_at: '2026-12-28T11:00:00Z',
      timestamp: 1798426800,
      age_sec: 5,
    })
    let failHr = false
    const configs = bridgesMod.normalizeBridges([{
      id: 'watch-health',
      url: 'https://watch-json.invalid/mcp',
      enabled: true,
      background: {
        enabled: true,
        ttlSeconds: 300,
        calls: [
          { label: '睡眠', tool: 'get_sleep' },
          { label: '心率', tool: 'get_hr' },
        ],
      },
    }])
    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
      const { id, method, params } = JSON.parse(init.body)
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (params.name === 'get_hr') {
        if (failHr) return Response.json({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'transient' }] } })
        return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: hrPayload }] } })
      }
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: sleepPayload }] } })
    }, () => now)

    // Truncated JSON regex fallback also ignores quoted volatile keys.
    assert.equal(
      bridgesMod.normalizeExternalTextForDiff('{"battery":82,"updated_at":"2026-12-28T11:00:00Z","age_s":10,"as_of":"11:00","note":"long…'),
      bridgesMod.normalizeExternalTextForDiff('{"battery":82,"updated_at":"2026-12-28T11:09:00Z","age_s":55,"as_of":"11:09","note":"long…'),
    )

    // Poll 1: baseline established for both items.
    const snap1 = await client.backgroundSnapshot()
    assert.equal(snap1.items.length, 2)
    assert.equal('changes' in snap1, false)

    // Poll 2: only volatile JSON timestamps & age fields tick -> zero false changes.
    now += 400_000
    sleepPayload = JSON.stringify({
      meta: { score: 85, checked_at: '11:07', as_of: '2026-12-28T11:07:00Z' },
      age_s: 44,
      fetched_at: '2026-12-28T11:07:02Z',
      updated_at: '2026-12-28T11:07:00Z',
      total_min: 420,
      date: '2026-12-28',
    })
    hrPayload = JSON.stringify({
      bpm: 68,
      synced_at: '2026-12-28T11:07:00Z',
      timestamp: 1798427220,
      age_sec: 19,
    })
    const snap2 = await client.backgroundSnapshot()
    assert.equal(snap2.items.length, 2)
    assert.equal('changes' in snap2, false)

    // Poll 3: partial failure — get_hr fails while get_sleep succeeds unchanged.
    now += 400_000
    failHr = true
    const snap3 = await client.backgroundSnapshot()
    assert.deepEqual(snap3.items.map(i => i.label), ['睡眠'])
    assert.equal('changes' in snap3, false)

    // Poll 4: get_hr recovers with unchanged bpm (only newer synced_at/timestamp) -> MUST NOT report a false new change!
    now += 400_000
    failHr = false
    hrPayload = JSON.stringify({
      bpm: 68,
      synced_at: '2026-12-28T11:20:00Z',
      timestamp: 1798428000,
      age_sec: 3,
    })
    const snap4 = await client.backgroundSnapshot()
    assert.deepEqual(snap4.items.map(i => i.label), ['睡眠', '心率'])
    assert.equal('changes' in snap4, false)

    // Poll 5: get_hr genuinely changes bpm -> concise diff highlights only bpm=96 without timestamp keys.
    now += 400_000
    hrPayload = JSON.stringify({
      bpm: 96,
      synced_at: '2026-12-28T11:27:00Z',
      timestamp: 1798428420,
      age_sec: 2,
    })
    const snap5 = await client.backgroundSnapshot()
    assert.ok(Array.isArray(snap5.changes))
    assert.equal(snap5.changes.length, 1)
    assert.equal(snap5.changes[0], '心率更新：bpm=96')
  })

  it('enforces strict read-only gate for listReadOnlyBridges and callReadOnlyTool (hiding non-background bridges and blocking mutations/injections)', async () => {
    const called = []
    const configs = bridgesMod.normalizeBridges([
      {
        id: 'home',
        url: 'https://home.invalid/mcp',
        enabled: true,
        background: { enabled: true, ttlSeconds: 300, calls: [{ label: '家里状态', tool: 'api', args: { endpoint: 'brief' } }] },
      },
      {
        id: 'phone-status',
        url: 'https://phone.invalid/mcp',
        enabled: true,
        background: { enabled: true, ttlSeconds: 300, calls: [{ label: '手机状态', tool: 'phone_status' }] },
      },
      {
        id: 'phone-control',
        url: 'https://control.invalid/mcp',
        enabled: true,
      },
      {
        id: 'disabled-bg',
        url: 'https://disabled.invalid/mcp',
        enabled: true,
        background: { enabled: false, ttlSeconds: 300, calls: [{ label: '关闭', tool: 'get_status' }] },
      },
    ])

    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (url, init) => {
      const { id, method, params } = JSON.parse(init.body)
      called.push({ url: String(url), method, name: params?.name, args: params?.arguments })
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list') {
        if (String(url).includes('home.invalid')) {
          return Response.json({
            jsonrpc: '2.0', id,
            result: {
              tools: [
                { name: 'api', description: 'home api set/action/say/brief', inputSchema: { type: 'object', properties: { endpoint: { type: 'string' } } } },
                { name: 'set_light', description: 'mutate light', inputSchema: { type: 'object', properties: {} } },
              ],
            },
          })
        }
        return Response.json({
          jsonrpc: '2.0', id,
          result: {
            tools: [
              { name: 'phone_status', description: 'status', inputSchema: { type: 'object', properties: {} } },
              { name: 'phone_usage', description: 'usage', inputSchema: { type: 'object', properties: {} } },
              { name: 'get_heart_rate', description: 'hr', inputSchema: { type: 'object', properties: {} } },
              { name: 'toy_set', description: 'control toy', inputSchema: { type: 'object', properties: {} } },
              { name: 'toy_stop', description: 'stop toy', inputSchema: { type: 'object', properties: {} } },
              { name: 'login_start', description: 'auth', inputSchema: { type: 'object', properties: {} } },
              { name: 'send_notification', description: 'notify', inputSchema: { type: 'object', properties: {} } },
              { name: 'setBrightness', description: 'camelCase set', inputSchema: { type: 'object', properties: {} } },
            ],
          },
        })
      }
      return Response.json({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: params.name, args: params.arguments }, null, 2) }] },
      })
    })

    // listReadOnlyBridges only touches & exposes background-enabled bridges and filters out mutating tools.
    const listed = await client.listReadOnlyBridges()
    assert.deepEqual(listed.map(b => b.id).sort(), ['home', 'phone-status'])
    assert.equal(called.some(c => c.url.includes('control.invalid') || c.url.includes('disabled.invalid')), false)
    const homeInfo = listed.find(b => b.id === 'home')
    assert.deepEqual(homeInfo.tools.map(t => t.name), ['api'])
    assert.match(homeInfo.tools[0].note, /仅限只读 endpoint/)
    const phoneInfo = listed.find(b => b.id === 'phone-status')
    assert.deepEqual(phoneInfo.tools.map(t => t.name).sort(), ['get_heart_rate', 'phone_status', 'phone_usage'])

    // Rejects non-background and disabled-background bridges without touching network.
    const callsBeforeBlocked = called.filter(c => c.method === 'tools/call').length
    for (const [bridgeId, toolName, args] of [
      ['phone-control', 'toy_set', { level: 5 }],
      ['phone-control', 'phone_status', {}],
      ['disabled-bg', 'get_status', {}],
      ['missing-bridge', 'get_status', {}],
      ['phone-status', 'toy_set', {}],
      ['phone-status', 'toy_stop', {}],
      ['phone-status', 'login_start', {}],
      ['phone-status', 'send_notification', {}],
      ['phone-status', 'setBrightness', { value: 50 }],
      ['phone-status', 'api', { endpoint: 'brief' }],
      ['home', 'set_light', {}],
      ['home', 'api', { endpoint: 'set/客厅台灯', body: { on: false } }],
      ['home', 'api', { endpoint: 'set', body: { device: '灯', properties: { on: true } } }],
      ['home', 'api', { endpoint: 'action/电视', body: { action: 'off' } }],
      ['home', 'api', { endpoint: 'say', body: { text: 'hello' } }],
      ['home', 'api', { endpoint: 'tv', body: { action: 'off' } }],
      ['home', 'api', { endpoint: 'scene/晚安' }],
      ['home', 'api', { endpoint: 'scene', body: { scene: '晚安' } }],
      ['home', 'api', { endpoint: 'status/../set/lamp' }],
      ['home', 'api', { endpoint: 'status/lamp?action=off' }],
      ['home', 'api', { endpoint: 'brief:set' }],
      ['home', 'api', { endpoint: 'status/lamp%2f..%2fset' }],
      ['home', 'api', { endpoint: 'status/set_temp' }],
      ['home', 'api', { endpoint: 'status/   ' }],
      ['home', 'api', { endpoint: 'brief', action: 'toggle' }],
      ['home', 'api', { endpoint: 'brief', args: { x: 1 } }],
      ['home', 'api', { endpoint: 'brief', params: [1] }],
      ['home', 'api', { endpoint: 'brief', value: 1 }],
      ['home', 'api', { endpoint: 'brief', text: 'hi' }],
      ['home', 'api', { endpoint: 'overview', body: { action: 'off' } }],
      ['home', 'api', { endpoint: 'overview', body: { text: 'hi' } }],
      ['home', 'api', { endpoint: 'overview', body: { value: 1 } }],
      ['home', 'api', { endpoint: 'overview', body: { params: [] } }],
      ['home', 'api', { endpoint: 'device/客厅空调', body: { on: true } }],
      ['home', 'api', { endpoint: 'device', body: { device: '../set/lamp' } }],
      ['home', 'api', { endpoint: 'device' }],
    ]) {
      const blocked = await client.callReadOnlyTool(bridgeId, toolName, args)
      assert.equal(blocked.ok, false, `expected blocked for ${bridgeId}/${toolName} ${JSON.stringify(args)}`)
    }
    assert.equal(called.filter(c => c.method === 'tools/call').length, callsBeforeBlocked, 'blocked calls must never hit remote MCP server')

    // Allows legitimate read-only tool calls and home read-only api endpoints.
    for (const [bridgeId, toolName, args] of [
      ['phone-status', 'phone_usage', { days: 1 }],
      ['phone-status', 'get_heart_rate', { start_date: '2026-12-27', end_date: '2026-12-28' }],
      ['home', 'api', { endpoint: 'brief' }],
      ['home', 'api', { endpoint: 'overview', body: { force: false } }],
      ['home', 'api', { endpoint: 'presence', body: { hours: 12 } }],
      ['home', 'api', { endpoint: 'devices', body: { room: '客厅', online_only: true } }],
      ['home', 'api', { endpoint: 'device/客厅空调' }],
      ['home', 'api', { endpoint: 'device', body: { device: '客厅空调' } }],
      ['home', 'api', { endpoint: 'status/bedroom_lamp' }],
      ['home', 'api', { endpoint: 'scenes' }],
      ['home', 'api', { endpoint: 'history', body: { from: '2026-12-27T00:00:00Z' } }],
    ]) {
      const res = await client.callReadOnlyTool(bridgeId, toolName, args)
      assert.equal(res.ok, true, `expected allowed for ${bridgeId}/${toolName} ${JSON.stringify(args)}`)
      assert.ok(res.text.includes(toolName))
    }
  })

  it('never slices structured JSON mid-payload in callReadOnlyTool and rejects oversized or non-JSON {format:"json"} replies', async () => {
    let responseText = ''
    const seenArgs = []
    const configs = bridgesMod.normalizeBridges([{
      id: 'phone',
      url: 'https://phone-json.invalid/mcp',
      enabled: true,
      background: { enabled: true, ttlSeconds: 300, calls: [{ label: '手机状态', tool: 'phone_status' }] },
    }])
    const client = new bridgesMod.StreamableMcpClient(() => configs, () => {}, async (_, init) => {
      const { id, method, params } = JSON.parse(init.body)
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0', id,
          result: {
            tools: [
              { name: 'phone_status', description: 'status', inputSchema: { type: 'object', properties: { format: { type: 'string' } } } },
              { name: 'phone_usage', description: 'usage', inputSchema: { type: 'object', properties: { format: { type: 'string' } } } },
            ],
          },
        })
      }
      seenArgs.push({ name: params.name, args: params.arguments })
      return Response.json({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: responseText }] },
      })
    })

    // 1) Structured JSON larger than the old 12,000-char prose cap is returned intact (never truncated mid-JSON).
    const largeStructured = {
      telemetry_age_sec: 15,
      usage: {
        date: '2026-12-30',
        usage_permission_granted: true,
        total_screen_time_min: 185,
        unlock_count_today: 42,
        top_apps_today: Array.from({ length: 40 }, (_, i) => ({
          label: `SyntheticApp-${i}-` + 'x'.repeat(500),
          minutes: 5 + i,
          category: i % 2 === 0 ? 'work' : 'other',
        })),
      },
    }
    responseText = JSON.stringify(largeStructured, null, 2)
    assert.ok(responseText.length > 20_000)
    const okJson = await client.callReadOnlyTool('phone', 'phone_usage', { format: 'json' })
    assert.equal(okJson.ok, true)
    assert.ok(okJson.text.length > 12_000)
    assert.deepEqual(JSON.parse(okJson.text), largeStructured)
    assert.deepEqual(seenArgs.at(-1), { name: 'phone_usage', args: { format: 'json' } })

    // 2) Structured JSON returned even without explicit {format:"json"} is also never sliced mid-JSON.
    const okImplicit = await client.callReadOnlyTool('phone', 'phone_usage', {})
    assert.equal(okImplicit.ok, true)
    assert.deepEqual(JSON.parse(okImplicit.text), largeStructured)

    // 3) Oversized JSON (> 128 KiB) returns a clean payload-too-large error instead of half-sliced JSON.
    responseText = JSON.stringify({
      telemetry_age_sec: 10,
      usage: { top_apps_today: [{ label: 'A'.repeat(140 * 1024), minutes: 10 }] },
    })
    const tooBig = await client.callReadOnlyTool('phone', 'phone_usage', { format: 'json' })
    assert.equal(tooBig.ok, false)
    assert.equal(tooBig.reason, 'payload-too-large')

    // 4) Legacy Chinese prose returned for a {format:"json"} request is rejected cleanly as invalid-json.
    responseText = '数据时间：2026-12-30 12:00:00（1分钟前同步）\n电量：82% · 未充电'
    const legacyProse = await client.callReadOnlyTool('phone', 'phone_status', { format: 'json' })
    assert.equal(legacyProse.ok, false)
    assert.equal(legacyProse.reason, 'invalid-json')

    // 5) Plain prose without {format:"json"} keeps the 12,000-char text cap cleanly.
    responseText = '普通状态说明：' + '文'.repeat(13_000)
    const plainTrimmed = await client.callReadOnlyTool('phone', 'phone_status', {})
    assert.equal(plainTrimmed.ok, true)
    assert.equal(plainTrimmed.text.length, 12_000)
    assert.ok(plainTrimmed.text.endsWith('…'))
  })
})
