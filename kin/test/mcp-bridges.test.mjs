import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-tmp-mcp-'))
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
                { name: 'private_action', description: 'Owner-only action', inputSchema: { type: 'object', properties: { level: { type: 'integer' } } } },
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
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address()
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    calls,
    close: () => new Promise((r) => server.close(r)),
  }
}

describe('external scoped MCP bridges', () => {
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

  it('enforces owner-private vs all scope rules accurately', () => {
    assert.equal(presetMod.canUseBridge('all', 'person:person_a'), true)
    assert.equal(presetMod.canUseBridge('all', 'person:person_b'), true)
    assert.equal(presetMod.canUseBridge('all', 'group:family'), true)

    assert.equal(presetMod.canUseBridge('owner-private', 'person:person_a'), true)
    assert.equal(presetMod.canUseBridge('owner-private', 'person:person_b'), false)
    assert.equal(presetMod.canUseBridge('owner-private', 'group:family'), false)
    assert.equal(presetMod.canUseBridge('owner-private', undefined), false)
  })

  it('discovers JSON + SSE Streamable HTTP MCP tools, gates declarations by session, and fails closed on unauthorized dispatch', async () => {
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

      const client = new bridgesMod.StreamableMcpClient(() => configs, () => {})
      let includedRegistry = null
      const fakeService = {
        listConfigs: () => configs,
        isActive: (id) => configs.some((b) => b.id === id && b.enabled),
        discoverAll: () => client.discoverAll(false),
        callTool: (bridgeId, toolName, args, signal) => client.callTool(bridgeId, toolName, args, signal),
        onReload: () => () => {},
      }
      const scopes = {
        'sess-owner': { channel: 'wechat', recipient_person_id: 'person:person_a', conversation_key: 'wechat:owner' },
        'sess-other': { channel: 'wechat', recipient_person_id: 'person:person_b', conversation_key: 'wechat:other' },
        'sess-group': { channel: 'wechat', recipient_person_id: 'group:g1', conversation_key: 'wechat:g1' },
      }
      const fakeCtx = {
        kin: { scopeOf: (sid) => scopes[sid] ?? { channel: 'app', recipient_person_id: 'person:person_b', conversation_key: 'unknown' } },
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

      await presetMod.apply(fakeCtx)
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

      // Execute owner-private tool from group session -> fail-closed (rejects) without hitting upstream!
      await assert.rejects(
        () => controlDef.execute({ level: 50 }, { agent: groupScope }),
        /当前对话不能使用这个工具/,
      )
      assert.equal(mock.calls.filter((c) => c.tool === 'private_action').length, 0)

      // Execute owner-private tool from owner private session -> succeeds!
      const allowedOut = await controlDef.execute({ level: 50 }, { agent: ownerScope })
      assert.equal(allowedOut.content[0].text, 'ran:private_action:50')
      assert.equal(mock.calls.filter((c) => c.tool === 'private_action').length, 1)
    } finally {
      await mock.close()
    }
  })

  it('pins self-signed bare-IP TLS certs by SHA-256 and never leaks Bearer token on mismatch', async () => {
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
    await new Promise((r) => tlsServer.listen(0, '127.0.0.1', r))
    const port = tlsServer.address().port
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

  it('strips background polling from owner-private bridges and compacts JSON/empty records cleanly', () => {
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
    // Hard security invariant: owner-private bridges can NEVER run background polling.
    assert.equal(list[1].background, undefined)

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
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const baseUrl = `http://127.0.0.1:${server.address().port}`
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

      const client = new bridgesMod.StreamableMcpClient(() => configs, () => {})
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
