import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CodexReplayReceipts, hasSelfContainedInput, codexImageStats } from '../../src/lib/protocol/codex-ws-replay.mjs'

test('only completed, exactly extended prefixes in the same binding get replay receipts', () => {
  const cache = new CodexReplayReceipts()
  const head = [{ role: 'user', content: 'opener' }]
  const output = [{ type: 'message', role: 'assistant', status: 'completed', content: 'answer' }]
  const append = [...head, ...output, ...head]
  const begin = (input, { headers, options, scope, time } = {}) =>
    cache.begin(
      { model: 'm', input, ...options },
      { 'session-id': 'session', ...headers },
      scope || ['key', 'slot', 'pool'],
      time,
    )
  const cold = begin(head)
  assert.deepEqual(cold.wsReplay, {})
  cold.finish({ id: 'r', status: 'incomplete', output })
  assert.deepEqual(begin(append).wsReplay, {})
  cold.finish({ id: 'r', status: 'completed', output })
  assert.deepEqual(begin(append, { headers: { 'x-codex-turn-metadata': 'new' } }).wsReplay, {
    previous_response_id: 'r',
  })
  for (const options of [
    { scope: ['other key', 'slot', 'pool'] },
    { scope: ['key', 'other slot', 'pool'] },
    { headers: { 'session-id': 'different' } },
    { headers: { 'x-codex-window-id': 'new' } },
    { options: { instructions: 'new' } },
    { options: { tools: [{ type: 'function', name: 'different' }] } },
    { time: Date.now() + 300001 },
  ])
    assert.deepEqual(begin(append, options).wsReplay, {})
  assert.deepEqual(begin([...head, ...output]).wsReplay, {})
  assert.deepEqual(begin([head[0], { ...output[0], content: 'edited' }, head[0]]).wsReplay, {})
})

test('provider state and unresolved tools need their original request contract', () => {
  const input = [{ role: 'user', content: 'hi' }]
  for (const body of [
    { input, previous_response_id: 'r' },
    { input, conversation: 'c' },
    { input, generate: false },
    { input, store: true },
    { input, background: true },
    { input: [{ type: 'item_reference', id: 'item' }] },
    { input: [{ type: 'function_call_output', call_id: 'missing' }] },
  ])
    assert.equal(hasSelfContainedInput(body), false)
  assert.ok(
    hasSelfContainedInput({
      input: [...input, { type: 'function_call', call_id: 'f' }, { type: 'function_call_output', call_id: 'f' }],
    }),
  )
  const image = { type: 'input_image', image_url: 'data:image/jpeg;base64,YQ==' }
  assert.deepEqual(
    codexImageStats([
      { content: [image] },
      { type: 'computer_call_output', output: { ...image, type: 'computer_screenshot' } },
    ]),
    { image_count: 2, estimated_inline_image_bytes: 2 },
  )
})
