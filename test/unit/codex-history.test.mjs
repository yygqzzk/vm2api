import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CodexHistory,
  codexImageStats,
  hasSelfContainedInput,
  replayBinding,
} from '../../src/lib/protocol/codex-history.mjs'

const input = [
  { role: 'user', content: 'shared opener' },
  { role: 'user', content: 'A' },
]
const output = [{ role: 'assistant', content: 'response' }]
const receipt = { binding: 'slot-a', id: 'resp_a' }

test('only one inferred sibling claims a completed prefix; exact output is required for replay', () => {
  const history = new CodexHistory()
  const initial = history.begin('tenant', input, true)
  initial.finish(output, receipt)
  const continuation = history.begin('tenant', [...input, ...output, { role: 'user', content: 'more' }], true)
  assert.equal(continuation.sessionId, initial.sessionId)
  assert.deepEqual(continuation.receipt, receipt)
  const sibling = history.begin('tenant', [...input, ...output, { role: 'user', content: 'different' }], true)
  assert.notEqual(sibling.sessionId, initial.sessionId)
  assert.equal(sibling.receipt, undefined)

  const explicit = history.begin('session', input, false)
  explicit.finish(output, receipt)
  const append = [...input, ...output, ...input]
  assert.deepEqual(history.begin('session', append, false).receipt, receipt)
  assert.equal(history.begin('other tenant', append, false).receipt, undefined)
  assert.equal(
    history.begin('session', [...input, { role: 'assistant', content: 'edited' }, ...input], false).receipt,
    undefined,
  )
  assert.equal(history.begin('session', [...input, ...output], false).receipt, undefined)
})

test('provider state, unresolved tool results and warmups use their existing routing', () => {
  for (const body of [
    { input, previous_response_id: 'r' },
    { input, conversation: 'c' },
    { input, generate: false },
    { input, store: true },
    { input, background: true },
    { input: [{ type: 'item_reference', id: 'ref' }] },
    { input: [{ type: 'function_call_output', call_id: 'unknown', output: 'x' }] },
  ])
    assert.equal(hasSelfContainedInput(body), false)
  assert.ok(
    hasSelfContainedInput({
      input: [
        ...input,
        { type: 'function_call', call_id: 'id' },
        { type: 'function_call_output', call_id: 'id', output: 'x' },
      ],
    }),
  )
})

test('bindings cover account, pool, headers and options; image counts include tool screenshots and URL references', () => {
  const body = { model: 'm', input }
  const headers = { 'session-id': 's', 'x-client-request-id': 'one' }
  const bind = (b = body, vm = 'vm', account = 'a', pool = 'p', h = headers) => replayBinding(b, vm, account, pool, h)
  assert.equal(bind(), bind({ ...body, input: output }, 'vm', 'a', 'p', { ...headers, 'x-client-request-id': 'two' }))
  for (const changed of [
    bind({ ...body, instructions: 'new' }),
    bind(body, 'vm2'),
    bind(body, 'vm', 'b'),
    bind(body, 'vm', 'a', 'p2'),
    bind(body, 'vm', 'a', 'p', { 'session-id': 'other' }),
  ])
    assert.notEqual(bind(), changed)
  const inline = { type: 'input_image', image_url: 'data:image/png;base64,YQ==' }
  assert.deepEqual(
    codexImageStats([
      { content: [inline, { type: 'input_image', file_id: 'f' }] },
      { type: 'computer_call_output', output: { ...inline, type: 'computer_screenshot' } },
      { type: 'function_call_output', output: [inline] },
    ]),
    { image_count: 4, inline_image_bytes: 3 },
  )
})
