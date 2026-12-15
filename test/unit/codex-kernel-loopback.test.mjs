import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { handleCodexProtocol } from '../../src/lib/protocol/handle-codex.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'
import { createResponsesWsHandler } from '../../src/lib/protocol/responses-ws.mjs'
import { parseSseDataLine } from '../../src/lib/protocol/stream-keepalive.mjs'
import { createSchedulerRuntime, formatNodeKey } from '../../src/lib/scheduler/scheduler-runtime.mjs'
import { SchedulerPoolsRepo } from '../../src/lib/db/repos/scheduler-pools-repo.mjs'
import { StickyRouter } from '../../src/lib/pool/sticky-router.mjs'
import { listVms, waitForSlotDrain } from '../../src/lib/vm/vm-registry.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import {
  callCodexAccountOp,
  callCodexKernel,
  codexKernelHealth,
  describeCodexKernel,
  getSharedCodexAccountHealth,
  importCodexAccountCredential,
  listSharedCodexAccounts,
  resetCodexKernelClientCachesForTests,
  streamCodexKernel,
} from '../../src/lib/transport/codex-kernel-client.mjs'
import {
  ensureSharedCodexKernel,
  reconcileSharedCodexAccounts,
  reconcileSharedCodexAccountsVerified,
  removeSharedCodexAccount,
  resetCodexKernelSupervisorCachesForTests,
  stopSharedCodexKernel,
  upsertSharedCodexAccount,
} from '../../src/lib/transport/codex-kernel-supervisor.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

function resolveBinary(name, envKey = '') {
  const fromEnv = envKey ? String(process.env[envKey] || '').trim() : ''
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv
  const pathCandidate = path.join(REPO_ROOT, 'bin', name)
  return fs.existsSync(pathCandidate) ? pathCandidate : null
}

const KERNEL_BIN = resolveBinary('kin-codex-kernel', 'KIN_CODEX_KERNEL_BIN')
const SCHED_BIN = resolveBinary('kin-scheduler', 'KIN_SCHEDULER_BIN')
const CAN_RUN_LOOPBACK = process.platform === 'linux' && Boolean(KERNEL_BIN) && Boolean(SCHED_BIN)
const CAN_RUN_SHARED_KERNEL = process.platform === 'linux' && Boolean(KERNEL_BIN)

function readBytes(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function spawnKernel({ binPath, configPath, healthExec }) {
  const stderrLines = []
  const proc = spawn(binPath, [configPath], { stdio: ['ignore', 'ignore', 'pipe'] })
  proc.stderr.on('data', (chunk) => {
    stderrLines.push(String(chunk))
    if (stderrLines.length > 40) stderrLines.shift()
  })
  const deadline = Date.now() + 8000
  let lastHealth = null
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`kin-codex-kernel exited early (${proc.exitCode}): ${stderrLines.join('')}`)
    }
    const health = await codexKernelHealth(healthExec, { timeoutMs: 500 })
    lastHealth = health
    if (health?.ok && health?.accounts >= 1) {
      return {
        proc,
        health,
        async stop() {
          if (proc.exitCode !== null) return
          proc.kill('SIGTERM')
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              proc.kill('SIGKILL')
              resolve()
            }, 2000)
            proc.once('exit', () => {
              clearTimeout(timer)
              resolve()
            })
          })
        },
      }
    }
    await new Promise((r) => setTimeout(r, 40))
  }
  proc.kill('SIGKILL')
  throw new Error(`kin-codex-kernel health timed out: ${JSON.stringify(lastHealth)} ${stderrLines.join('')}`)
}

async function readJson(req) {
  const buf = await readBytes(req)
  return JSON.parse(buf.toString('utf8') || '{}')
}

function nextFrame(ws, predicate = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const seen = []
    const timer = setTimeout(
      () => reject(new Error(`ws frame timeout; seen=${JSON.stringify(seen.slice(-5))}`)),
      timeoutMs,
    )
    const onMessage = (data) => {
      const frame = JSON.parse(String(data))
      seen.push(frame.type || frame)
      if (!predicate(frame)) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      resolve(frame)
    }
    ws.on('message', onMessage)
  })
}

function writeLoopbackVm(root, id, token) {
  const runDir = path.join(root, 'vms', id, 'run')
  fs.mkdirSync(runDir, { recursive: true })
  fs.mkdirSync(path.join(root, 'vms', id, 'cli-home'), { recursive: true })
  fs.writeFileSync(path.join(runDir, 'internal.token'), token)
  fs.writeFileSync(
    path.join(root, 'vms', `${id}.json`),
    JSON.stringify({
      id,
      name: id,
      platform: 'openai',
      family: 'codex',
      schedulable: true,
      status: 'running',
      has_token: true,
      max_concurrency: 4,
    }),
  )
  fs.writeFileSync(
    path.join(root, 'vms', id, 'codex-credentials.json'),
    JSON.stringify({
      accounts: [
        { id: `${id}-acc`, access_token: 'loopback-at', refresh_token: 'loopback-rt', chatgpt_account_id: id },
      ],
    }),
  )
  return {
    runDir,
    socketPath: path.join(runDir, 'codex-kernel.sock'),
    configPath: path.join(runDir, 'codex-kernel.json'),
    credPath: path.join(root, 'vms', id, 'codex-credentials.json'),
    healthExec: {
      vmId: id,
      homeDir: path.join(root, 'vms', id, 'cli-home'),
      vm: { id },
    },
  }
}

let sharedRoot = null
let sharedSched = null
let activeRoot = null
let db = null

before(async () => {
  if (!CAN_RUN_LOOPBACK) return
  sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-loopback-sched-'))
  sharedSched = createSchedulerRuntime({
    cfg: { paths: { data: sharedRoot, project: sharedRoot } },
    getVms: () => (activeRoot && fs.existsSync(activeRoot) ? listVms(activeRoot) : []),
    getDb: () => db,
    getRoutingConfig: () => ({}),
    telemetryIntervalMs: 0,
    clientOptions: {
      binPath: SCHED_BIN,
      socketPath: path.join(sharedRoot, 'run', 'scheduler.sock'),
      tokenPath: path.join(sharedRoot, 'run', 'scheduler.token'),
      capFile: path.join(sharedRoot, 'run', 'scheduler.cap.json'),
      manageProcess: true,
    },
  })
  await sharedSched.start({ waitMs: 5000, startLoops: false })
})

after(async () => {
  resetCodexKernelClientCachesForTests()
  if (sharedSched) await sharedSched.shutdown({ drain: false, stopProcess: true })
  db?.close()
  if (sharedRoot) fs.rmSync(sharedRoot, { recursive: true, force: true })
})

test('real bin/kin-codex-kernel loopback: HTTP zstd, UDS packed + restart 409 miss recovery, WS permessage-deflate + ws_replay + /interrupt', {
  skip: CAN_RUN_LOOPBACK ? false : 'Linux + compiled bin/kin-codex-kernel & bin/kin-scheduler required',
}, async (t) => {
  const httpSeen = []
  const wsConnections = []
  const wsReceivedMessages = []
  let quotaRefusals = 0
  const heldMemory = Promise.withResolvers()
  const releaseMemory = Promise.withResolvers()
  const finishStream = Promise.withResolvers()
  const heldChat = Promise.withResolvers()
  const releaseChat = Promise.withResolvers()

  // Fake local OpenAI upstream supporting HTTP+zstd AND WebSocket+permessage-deflate
  const upstream = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/backend-api/codex/responses') {
      const raw = await readBytes(req)
      const encoding = String(req.headers['content-encoding'] || '').toLowerCase()
      const bodyBuf = encoding === 'zstd' ? zlib.zstdDecompressSync(raw) : raw
      const parsed = JSON.parse(bodyBuf.toString('utf8'))
      const idx = httpSeen.length + 1
      httpSeen.push({ encoding, parsed, userAgent: String(req.headers['user-agent'] || '') })

      const sse = [
        `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: `resp_http_${idx}`, output: [] } })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: `msg_${idx}`, output_index: 0, content_index: 0, delta: `http-${idx}` })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: `resp_http_${idx}`,
            object: 'response',
            status: 'completed',
            model: parsed.model || 'gpt-5.4',
            output: [
              {
                type: 'message',
                id: `msg_${idx}`,
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: `http-${idx}` }],
              },
            ],
            usage: { input_tokens: 10 + idx, output_tokens: 3, total_tokens: 13 + idx },
          },
        })}\n\n`,
      ].join('')

      const acceptsZstd = String(req.headers['accept-encoding'] || '').includes('zstd')
      const outHeaders = { 'content-type': 'text/event-stream; charset=utf-8' }
      let outBody = Buffer.from(sse, 'utf8')
      if (acceptsZstd) {
        outHeaders['content-encoding'] = 'zstd'
        outBody = zlib.zstdCompressSync(outBody)
      }
      res.writeHead(200, outHeaders)
      res.end(outBody)
      return
    }
    res.writeHead(404)
    res.end()
  })

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true })
  upstream.on('upgrade', (req, socket, head) => {
    if (req.url !== '/backend-api/codex/responses') {
      socket.destroy()
      return
    }
    wsConnections.push({
      url: req.url,
      ext: String(req.headers['sec-websocket-extensions'] || ''),
      sessionId: String(req.headers['session-id'] || ''),
    })
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', async (data) => {
        const msg = JSON.parse(String(data))
        wsReceivedMessages.push(msg)

        if (msg.type === 'response.create') {
          const turnNum = wsReceivedMessages.filter((m) => m.type === 'response.create').length
          const textInput = JSON.stringify(msg.input || [])
          if (msg.previous_response_id && textInput.includes('reject persisted context')) {
            ws.send(
              JSON.stringify({
                type: 'error',
                status: 400,
                error: {
                  type: 'invalid_request_error',
                  code: 'unsupported_persisted_item_context',
                  param: 'previous_response_id',
                  message: 'Persisted response contains state that Rustponses cannot replay.',
                },
              }),
            )
            return
          }
          if (textInput.includes('first-event quota') && quotaRefusals++ === 0) {
            ws.send(
              JSON.stringify({
                type: 'error',
                error: { type: 'usage_limit_reached', message: 'The usage limit has been reached' },
              }),
            )
            return
          }
          if (textInput.includes('hold memory job')) {
            heldMemory.resolve()
            await releaseMemory.promise
          }
          if (textInput.includes('hold branch A')) {
            heldChat.resolve()
            await releaseChat.promise
          }
          if (textInput.includes('interrupt-me')) {
            const respId = 'resp_ws_interrupt'
            ws.send(JSON.stringify({ type: 'response.created', response: { id: respId, output: [] } }))
            ws.send(
              JSON.stringify({
                type: 'response.output_text.delta',
                item_id: 'msg_int',
                output_index: 0,
                content_index: 0,
                delta: 'partial-',
              }),
            )
            return
          }

          const respId = `resp_ws_${turnNum}`
          const replyText = `ws-reply-${turnNum}`
          const output = textInput.includes('rich codex output')
            ? [
                {
                  type: 'reasoning',
                  id: `rs_ws_${turnNum}`,
                  encrypted_content: `enc_${turnNum}`,
                  summary: [],
                  content: [],
                  metadata: { turn_id: `turn_${turnNum}` },
                  internal_chat_message_metadata_passthrough: { create_time: 100 + turnNum },
                },
                {
                  type: 'message',
                  id: `msg_ws_${turnNum}`,
                  role: 'assistant',
                  status: 'completed',
                  metadata: { turn_id: `turn_${turnNum}` },
                  internal_chat_message_metadata_passthrough: { content_token_count: 5 },
                  content: [{ type: 'output_text', text: replyText, annotations: [], logprobs: [] }],
                },
                ...(textInput.includes('rich-turn-1')
                  ? [
                      {
                        type: 'function_call',
                        id: `fc_ws_${turnNum}`,
                        call_id: `call_ws_${turnNum}`,
                        name: 'read_file',
                        arguments: '{"file_path": "a.txt", "line": 1}',
                        status: 'completed',
                        metadata: { turn_id: `turn_${turnNum}` },
                        internal_chat_message_metadata_passthrough: { create_time: 101 + turnNum },
                      },
                    ]
                  : []),
              ]
            : [
                {
                  type: 'message',
                  id: `msg_ws_${turnNum}`,
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: replyText }],
                },
              ]
          ws.send(JSON.stringify({ type: 'response.created', response: { id: respId, output: [] } }))
          for (const [oi, item] of output.entries()) {
            ws.send(JSON.stringify({ type: 'response.output_item.done', output_index: oi, item }))
          }
          if (textInput.includes('stream across drain')) await finishStream.promise
          ws.send(
            JSON.stringify({
              type: 'response.completed',
              response: {
                id: respId,
                object: 'response',
                status: 'completed',
                model: msg.model || 'gpt-5.4',
                output,
                usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 },
              },
            }),
          )
        } else if (msg.type === 'response.interrupt') {
          const partialItem = {
            type: 'message',
            id: 'msg_int',
            role: 'assistant',
            status: 'incomplete',
            content: [{ type: 'output_text', text: 'partial-' }],
          }
          ws.send(
            JSON.stringify({
              type: 'response.interrupt.accepted',
              previous_response_id: 'resp_ws_interrupt',
              mode: 'discard_partial_items',
            }),
          )
          ws.send(
            JSON.stringify({
              type: 'response.incomplete',
              response: {
                id: 'resp_ws_interrupt',
                object: 'response',
                status: 'incomplete',
                incomplete_details: { reason: 'interrupted' },
                model: 'gpt-5.4',
                output: [partialItem],
                usage: { input_tokens: 25, output_tokens: 2, total_tokens: 27 },
              },
            }),
          )
        }
      })
    })
  })

  const upstreamSockets = new Set()
  upstream.on('connection', (s) => {
    upstreamSockets.add(s)
    s.once('close', () => upstreamSockets.delete(s))
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    upstream.closeAllConnections?.()
    for (const s of upstreamSockets) s.destroy()
    await Promise.race([
      new Promise((resolve) => upstream.close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 250)),
    ])
  })
  const { port: upstreamPort } = upstream.address()
  const baseUrl = `http://127.0.0.1:${upstreamPort}/backend-api/codex`

  // Part 1: HTTP+zstd + UDS packed + real kernel-restart 409 miss recovery
  const rootHttp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-loopback-http-'))
  t.after(() => fs.rmSync(rootHttp, { recursive: true, force: true }))
  const tokenHttp = 'tok-loop-http'
  const vmHttp = writeLoopbackVm(rootHttp, 'gpt-loop', tokenHttp)
  fs.writeFileSync(
    vmHttp.configPath,
    JSON.stringify({
      vm_id: 'gpt-loop',
      device_id: '0f3c2b1a-1111-4222-8333-444455556666',
      socket_path: vmHttp.socketPath,
      credential_path: vmHttp.credPath,
      proxy_url: '',
      proxy_required: false,
      internal_token: tokenHttp,
      upstream_transport: 'http',
      max_request_bytes: 33554432,
      test_endpoints: true,
      chatgpt_base_url: baseUrl,
      oauth_token_url: `${baseUrl}/oauth/token`,
    }),
  )

  let kernelHttp = await spawnKernel({
    binPath: KERNEL_BIN,
    configPath: vmHttp.configPath,
    healthExec: vmHttp.healthExec,
  })
  t.after(() => kernelHttp?.stop())

  fs.writeFileSync(
    path.join(rootHttp, 'routing.json'),
    JSON.stringify({
      pool: { fallback_wait_timeout_ms: 3000 },
      codex: {
        upstream_transport: 'http',
        clients: { openai_compatible: 'allow', official_codex: 'allow', unknown: 'allow' },
        protocols: {
          'openai.responses': { enabled: true, mode: 'native' },
          'openai.chat': { enabled: true, mode: 'convert' },
        },
      },
    }),
  )
  activeRoot = rootHttp
  await sharedSched.syncConfigNow('loopback_http')
  await sharedSched.pushTelemetryNow()
  await sharedSched.unrestNode(formatNodeKey('codex_vm', 'gpt-loop')).catch(() => {})

  const runHttpTurn = async (input, codexOverrides = {}) => {
    const logBag = {}
    const headerMap = {}
    const chunks = []
    const res = {
      statusCode: 0,
      headersSent: false,
      body: null,
      setHeader(k, v) {
        headerMap[String(k).toLowerCase()] = v
      },
      write(chunk) {
        chunks.push(chunk)
      },
      end() {},
    }
    await handleCodexProtocol({
      req: { headers: {}, apiKeyKind: 'master' },
      res,
      protocol: 'openai.responses',
      ctx: { body: { model: 'gpt-5.4', stream: false, input } },
      inbound: { model: 'gpt-5.4', stream: false, input },
      logBag,
      stats: { errors: 0, requests: 0, by_route: {} },
      json(_res, status, body) {
        res.statusCode = status
        res.body = body
      },
      writeSSEHeaders() {
        res.statusCode = 200
        res.headersSent = true
      },
      projectRoot: rootHttp,
      cfg: {
        limits: { upstream_timeout_ms: 5000, stream_idle_timeout_ms: 5000 },
      },
      routing: {
        codex: {
          upstream_transport: 'http',
          clients: { openai_compatible: 'allow', official_codex: 'allow', unknown: 'allow' },
          protocols: {
            'openai.responses': { enabled: true, mode: 'native' },
            'openai.chat': { enabled: true, mode: 'convert' },
          },
          ...codexOverrides,
        },
      },
      schedulerRuntime: sharedSched,
      ops: {
        writeCodexKernelConfig() {},
        ensureCodexKernel: async () => ({
          ok: true,
          socketPath: vmHttp.socketPath,
          token: tokenHttp,
          health: kernelHttp.health,
        }),
      },
    })
    return { res, logBag, headerMap }
  }

  const baseMessages = Array.from({ length: 12 }, (_, i) => ({
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: `turn-context-item-${i}-` + 'p'.repeat(30) }],
  }))

  const h1 = await runHttpTurn(baseMessages)
  assert.equal(h1.res.statusCode, 200)
  assert.equal(h1.res.body?.id, 'resp_http_1')
  assert.equal(httpSeen[0].encoding, 'zstd')
  const hasPacked =
    kernelHttp.health?.uds_packed_v1 === true || kernelHttp.health?.capabilities?.includes('uds_packed_v1') === true
  const h1Timing = h1.logBag.hop_meta?.codex_vm_timing?.attempts?.[0]
  assert.equal(h1Timing?.uds_packed?.endpoint, hasPacked ? '/internal/v1/codex/responses/packed' : undefined)
  if (hasPacked) {
    assert.match(httpSeen[0].userAgent, /^codex-tui\//, 'default auto UA must use kernel built-in identity')
    assert.equal(h1Timing?.uds_packed?.stored, true)
    assert.equal(h1Timing?.upstream?.transport, 'http')
  }
  assert.equal(h1.headerMap['x-tap-turn-timing'], undefined)

  const h2Messages = [
    ...baseMessages,
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn-2-delta' }] },
  ]
  const h2 = await runHttpTurn(h2Messages, { user_agent: 'custom-codex/0.160.0 (linux x86_64)' })
  assert.equal(h2.res.statusCode, 200)
  assert.equal(h2.res.body?.id, 'resp_http_2')
  assert.equal(httpSeen[1].userAgent, 'custom-codex/0.160.0 (linux x86_64)', 'manual UA must override built-in')
  assert.equal(h2.logBag.hop_meta?.codex_vm_timing?.attempts?.[0]?.uds_packed?.delta, hasPacked ? true : undefined)

  // Kill and restart real kernel ELF so UDS base cache in kernel is wiped, while Node still remembers base!
  await kernelHttp.stop()
  kernelHttp = await spawnKernel({
    binPath: KERNEL_BIN,
    configPath: vmHttp.configPath,
    healthExec: vmHttp.healthExec,
  })

  const h3 = await runHttpTurn([
    ...h2Messages,
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn-3-after-restart' }] },
  ])
  assert.equal(h3.res.statusCode, 200)
  assert.equal(h3.res.body?.id, 'resp_http_3')
  if (hasPacked) {
    assert.match(httpSeen[2].userAgent, /^codex-tui\//, 'returning to auto UA must restore kernel built-in identity')
  }
  assert.equal(
    h3.logBag.hop_meta?.codex_vm_timing?.attempts?.[0]?.uds_packed?.cacheMissRetried,
    hasPacked ? true : undefined,
  )
  assert.equal(httpSeen.length, 3, '409 UDS miss retry must happen locally without double-sending to upstream')
  await kernelHttp.stop()
  kernelHttp = null

  if (!hasPacked) {
    t.diagnostic(
      'Pinned kernel has the legacy ABI. HTTP fallback verified; newer wire features use mock-kernel contract tests.',
    )
    return
  }

  // Part 2: Real WebSocket permessage-deflate + ws_replay delta + live /internal/v1/interrupt + timing
  resetCodexKernelClientCachesForTests()
  const rootWs = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-loopback-ws-'))
  t.after(() => fs.rmSync(rootWs, { recursive: true, force: true }))
  const tokenWs = 'tok-loop-ws'
  const vmWs = writeLoopbackVm(rootWs, 'gpt-loop-ws', tokenWs)
  fs.writeFileSync(
    vmWs.configPath,
    JSON.stringify({
      vm_id: 'gpt-loop-ws',
      device_id: '1f3c2b1a-1111-4222-8333-444455556666',
      socket_path: vmWs.socketPath,
      credential_path: vmWs.credPath,
      proxy_url: '',
      proxy_required: false,
      internal_token: tokenWs,
      upstream_transport: 'prefer_websocket',
      max_request_bytes: 33554432,
      test_endpoints: true,
      chatgpt_base_url: baseUrl,
      oauth_token_url: `${baseUrl}/oauth/token`,
    }),
  )

  const kernelWs = await spawnKernel({
    binPath: KERNEL_BIN,
    configPath: vmWs.configPath,
    healthExec: vmWs.healthExec,
  })
  t.after(() => kernelWs.stop())

  const wsRouting = {
    websocket: { enabled: true },
    sticky: { enabled: true, outbound_session: 'passthrough' },
    pool: { fallback_wait_timeout_ms: 3000 },
    codex: {
      websocket: { enabled: true },
      upstream_transport: 'prefer_websocket',
      clients: { openai_compatible: 'allow', official_codex: 'allow', unknown: 'allow' },
      protocols: {
        'openai.responses': { enabled: true, mode: 'native' },
        'openai.chat': { enabled: true, mode: 'convert' },
      },
    },
  }
  fs.mkdirSync(path.join(rootWs, 'data'), { recursive: true })
  const pgWs = await openTestDatabase({ global: true, prefix: 'kin_codex_loopback' })
  const stickyRouter = new StickyRouter({
    db: pgWs.db,
    dataDir: path.join(rootWs, 'data'),
    config: wsRouting,
  })
  db = pgWs.db
  t.after(async () => {
    db = null
    await pgWs.close()
  })
  const wsRoutingPath = path.join(rootWs, 'routing.json')
  fs.writeFileSync(wsRoutingPath, JSON.stringify(wsRouting))
  const poolsRepo = new SchedulerPoolsRepo(db)
  const pool = poolsRepo.insert({
    id: 'pool-a',
    slug: 'alpha',
    name: 'Alpha',
    provider_scope: 'openai',
    session_queue_timeout_ms: 1000,
  })
  const otherPool = poolsRepo.insert({ id: 'pool-b', slug: 'beta', name: 'Beta', provider_scope: 'openai' })
  for (const id of [pool.id, otherPool.id]) {
    poolsRepo.setMembers(id, [{ node_id: 'gpt-loop-ws', node_type: 'codex_vm' }])
  }
  activeRoot = rootWs
  await sharedSched.syncConfigNow('loopback_ws')
  await sharedSched.pushTelemetryNow()
  await sharedSched.unrestNode(formatNodeKey('codex_vm', 'gpt-loop-ws')).catch(() => {})

  const readyByVm = new Map([
    ['gpt-loop-ws', { ok: true, socketPath: vmWs.socketPath, token: tokenWs, health: kernelWs.health }],
  ])
  const finishBags = []
  let lastKernelEnvelope
  const { handleProtocol } = createHandleProtocol({
    poolsRepo,
    json(res, status, body) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    },
    writeSSEHeaders(res) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
    },
    readBody: readJson,
    requireAuth(req) {
      req.apiKeyKind = 'master'
      return true
    },
    schedulerRuntime: sharedSched,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 4 * 1024 * 1024, upstream_timeout_ms: 30_000, stream_idle_timeout_ms: 30_000 },
      paths: { data: rootWs, project: rootWs },
    },
    requestLog: {
      start: () => ({ request_id: `loop-ws-${finishBags.length + 1}`, t0: Date.now() }),
      finish(_ctx, bag) {
        finishBags.push(bag)
      },
    },
    stickyRouter,
    accountQuota: { sessions: null, ingestHeaders: () => {} },
    apiKeyStore: { acquire: () => ({ ok: true }), recordUsage() {}, release() {} },
    apiScheduler: {},
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {} },
    routingConfigPath: wsRoutingPath,
    routingConfig: wsRouting,
    groupsRepo: { rateMultiplier: () => 1 },
    codexOps: {
      streamCodexKernel(args) {
        lastKernelEnvelope = args.envelope
        return streamCodexKernel(args)
      },
      writeCodexKernelConfig() {},
      ensureCodexKernel: async (exec) => readyByVm.get(exec.vmId),
    },
  })

  const wsHandler = createResponsesWsHandler({
    handleProtocol,
    requireAuth(req) {
      req.apiKeyKind = 'master'
      return true
    },
    json(res, status, body) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    },
    getRouting: () => wsRouting,
  })

  const gwServer = http.createServer((req, res) => {
    const protocol = req.url === '/v1/chat/completions' ? 'openai.chat' : 'openai.responses'
    return handleProtocol(req, res, protocol, req.url)
  })
  const gwSockets = new Set()
  gwServer.on('connection', (s) => {
    gwSockets.add(s)
    s.once('close', () => gwSockets.delete(s))
  })
  gwServer.on('upgrade', (req, socket, head) => {
    if (!wsHandler.handleUpgrade(req, socket, head)) socket.destroy()
  })
  await new Promise((resolve) => gwServer.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    gwServer.closeAllConnections?.()
    for (const s of gwSockets) s.destroy()
    await Promise.race([
      new Promise((resolve) => gwServer.close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 250)),
    ])
  })
  const gwPort = gwServer.address().port

  const clientWs = new WebSocket(`ws://127.0.0.1:${gwPort}/v1/responses`, {
    headers: { 'x-session-id': 'ws-loop-session-1' },
  })
  await new Promise((resolve, reject) => {
    clientWs.once('open', resolve)
    clientWs.once('error', reject)
  })
  t.after(() => clientWs.terminate())

  // WS Turn 1
  const c1Done = nextFrame(clientWs, (f) => f.type === 'response.completed')
  clientWs.send(
    JSON.stringify({
      type: 'response.create',
      model: 'gpt-5.4',
      prompt_cache_key: 'ws-loop-session-1',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ws-turn-1' }] }],
    }),
  )
  const f1 = await c1Done
  assert.equal(f1.response.id, 'resp_ws_1')
  assert.match(wsConnections[0]?.ext || '', /permessage-deflate/)

  // WS Turn 2 with previous_response_id -> kernel should send incremental previous_response_id over pooled WS!
  const c2Done = nextFrame(clientWs, (f) => f.type === 'response.completed')
  clientWs.send(
    JSON.stringify({
      type: 'response.create',
      model: 'gpt-5.4',
      previous_response_id: 'resp_ws_1',
      prompt_cache_key: 'ws-loop-session-1',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ws-turn-2' }] }],
    }),
  )
  const f2 = await c2Done
  assert.equal(f2.response.id, 'resp_ws_2')
  assert.equal(wsConnections.length, 1, 'upstream WebSocket connection must be reused across turns')
  const upstreamTurn2Msg = wsReceivedMessages.find(
    (m) => m.type === 'response.create' && m.previous_response_id === 'resp_ws_1',
  )
  assert.ok(upstreamTurn2Msg, 'kin-codex-kernel ws_replay must send incremental previous_response_id delta')
  assert.equal(upstreamTurn2Msg.input.length, 1)

  // WS Turn 3: live response.interrupt forwarded to POST /internal/v1/interrupt -> response.incomplete
  const c3Created = nextFrame(clientWs, (f) => f.type === 'response.created' && f.response?.id === 'resp_ws_interrupt')
  clientWs.send(
    JSON.stringify({
      type: 'response.create',
      model: 'gpt-5.4',
      prompt_cache_key: 'ws-loop-session-1',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'interrupt-me' }] }],
    }),
  )
  await c3Created

  const intAccepted = nextFrame(clientWs, (f) => f.type === 'response.interrupt.accepted')
  const intIncomplete = nextFrame(clientWs, (f) => f.type === 'response.incomplete')
  clientWs.send(JSON.stringify({ type: 'response.interrupt', previous_response_id: 'resp_ws_interrupt' }))
  const acc = await intAccepted
  const inc = await intIncomplete
  assert.equal(acc.previous_response_id, 'resp_ws_interrupt')
  assert.equal(inc.response?.incomplete_details?.reason, 'interrupted')
  assert.ok(
    wsReceivedMessages.some((m) => m.type === 'response.interrupt'),
    'upstream WS must receive forwarded response.interrupt from POST /internal/v1/interrupt',
  )

  await new Promise((r) => setTimeout(r, 80))
  assert.ok(finishBags.length >= 3)
  assert.equal(finishBags[0].hop_meta?.codex_vm_timing?.attempts?.[0]?.upstream?.transport, 'websocket')
  const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  await t.test('HTTP image history uses verified WS prefixes and survives disconnects', async (t) => {
    // Separate HTTP POSTs share only an explicit session and the completed prefix.
    let httpTurnNumber = 0
    async function httpImageTurn(
      input,
      extraHeaders = {},
      { stream = false, path = '/v1/responses', model = 'gpt-5.4', reasoning } = {},
    ) {
      const turn = String(++httpTurnNumber)
      const response = await fetch(`http://127.0.0.1:${gwPort}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'session-id': 'http-image-session',
          'x-client-request-id': turn,
          'x-codex-turn-metadata': JSON.stringify({ turn_id: turn }),
          'x-codex-turn-state': turn,
          'x-codex-window-id': 'image-window',
          ...extraHeaders,
        },
        body: JSON.stringify({ model, reasoning, stream, store: false, input }),
      })
      assert.equal(response.status, 200)
      if (stream) {
        assert.match(response.headers.get('content-type'), /^text\/event-stream\b/)
        const events = (await response.text()).split('\n').map(parseSseDataLine).filter(Boolean)
        assert.equal(events[0]?.type, 'response.created')
        assert.equal(events.at(-1)?.type, 'response.completed')
        return events.at(-1).response
      }
      return response.json()
    }
    const opening = user('image opening')
    opening.content.push({
      type: 'input_image',
      image_url: 'data:image/png;base64,' + Buffer.alloc(768 * 1024, 73).toString('base64'),
    })
    const firstHttp = await httpImageTurn([opening])
    const fullBytes = Buffer.byteLength(JSON.stringify(wsReceivedMessages.at(-1)))
    const delta = user('continue')
    const history = [opening, ...firstHttp.output, delta]
    const secondHttp = await httpImageTurn(history)
    assert.equal(wsReceivedMessages.at(-1).previous_response_id, firstHttp.id)
    assert.deepEqual(wsReceivedMessages.at(-1).input, [delta])
    assert.equal(finishBags.at(-1).hop_meta.codex_history.prefix_matched, true)
    const deltaBytes = Buffer.byteLength(JSON.stringify(wsReceivedMessages.at(-1)))
    assert.ok(fullBytes > 1024 * 1024 && deltaBytes < 2048)
    t.diagnostic(`HTTP replay upstream JSON: ${fullBytes} -> ${deltaBytes} bytes`)

    for (const socket of wss.clients) socket.terminate()
    const reconnect = [...history, ...secondHttp.output, user('after disconnect')]
    const beforeReconnect = wsReceivedMessages.length
    const thirdHttp = await httpImageTurn(reconnect)
    assert.equal(wsReceivedMessages.length, beforeReconnect + 1)
    assert.equal(wsReceivedMessages.at(-1).previous_response_id, undefined)
    assert.deepEqual(wsReceivedMessages.at(-1).input, reconnect)

    // Omitting completed status (as codex-tui / deepseek-harness do) still reconciles and hits incrementally.
    const tuiOutput = thirdHttp.output.map(({ status, ...rest }) => rest)
    const stripped = [...reconnect, ...tuiOutput, user('status omitted')]
    const fourthHttp = await httpImageTurn(stripped)
    assert.equal(finishBags.at(-1).hop_meta.codex_history.prefix_matched, true)
    assert.equal(wsReceivedMessages.at(-1).previous_response_id, thirdHttp.id)
    assert.deepEqual(wsReceivedMessages.at(-1).input, [user('status omitted')])

    // Actually editing historical assistant content misses and sends full history.
    const edited = [
      ...stripped,
      ...fourthHttp.output.map((item) => ({ ...item, content: [{ type: 'output_text', text: 'edited' }] })),
      user('edited turn'),
    ]
    await httpImageTurn(edited)
    assert.equal(finishBags.at(-1).hop_meta.codex_history.prefix_matched, false)
    assert.deepEqual(wsReceivedMessages.at(-1).input, edited)
    const branch = [opening, user('different branch')]
    await httpImageTurn(branch)
    assert.deepEqual(wsReceivedMessages.at(-1).input, branch)
    const lastBranch = await httpImageTurn([user('window test')])
    const changedWindow = [user('window test'), ...lastBranch.output, delta]
    await httpImageTurn(changedWindow, { 'x-codex-window-id': 'another-window' })
    assert.equal(finishBags.at(-1).hop_meta.codex_history.prefix_matched, false)
    assert.deepEqual(wsReceivedMessages.at(-1).input, changedWindow)
    const disabledInput = [user('disabled receipt test')]
    const seed = await httpImageTurn(disabledInput)
    const previousFlag = process.env.VM2API_CODEX_HTTP_WS_REPLAY
    try {
      process.env.VM2API_CODEX_HTTP_WS_REPLAY = '0'
      const full = [...disabledInput, ...seed.output, delta]
      await httpImageTurn(full)
      assert.equal(finishBags.at(-1).hop_meta.codex_history, undefined)
      assert.deepEqual(lastKernelEnvelope.body.input, full)
      assert.equal(lastKernelEnvelope.options.ws_replay, undefined)
      // The kernel can reuse the preceding turn on its own WebSocket.
      const wire = wsReceivedMessages.at(-1)
      if (wire.previous_response_id) {
        assert.equal(wire.previous_response_id, seed.id)
        assert.deepEqual(wire.input, [delta])
      } else {
        assert.deepEqual(wire.input, full)
      }
    } finally {
      if (previousFlag === undefined) delete process.env.VM2API_CODEX_HTTP_WS_REPLAY
      else process.env.VM2API_CODEX_HTTP_WS_REPLAY = previousFlag
    }
    await t.test('the kernel sends replayed function pairs without incompatible item IDs', async () => {
      const call = { type: 'function_call', name: 'lookup', arguments: '{}', call_id: 'call_lookup' }
      const result = { type: 'function_call_output', call_id: call.call_id, output: 'Found' }
      const history = [user('lookup'), { ...call, id: 'item_lookup' }, { ...result, id: 'item_result' }]
      await httpImageTurn(history, { 'session-id': 'replay-function-ids' })
      assert.deepEqual(wsReceivedMessages.at(-1).input, [history[0], call, result])
    })
    await t.test(
      'replays the full input once when the kernel auto-increment hits unsupported persisted context',
      async () => {
        const headers = { 'session-id': 'persisted-context' }
        const options = { stream: true, model: 'gpt-6.3-astra', reasoning: { effort: 'ultra' } }
        const initial = [user('start'), { type: 'reasoning', summary: [] }, user('rich codex output rich-turn-1')]
        const first = await httpImageTurn(initial, headers, options)
        const call = first.output.find((item) => item.type === 'function_call')
        const result = { type: 'function_call_output', call_id: call.call_id, output: 'reject persisted context' }
        const before = wsReceivedMessages.length
        await httpImageTurn([...initial, ...first.output, result], headers, options)
        assert.equal(wsReceivedMessages.length, before + 2)
        const [incremental, full] = wsReceivedMessages.slice(before)
        for (const turn of [incremental, full]) {
          assert.equal(turn.model, options.model)
          assert.equal(turn.reasoning.effort, 'ultra')
        }
        assert.equal(incremental.previous_response_id, first.id)
        assert.deepEqual(incremental.input, [result])
        assert.equal(full.previous_response_id, undefined)
        assert.deepEqual(
          full.input.map((i) => i.type),
          [...initial, ...first.output, result].map((i) => i.type),
        )
        assert.equal(full.input.at(-2).call_id, result.call_id)
        assert.deepEqual(full.input.at(-1), result)
        assert.deepEqual(lastKernelEnvelope.options.ws_replay, {})
        assert.deepEqual(
          finishBags.at(-1).hop_meta.codex_vm_timing.attempts.map((a) => a.upstream.request_mode),
          ['incremental', 'full'],
        )
      },
    )
    for (const path of ['/v1/responses', '/responses']) {
      await t.test(`two SSE image turns over ${path}`, async () => {
        const headers = { 'session-id': `sse-image${path.replaceAll('/', '-')}` }
        const options = { stream: true, path }
        const before = wsReceivedMessages.length
        const first = await httpImageTurn([opening], headers, options)
        assert.deepEqual(wsReceivedMessages.at(-1).input, [opening])
        assert.ok(first.id && first.output.length)
        const second = await httpImageTurn([opening, ...first.output, delta], headers, options)
        assert.notEqual(second.id, first.id)
        assert.equal(wsReceivedMessages.length, before + 2)
        assert.equal(wsReceivedMessages.at(-1).previous_response_id, first.id)
        assert.deepEqual(wsReceivedMessages.at(-1).input, [delta])
      })
    }

    await t.test(
      '3-turn Codex Desktop additional_tools + stripped rich outputs hit kernel incremental over SSE',
      async () => {
        const headers = { 'session-id': 'codex-desktop-rich-session', 'x-codex-window-id': 'desktop-win:0' }
        const addTools = {
          type: 'additional_tools',
          role: 'developer',
          id: 'at_desktop_1',
          tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
        }
        const imgUser = user('rich codex output rich-turn-1')
        imgUser.content.push({
          type: 'input_image',
          image_url: 'data:image/png;base64,' + Buffer.alloc(768 * 1024, 65).toString('base64'),
        })
        const stripEchoed = (items) =>
          items.map((item) => {
            const copy = { ...item }
            delete copy.internal_chat_message_metadata_passthrough
            delete copy.metadata
            delete copy.status
            if (copy.type === 'reasoning') delete copy.content
            if (copy.type === 'message' && Array.isArray(copy.content)) {
              copy.content = copy.content.map(({ annotations, logprobs, ...rest }) => rest)
            }
            if (copy.type === 'function_call' && typeof copy.arguments === 'string') {
              copy.arguments = JSON.stringify(JSON.parse(copy.arguments))
            }
            return copy
          })

        const t1 = await httpImageTurn([addTools, imgUser], headers, { stream: true })
        assert.equal(finishBags.at(-1).hop_meta.codex_history.prefix_matched, false)
        assert.equal(t1.output.length, 3)
        const fcCallId = t1.output.find((item) => item.type === 'function_call').call_id

        const toolOut = { type: 'function_call_output', call_id: fcCallId, output: 'rich codex output next' }
        const t2Echoed = stripEchoed(t1.output)
        const t2Input = [addTools, imgUser, ...t2Echoed, toolOut]
        const t2 = await httpImageTurn(t2Input, headers, { stream: true })
        assert.equal(finishBags.at(-1).hop_meta.codex_history.prefix_matched, true)
        assert.equal(finishBags.at(-1).hop_meta.codex_vm_timing.attempts[0].upstream.request_mode, 'incremental')
        assert.equal(wsReceivedMessages.at(-1).previous_response_id, t1.id)
        assert.deepEqual(wsReceivedMessages.at(-1).input, [toolOut])

        const t3Delta = user('turn 3 after rich outputs')
        const t3Echoed = stripEchoed(t2.output)
        const t3 = await httpImageTurn([...t2Input, ...t3Echoed, t3Delta], headers, { stream: true })
        assert.ok(t3.id)
        assert.equal(finishBags.at(-1).hop_meta.codex_history.prefix_matched, true)
        assert.equal(finishBags.at(-1).hop_meta.codex_vm_timing.attempts[0].upstream.request_mode, 'incremental')
        assert.equal(wsReceivedMessages.at(-1).previous_response_id, t2.id)
        assert.deepEqual(wsReceivedMessages.at(-1).input, [t3Delta])
      },
    )
  })

  // Independent DSH branches use separate session IDs on the same API key and slot.
  async function chatTurn(branch) {
    const response = await fetch(`http://127.0.0.1:${gwPort}/v1/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(6000),
      headers: {
        'content-type': 'application/json',
        'user-agent': 'deepseek-harness/test',
        'session-id': branch === 'branch B' ? 'branch-b' : 'branch-a',
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        stream: false,
        messages: [
          { role: 'user', content: 'shared DSH template' },
          { role: 'assistant', content: 'ready' },
          { role: 'user', content: branch },
        ],
      }),
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  const pending = chatTurn('hold branch A')
  try {
    await Promise.race([heldChat.promise, pending.then(() => assert.fail('first branch should be held'))])
    const independent = await chatTurn('branch B')
    assert.ok(independent.choices[0].message.content)
  } finally {
    releaseChat.resolve()
    await pending
  }
  // Once the client sees generated output, maintenance must wait for the same stream to finish.
  const streaming = await fetch(`http://127.0.0.1:${gwPort}/v1/responses`, {
    method: 'POST',
    signal: AbortSignal.timeout(6000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5.4', stream: true, input: [user('stream across drain')] }),
  })
  const reader = streaming.body.getReader()
  const decoder = new TextDecoder()
  let events = ''
  try {
    while (!events.includes('response.output_item.done')) {
      const { done, value } = await reader.read()
      assert.equal(done, false)
      events += decoder.decode(value, { stream: true })
    }
    const pendingDrain = await waitForSlotDrain(null, ['gpt-loop-ws'], { timeoutMs: 0 })
    assert.equal(pendingDrain.ok, false)
  } finally {
    finishStream.resolve()
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    events += decoder.decode(value, { stream: true })
  }
  assert.match(events, /event: response.completed/)
  assert.equal((await waitForSlotDrain(null, ['gpt-loop-ws'], { timeoutMs: 2000 })).ok, true)
  async function poolTurn(session, text, memory, poolId = pool.id) {
    const meta = memory
      ? { request_kind: 'memory', thread_source: 'memory_consolidation' }
      : { request_kind: 'turn', thread_source: 'user' }
    const res = await fetch(`http://127.0.0.1:${gwPort}/v1/responses`, {
      method: 'POST',
      signal: AbortSignal.timeout(6000),
      headers: {
        'content-type': 'application/json',
        'x-vm2api-pool': poolId,
        'session-id': session,
        'x-codex-turn-metadata': JSON.stringify(meta),
      },
      body: JSON.stringify({ model: 'gpt-5.4', input: [user(text)], store: false, stream: false }),
    })
    return { status: res.status, body: await res.json() }
  }

  // Establish a real sticky binding before adding a second healthy account.
  const session = 'quota-session'
  assert.equal((await poolTurn(session, 'warm session', false)).status, 200)
  const backupId = 'gpt-loop-backup'
  const backup = writeLoopbackVm(rootWs, backupId, tokenWs)
  fs.writeFileSync(
    backup.configPath,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(vmWs.configPath, 'utf8')),
      vm_id: backupId,
      socket_path: backup.socketPath,
      credential_path: backup.credPath,
    }),
  )
  const kernelBackup = await spawnKernel({
    binPath: KERNEL_BIN,
    configPath: backup.configPath,
    healthExec: backup.healthExec,
  })
  t.after(() => kernelBackup.stop())
  readyByVm.set(backupId, { ok: true, socketPath: backup.socketPath, token: tokenWs, health: kernelBackup.health })
  poolsRepo.setMembers(
    pool.id,
    ['gpt-loop-ws', backupId].map((node_id) => ({ node_id, node_type: 'codex_vm' })),
  )
  await sharedSched.syncConfigNow('loopback_quota')
  await sharedSched.pushTelemetryNow()
  const recovered = await poolTurn(session, 'first-event quota', false)
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body))
  const attempts = finishBags.at(-1).hop_meta.codex_vm_timing.attempts
  assert.deepEqual(
    attempts.map((a) => a.vm_id),
    ['gpt-loop-ws', backupId],
  )
  assert.equal(attempts[0].account_quota.action, 'switched')
  assert.equal(attempts[0].upstream_error.type, 'usage_limit_reached')
  assert.equal(attempts[0].upstream_error.stage, 'websocket_first_event')
  assert.equal(attempts[0].node.client_first_write_ms, null)
  assert.equal((await poolTurn(session, 'after quota migration', false)).status, 200)
  assert.deepEqual(
    finishBags.at(-1).hop_meta.codex_vm_timing.attempts.map((a) => a.vm_id),
    [backupId],
  )
})

test('real kin-codex-kernel ABI 2 --shared loopback: describe, reconcile, PUT/GET/DELETE account, PUT credential, ops/usage, and x-codex-exclude behavior', {
  skip: CAN_RUN_SHARED_KERNEL ? false : 'Linux + compiled kin-codex-kernel binary required',
}, async (t) => {
  const prevBin = process.env.KIN_CODEX_KERNEL_BIN
  const prevMode = process.env.KIN_CODEX_KERNEL_MODE
  process.env.KIN_CODEX_KERNEL_BIN = KERNEL_BIN
  process.env.KIN_CODEX_KERNEL_MODE = 'shared'
  resetCodexKernelClientCachesForTests()
  resetCodexKernelSupervisorCachesForTests()

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-shared-v050-'))
  const seenRequests = []
  const upstream = http.createServer(async (req, res) => {
    const raw = await readBytes(req)
    const encoding = String(req.headers['content-encoding'] || '').toLowerCase()
    const bodyBuf = encoding === 'zstd' ? zlib.zstdDecompressSync(raw) : raw
    seenRequests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      bodyText: bodyBuf.toString('utf8'),
    })
    if (req.method === 'GET' && req.url === '/backend-api/wham/usage') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-codex-primary-used-percent': '7' })
      res.end(JSON.stringify({ plan_type: 'pro', rate_limit: { allowed: true } }))
      return
    }
    if (req.method === 'POST' && req.url === '/backend-api/codex/responses') {
      const idx = seenRequests.filter((r) => r.url === '/backend-api/codex/responses').length
      const sse = [
        `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: `resp_sh_${idx}`, output: [] } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: `resp_sh_${idx}`,
            object: 'response',
            status: 'completed',
            model: 'gpt-5.4',
            output: [
              {
                type: 'message',
                id: `msg_sh_${idx}`,
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: `shared-${idx}` }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          },
        })}\n\n`,
      ].join('')
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(sse)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const { port } = upstream.address()
  const baseUrl = `http://127.0.0.1:${port}/backend-api/codex`

  t.after(async () => {
    await stopSharedCodexKernel({ projectRoot: root }).catch(() => {})
    resetCodexKernelClientCachesForTests()
    resetCodexKernelSupervisorCachesForTests()
    if (prevBin === undefined) delete process.env.KIN_CODEX_KERNEL_BIN
    else process.env.KIN_CODEX_KERNEL_BIN = prevBin
    if (prevMode === undefined) delete process.env.KIN_CODEX_KERNEL_MODE
    else process.env.KIN_CODEX_KERNEL_MODE = prevMode
    upstream.closeAllConnections?.()
    await new Promise((resolve) => upstream.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  })

  const started = await ensureSharedCodexKernel({
    projectRoot: root,
    testEndpoints: true,
    chatgptBaseUrl: baseUrl,
    oauthTokenUrl: `${baseUrl}/oauth/token`,
    timeoutMs: 8000,
  })
  assert.equal(started.ok, true, `ensureSharedCodexKernel failed: ${JSON.stringify(started)}`)
  assert.equal(started.mode, 'shared')
  assert.equal(started.health?.abi, 2)
  assert.equal(started.health?.registry_state, 'empty')

  const target = { mode: 'shared', socketPath: started.socketPath, tokenPath: started.tokenPath, token: started.token }
  const desc = await describeCodexKernel(target)
  assert.equal(desc.ok, true)
  assert.equal(desc.abi, 2)
  assert.ok(Array.isArray(desc.capabilities) && desc.capabilities.includes('multi_account'))

  const vmA = { id: 'sh-acc-a', platform: 'openai', proxy: { id: 'px-local', scheme: 'local', host: 'local', port: 0 } }
  const vmB = { id: 'sh-acc-b', platform: 'openai', proxy: { id: 'px-local', scheme: 'local', host: 'local', port: 0 } }
  const idA = {
    deviceId: '11111111-2222-4333-8444-555555555555',
    clientEnvironment: { os_release: { id: 'ubuntu', version_id: '24.04' }, machine: 'x86_64', term: 'xterm-256color' },
    telemetryRuntime: { runtime_os: 'linux', runtime_os_version: '24.04', runtime_arch: 'x86_64' },
  }
  const rec = await reconcileSharedCodexAccounts([vmA], { projectRoot: root, codexIdentity: idA })
  assert.equal(rec.ok, true)
  assert.equal(rec.registryState, 'ready')
  assert.equal(rec.accounts, 1)

  // PUT second account via upsertSharedCodexAccount
  const upB = await upsertSharedCodexAccount(vmB, { projectRoot: root })
  assert.equal(upB.ok, true)
  assert.equal(upB.envGeneration, 1)

  const listed = await listSharedCodexAccounts(target)
  assert.equal(listed.ok, true)
  assert.equal(listed.accounts.length, 2)

  // Import credential via ABI 2 single-writer endpoint (env_generation required; ISO expires_at normalized to epoch ms int)
  const isoExpiry = '2030-01-01T00:00:00.000Z'
  const expectedExpiryMs = Date.parse(isoExpiry)
  const imported = await importCodexAccountCredential(target, 'sh-acc-a', {
    env_generation: rec.generations['sh-acc-a'],
    expected_credential_generation: 0,
    credential: {
      access_token: 'shared-at-a',
      refresh_token: 'shared-rt-a',
      chatgpt_account_id: 'org-a',
      expires_at: isoExpiry,
    },
  })
  assert.equal(imported.ok, true)
  assert.equal(imported.credential_generation, 1)
  const onDiskCred = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'sh-acc-a', 'codex-credentials.json'), 'utf8'))
  assert.equal(onDiskCred.accounts?.[0]?.expires_at, expectedExpiryMs)

  const accHealth = await getSharedCodexAccountHealth(target, 'sh-acc-a')
  assert.equal(accHealth.ok, true)
  assert.equal(accHealth.credential, 'ok')
  assert.equal(accHealth.credential_generation, 1)

  // Shared inference turn 1: default headers (observe v0.5.0 x-codex-exclude* defaults + client_environment UA)
  const r1 = await callCodexKernel({
    mode: 'shared',
    socketPath: started.socketPath,
    tokenPath: started.tokenPath,
    accountRef: 'sh-acc-a',
    envGeneration: rec.generations['sh-acc-a'],
    codexIdentity: idA,
    exec: { vmId: 'sh-acc-a', vm: vmA },
    body: {
      model: 'gpt-5.4',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    },
    envelope: {
      body: {
        model: 'gpt-5.4',
        stream: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
      },
      headers: { 'session-id': 'sess-sh-1' },
      stream: false,
      session: { session_id: 'sess-sh-1' },
      options: { upstream_transport: 'http' },
    },
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.body?.response?.id || r1.body?.id, 'resp_sh_1')
  const req1 = seenRequests.find((r) => r.url === '/backend-api/codex/responses')
  assert.equal(req1.headers.authorization, 'Bearer shared-at-a')
  assert.equal(req1.headers['chatgpt-account-id'], 'org-a')
  assert.equal(req1.headers['x-codex-installation-id'], idA.deviceId)
  assert.match(req1.headers['user-agent'] || '', /^codex-tui\/.*\(Ubuntu 24\.4\.0; x86_64\) xterm-256color/)
  assert.equal(req1.headers['x-codex-exclude'], 'tools,usage.attribution')
  assert.equal(req1.headers['x-codex-exclude-stream-fields'], 'delta.sequence_number,reasoning.added.encrypted_content')

  // Shared inference turn 2: explicit empty-string opt-out removes x-codex-exclude* headers
  const r2 = await callCodexKernel({
    mode: 'shared',
    socketPath: started.socketPath,
    tokenPath: started.tokenPath,
    accountRef: 'sh-acc-a',
    envGeneration: rec.generations['sh-acc-a'],
    codexIdentity: idA,
    exec: { vmId: 'sh-acc-a', vm: vmA },
    body: {
      model: 'gpt-5.4',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'opt-out' }] }],
    },
    envelope: {
      body: {
        model: 'gpt-5.4',
        stream: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'opt-out' }] }],
      },
      headers: { 'session-id': 'sess-sh-1', 'x-codex-exclude': '', 'x-codex-exclude-stream-fields': '' },
      stream: false,
      session: { session_id: 'sess-sh-1' },
      options: { upstream_transport: 'http' },
    },
  })
  assert.equal(r2.ok, true)
  const req2 = seenRequests.filter((r) => r.url === '/backend-api/codex/responses')[1]
  assert.equal(req2.headers['x-codex-exclude'], undefined)
  assert.equal(req2.headers['x-codex-exclude-stream-fields'], undefined)

  // Real ABI 2 account op: usage
  const usageRes = await callCodexAccountOp(target, 'sh-acc-a', 'usage', null, {
    env_generation: rec.generations['sh-acc-a'],
  })
  assert.equal(usageRes.ok, true)
  assert.equal(usageRes.body?.plan_type, 'pro')
  assert.equal(usageRes.headers?.['x-codex-primary-used-percent'], '7')

  // DELETE account & verify removed
  const delB = await removeSharedCodexAccount('sh-acc-b', { projectRoot: root })
  assert.equal(delB.ok, true)
  assert.equal(delB.removed, true)
  const afterDel = await listSharedCodexAccounts(target)
  assert.equal(afterDel.accounts.length, 1)
})

test('real kin-codex-kernel ABI 2 --shared loopback: verified reconcile detects dropped refs and re-registers them', {
  skip: CAN_RUN_SHARED_KERNEL ? false : 'Linux + compiled kin-codex-kernel binary required',
}, async (t) => {
  const prevBin = process.env.KIN_CODEX_KERNEL_BIN
  const prevMode = process.env.KIN_CODEX_KERNEL_MODE
  process.env.KIN_CODEX_KERNEL_BIN = KERNEL_BIN
  process.env.KIN_CODEX_KERNEL_MODE = 'shared'
  resetCodexKernelClientCachesForTests()
  resetCodexKernelSupervisorCachesForTests()

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-shared-verify-'))
  const upstream = http.createServer(async (req, res) => {
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const { port } = upstream.address()
  const baseUrl = `http://127.0.0.1:${port}/backend-api/codex`

  t.after(async () => {
    await stopSharedCodexKernel({ projectRoot: root }).catch(() => {})
    resetCodexKernelClientCachesForTests()
    resetCodexKernelSupervisorCachesForTests()
    if (prevBin === undefined) delete process.env.KIN_CODEX_KERNEL_BIN
    else process.env.KIN_CODEX_KERNEL_BIN = prevBin
    if (prevMode === undefined) delete process.env.KIN_CODEX_KERNEL_MODE
    else process.env.KIN_CODEX_KERNEL_MODE = prevMode
    upstream.closeAllConnections?.()
    await new Promise((resolve) => upstream.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  })

  const started = await ensureSharedCodexKernel({
    projectRoot: root,
    testEndpoints: true,
    chatgptBaseUrl: baseUrl,
    oauthTokenUrl: `${baseUrl}/oauth/token`,
    timeoutMs: 8000,
  })
  assert.equal(started.ok, true, `ensureSharedCodexKernel failed: ${JSON.stringify(started)}`)

  const mkVm = (id) => ({
    id,
    platform: 'openai',
    proxy: { id: 'px-local', scheme: 'local', host: 'local', port: 0 },
  })
  const vms = [mkVm('sh-ver-a'), mkVm('sh-ver-b')]

  // Happy path: the verified wrapper reports the real registry count, not the
  // submitted one.
  const okRes = await reconcileSharedCodexAccountsVerified(vms, {
    projectRoot: root,
    verifyAttempts: 1,
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.verified, true)
  assert.equal(okRes.accounts, 2)
  assert.deepEqual(okRes.missing, [])

  const target = { mode: 'shared', socketPath: started.socketPath, tokenPath: started.tokenPath, token: started.token }

  // Simulate the production failure mode: the kernel registry silently drops
  // an account that a plain reconcile ack already claimed.
  const drop = await removeSharedCodexAccount('sh-ver-b', { projectRoot: root })
  assert.equal(drop.ok, true)
  const afterDrop = await listSharedCodexAccounts(target)
  assert.equal(afterDrop.ok, true)
  assert.equal(afterDrop.accounts.length, 1)

  // The verified wrapper sees the missing ref, re-runs the reconcile, and
  // converges within its retry budget.
  const healRes = await reconcileSharedCodexAccountsVerified(vms, {
    projectRoot: root,
    verifyAttempts: 3,
    verifyRetryDelayMs: 10,
  })
  assert.equal(healRes.ok, true)
  assert.equal(healRes.verified, true)
  assert.equal(healRes.accounts, 2)
  assert.deepEqual(healRes.missing, [])

  const afterHeal = await listSharedCodexAccounts(target)
  assert.equal(afterHeal.accounts.length, 2)
})
