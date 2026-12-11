import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  foreignReasoningItemFallback,
  reasoningHistoryFallback,
  runCodexKernelHop,
  handleCodexProtocol,
} from '../../src/lib/protocol/handle-codex.mjs'
import { createMockSchedulerRuntime } from '../helpers/mock-scheduler-runtime.mjs'

const LIMIT = 128 * 1024
const KEEP_BUDGET = 120 * 1024

function arrayBytes(parts) {
  return Buffer.byteLength(JSON.stringify(parts))
}

function blob(n, ch = 'x') {
  return ch.repeat(n)
}

function serverError(status = 500, extra = {}) {
  return {
    ok: false,
    status,
    committed: false,
    transportError: false,
    body: {
      type: 'error',
      status: 500,
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'An error occurred while processing your request...',
      },
    },
    ...extra,
  }
}

function oversizedPair() {
  const old = blob(100000, 'a')
  const recent = blob(40000, 'b')
  return { old, recent, bytes: arrayBytes([old, recent]) }
}

function qualifyingArgs({
  input,
  body: bodyExtra = {},
  headers = {},
  session = {},
  signal,
  previous_response_id,
} = {}) {
  const { old, recent } = oversizedPair()
  const nextInput = input || [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'keep-first' }] },
    { type: 'reasoning', encrypted_content: old, summary: [] },
    { type: 'function_call', name: 'web.run', arguments: '{}' },
    { type: 'function_call_output', output: 'tool-keep' },
    { type: 'reasoning', encrypted_content: recent, summary: [] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'keep-last' }] },
  ]
  const body = {
    model: 'gpt-6-astra',
    stream: true,
    reasoning: { context: 'all_turns', effort: 'max' },
    input: nextInput,
    ...bodyExtra,
  }
  if (previous_response_id) body.previous_response_id = previous_response_id
  return {
    body,
    envelope: {
      headers: { 'x-openai-internal-codex-responses-lite': 'true', ...headers },
      session,
      body,
    },
    signal,
  }
}

function encryptedItems(input) {
  return (input || []).filter(
    (item) => item?.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content,
  )
}

function writeGptVm(root, id) {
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
    }),
  )
  fs.writeFileSync(
    path.join(dir, id, 'codex-credentials.json'),
    JSON.stringify({
      accounts: [{ id: `${id}-acc`, access_token: 'at', refresh_token: 'rt', chatgpt_account_id: id }],
    }),
  )
}

test('reasoningHistoryFallback gates on env, status, model, lite header and session', () => {
  const args = qualifyingArgs()
  assert.ok(arrayBytes(encryptedItems(args.body.input).map((item) => item.encrypted_content)) > LIMIT)

  assert.ok(reasoningHistoryFallback(args, serverError(500)))
  assert.ok(reasoningHistoryFallback(args, serverError(502)))
  assert.equal(reasoningHistoryFallback(args, serverError(503)), null)
  assert.equal(reasoningHistoryFallback(args, { ...serverError(500), ok: true, status: 200 }), null)
  assert.equal(reasoningHistoryFallback(args, { ...serverError(500), committed: true }), null)
  assert.equal(reasoningHistoryFallback(args, { ...serverError(500), transportError: true }), null)
  assert.equal(
    reasoningHistoryFallback(args, {
      ...serverError(500),
      body: { error: { type: 'api_error', code: 'upstream_transport', message: 'reset' } },
    }),
    null,
  )
  const aborted = new AbortController()
  aborted.abort()
  assert.equal(reasoningHistoryFallback(qualifyingArgs({ signal: aborted.signal }), serverError()), null)

  assert.equal(reasoningHistoryFallback(qualifyingArgs({ body: { model: 'gpt-6.1-sol' } }), serverError()), null)
  assert.equal(
    reasoningHistoryFallback(
      qualifyingArgs({ body: { reasoning: { context: 'none', effort: 'max' } } }),
      serverError(),
    ),
    null,
  )
  assert.equal(reasoningHistoryFallback(qualifyingArgs({ body: { input: 'not-array' } }), serverError()), null)
  assert.equal(
    reasoningHistoryFallback(
      qualifyingArgs({ headers: { 'x-openai-internal-codex-responses-lite': 'false' } }),
      serverError(),
    ),
    null,
  )
  assert.equal(reasoningHistoryFallback(qualifyingArgs({ previous_response_id: 'resp_prev' }), serverError()), null)
  assert.equal(
    reasoningHistoryFallback(qualifyingArgs({ session: { previous_response_id: 'resp_prev' } }), serverError()),
    null,
  )

  const prev = process.env.KIN_CODEX_REASONING_HISTORY_FALLBACK
  process.env.KIN_CODEX_REASONING_HISTORY_FALLBACK = '0'
  try {
    assert.equal(reasoningHistoryFallback(args, serverError()), null)
  } finally {
    if (prev === undefined) delete process.env.KIN_CODEX_REASONING_HISTORY_FALLBACK
    else process.env.KIN_CODEX_REASONING_HISTORY_FALLBACK = prev
  }
})

test('reasoningHistoryFallback keeps a newest contiguous suffix under 120 KiB without mutating the original body', () => {
  const { old, recent } = oversizedPair()
  const args = qualifyingArgs()
  const snapshot = structuredClone(args.body)
  const fallback = reasoningHistoryFallback(args, serverError())
  assert.ok(fallback)
  assert.deepEqual(args.body, snapshot)
  assert.notEqual(fallback.args.body, args.body)
  assert.notEqual(fallback.args.body.input, args.body.input)
  assert.equal(args.envelope.body, args.body)

  const kept = encryptedItems(fallback.args.body.input)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].encrypted_content, recent)
  assert.equal(fallback.info.original_items, 2)
  assert.equal(fallback.info.retained_items, 1)
  assert.equal(fallback.info.omitted_items, 1)
  assert.equal(fallback.info.original_array_bytes, arrayBytes([old, recent]))
  assert.ok(fallback.info.retained_array_bytes <= KEEP_BUDGET)
  assert.deepEqual(
    fallback.args.body.input.filter((item) => item.type !== 'reasoning').map((item) => item.type || item.role),
    snapshot.input.filter((item) => item.type !== 'reasoning').map((item) => item.type || item.role),
  )
  assert.equal(
    fallback.args.body.input.find((item) => item.type === 'message' && item.content?.[0]?.text === 'keep-first')
      .content[0].text,
    'keep-first',
  )
  assert.equal(fallback.args.body.input.at(-1).content[0].text, 'keep-last')
  assert.equal(fallback.args.body.input.find((item) => item.type === 'function_call_output').output, 'tool-keep')
})

test('reasoningHistoryFallback does not skip a middle reasoning item to keep an older one', () => {
  const oldest = blob(100000, 'a')
  const middle = blob(20000, 'b')
  const newest = blob(20000, 'c')
  assert.ok(arrayBytes([oldest, middle, newest]) > LIMIT)
  const args = qualifyingArgs({
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
      { type: 'reasoning', encrypted_content: oldest, summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
      { type: 'reasoning', encrypted_content: middle, summary: [] },
      { type: 'function_call_output', output: 'tool' },
      { type: 'reasoning', encrypted_content: newest, summary: [] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
    ],
  })
  const fallback = reasoningHistoryFallback(args, serverError())
  assert.ok(fallback)
  const kept = encryptedItems(fallback.args.body.input).map((item) => item.encrypted_content)
  assert.deepEqual(kept, [middle, newest])
  assert.equal(fallback.info.omitted_items, 1)
  assert.ok(!kept.includes(oldest))
})

test('reasoningHistoryFallback stays off at 128 KiB and when nothing can be omitted', () => {
  const exact = blob(LIMIT - 4)
  assert.equal(arrayBytes([exact]), LIMIT)
  assert.equal(
    reasoningHistoryFallback(
      qualifyingArgs({
        input: [{ type: 'reasoning', encrypted_content: exact, summary: [] }],
      }),
      serverError(),
    ),
    null,
  )

  const over = blob(LIMIT - 3)
  assert.ok(arrayBytes([over]) > LIMIT)
  // Single item already over the 120 KiB retain budget: cannot keep a suffix.
  assert.equal(
    reasoningHistoryFallback(
      qualifyingArgs({
        input: [{ type: 'reasoning', encrypted_content: over, summary: [] }],
      }),
      serverError(),
    ),
    null,
  )
})

test('runCodexKernelHop retries an uncommitted 500/502 server_error once with trimmed history', async () => {
  for (const status of [500, 502]) {
    const args = qualifyingArgs()
    const originalInput = args.body.input
    const hops = []
    const result = await runCodexKernelHop({
      hop: async (call) => {
        hops.push(call.body)
        if (hops.length === 1) return serverError(status)
        return { ok: true, status: 200, terminalState: 'verified' }
      },
      args,
    })
    assert.equal(hops.length, 2, `status ${status}`)
    assert.equal(hops[0].input, originalInput)
    assert.equal(encryptedItems(hops[1].input).length, 1)
    assert.equal(encryptedItems(hops[1].input)[0].encrypted_content, oversizedPair().recent)
    assert.equal(result.ok, true)
    assert.equal(result.reasoning_history_retried, true)
    assert.equal(result.reasoning_history_fallback.omitted_items, 1)
    assert.equal(result.transport_retried, undefined)
    assert.equal(args.body.input, originalInput)
  }
})

test('HTTP replay retries pass full input without a stale response receipt', async () => {
  for (const failure of [
    serverError(500),
    { ok: false, status: 502, transportError: true, body: { error: { code: 'upstream_transport' } } },
  ]) {
    const args = qualifyingArgs()
    args.envelope.options = { ws_replay: { previous_response_id: 'resp_before_retry' } }
    const calls = []
    await runCodexKernelHop({
      args,
      httpReplay: true,
      hop: async (call) => {
        calls.push(call)
        return calls.length === 1 ? failure : { ok: true }
      },
    })
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0].envelope.options.ws_replay, { previous_response_id: 'resp_before_retry' })
    assert.deepEqual(calls[1].envelope.options.ws_replay, {})
    assert.equal(calls[1].envelope.body, calls[1].body)
    assert.equal(calls[1].body.input[0], args.body.input[0])
  }
})

test('a transport retry without a prebuilt envelope still forwards the original body', async () => {
  const body = { model: 'gpt-5.4', input: 'hello' }
  const calls = []
  const result = await runCodexKernelHop({
    args: { body },
    httpReplay: true,
    hop: async (call) => {
      calls.push(call)
      return calls.length === 1
        ? { ok: false, status: 502, transportError: true, body: { error: { code: 'upstream_transport' } } }
        : { ok: true }
    },
  })
  assert.equal(result.transport_retried, true)
  assert.equal(calls[1].body, body)
  assert.equal(calls[1].envelope, undefined)
})

test('runCodexKernelHop does not stack reasoning fallback after emit, transport retry, or cancel', async () => {
  let n = 0
  const emitted = await runCodexKernelHop({
    hop: async ({ onEvent }) => {
      n += 1
      await onEvent('data: {"type":"response.output_item.added"}')
      return serverError(500)
    },
    args: qualifyingArgs(),
  })
  assert.equal(n, 1)
  assert.equal(emitted.reasoning_history_retried, undefined)

  n = 0
  const transportThenError = await runCodexKernelHop({
    hop: async () => {
      n += 1
      if (n === 1)
        return { ok: false, status: 502, transportError: true, body: { error: { code: 'upstream_transport' } } }
      return serverError(500)
    },
    args: qualifyingArgs(),
  })
  assert.equal(n, 2)
  assert.equal(transportThenError.transport_retried, true)
  assert.equal(transportThenError.reasoning_history_retried, undefined)

  n = 0
  const ac = new AbortController()
  const cancelled = await runCodexKernelHop({
    hop: async () => {
      n += 1
      return serverError(500)
    },
    args: qualifyingArgs({ signal: ac.signal }),
    onReasoningFallback: () => ac.abort(),
  })
  assert.equal(n, 1)
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.reasoning_history_retried, undefined)
})

test('handleCodexProtocol counts the extra attempt on the same slot and records the retry body', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-hist-'))
  writeGptVm(root, 'vm-gpt-a')
  writeGptVm(root, 'vm-gpt-b')
  const { old, recent } = oversizedPair()
  const logBag = {}
  const seen = []
  const bodies = []
  const out = await handleCodexProtocol({
    req: {
      headers: {
        'user-agent': 'curl/8.0',
        'x-openai-internal-codex-responses-lite': 'true',
      },
      apiKeyKind: 'user',
    },
    res: { headersSent: false, write() {}, end() {} },
    protocol: 'openai.responses',
    ctx: {
      path: '/v1/responses',
      body: {
        model: 'gpt-6-astra',
        stream: false,
        reasoning: { context: 'all_turns', effort: 'max' },
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'keep-first' }] },
          { type: 'reasoning', encrypted_content: old, summary: [] },
          { type: 'function_call_output', output: 'tool-keep' },
          { type: 'reasoning', encrypted_content: recent, summary: [] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'keep-last' }] },
        ],
      },
    },
    inbound: { stream: false },
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => ({ status, body }),
    writeSSEHeaders() {},
    routing: { pool: { fallback_wait_timeout_ms: 5000 } },
    projectRoot: root,
    schedulerRuntime: createMockSchedulerRuntime({ projectRoot: root }),
    captureOutbound: true,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ exec, body }) => {
        seen.push(exec.vm.id)
        bodies.push(body)
        if (bodies.length === 1) return serverError(500)
        return { ok: true, status: 200, terminalState: 'verified', body: { id: 'resp_ok' } }
      },
    },
  })
  assert.equal(out.status, 200)
  assert.deepEqual(seen, ['vm-gpt-a', 'vm-gpt-a'])
  assert.equal(logBag.attempt_count, 2)
  assert.equal(logBag.reasoning_history_retried, true)
  assert.equal(encryptedItems(bodies[0].input).length, 2)
  assert.equal(encryptedItems(bodies[1].input).length, 1)
  assert.equal(encryptedItems(logBag.outbound_body.input).length, 1)
  assert.equal(encryptedItems(logBag.outbound_body.input)[0].encrypted_content, recent)
  fs.rmSync(root, { recursive: true, force: true })
})

test('transport recovery after a rewritten hop forwards the original body and clears the receipt', async () => {
  const originalBody = { model: 'gpt-5.4', input: [{ role: 'user', content: 'original' }] }
  const rewrittenBody = { model: 'gpt-5.4', input: [{ role: 'user', content: 'rewritten' }] }
  const makeArgs = () => ({
    body: rewrittenBody,
    envelope: { body: rewrittenBody, options: { ws_replay: { previous_response_id: 'resp_1' } } },
  })

  const transportCalls = []
  const transported = await runCodexKernelHop({
    args: makeArgs(),
    httpReplay: true,
    originalBody,
    hop: async (call) => {
      transportCalls.push(call)
      return transportCalls.length === 1
        ? { ok: false, status: 502, transportError: true, body: { error: { code: 'upstream_transport' } } }
        : { ok: true, status: 200 }
    },
  })
  assert.equal(transported.transport_retried, true)
  assert.equal(transportCalls[1].body, originalBody)
  assert.equal(transportCalls[1].envelope.body, originalBody)
  assert.deepEqual(transportCalls[1].envelope.options.ws_replay, {})
})

test('foreignReasoningItemFallback retries once on 404 rs_* not found and 400 invalid_encrypted_content, respecting boundaries', async () => {
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { type: 'reasoning', id: 'rs_77513f92383b185c97f426f1c674a1b5', encrypted_content: 'foreign_blob', summary: [] },
    {
      type: 'reasoning',
      id: 'rs_with_sum',
      encrypted_content: 'foreign_blob_2',
      summary: [{ type: 'summary_text', text: 'kept summary' }],
    },
    { type: 'item_reference', id: 'rs_ref_1' },
    { type: 'item_reference', id: 'msg_ref_keep' },
  ]
  const body = { model: 'gpt-5.4', store: false, input }

  // 1. 404 Item with id 'rs_...' not found -> strips/drops foreign reasoning and retries once
  const missingCalls = []
  const missingRes = await runCodexKernelHop({
    args: { body, envelope: { body, session: {} } },
    hop: async (call) => {
      missingCalls.push(call.body.input)
      if (missingCalls.length === 1) {
        return {
          ok: false,
          status: 404,
          committed: false,
          transportError: false,
          body: {
            error: {
              message:
                "Item with id 'rs_77513f92383b185c97f426f1c674a1b5' not found. Items are not persisted when `store` is set to false. Try again with `store` set to true, or remove this item from your input.",
            },
          },
        }
      }
      return { ok: true, status: 200, body: { id: 'resp_recovered' } }
    },
  })
  assert.equal(missingRes.ok, true)
  assert.equal(missingRes.foreign_reasoning_retried, true)
  assert.deepEqual(missingRes.foreign_reasoning_fallback, { dropped_items: 2, stripped_items: 1 })
  assert.equal(missingCalls.length, 2)
  assert.deepEqual(missingCalls[1], [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'kept summary' }] },
    { type: 'item_reference', id: 'msg_ref_keep' },
  ])

  // 2. 400 invalid_encrypted_content -> same single retry recovery
  const encCalls = []
  const encRes = await runCodexKernelHop({
    args: { body, envelope: { body, session: {} } },
    hop: async (call) => {
      encCalls.push(call.body.input)
      if (encCalls.length === 1) {
        return {
          ok: false,
          status: 400,
          committed: false,
          transportError: false,
          body: { error: { code: 'invalid_encrypted_content', message: 'Encrypted content could not be verified.' } },
        }
      }
      return { ok: true, status: 200, body: { id: 'resp_recovered_enc' } }
    },
  })
  assert.equal(encRes.ok, true)
  assert.equal(encRes.foreign_reasoning_retried, true)
  assert.equal(encCalls.length, 2)

  // 3. Guards: previous_response_id, already committed, or unrelated 404 do not trigger fallback
  assert.equal(
    foreignReasoningItemFallback(
      { body: { ...body, previous_response_id: 'resp_prev' }, envelope: { session: {} } },
      { ok: false, status: 404, body: { error: { message: "Item with id 'rs_1' not found" } } },
    ),
    null,
  )
  assert.equal(
    foreignReasoningItemFallback(
      { body, envelope: { session: {} } },
      { ok: false, status: 404, committed: true, body: { error: { message: "Item with id 'rs_1' not found" } } },
    ),
    null,
  )
  assert.equal(
    foreignReasoningItemFallback(
      { body, envelope: { session: {} } },
      { ok: false, status: 404, body: { error: { message: 'Model not found' } } },
    ),
    null,
  )
})

const rejectedToolOutput = {
  ok: false,
  status: 400,
  body: {
    error: {
      code: 'invalid_encrypted_content',
      message: 'Encrypted function output content could not be decrypted or decoded.',
    },
  },
}
const textPart = (text) => ({ type: 'input_text', text })
const encryptedPart = (value) => ({ type: 'encrypted_content', encrypted_content: value })

test('a rejected tool replay recovers complete plaintext on the same hop and preserves the original history', async () => {
  const image = { type: 'input_image', image_url: 'data:image/png;base64,AA==' }
  const input = [
    { type: 'reasoning', encrypted_content: 'keep-reasoning', summary: [] },
    { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'read succeeded', encrypted_content: 'opaque-copy' },
    { type: 'custom_tool_call', call_id: 'c2', name: 'render', input: 'sample' },
    {
      type: 'custom_tool_call_output',
      call_id: 'c2',
      output: [textPart('rendered'), image, encryptedPart('rendered')],
    },
    {
      type: 'agent_message',
      author: '/root',
      recipient: '/root/a',
      content: [textPart('task'), encryptedPart('task')],
    },
  ]
  const original = structuredClone(input)
  const body = { store: false, input }
  const seen = []
  const result = await runCodexKernelHop({
    args: { body, envelope: { body, session: {}, options: { ws_replay: { previous_response_id: 'cached' } } } },
    httpReplay: true,
    hop: async (args) => {
      seen.push(args)
      return seen.length === 1 ? rejectedToolOutput : { ok: true, status: 200 }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(seen.length, 2)
  assert.deepEqual(input, original)
  assert.equal(seen[0].body, body)
  assert.equal(seen[1].envelope.body, seen[1].body)
  assert.deepEqual(seen[1].envelope.options.ws_replay, {})
  assert.deepEqual(seen[1].body.input, [
    input[0],
    input[1],
    { type: 'function_call_output', call_id: 'c1', output: 'read succeeded' },
    input[3],
    { ...input[4], output: [textPart('rendered'), image] },
    { ...input[5], content: [textPart('task')] },
  ])
})

test('one opaque task or tool result prevents partial replay of the history', async () => {
  for (const item of [
    { type: 'agent_message', content: [textPart('Message Type: NEW_TASK\nPayload:\n'), encryptedPart('opaque')] },
    { type: 'function_call_output', call_id: 'c1', output: [encryptedPart('looks like a real sentence')] },
    { type: 'custom_tool_call_output', call_id: 'c2', output: [textPart('partial output'), encryptedPart('other')] },
    { type: 'function_call_output', call_id: 'c1', output: '', encrypted_content: 'opaque' },
  ]) {
    const input = [
      { type: 'reasoning', encrypted_content: 'unrelated' },
      { type: 'function_call_output', call_id: 'other', output: 'ok', encrypted_content: 'copy' },
      item,
    ]
    let attempts = 0
    const result = await runCodexKernelHop({
      args: { body: { input } },
      hop: async () => {
        attempts++
        return rejectedToolOutput
      },
    })
    assert.equal(attempts, 1)
    assert.equal(result, rejectedToolOutput)
  }
})

test('a tool decryption rejection with reasoning as the only encrypted item retains legacy recovery', async () => {
  const tool = { type: 'function_call_output', call_id: 'c1', output: 'plain tool result' }
  const body = { input: [{ type: 'reasoning', encrypted_content: 'foreign reasoning' }, tool] }
  const seen = []
  const result = await runCodexKernelHop({
    args: { body },
    hop: async ({ body }) => {
      seen.push(body.input)
      return seen.length === 1 ? rejectedToolOutput : { ok: true }
    },
  })
  assert.deepEqual(seen, [body.input, [tool]])
  assert.equal(result.foreign_reasoning_retried, true)
})

test('tool history recovery respects commitment, cancellation, continuation state and the retry budget', async () => {
  const input = [{ type: 'function_call_output', call_id: 'c', output: 'ok', encrypted_content: 'opaque' }]
  const nested = { status: 400, body: { response: { error: { message: rejectedToolOutput.body.error.message } } } }
  for (const [label, failure, options = {}] of [
    ['already committed', { ...rejectedToolOutput, committed: true }],
    ['already emitted', rejectedToolOutput, { emit: true }],
    ['cancelled during hop', rejectedToolOutput, { abort: true }],
    ['held execution', { ...rejectedToolOutput, jobHeld: true }],
    ['unknown outcome', { ...rejectedToolOutput, upstreamSent: 'unknown' }],
    ['bound conversation', rejectedToolOutput, { body: { conversation: 'conv' } }],
    ['previous response', rejectedToolOutput, { body: { previous_response_id: 'resp' } }],
    ['envelope continuation', rejectedToolOutput, { envelope: { session: { previous_response_id: 'resp' } } }],
    [
      'client WS continuation',
      rejectedToolOutput,
      { envelope: { options: { ws_replay: { previous_response_id: 'resp' } } } },
    ],
    ['no retry budget', nested, { budget: false }],
    [
      'other 400',
      { status: 400, body: { error: { code: 'invalid_json_schema', message: rejectedToolOutput.body.error.message } } },
    ],
    [
      'other encrypted content rejection',
      { status: 400, body: { error: { code: 'invalid_encrypted_content', message: 'Invalid reasoning signature.' } } },
    ],
    ['nested rejection without code', nested, { expected: 2 }],
  ]) {
    const ac = new AbortController()
    let attempts = 0
    const result = await runCodexKernelHop({
      args: { body: { input, ...options.body }, envelope: options.envelope, signal: ac.signal },
      reserveRetry: () => options.budget !== false,
      hop: async (args) => {
        attempts++
        if (options.emit) await args.onEvent('data: {"type":"response.created"}')
        if (options.abort) ac.abort()
        return failure
      },
    })
    assert.equal(attempts, options.expected ?? 1, label)
    assert.equal(result, failure, label)
  }
})

test('Responses serves repaired tool history on the selected slot or returns the actionable upstream 400', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-tool-output-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeGptVm(root, 'vm-gpt-a')
  writeGptVm(root, 'vm-gpt-b')
  for (const recoverable of [true, false]) {
    const output = recoverable ? [textPart('done'), encryptedPart('done')] : [encryptedPart('opaque')]
    const calls = []
    const logBag = {}
    const out = await handleCodexProtocol({
      req: { headers: {}, apiKeyKind: 'user' },
      res: { headersSent: false, write() {}, end() {} },
      protocol: 'openai.responses',
      ctx: {
        path: '/v1/responses',
        body: {
          model: 'gpt-6.2-sol',
          stream: false,
          input: [
            { type: 'function_call', call_id: 'c', name: 'read', arguments: '{}' },
            { type: 'function_call_output', call_id: 'c', output },
          ],
        },
      },
      inbound: { stream: false },
      logBag,
      stats: { errors: 0, requests: 0, by_route: {} },
      json: (_res, status, body) => ({ status, body }),
      writeSSEHeaders() {},
      routing: { pool: { fallback_wait_timeout_ms: 5000 } },
      projectRoot: root,
      schedulerRuntime: createMockSchedulerRuntime({ projectRoot: root }),
      ops: {
        writeCodexKernelConfig() {},
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ exec, body }) => {
          calls.push(exec.vm.id)
          if (body.input.at(-1).output.some((part) => part.type === 'encrypted_content')) return rejectedToolOutput
          assert.deepEqual(body.input.at(-1).output, [textPart('done')])
          return { ok: true, status: 200, terminalState: 'verified', body: { id: 'resp_ok' } }
        },
      },
    })
    assert.equal(out.status, recoverable ? 200 : 400)
    assert.deepEqual(calls, recoverable ? ['vm-gpt-a', 'vm-gpt-a'] : ['vm-gpt-a'])
    assert.equal(logBag.attempt_count, calls.length)
    if (!recoverable) {
      assert.equal(out.body.error.code, rejectedToolOutput.body.error.code)
      assert.ok(out.body.error.message.startsWith(rejectedToolOutput.body.error.message))
      assert.match(out.body.error.message, /original upstream account/i)
      assert.match(out.body.error.message, /new conversation/i)
      assert.equal(logBag.error_message, rejectedToolOutput.body.error.message)
    }
  }
})
