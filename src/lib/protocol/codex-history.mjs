// Stateless callers can send the whole conversation on every turn. Keep only digests and
// completed response IDs here. The kernel owns the upstream socket and the final replay decision.
import { createHash, randomUUID } from 'node:crypto'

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
    const comma = url.indexOf(',')
    if (comma < 7 || url.slice(comma - 7, comma).toLowerCase() !== ';base64') return
    const encoded = url.slice(comma + 1)
    const clean = /\s/.test(encoded) ? encoded.replace(/\s/g, '') : encoded
    bytes += Buffer.byteLength(clean, 'base64')
  }
  return { image_count: imageCount, inline_image_bytes: bytes }
}

// Classify only the paired Codex signals. A model or user-agent can serve both workloads.
export function isCodexMemoryTurn(headers) {
  if (process.env.VM2API_CODEX_MEMORY_LANE === '0') return false
  const raw = headers?.['x-codex-turn-metadata']
  if (typeof raw !== 'string' || raw.length > 16_384) return false
  try {
    const meta = JSON.parse(raw)
    return meta?.request_kind === 'memory' && meta.thread_source === 'memory_consolidation'
  } catch {
    return false
  }
}

// Inline Codex tool declarations are portable when the namespace contains only client tools.
function isClientTool(tool) {
  return tool?.type === 'function' || tool?.type === 'custom'
}

export function hasSelfContainedInput(body, { crossAccount = false } = {}) {
  const input = crossAccount && typeof body.input === 'string' && body.input.length ? [body.input] : body.input
  if (
    body.conversation ||
    body.previous_response_id ||
    body.generate === false ||
    body.background ||
    body.store === true ||
    !Array.isArray(input) ||
    !input.length
  )
    return false
  if (
    crossAccount &&
    (body.prompt?.id ||
      (Array.isArray(body.tools) &&
        body.tools.some(
          (tool) =>
            tool?.vector_store_ids?.length || tool?.container?.file_ids?.length || typeof tool?.container === 'string',
        )))
  )
    return false
  const calls = new Set()
  for (const item of input) {
    if (
      crossAccount &&
      (item?.encrypted_content ||
        [item?.content, item?.output].some((parts) =>
          (Array.isArray(parts) ? parts : [parts]).some(
            (part) => part?.file_id || part?.image_file?.file_id || part?.file?.file_id,
          ),
        ))
    )
      return false
    if (crossAccount && item?.type === 'additional_tools') {
      if (
        !Array.isArray(item.tools) ||
        !item.tools.every(
          (tool) =>
            isClientTool(tool) ||
            (tool?.type === 'namespace' && Array.isArray(tool.tools) && tool.tools.every(isClientTool)),
        )
      )
        return false
      continue
    }
    if (typeof item === 'string' || (item?.role && item.content != null && (!item.type || item.type === 'message')))
      continue
    if (['reasoning', 'compaction'].includes(item?.type) && item.encrypted_content) continue
    if (!item?.call_id) return false
    if (['function_call', 'custom_tool_call', 'computer_call'].includes(item.type)) {
      calls.add(item.type + ':' + item.call_id)
    } else {
      if (typeof item.type !== 'string' || !item.type.endsWith('_output')) return false
      const key = item.type.slice(0, -7) + ':' + item.call_id
      if (!calls.has(key)) return false
      if (crossAccount) calls.delete(key)
    }
  }
  return !crossAccount || calls.size === 0
}

export class CodexHistory {
  #tips = new Map()

  #remember(key, tip) {
    this.#tips.delete(key)
    if (this.#tips.size >= MAX_TIPS) this.#tips.delete(this.#tips.keys().next().value)
    this.#tips.set(key, tip)
  }

  begin(scope, input, infer) {
    const hash = hashValue(createHash('sha256'), scope)
    let branch
    let receipt
    const now = Date.now()
    for (const item of input) {
      const tip = this.#tips.get(hash.copy().digest('hex'))
      if (tip && tip.expires > now) {
        branch = tip.branch
        receipt = tip.receipt
      }
      if (!hashValue(hash, item)) return null
    }
    // Consume a completed branch once. Siblings arriving concurrently get independent leases.
    if (infer && branch) {
      for (const key of branch.keys) {
        if (this.#tips.get(key)?.branch === branch) this.#tips.delete(key)
      }
    }
    const sessionId = infer ? branch?.id || randomUUID() : null
    const inputKey = hash.copy().digest('hex')
    return {
      sessionId,
      matchedBranch: !!branch,
      receipt,
      finish: (output, nextReceipt) => {
        const expires = Date.now() + TIP_TTL_MS
        const keys = [inputKey]
        const next = sessionId ? { id: sessionId, keys } : null
        if (next) this.#remember(inputKey, { expires, branch: next })
        if (!nextReceipt || !Array.isArray(output) || !output.length) return
        const complete = hash.copy()
        for (const item of output) {
          if (!hashValue(complete, item)) return
        }
        const key = complete.digest('hex')
        keys.push(key)
        this.#remember(key, { expires, branch: next, receipt: nextReceipt })
      },
    }
  }
}

export function replayBinding(body, vmId, account, pool, headers) {
  const { input, ...options } = body
  const { 'x-client-request-id': requestId, ...sessionHeaders } = headers
  const hash = createHash('sha256')
  return hashValue(hash, [vmId, account, pool, sessionHeaders, options]) ? hash.digest('hex') : null
}
