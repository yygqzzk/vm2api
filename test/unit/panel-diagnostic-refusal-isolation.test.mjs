import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'
import { handleCodexProtocol } from '../../src/lib/protocol/handle-codex.mjs'
import { getDb } from '../../src/lib/db/database.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import { RefusalGuardsRepo } from '../../src/lib/db/repos/refusal-guards-repo.mjs'
import { RefusalSessionBlocksRepo } from '../../src/lib/db/repos/refusal-session-blocks-repo.mjs'
import { RefusalDeviceBlocksRepo } from '../../src/lib/db/repos/refusal-device-blocks-repo.mjs'
import { SettingsRepo } from '../../src/lib/db/repos/settings-repo.mjs'
import { refusalFingerprint, refusalSessionId } from '../../src/lib/core/refusal-guard.mjs'
import { hashKey } from '../../src/lib/core/security.mjs'

function makeResponse() {
  const listeners = new Map()
  return {
    status: 200,
    headers: {},
    body: null,
    headersSent: false,
    writableEnded: false,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v
    },
    writeHead(s) {
      this.status = s
      this.headersSent = true
    },
    write() {},
    end() {
      this.writableEnded = true
      for (const fn of listeners.get('finish') || []) fn()
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    once() {},
    off() {},
  }
}

test('panelDiagnostics (master + x-kin-vm) bypasses pre-existing refusal_guard blocks and never writes upstream invalid_prompt to global refusal tables', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-refusal-diag-'))
  const pg = await openTestDatabase({ global: true, prefix: 'kin_diag_refusal' })
  t.after(async () => {
    await pg.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const db = getDb()
  const settings = new SettingsRepo(db)
  settings.set('refusal_guard_enabled', true)
  settings.set('refusal_session_block_enabled', true)
  settings.set('refusal_device_block_enabled', true)

  fs.mkdirSync(path.join(dir, 'vms'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'vms', 'vm-diag-01.json'),
    JSON.stringify({ id: 'vm-diag-01', platform: 'openai', family: 'codex', status: 'running', schedulable: true }),
  )

  const guards = new RefusalGuardsRepo(db)
  const sessions = new RefusalSessionBlocksRepo(db)
  const devices = new RefusalDeviceBlocksRepo(db)

  const testBody = {
    model: 'claude-sonnet-4-6',
    max_tokens: 64,
    stream: false,
    messages: [{ role: 'user', content: 'test candy prompt' }],
  }
  const fp = refusalFingerprint(testBody)
  const sid = refusalSessionId({ inbound: testBody, body: testBody, headers: { 'x-session-id': 'diag-session-1' } })
  guards.remember({
    fingerprint: fp,
    model: 'claude-sonnet-4-6',
    requestId: 'seed-req',
    errorMessage: 'Invalid prompt: usage policy',
    preview: 'test candy prompt',
  })
  sessions.block({
    sessionId: sid,
    requestId: 'seed-req',
    model: 'claude-sonnet-4-6',
    reason: 'upstream:usage_policy',
  })

  let failoverCalls = 0
  const logs = []
  const handler = createHandleProtocol({
    cfg: {
      api_key: 'master-secret',
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
      paths: { project: dir, data: dir },
    },
    json: (res, status, payload) => {
      res.status = status
      res.body = payload
      res.writableEnded = true
      return payload
    },
    writeSSEHeaders: () => {},
    readBody: async () => structuredClone(testBody),
    requireAuth: () => true,
    requestLog: {
      start: () => ({ request_id: 'diag-refusal-test' }),
      finish(_ctx, entry) {
        logs.push(entry)
      },
      abort() {},
    },
    stickyRouter: {},
    accountQuota: {},
    apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
    apiScheduler: { matchEndpoints: () => null },
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    getRoutingConfig: () => ({}),
    groupsRepo: { rateMultiplier: () => 1 },
    settings,
    refusalGuards: guards,
    refusalDevices: devices,
    refusalSessions: sessions,
    listVms: () => [{ id: 'vm-diag-01', status: 'running', schedulable: true, platform: 'anthropic' }],
    getVm: () => ({ id: 'vm-diag-01', status: 'running', schedulable: true, platform: 'anthropic' }),
    failoverRunner: {
      run: async () => {
        failoverCalls += 1
        return {
          ok: false,
          status: 400,
          body: {
            error: {
              type: 'invalid_request_error',
              code: 'invalid_prompt',
              message: 'Invalid prompt: flagged as potentially violating our usage policy',
            },
          },
        }
      },
    },
  })

  // 1. Master + x-kin-vm diagnostic request bypasses pre-existing guard/session blocks and does not pollute DB tables
  const diagRes = makeResponse()
  await handler.handleProtocol(
    {
      method: 'POST',
      url: '/v1/messages',
      headers: {
        authorization: 'Bearer master-secret',
        'x-kin-vm': 'vm-diag-01',
        'x-session-id': 'diag-session-1',
      },
      apiKeyKind: 'master',
      once() {},
      off() {},
    },
    diagRes,
    'anthropic.messages',
    '/v1/messages',
  )
  assert.equal(failoverCalls, 1)
  assert.equal(diagRes.status, 400)
  // Global refusal tables must remain completely untouched by panelDiagnostics upstream refusal
  assert.equal(devices.count(), 0)
  assert.equal(sessions.count(), 1)
  assert.equal(guards.count(), 1)

  // 2. Normal external client request with the same seeded session IS still blocked by refusal_guard
  const clientRes = makeResponse()
  await handler.handleProtocol(
    {
      method: 'POST',
      url: '/v1/messages',
      headers: {
        authorization: 'Bearer sk-client-1',
        'x-session-id': 'diag-session-1',
      },
      apiKeyKind: 'managed',
      apiKeyHash: hashKey('sk-client-1'),
      apiKeyRecord: { id: 'k1', category: 'oauth' },
      once() {},
      off() {},
    },
    clientRes,
    'anthropic.messages',
    '/v1/messages',
  )
  assert.equal(failoverCalls, 1)
  assert.equal(clientRes.status, 400)
  assert.equal(clientRes.body?.error?.code, 'refusal_guard')
})

test('handleCodexProtocol skips pre-dispatch refusal_guard when isAdminDiagnostic is true, while blocking normal clients', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-diag-'))
  const pg = await openTestDatabase({ global: true, prefix: 'kin_codex_diag' })
  t.after(async () => {
    await pg.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const db = getDb()
  const settings = new SettingsRepo(db)
  settings.set('refusal_guard_enabled', true)
  settings.set('refusal_session_block_enabled', true)
  settings.set('refusal_device_block_enabled', true)

  fs.mkdirSync(path.join(dir, 'vms'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'vms', 'vm-diag-01.json'),
    JSON.stringify({ id: 'vm-diag-01', platform: 'openai', family: 'codex', status: 'running', schedulable: true }),
  )

  const guards = new RefusalGuardsRepo(db)
  const sessions = new RefusalSessionBlocksRepo(db)
  const devices = new RefusalDeviceBlocksRepo(db)

  const codexBody = {
    model: 'gpt-5.4',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'test candy prompt' }] }],
    stream: false,
    store: false,
  }
  const fp = refusalFingerprint(codexBody)
  const sid = refusalSessionId({ inbound: codexBody, body: codexBody, headers: { 'session-id': 'diag-codex-1' } })
  guards.remember({
    fingerprint: fp,
    model: 'gpt-5.4',
    requestId: 'seed-codex',
    errorMessage: 'Invalid prompt: usage policy',
    preview: 'test candy prompt',
  })
  sessions.block({
    sessionId: sid,
    requestId: 'seed-codex',
    model: 'gpt-5.4',
    reason: 'upstream:usage_policy',
  })

  const baseArgs = {
    protocol: 'openai.responses',
    ctx: { body: codexBody, request: { stream: false } },
    inbound: codexBody,
    body: codexBody,
    logBag: {},
    cfg: { distill: { enabled: false }, paths: { project: dir, data: dir } },
    projectRoot: dir,
    routing: {},
    settings,
    refusalGuards: guards,
    refusalDevices: devices,
    refusalSessions: sessions,
    json: (res, status, payload) => {
      res.status = status
      res.body = payload
      res.writableEnded = true
      return payload
    },
    writeSSEHeaders: () => {},
    stats: { errors: 0, requests: 0 },
    accountQuota: {},
  }

  // 1. Normal client blocked at pre-dispatch by refusal_guard
  const clientRes = makeResponse()
  await handleCodexProtocol({
    ...baseArgs,
    req: {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'session-id': 'diag-codex-1' },
      apiKeyKind: 'managed',
      once() {},
      off() {},
    },
    res: clientRes,
    isAdminDiagnostic: false,
  })
  assert.equal(clientRes.status, 400)
  assert.equal(clientRes.body?.error?.code, 'refusal_guard')

  // 2. isAdminDiagnostic=true skips pre-dispatch refusal_guard and proceeds to scheduler check (503 scheduler_unavailable here since no schedulerRuntime is passed)
  const diagRes = makeResponse()
  await handleCodexProtocol({
    ...baseArgs,
    req: {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'x-kin-vm': 'vm-diag-01', 'session-id': 'diag-codex-1' },
      apiKeyKind: 'master',
      once() {},
      off() {},
    },
    res: diagRes,
    pinVmId: 'vm-diag-01',
    isAdminDiagnostic: true,
  })
  assert.notEqual(diagRes.body?.error?.code, 'refusal_guard')
  assert.equal(diagRes.status, 503)
  assert.equal(diagRes.body?.error?.code, 'scheduler_unavailable')
})
