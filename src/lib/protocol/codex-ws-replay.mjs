// Stateless callers can send the whole conversation on every turn. Keep only digests and
// completed response IDs here. The kernel owns the upstream socket and the final replay decision.
import { createHash } from 'node:crypto'

const MAX_TIPS = 2048
const TIP_TTL_MS = 5 * 60_000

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

export function hasSelfContainedInput(body) {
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
  for (const item of body.input) {
    if (typeof item === 'string' || (item?.role && item.content != null && (!item.type || item.type === 'message')))
      continue
    if (['reasoning', 'compaction'].includes(item?.type) && item.encrypted_content) continue
    if (!item?.call_id) return false
    if (['function_call', 'custom_tool_call', 'computer_call'].includes(item.type)) {
      calls.add(item.type + ':' + item.call_id)
    } else if (
      typeof item.type !== 'string' ||
      !item.type.endsWith('_output') ||
      !calls.has(item.type.slice(0, -7) + ':' + item.call_id)
    )
      return false
  }
  return true
}

// The kernel pools by x-codex-window-id. Only ignore headers that can vary on a reused connection.
const perTurnHeaders = new Set(['x-client-request-id', 'x-codex-turn-metadata', 'x-codex-turn-state'])

// One completed tip per upstream session and request configuration. The kernel
// still receives the full body and validates its own connection-local prefix.
export class CodexReplayReceipts {
  #tips = new Map()

  begin(body, headers, scope, now = Date.now()) {
    const { input, ...options } = body
    const stableHeaders = Object.fromEntries(Object.entries(headers).filter(([name]) => !perTurnHeaders.has(name)))
    const binding = hashValue(createHash('sha256'), [scope, stableHeaders, options])
    if (!binding) return null
    const key = binding.digest('hex')
    const tip = this.#tips.get(key)
    const inputLength = input.length
    const hash = createHash('sha256')
    let previousId
    for (const [i, item] of input.entries()) {
      if (tip && tip.expires > now && i === tip.length && hash.copy().digest('hex') === tip.digest) previousId = tip.id
      if (!hashValue(hash, item)) return null
    }

    return {
      wsReplay: previousId ? { previous_response_id: previousId } : {},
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
        const complete = hash.copy()
        for (const item of response.output) if (!hashValue(complete, item)) return
        this.#tips.delete(key)
        if (this.#tips.size >= MAX_TIPS) this.#tips.delete(this.#tips.keys().next().value)
        this.#tips.set(key, {
          length: inputLength + response.output.length,
          digest: complete.digest('hex'),
          id: response.id,
          expires: Date.now() + TIP_TTL_MS,
        })
      },
    }
  }
}

export const codexReplayReceipts = new CodexReplayReceipts()
