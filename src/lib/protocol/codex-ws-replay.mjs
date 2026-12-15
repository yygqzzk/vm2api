// The kernel owns the upstream socket. Receipts verify the full history before suggesting a continuation.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const MAX_TIPS = 2048
const TIP_TTL_MS = 5 * 60_000
const MAX_TIP_OVERRIDE_BYTES = 512 * 1024
const MAX_TOTAL_OVERRIDE_BYTES = 32 * 1024 * 1024

// Frame strings without copying large data URLs into a second JSON string.
function hashValue(hash, value, depth = 0) {
  if (depth > 128) return false
  if (typeof value === 'string') {
    const wellFormed = value.isWellFormed()
    hash.update(`${wellFormed ? 's' : 'u'}${value.length}:`)
    hash.update(value, wellFormed ? 'utf8' : 'utf16le')
  } else if (Array.isArray(value)) {
    hash.update('[')
    for (const entry of value) {
      if (!hashValue(hash, entry, depth + 1)) return false
    }
    hash.update(']')
  } else if (value && typeof value === 'object') {
    hash.update('{')
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      hashValue(hash, key)
      if (!hashValue(hash, value[key], depth + 1)) return false
    }
    hash.update('}')
  } else {
    hash.update(JSON.stringify(value ?? null) + ';')
  }
  return hash
}

function hashItems(hash, items, start = 0, end = items.length) {
  for (let i = start; i < end; i++) if (!hashValue(hash, items[i])) return false
  return hash
}

function compactArguments(text) {
  return text.replace(/"(?:\\.|[^"\\])*"|[ \r\n\t]+/gs, (token) => (token[0] === '"' ? token : ''))
}

function equivalentArguments(a, b) {
  try {
    const left = JSON.parse(a)
    const right = JSON.parse(b)
    const compactA = compactArguments(a)
    const compactB = compactArguments(b)
    if (compactA === compactB) return true
    // Reordered keys are safe only when parsing round-trips both inputs, including every numeric literal.
    return JSON.stringify(left) === compactA && JSON.stringify(right) === compactB && isDeepStrictEqual(left, right)
  } catch {
    return false
  }
}

function reconcileOutput(item, raw) {
  if (
    !item ||
    !raw ||
    typeof item !== 'object' ||
    typeof raw !== 'object' ||
    item.type !== raw.type ||
    isDeepStrictEqual(item, raw)
  )
    return item
  const echo = { ...raw }
  for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) {
    if (!Object.hasOwn(item, key)) delete echo[key]
  }
  if (!Object.hasOwn(item, 'status') && raw.status === 'completed') delete echo.status
  if (
    item.type === 'reasoning' &&
    !Object.hasOwn(item, 'content') &&
    (raw.content === null || (Array.isArray(raw.content) && !raw.content.length))
  )
    delete echo.content
  if (
    item.type === 'function_call' &&
    typeof item.arguments === 'string' &&
    typeof raw.arguments === 'string' &&
    item.arguments !== raw.arguments &&
    equivalentArguments(item.arguments, raw.arguments)
  )
    echo.arguments = item.arguments
  if ((!item.type || item.type === 'message') && Array.isArray(raw.content) && Array.isArray(item.content)) {
    echo.content = raw.content.map((part, i) => {
      const client = item.content[i]
      if (part?.type !== 'output_text' || client?.type !== 'output_text') return part
      const text = { ...part }
      for (const key of ['annotations', 'logprobs']) {
        if (!Object.hasOwn(client, key) && Array.isArray(part[key]) && !part[key].length) delete text[key]
      }
      return text
    })
  }
  return isDeepStrictEqual(echo, item) ? raw : item
}

export function codexImageStats(input) {
  let imageCount = 0
  let bytes = 0
  for (const item of Array.isArray(input) ? input : []) {
    const parts = Array.isArray(item?.content) ? item.content : item?.output
    if (Array.isArray(parts)) {
      for (const part of parts) countImage(part)
    } else if (item?.type === 'computer_call_output') countImage(parts)
  }
  function countImage(part) {
    if (part?.type !== 'input_image' && part?.type !== 'computer_screenshot') return
    imageCount++
    const url = part.image_url
    if (typeof url !== 'string' || !/^data:image\//i.test(url)) return
    const comma = url.slice(0, 256).indexOf(',')
    if (comma < 7 || url.slice(comma - 7, comma).toLowerCase() !== ';base64') return
    const encoded = url.slice(comma + 1)
    bytes += Buffer.byteLength(encoded, 'base64')
  }
  return { image_count: imageCount, estimated_inline_image_bytes: bytes }
}

export function hasSelfContainedInput(body, { fullRetry = false } = {}) {
  if (
    body.conversation ||
    body.previous_response_id ||
    body.generate === false ||
    body.background ||
    body.store === true ||
    !Array.isArray(body.input) ||
    !body.input.length
  )
    return false
  const calls = new Set()
  let hasContext = false
  for (const item of body.input) {
    if (fullRetry) {
      // The full retry needs no verifiable prefix. Preserve inline history, including
      // summary-only reasoning, but never depend on an item stored by the provider.
      if (item?.type === 'agent_message' && item.content != null) continue
      if (item?.type === 'reasoning' && Array.isArray(item.summary)) continue
      if (typeof item === 'string' || item?.role === 'user' || item?.type === 'compaction') hasContext = true
    }
    if (typeof item === 'string' || (item?.role && item.content != null && (!item.type || item.type === 'message')))
      continue
    if (item?.type === 'additional_tools' && Array.isArray(item.tools)) continue
    if (
      item?.type === 'web_search_call' &&
      item.action &&
      typeof item.action === 'object' &&
      !Array.isArray(item.action)
    )
      continue
    if (['reasoning', 'compaction'].includes(item?.type) && item.encrypted_content) continue
    const callId = item?.call_id ?? (item?.type === 'local_shell_call_output' ? item.id : undefined)
    if (typeof callId !== 'string' || !callId) return false
    if (['function_call', 'custom_tool_call', 'computer_call', 'local_shell_call'].includes(item.type)) {
      calls.add(item.type + ':' + callId)
      if (item.type === 'local_shell_call' && typeof item.id === 'string' && item.id) {
        calls.add('local_shell_call:' + item.id)
      }
    } else if (
      typeof item.type !== 'string' ||
      !item.type.endsWith('_output') ||
      !calls.has(item.type.slice(0, -7) + ':' + callId)
    )
      return false
  }
  return !fullRetry || (hasContext && body.input.length > 1 && !body.conversation_id)
}

// The kernel pools by x-codex-window-id. Only ignore headers that can vary on a reused connection.
const perTurnHeaders = new Set(['x-client-request-id', 'x-codex-turn-metadata', 'x-codex-turn-state'])

// One completed tip per upstream session and request configuration. The kernel
// still receives the full body and validates its own connection-local prefix.
export class CodexReplayReceipts {
  #tips = new Map()
  #totalOverrideBytes = 0

  #deleteTip(key) {
    const prev = this.#tips.get(key)
    if (!prev) return
    this.#tips.delete(key)
    this.#totalOverrideBytes = Math.max(0, this.#totalOverrideBytes - (prev.overrideBytes || 0))
  }

  #setTip(key, entry) {
    this.#deleteTip(key)
    if (this.#tips.size >= MAX_TIPS) this.#deleteTip(this.#tips.keys().next().value)
    for (const tip of this.#tips.values()) {
      if (this.#totalOverrideBytes + entry.overrideBytes <= MAX_TOTAL_OVERRIDE_BYTES) break
      this.#totalOverrideBytes -= tip.overrideBytes
      tip.overrideBytes = 0
      tip.outputOverrides = null
    }
    this.#tips.set(key, entry)
    this.#totalOverrideBytes += entry.overrideBytes
  }

  begin(body, headers, scope, now = Date.now()) {
    const { input, ...options } = body
    const stableHeaders = Object.fromEntries(Object.entries(headers).filter(([name]) => !perTurnHeaders.has(name)))
    const binding = hashValue(createHash('sha256'), [scope, stableHeaders, options])
    if (!binding) return null
    const key = binding.digest('hex')
    const tip = this.#tips.get(key)
    const inputLength = input.length
    let hash = createHash('sha256')
    let matchedTip = null
    let replayBody = body
    let start = 0
    if (tip && tip.expires > now && inputLength > tip.length) {
      let candidate = input
      for (const [i, raw] of tip.outputOverrides || []) {
        const item = reconcileOutput(input[i], raw)
        if (item === input[i]) continue
        if (candidate === input) candidate = input.slice()
        candidate[i] = item
      }
      if (!hashItems(hash, candidate, 0, tip.length)) return null
      start = tip.length
      if (hash.copy().digest('hex') === tip.digest) {
        matchedTip = tip
        if (candidate !== input) replayBody = { ...body, input: candidate }
      } else if (candidate !== input) {
        // A different branch was sent verbatim. Its next receipt must describe that actual input.
        hash = createHash('sha256')
        start = 0
      }
    }
    if (!hashItems(hash, input, start)) return null
    return {
      wsReplay: matchedTip ? { previous_response_id: matchedTip.id } : {},
      replayBody,
      rewritten: replayBody !== body,
      invalidate: () => {
        if (matchedTip && this.#tips.get(key) === matchedTip) this.#deleteTip(key)
      },
      finish: (response) => {
        if (
          response?.status !== 'completed' ||
          typeof response.id !== 'string' ||
          !response.id ||
          response.id.length > 256 ||
          !Array.isArray(response.output) ||
          !response.output.length
        )
          return
        const complete = hashItems(hash.copy(), response.output)
        if (!complete) return
        let nextOverrides = new Map(matchedTip?.outputOverrides)
        let overrideBytes = matchedTip?.overrideBytes || 0
        for (const [j, item] of response.output.entries()) {
          const serialized = JSON.stringify(item)
          overrideBytes += serialized === undefined ? Infinity : Buffer.byteLength(serialized)
          if (overrideBytes > MAX_TIP_OVERRIDE_BYTES) {
            nextOverrides = null
            overrideBytes = 0
            break
          }
          nextOverrides.set(inputLength + j, JSON.parse(serialized))
        }
        this.#setTip(key, {
          length: inputLength + response.output.length,
          digest: complete.digest('hex'),
          id: response.id,
          expires: Date.now() + TIP_TTL_MS,
          outputOverrides: nextOverrides,
          overrideBytes,
        })
      },
    }
  }
}

export const codexReplayReceipts = new CodexReplayReceipts()
