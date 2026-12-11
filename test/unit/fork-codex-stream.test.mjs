import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { streamCodexKernel } from '../../src/lib/transport/codex-kernel-client.mjs'
import { streamGoWorker } from '../../src/lib/transport/go-worker-client.mjs'
import {
  handleCodexProtocol,
  isRetryableSameCodexAccount,
  runCodexKernelHop,
} from '../../src/lib/protocol/handle-codex.mjs'
import { isCodexFailoverError } from '../../src/lib/pool/codex-slot-pool.mjs'
import { gatewayRetryDecision } from '../../src/lib/fork/gateway-retry.mjs'
import { createRespond } from '../../src/lib/http/respond.mjs'
import { createMockSchedulerRuntime } from '../helpers/mock-scheduler-runtime.mjs'

const rateLimits = {
  type: 'codex.rate_limits',
  plan_type: 'plus',
  rate_limits: { allowed: true, limit_reached: false },
}
const created = { type: 'response.created', response: { id: 'resp_test', status: 'in_progress', model: 'gpt-test' } }
const inProgress = {
  type: 'response.in_progress',
  response: { id: 'resp_test', status: 'in_progress', model: 'gpt-test' },
}
const outputAdded = {
  type: 'response.output_item.added',
  output_index: 0,
  item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] },
}
const delta = { type: 'response.output_text.delta', delta: 'pong' }
const completed = {
  type: 'response.completed',
  response: { id: 'resp_test', status: 'completed', model: 'gpt-test', usage: { input_tokens: 3, output_tokens: 1 } },
}
const overloadedError = {
  type: 'error',
  error: {
    type: 'service_unavailable_error',
    code: 'server_is_overloaded',
    message: 'Our servers are currently overloaded. Please try again later.',
    headers: { 'retry-after': '361', 'retry-after-ms': '361000' },
  },
}
const failure = { type: 'error', error: { type: 'server_error', code: 'upstream_transport', message: 'test failure' } }
const frame = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`

function gate() {
  const { promise, resolve } = Promise.withResolvers()
  return { promise, release: resolve }
}

function addSlot(root, vmId, handler) {
  const dir = path.join(root, 'vms', vmId)
  const runDir = path.join(dir, 'run')
  fs.mkdirSync(runDir, { recursive: true })
  fs.mkdirSync(path.join(dir, 'cli-home'))
  const socket = path.join(runDir, 'codex-kernel.sock')
  fs.writeFileSync(path.join(runDir, 'internal.token'), 'test-only-token\n', { mode: 0o600 })
  const vm = {
    id: vmId,
    platform: 'openai',
    family: 'codex',
    schedulable: true,
    status: 'running',
    has_token: true,
    runtime: { worker_socket: socket, codex_kernel_socket: socket },
  }
  fs.writeFileSync(path.join(root, 'vms', `${vmId}.json`), JSON.stringify(vm))
  fs.writeFileSync(
    path.join(dir, 'codex-credentials.json'),
    JSON.stringify({
      accounts: [{ id: `${vmId}-account`, access_token: 'fake-test-token', chatgpt_account_id: `${vmId}-account` }],
    }),
  )
  let calls = 0
  const server = http.createServer(async (req, res) => {
    if (req.url.endsWith('/cancel')) {
      res.end('{"ok":true}')
      return
    }
    calls++
    assert.equal(req.headers['x-kin-internal-token'], 'test-only-token')
    for await (const _ of req) {
      /* drain the envelope */
    }
    try {
      await handler(req, res, calls)
    } catch (error) {
      res.destroy(error)
    }
  })
  server.listen(socket)
  return {
    vm,
    exec: { vmId: vm.id, vm, homeDir: path.join(dir, 'cli-home') },
    server,
    get calls() {
      return calls
    },
  }
}

async function fixture(t, handler) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'k-'))
  const slot = addSlot(root, 'vm-test', handler)
  await once(slot.server, 'listening')
  t.after(async () => {
    slot.server.closeAllConnections()
    await new Promise((resolve) => slot.server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  })
  return {
    root,
    exec: slot.exec,
    get calls() {
      return slot.calls
    },
  }
}

const unixTest = process.platform === 'win32' ? test.skip : test
const options = { timeout: 8000 }
const envelope = { body: { model: 'gpt-test', stream: true, input: 'ping' }, stream: true }

unixTest('Codex retries rejected encrypted tool output before SSE commitment only', options, async (t) => {
  const error = {
    type: 'invalid_request_error',
    code: 'invalid_encrypted_content',
    message: 'Encrypted function output content could not be decrypted or decoded.',
  }
  const failed = { type: 'response.failed', response: { status: 'failed', error } }
  for (const [events, expectedCalls] of [
    [[{ type: 'error', error }], 2],
    [[created, failed], 2],
    [[created, delta, failed], 1],
  ]) {
    const fx = await fixture(t, (_req, res, call) => {
      res.setHeader('content-type', 'text/event-stream')
      res.end((call === 1 ? events : [created, delta, completed]).map(frame).join(''))
    })
    const tool = { type: 'function_call_output', call_id: 'c1', output: 'done', encrypted_content: 'opaque' }
    const body = {
      ...envelope.body,
      input: [{ type: 'function_call', name: 'read', call_id: 'c1', arguments: '{}' }, tool],
    }
    const sent = []
    const lines = []
    const result = await runCodexKernelHop({
      args: { exec: fx.exec, envelope: { ...envelope, body }, body },
      hop: (args) => {
        sent.push(args.envelope.body.input[1])
        return streamCodexKernel(args)
      },
      onEvent: (line) => lines.push(line),
    })
    assert.equal(fx.calls, expectedCalls)
    assert.equal(result.ok, expectedCalls === 2)
    assert.equal(sent[0], tool)
    if (expectedCalls === 2) assert.deepEqual(sent[1], { type: tool.type, call_id: 'c1', output: 'done' })
    assert.equal(lines.filter((line) => line.includes('"delta":"pong"')).length, 1)
  }
})

for (const kind of ['Codex default', 'shared Claude']) {
  unixTest(`${kind} buffers lifecycle until output`, options, async (t) => {
    const output = gate()
    const sent = gate()
    t.after(output.release)
    const fx = await fixture(t, async (_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.write(frame(rateLimits) + frame(created) + frame(inProgress))
      sent.release()
      await output.promise
      res.end(frame(delta) + frame(completed))
    })
    const lines = []
    let committed = false
    const client = kind === 'Codex default' ? streamCodexKernel : streamGoWorker
    const request =
      kind === 'Codex default'
        ? envelope
        : { ...envelope, body: { model: 'claude-test', messages: [{ role: 'user', content: 'ping' }], stream: true } }
    const pending = client({
      exec: fx.exec,
      envelope: request,
      onCommit: () => {
        committed = true
      },
      onEvent: (line) => lines.push(line),
    })
    await sent.promise
    await delay(40)
    assert.deepEqual(lines, [])
    assert.equal(committed, false)
    output.release()
    const result = await pending
    assert.equal(result.committed, true)
    assert.match(lines.join('\n'), /response.created/)
    assert.ok(result.ttftMs >= result.firstByteMs)
  })
}

unixTest('Codex envelope limit is preserved', options, async (t) => {
  const fx = await fixture(t, () => assert.fail('oversized envelope must not reach the kernel'))
  const result = await streamCodexKernel({
    exec: fx.exec,
    envelope: { ...envelope, body: { ...envelope.body, input: 'x'.repeat(9 * 1024 * 1024) } },
    routing: { failover: { max_request_mib: 8 } },
    onEvent: () => assert.fail('request rejection must not reach SSE'),
  })
  assert.equal(result.status, 413)
  assert.equal(result.body.error.code, 'body_too_large')
  assert.equal(result.body.error.details.retryable, false)
  assert.equal(result.committed, false)
  assert.equal(fx.calls, 0)
})

unixTest('silent HTTP rejection stays retryable', options, async (t) => {
  const fx = await fixture(t, (_req, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
    res.end('{"error":{"code":"rate_limit_error"}}')
  })
  const result = await streamCodexKernel({
    exec: fx.exec,
    envelope,
    onEvent: () => assert.fail('HTTP rejection must not reach SSE'),
  })
  assert.equal(result.status, 429)
  assert.equal(result.committed, false)
  assert.equal(result.headers['retry-after'], '30')
})

unixTest('pre-output transport error stays buffered and retries once', options, async (t) => {
  const fx = await fixture(t, (_req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.end(frame(failure))
  })
  const result = await runCodexKernelHop({
    hop: streamCodexKernel,
    args: { exec: fx.exec, envelope },
    onEvent: () => assert.fail('pre-output failure must stay buffered'),
  })
  assert.equal(fx.calls, 2)
  assert.equal(result.committed, false)
  assert.equal(result.transport_retried, true)
})

for (const interruption of ['socket close', 'EOF', 'transport error frame', '504 transport error frame']) {
  unixTest(`accepted Responses request cannot replay after ${interruption}`, options, async (t) => {
    const fx = await fixture(t, async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-kin-upstream-sent': '1' })
      await new Promise((resolve) => res.write(frame(created), resolve))
      if (interruption === 'socket close') res.destroy()
      else if (interruption === '504 transport error frame') res.end(frame({ ...failure, status: 504 }))
      else res.end(interruption === 'EOF' ? '' : frame(failure))
    })
    const result = await runCodexKernelHop({
      hop: streamCodexKernel,
      args: { exec: fx.exec, envelope },
      onEvent: () => assert.fail('accepted lifecycle is still buffered for HTTP'),
    })
    assert.equal(fx.calls, 1)
    assert.equal(isRetryableSameCodexAccount(result), false)
    assert.equal(isCodexFailoverError(result), false)
    assert.equal(gatewayRetryDecision(result), 'outcome-unknown')
  })
}

unixTest('WebSocket lifecycle releases the response ID before generated output', options, async (t) => {
  const output = gate()
  t.after(output.release)
  const fx = await fixture(t, async (_req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.write(frame(created))
    await output.promise
    res.end(frame(completed))
  })
  const result = await streamCodexKernel({
    exec: fx.exec,
    envelope,
    forwardLifecycle: true,
    signal: AbortSignal.timeout(2000),
    onEvent: (line) => {
      if (line.includes('resp_test')) output.release()
    },
  })
  assert.equal(result.nodeTiming.firstReleaseType, 'response.created')
})

unixTest(
  'pre-output server_is_overloaded after response.created restores to 503 rejected without committing',
  options,
  async (t) => {
    const fx = await fixture(t, (_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.end(frame(rateLimits) + frame(created) + frame(inProgress) + frame(overloadedError))
    })
    const result = await streamCodexKernel({
      exec: fx.exec,
      envelope,
      onEvent: () => assert.fail('pre-output overloaded error must stay buffered'),
    })
    assert.equal(result.ok, false)
    assert.equal(result.committed, false)
    assert.equal(result.status, 503)
    assert.equal(result.terminalState, 'rejected')
    assert.equal(result.body.error.code, 'server_is_overloaded')
  },
)

for (const error of [
  { type: 'error', code: 'server_is_overloaded', message: 'busy' },
  { type: 'error', error: { type: 'service_unavailable_error', message: 'busy' } },
]) {
  unixTest(`pre-output overload preserves ${error.code || error.error.type}`, options, async (t) => {
    const fx = await fixture(t, (_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.end(frame(created) + frame(error))
    })
    const result = await streamCodexKernel({ exec: fx.exec, envelope })
    assert.equal(result.status, 503)
    assert.equal(result.body.error.message, 'busy')
    assert.equal(gatewayRetryDecision(result), 'next-channel')
  })
}

for (const [protocol, stream] of [
  ['openai.responses', false],
  ['openai.chat', true],
  ['anthropic.messages', true],
]) {
  unixTest(`${protocol} stream=${stream} does not emit x-vm2api-lifecycle-hold-ms`, options, async (t) => {
    const fx = await fixture(t, (_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.write(frame(created))
      res.end(frame(delta) + frame(completed))
    })
    const inbound = {
      model: 'gpt-test',
      input: 'ping',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 32,
      stream,
    }
    const headersSeen = []
    const handlers = createRespond({ rewrite: { enabled: false } })
    const gateway = http.createServer(async (req, res) => {
      const origWriteHead = res.writeHead.bind(res)
      res.writeHead = (status, hdrs) => {
        headersSeen.push(hdrs)
        return origWriteHead(status, hdrs)
      }
      await handleCodexProtocol({
        req,
        res,
        protocol,
        ctx: { path: req.url, body: inbound },
        inbound,
        logBag: {},
        stats: { errors: 0, requests: 0, by_route: {} },
        ...handlers,
        routing: {
          codex: {
            protocols: { 'anthropic.messages': { mode: 'convert', enabled: true } },
            convert: { anthropic_to_codex: true },
          },
        },
        projectRoot: fx.root,
        schedulerRuntime: createMockSchedulerRuntime({ projectRoot: fx.root }),
        ops: {
          writeCodexKernelConfig: () => ({}),
          ensureCodexKernel: async () => ({ ok: true }),
          streamCodexKernel,
        },
      })
    })
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    t.after(async () => {
      gateway.closeAllConnections()
      await new Promise((resolve) => gateway.close(resolve))
    })
    await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${gateway.address().port}/v1/responses`, (res) => {
          assert.equal(res.statusCode, 200)
          assert.equal(res.headers['x-vm2api-lifecycle-hold-ms'], undefined)
          res.resume()
          res.on('end', resolve)
          res.on('error', reject)
        })
        .on('error', reject)
    })
    assert.equal(headersSeen.length, 1)
    assert.equal(headersSeen[0]['x-vm2api-lifecycle-hold-ms'], undefined)
  })
}

unixTest('HTTP Responses buffers until output and does not emit x-vm2api-lifecycle-hold-ms', options, async (t) => {
  const fx = await fixture(t, async (_req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.write(frame(rateLimits) + frame(created))
    await delay(120)
    res.end(frame(outputAdded) + frame(delta) + frame(completed))
  })
  const logBag = {}
  const handlers = createRespond({ rewrite: { enabled: false } })
  const gateway = http.createServer(async (req, res) => {
    const inbound = { model: 'gpt-test', input: 'ping', stream: true }
    await handleCodexProtocol({
      req,
      res,
      protocol: 'openai.responses',
      ctx: { path: req.url, body: inbound },
      inbound,
      logBag,
      stats: { errors: 0, requests: 0, by_route: {} },
      ...handlers,
      routing: {},
      projectRoot: fx.root,
      schedulerRuntime: createMockSchedulerRuntime({ projectRoot: fx.root }),
      requestStartedAt: Date.now(),
      ops: {
        writeCodexKernelConfig: () => ({}),
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel,
      },
    })
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(async () => {
    gateway.closeAllConnections()
    await new Promise((resolve) => gateway.close(resolve))
  })
  let wire = ''
  await new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${gateway.address().port}/v1/responses`, (res) => {
        assert.equal(res.statusCode, 200)
        assert.equal(res.headers['x-vm2api-lifecycle-hold-ms'], undefined)
        res.on('data', (chunk) => {
          wire += chunk
        })
        res.on('end', resolve)
        res.on('error', reject)
      })
      .on('error', reject)
  })
  assert.match(wire, /event: response\.created\ndata:/)
  assert.match(wire, /event: response\.output_text\.delta\ndata:/)
  assert.match(wire, /event: response\.completed\ndata:/)
  assert.ok(logBag.first_token_ms - logBag.first_byte_ms >= 80)
  assert.equal(fx.calls, 1)
})

unixTest(
  'HTTP Responses fails over across slots on pre-output server_is_overloaded without leaking SSE error',
  options,
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'k-'))
    const slot1 = addSlot(root, 'vm-1', (_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.end(
        frame(rateLimits) +
          frame(created) +
          frame(inProgress) +
          frame({ type: 'error', code: 'server_is_overloaded', message: 'busy' }),
      )
    })
    const slot2 = addSlot(root, 'vm-2', async (_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.write(frame(rateLimits) + frame(created))
      await delay(50)
      res.end(frame(delta) + frame(completed))
    })
    await Promise.all([once(slot1.server, 'listening'), once(slot2.server, 'listening')])
    t.after(async () => {
      slot1.server.closeAllConnections()
      slot2.server.closeAllConnections()
      await Promise.all([
        new Promise((resolve) => slot1.server.close(resolve)),
        new Promise((resolve) => slot2.server.close(resolve)),
      ])
      fs.rmSync(root, { recursive: true, force: true })
    })
    const logBag = {}
    const handlers = createRespond({ rewrite: { enabled: false } })
    const gateway = http.createServer(async (req, res) => {
      res._kinRequestId = 'req-overload-failover'
      const inbound = { model: 'gpt-test', input: 'ping', stream: true }
      await handleCodexProtocol({
        req,
        res,
        protocol: 'openai.responses',
        ctx: { path: req.url, body: inbound },
        inbound,
        logBag,
        stats: { errors: 0, requests: 0, by_route: {} },
        ...handlers,
        routing: { failover: { max_same_account_retries: 1, max_account_switches: 1, max_total_attempts: 4 } },
        projectRoot: root,
        schedulerRuntime: createMockSchedulerRuntime({ projectRoot: root }),
        ops: {
          writeCodexKernelConfig: () => ({}),
          ensureCodexKernel: async () => ({ ok: true }),
          streamCodexKernel,
        },
      })
    })
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    t.after(async () => {
      gateway.closeAllConnections()
      await new Promise((resolve) => gateway.close(resolve))
    })
    let wire = ''
    await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${gateway.address().port}/v1/responses`, (res) => {
          assert.equal(res.statusCode, 200)
          assert.equal(res.headers['x-vm2api-lifecycle-hold-ms'], undefined)
          res.on('data', (chunk) => {
            wire += chunk
          })
          res.on('end', resolve)
          res.on('error', reject)
        })
        .on('error', reject)
    })
    assert.equal(slot1.calls, 2)
    assert.equal(slot2.calls, 1)
    assert.doesNotMatch(wire, /server_is_overloaded/)
    assert.match(wire, /"delta":"pong"/)
  },
)

unixTest(
  'HTTP Responses returns non-200 + x-vm2api-retry: next-channel when all slots fail with server_is_overloaded',
  options,
  async (t) => {
    const fx = await fixture(t, (_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.end(frame(rateLimits) + frame(created) + frame(inProgress) + frame(overloadedError))
    })
    const handlers = createRespond({ rewrite: { enabled: false } })
    const gateway = http.createServer(async (req, res) => {
      res._kinRequestId = 'req-overload-exhausted'
      const inbound = { model: 'gpt-test', input: 'ping', stream: true }
      await handleCodexProtocol({
        req,
        res,
        protocol: 'openai.responses',
        ctx: { path: req.url, body: inbound },
        inbound,
        logBag: {},
        stats: { errors: 0, requests: 0, by_route: {} },
        ...handlers,
        routing: { failover: { max_same_account_retries: 0, max_account_switches: 0, max_total_attempts: 1 } },
        projectRoot: fx.root,
        schedulerRuntime: createMockSchedulerRuntime({ projectRoot: fx.root }),
        ops: {
          writeCodexKernelConfig: () => ({}),
          ensureCodexKernel: async () => ({ ok: true }),
          streamCodexKernel,
        },
      })
    })
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    t.after(async () => {
      gateway.closeAllConnections()
      await new Promise((resolve) => gateway.close(resolve))
    })
    let body = ''
    let headers = null
    let status = 0
    await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${gateway.address().port}/v1/responses`, (res) => {
          status = res.statusCode
          headers = res.headers
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', resolve)
          res.on('error', reject)
        })
        .on('error', reject)
    })
    assert.equal(status, 429)
    assert.equal(headers['x-vm2api-retry'], 'next-channel')
    assert.equal(headers['retry-after'], '1')
    assert.doesNotMatch(body, /"retry-after":"361"/)
  },
)
