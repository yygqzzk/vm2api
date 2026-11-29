import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import {
  codexStickyCanaryBucket,
  codexStickyWaitPolicy,
  estimateCodexNonImageTextBytes,
  handleCodexProtocol,
} from '../../src/lib/protocol/handle-codex.mjs'
import { readBody } from '../../src/lib/http/respond.mjs'
import { openDatabase, closeDatabase } from '../../src/lib/db/database.mjs'
import { RequestAttemptsRepo } from '../../src/lib/db/repos/request-attempts-repo.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'

const policyArgs = {
  config: { enabled: true, timeout_ms: 1000, min_text_bytes: 393216, sample_pct: 100 },
  identity: { sessionId: 'stable-first-user', sessionSource: 'derived_multi_turn' },
  body: { input: 'x'.repeat(400_000) },
}

test('long conversation wait respects the configured opt-out and canary', () => {
  assert.equal(codexStickyWaitPolicy(policyArgs).waitMs, 1000)
  for (const override of [
    { noQueue: true },
    { stateBound: true },
    { sticky: { mode: 'ip' } },
    { identity: { ...policyArgs.identity, sessionSource: 'generated_random' } },
    { identity: { ...policyArgs.identity, isEphemeralProbe: true } },
  ]) {
    assert.equal(codexStickyWaitPolicy({ ...policyArgs, ...override }).waitMs, 0)
  }
  for (const override of [{ enabled: false }, { timeout_ms: 0 }, { sample_pct: 0 }]) {
    const config = { ...policyArgs.config, ...override }
    assert.equal(codexStickyWaitPolicy({ ...policyArgs, config }).waitMs, 0)
  }
  const bucket = codexStickyCanaryBucket(policyArgs.identity.sessionId)
  const config = { ...policyArgs.config, sample_pct: bucket }
  assert.equal(codexStickyWaitPolicy({ ...policyArgs, config }).waitMs, 0)
  assert.equal(codexStickyWaitPolicy({ ...policyArgs, config: { ...config, sample_pct: bucket + 1 } }).waitMs, 1000)
})

test('readBody zstd decompress sets _kinBodyBytes and image/base64 payloads do not trigger sticky wait', async () => {
  const payload = {
    model: 'gpt-6.2-astra',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this image' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(500_000)}` } },
        ],
      },
    ],
  }
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8')
  const compressed = zlib.zstdCompressSync(jsonBuf)
  const reqStream = Readable.from([compressed])
  reqStream.headers = { 'content-encoding': 'zstd' }
  const parsed = await readBody(reqStream, 10 * 1024 * 1024)
  assert.equal(reqStream._kinBodyBytes, jsonBuf.length)
  assert.ok(reqStream._kinBodyBytes > 393216)
  const estimated = estimateCodexNonImageTextBytes(parsed, 393216)
  assert.ok(estimated >= Buffer.byteLength('describe this image', 'utf8') && estimated < 1024)

  const result = codexStickyWaitPolicy({ ...policyArgs, body: parsed, rawBodyBytes: reqStream._kinBodyBytes })
  assert.equal(result.waitMs, 0)
})

function writeGptVm(root, id, policy = { maxConcurrency: 2 }) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(path.join(dir, id), { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      id,
      name: id,
      platform: 'openai',
      family: 'codex',
      schedulable: true,
      status: 'running',
      has_token: true,
      policy,
    }),
  )
  fs.writeFileSync(
    path.join(dir, id, 'codex-credentials.json'),
    JSON.stringify({
      accounts: [{ id: `${id}-acc`, access_token: 'at', refresh_token: 'rt', chatgpt_account_id: id }],
    }),
  )
}

function emptyRes() {
  return { headersSent: false, statusCode: 0, body: null, write() {}, end() {} }
}

test('normal mode records prompt-free RequestAttemptsRepo decision and UsageLogsRepo counts sticky:after_wait', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-sw-repo-'))
  const db = openDatabase({ dataDir: path.join(root, 'data') })
  const attemptsRepo = new RequestAttemptsRepo(db)
  const usageLogs = new UsageLogsRepo(db)
  t.after(() => {
    closeDatabase()
    fs.rmSync(root, { recursive: true, force: true })
  })
  writeGptVm(root, 'vm-gpt-a', { maxConcurrency: 2 })
  writeGptVm(root, 'vm-gpt-b', { maxConcurrency: 2 })
  const secretPrompt = 'SUPER_SECRET_USER_PROMPT_SHOULD_NEVER_BE_LOGGED_' + 'z'.repeat(400_000)
  const body = {
    model: 'gpt-6.2-astra',
    stream: false,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: secretPrompt }] }],
  }
  const reqId = 'req-codex-obs-1'
  const sessionId = 'sess-obs-1'
  const logBag = {}
  const res = { ...emptyRes(), _kinRequestId: reqId }
  await handleCodexProtocol({
    req: { headers: { 'x-session-id': sessionId }, apiKeyKind: 'user', _kinBodyBytes: 405_000 },
    res,
    requestId: reqId,
    attemptsRepo,
    protocol: 'openai.responses',
    ctx: { body },
    inbound: body,
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_r, status, payload) => {
      res.statusCode = status
      res.body = payload
      return payload
    },
    writeSSEHeaders() {},
    routing: { codex: { sticky_wait: { enabled: true, timeout_ms: 1000, min_text_bytes: 393216 } } },
    projectRoot: root,
    schedulerRuntime: {
      async acquireNode(params, options) {
        assert.equal(params.codexStickyWaitMs, 1000)
        assert.equal(options.sessionBusyWaitMs, 1000)
        return {
          lease_id: 'lease1',
          selected_node: { node_id: 'vm-gpt-a' },
          explain: {
            decide_us: 84000,
            affinity: { why: 'session_hit_after_wait', codex_sticky_wait_ms: 80, codex_sticky_contention: true },
          },
        }
      },
      async commitLease() {},
      async releaseLease() {},
    },
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async () => ({
        ok: true,
        status: 200,
        ttftMs: 123,
        hopRequestId: 'hop-1',
        terminalState: 'verified',
        usage: { input_tokens: 1000, output_tokens: 20, input_tokens_details: { cached_tokens: 900 } },
        body: { id: 'resp_obs' },
      }),
    },
  })
  assert.equal(res.statusCode, 200)

  const rows = attemptsRepo.list(reqId)
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.vm_id, 'vm-gpt-a')
  assert.equal(row.selection_reason, 'sticky:after_wait')
  assert.equal(row.terminal_state, 'verified')
  assert.equal(row.ttft_ms, 123)
  assert.ok(row.wait_ms > 0)
  assert.ok(row.queue_wait_ms > 0)
  assert.equal(row.usage.codex_schedule.outcome, 'sticky_hit_after_wait')
  assert.equal(row.usage.codex_schedule.key_source, 'session')
  assert.equal(row.usage.codex_schedule.canary_bucket, codexStickyCanaryBucket(sessionId))
  assert.match(row.usage.codex_schedule.key_fp, /^[a-f0-9]{8}$/)
  assert.ok(!JSON.stringify(row.usage.codex_schedule).includes(sessionId))
  assert.equal(JSON.stringify(row).includes('SUPER_SECRET_USER_PROMPT'), false)
  assert.equal(JSON.stringify(logBag.hop_meta).includes('SUPER_SECRET_USER_PROMPT'), false)

  const hitStats = usageLogs._stickyWindow()
  assert.equal(hitStats.selections, 1)
  assert.equal(hitStats.hits, 1)
  assert.equal(hitStats.rate, 1)
})
