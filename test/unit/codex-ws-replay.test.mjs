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
    { input: [{ type: 'additional_tools', role: 'developer', tools: 'not-array' }] },
    { input: [{ type: 'reasoning', summary: [] }] },
    { input: [{ type: 'web_search_call' }] },
    { input: [{ type: 'function_call_output', call_id: 'missing' }] },
    { input: [{ type: 'local_shell_call_output', call_id: 'missing' }] },
  ])
    assert.equal(hasSelfContainedInput(body), false)
  assert.ok(
    hasSelfContainedInput({
      input: [
        { type: 'additional_tools', role: 'developer', id: 'at_1', tools: [{ type: 'function', name: 'foo' }] },
        ...input,
        { type: 'reasoning', encrypted_content: 'enc', summary: [] },
        { type: 'web_search_call', action: { type: 'search', query: 'q' } },
        { type: 'function_call', call_id: 'f' },
        { type: 'function_call_output', call_id: 'f' },
        { type: 'local_shell_call', call_id: 'l' },
        { type: 'local_shell_call_output', call_id: 'l' },
      ],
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

test('canonical prefix matching reconciles client-stripped metadata and compacted args across 3 turns', () => {
  const cache = new CodexReplayReceipts()
  const addTools = {
    type: 'additional_tools',
    role: 'developer',
    id: 'at_1',
    tools: [{ type: 'function', name: 'f' }],
  }
  const userImg = {
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_text', text: 'turn 1' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
    ],
  }
  const upstreamOut1 = [
    {
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'enc_1',
      summary: [],
      content: [],
      metadata: { turn_id: 't1' },
      internal_chat_message_metadata_passthrough: { create_time: 1 },
    },
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      phase: 'commentary',
      metadata: { turn_id: 't1' },
      internal_chat_message_metadata_passthrough: { content_token_count: 5 },
      content: [{ type: 'output_text', text: 'checking', annotations: [], logprobs: [] }],
    },
    {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'read_file',
      arguments: '{"file_path": "a.txt", "n": 1}',
      status: 'completed',
      metadata: { turn_id: 't1' },
      internal_chat_message_metadata_passthrough: { create_time: 2 },
    },
    {
      type: 'custom_tool_call',
      id: 'ctc_1',
      call_id: 'call_2',
      name: 'shell',
      input: 'ls',
      metadata: { turn_id: 't1' },
    },
  ]

  const begin = (input) =>
    cache.begin({ model: 'gpt-5.4', input }, { 'session-id': 'sess', 'x-codex-window-id': 'win:0' }, ['k', 's', 'p'])

  const t1 = begin([addTools, userImg])
  assert.deepEqual(t1.wsReplay, {})
  assert.equal(t1.rewritten, false)
  t1.finish({ id: 'resp_1', status: 'completed', output: upstreamOut1 })

  // Turn 2 echoes stripped metadata, status, empty annotations/logprobs, reasoning.content, and compacted arguments.
  const echoedOut1 = [
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_1', summary: [] },
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      phase: 'commentary',
      content: [{ type: 'output_text', text: 'checking' }],
    },
    {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'read_file',
      arguments: '{"n":1,"file_path":"a.txt"}',
    },
    { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_2', name: 'shell', input: 'ls' },
  ]
  const toolOut1 = { type: 'function_call_output', call_id: 'call_1', output: 'file contents' }
  const toolOut2 = { type: 'custom_tool_call_output', call_id: 'call_2', output: 'ok' }
  const t2Input = [addTools, userImg, ...echoedOut1, toolOut1, toolOut2]
  const t2 = begin(t2Input)
  assert.deepEqual(t2.wsReplay, { previous_response_id: 'resp_1' })
  assert.equal(t2.rewritten, true)
  // User image object reference is preserved without cloning, while assistant outputs match upstream verbatim.
  assert.equal(t2.replayBody.input[1], userImg)
  assert.deepEqual(t2.replayBody.input.slice(2, 6), upstreamOut1)

  const upstreamOut2 = [
    {
      type: 'message',
      id: 'msg_2',
      role: 'assistant',
      status: 'completed',
      metadata: { turn_id: 't2' },
      content: [{ type: 'output_text', text: 'done', annotations: [], logprobs: [] }],
    },
  ]
  t2.finish({ id: 'resp_2', status: 'completed', output: upstreamOut2 })

  // Turn 3 continues with both Turn 1 and Turn 2 stripped outputs -> must match resp_2 and restore both.
  const echoedOut2 = [
    {
      type: 'message',
      id: 'msg_2',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'done' }],
    },
  ]
  const u3 = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] }
  const t3 = begin([...t2Input, ...echoedOut2, u3])
  assert.deepEqual(t3.wsReplay, { previous_response_id: 'resp_2' })
  assert.equal(t3.rewritten, true)
  assert.equal(t3.replayBody.input[1], userImg)
  assert.deepEqual(t3.replayBody.input.slice(2, 6), upstreamOut1)
  assert.deepEqual(t3.replayBody.input[8], upstreamOut2[0])

  // invalidate clears the tip immediately.
  t3.invalidate()
  assert.deepEqual(begin([...t2Input, ...echoedOut2, u3]).wsReplay, {})
})

test('canonical matching misses on semantic changes and keeps oversized exact prefixes', () => {
  const cache = new CodexReplayReceipts()
  const begin = (input, sess = 's') => cache.begin({ model: 'gpt-5.4', input }, { 'session-id': sess }, ['k', 's', 'p'])
  const head = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' }] }]
  const next = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'follow' }] }]

  // 1. Non-empty annotations stripped -> miss.
  const outAnnot = [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'a', annotations: [{ type: 'url_citation', url: 'https://x.test' }] }],
    },
  ]
  const rAnnot = begin(head, 'annot')
  rAnnot.finish({ id: 'r_annot', status: 'completed', output: outAnnot })
  assert.deepEqual(
    begin(
      [...head, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' }] }, ...next],
      'annot',
    ).wsReplay,
    {},
  )

  // 2. Non-completed status stripped -> miss.
  const outInc = [
    { type: 'message', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'a' }] },
  ]
  const rInc = begin(head, 'inc')
  rInc.finish({ id: 'r_inc', status: 'completed', output: outInc })
  assert.deepEqual(
    begin(
      [...head, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' }] }, ...next],
      'inc',
    ).wsReplay,
    {},
  )

  // 3. Function call argument value changed -> miss.
  const outFc = [
    { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"file_path":"a.txt"}', status: 'completed' },
  ]
  const rFc = begin(head, 'fc')
  rFc.finish({ id: 'r_fc', status: 'completed', output: outFc })
  assert.deepEqual(
    begin(
      [...head, { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"file_path":"b.txt"}' }, ...next],
      'fc',
    ).wsReplay,
    {},
  )

  // 4. Non-empty reasoning content stripped -> miss.
  const outReason = [
    { type: 'reasoning', encrypted_content: 'e', summary: [], content: [{ type: 'reasoning_text', text: 'x' }] },
  ]
  const rReason = begin(head, 'reason')
  rReason.finish({ id: 'r_reason', status: 'completed', output: outReason })
  assert.deepEqual(
    begin([...head, { type: 'reasoning', encrypted_content: 'e', summary: [] }, ...next], 'reason').wsReplay,
    {},
  )

  // A digest-only receipt still matches an exact echo of a large output.
  const hugeOutput = [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'x'.repeat(600 * 1024) }],
    },
  ]
  const rHuge = begin(head, 'huge')
  rHuge.finish({ id: 'r_huge', status: 'completed', output: hugeOutput })
  const hugeBody = begin([...head, ...hugeOutput, ...next], 'huge')
  assert.deepEqual(hugeBody.wsReplay, { previous_response_id: 'r_huge' })
  assert.equal(hugeBody.rewritten, false)
  const { status, ...strippedHuge } = hugeOutput[0]
  assert.deepEqual(begin([...head, strippedHuge, ...next], 'huge').wsReplay, {})
})

test('local shell output can reference the generated item ID or the call ID', () => {
  const call = { type: 'local_shell_call', id: 'lsh_1', call_id: 'call_1', action: { type: 'exec' } }
  const paired = (ref) =>
    hasSelfContainedInput({ input: [call, { type: 'local_shell_call_output', output: 'ok', ...ref }] })
  assert.ok(paired({ id: call.call_id }))
  assert.ok(paired({ id: call.id }))
  assert.ok(paired({ call_id: call.call_id }))
  assert.equal(paired({ id: 'lsh_other' }), false)
  assert.equal(paired({ call_id: 'call_other' }), false)
  assert.equal(hasSelfContainedInput({ input: [{ type: 'web_search_call', action: [] }] }), false)
})

test('only omitted output metadata can be restored and a missed branch keeps its own history', () => {
  const cache = new CodexReplayReceipts()
  const begin = (input) => cache.begin({ input }, {}, [])
  const head = { role: 'user', content: 'hello', metadata: { turn: 1 } }
  const out = {
    role: 'assistant',
    content: 'ok',
    status: 'completed',
    metadata: { turn: 1 },
    internal_chat_message_metadata_passthrough: { stamp: 1 },
  }
  begin([head]).finish({ id: 'r1', status: 'completed', output: [out] })
  const stripped = { role: 'assistant', content: 'ok' }
  const delta = { role: 'user', content: 'next' }
  for (const change of [
    { metadata: { turn: 2 } },
    { metadata: null },
    { internal_chat_message_metadata_passthrough: { stamp: 2 } },
  ]) {
    const edited = [head, { ...stripped, ...change }, delta]
    const receipt = begin(edited)
    assert.deepEqual(receipt.wsReplay, {})
    assert.equal(receipt.replayBody.input, edited)
  }
  assert.equal(begin([head, structuredClone(out), delta]).rewritten, false)
  const branch = [{ ...head, metadata: { turn: 2 } }, stripped, delta]
  const miss = begin(branch)
  assert.deepEqual(miss.wsReplay, {})
  assert.equal(miss.replayBody.input, branch)
  miss.finish({ id: 'branch', status: 'completed', output: [out] })
  const continued = begin([...branch, stripped, delta])
  assert.deepEqual(continued.wsReplay, { previous_response_id: 'branch' })
  assert.deepEqual(continued.replayBody.input[1], stripped)
})

test('tool argument comparison preserves JSON number literals and significant whitespace', () => {
  const cache = new CodexReplayReceipts()
  const head = { role: 'user', content: 'lookup' }
  const args = '{"id":9007199254740992,"label":"a b"}'
  const call = { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: args }
  const output = { type: 'function_call_output', call_id: 'c1', output: 'ok' }
  const begin = (input) => cache.begin({ input }, {}, [])
  begin([head]).finish({ id: 'r1', status: 'completed', output: [call] })
  for (const changed of [
    args.replace('992', '993'),
    args.replace('a b', 'ab'),
    args.replace('"id":', '"id":0,"id":'),
  ]) {
    const request = [head, { ...call, arguments: changed }, output]
    const receipt = begin(request)
    assert.deepEqual(receipt.wsReplay, {})
    assert.equal(receipt.replayBody.input, request)
  }
  assert.deepEqual(begin([head, { ...call, arguments: args.replace(':', ': ') }, output]).wsReplay, {
    previous_response_id: 'r1',
  })
})

test('cumulative and global override limits preserve exact receipts', () => {
  const cache = new CodexReplayReceipts()
  const begin = (input, session) => cache.begin({ input }, { 'session-id': session }, [])
  const head = { role: 'user', content: 'hello' }
  const out = { role: 'assistant', status: 'completed', content: 'x'.repeat(300 * 1024) }
  const stripped = { role: 'assistant', content: out.content }
  const next = { role: 'user', content: 'next' }
  const seed = (session) => begin([head], session).finish({ id: 'r1', status: 'completed', output: [out] })
  seed('long')
  const turn2 = begin([head, stripped, next], 'long')
  assert.equal(turn2.rewritten, true)
  turn2.finish({ id: 'r2', status: 'completed', output: [out] })
  assert.deepEqual(begin([head, out, next, out, next], 'long').wsReplay, { previous_response_id: 'r2' })
  assert.deepEqual(begin([head, stripped, next, out, next], 'long').wsReplay, {})
  for (let i = 0; i < 110; i++) seed(String(i))
  assert.deepEqual(begin([head, out, next], '0').wsReplay, { previous_response_id: 'r1' })
  assert.deepEqual(begin([head, stripped, next], '0').wsReplay, {})
  assert.equal(begin([head, stripped, next], '109').rewritten, true)
})
