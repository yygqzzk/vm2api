/**
 * Shared HTTP helpers for protocol and panel. SSE headers flush immediately
 * and optionally disable Nagle so Claude Code subagent tokens are not delayed.
 */
import { createGunzip, createZstdDecompress } from 'node:zlib'
import { ErrorCode, ErrorType, makeError } from '../core/errors.mjs'
import { CORS_ALLOW_HEADERS, corsHeadersForRequest } from './cors.mjs'
import { GATEWAY_RETRY_HEADER } from '../fork/gateway-retry.mjs'

export { CORS_ALLOW_HEADERS } from './cors.mjs'

export function corsHeaders(extra = {}, req = null) {
  return corsHeadersForRequest(req, extra)
}

function requestFromResponse(res) {
  return res?.req || res?._kinReq || null
}

function drainAndFail(req, reject, error) {
  req.removeAllListeners('data')
  req.on('data', () => {})
  req.resume()
  reject(error)
}

function makeBodyTooLargeError(maxBytes, received, compressedReceived) {
  const details = { max_bytes: maxBytes, received }
  if (compressedReceived !== undefined) {
    details.compressed_received = compressedReceived
  }
  return makeError({
    type: ErrorType.INVALID_REQUEST,
    code: ErrorCode.BODY_TOO_LARGE,
    message: `Request body exceeds limit of ${maxBytes} bytes`,
    status: 413,
    details,
  })
}

function collectRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const onData = (c) => {
      if (settled) return
      size += c.length
      if (size > maxBytes) {
        fail(makeBodyTooLargeError(maxBytes, size))
        return
      }
      chunks.push(c)
    }
    const onEnd = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks))
    }
    const onError = (e) =>
      fail(
        makeError({
          type: ErrorType.API,
          code: 'request_stream_error',
          message: String(e?.message || e),
          status: 400,
        }),
      )
    const onAborted = () =>
      fail(
        makeError({
          type: ErrorType.API,
          code: 'request_aborted',
          message: 'Request stream aborted before completion',
          status: 400,
        }),
      )
    const onClose = () => {
      if (!settled && req.complete === false) onAborted()
    }
    const cleanup = () => {
      req.off?.('data', onData)
      req.off?.('end', onEnd)
      req.off?.('error', onError)
      req.off?.('aborted', onAborted)
      req.off?.('close', onClose)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      drainAndFail(req, reject, error)
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function collectCompressedBody(req, maxBytes, encoding) {
  return new Promise((resolve, reject) => {
    const decompressor = encoding === 'zstd' ? createZstdDecompress() : createGunzip()
    const chunks = []
    let rawSize = 0
    let decompressedSize = 0
    let settled = false

    const cleanup = () => {
      req.off?.('data', onData)
      req.off?.('end', onEnd)
      req.off?.('error', onError)
      req.off?.('aborted', onAborted)
      req.off?.('close', onClose)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      decompressor.destroy()
      drainAndFail(req, reject, error)
    }

    decompressor.on('drain', () => {
      if (!settled) req.resume()
    })

    decompressor.on('data', (chunk) => {
      if (settled) return
      decompressedSize += chunk.length
      if (decompressedSize > maxBytes) {
        fail(makeBodyTooLargeError(maxBytes, decompressedSize, rawSize))
        return
      }
      chunks.push(chunk)
    })

    decompressor.on('end', () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks))
    })

    decompressor.on('error', (e) => {
      fail(
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: 'invalid_compressed_body',
          message: `Invalid ${encoding} request body: ${e?.message || e}`,
          status: 400,
          details: { content_encoding: encoding },
        }),
      )
    })

    const onData = (chunk) => {
      if (settled) return
      rawSize += chunk.length
      if (rawSize > maxBytes) {
        fail(makeBodyTooLargeError(maxBytes, rawSize))
        return
      }
      if (!decompressor.write(chunk)) {
        req.pause()
      }
    }

    const onEnd = () => {
      if (settled) return
      if (rawSize === 0) {
        settled = true
        cleanup()
        decompressor.destroy()
        resolve(Buffer.alloc(0))
        return
      }
      decompressor.end()
    }

    const onError = (e) => {
      fail(
        makeError({
          type: ErrorType.API,
          code: 'request_stream_error',
          message: String(e?.message || e),
          status: 400,
        }),
      )
    }

    const onAborted = () => {
      fail(
        makeError({
          type: ErrorType.API,
          code: 'request_aborted',
          message: 'Request stream aborted before completion',
          status: 400,
        }),
      )
    }

    const onClose = () => {
      if (!settled && req.complete === false) onAborted()
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function collectBody(req, maxBytes) {
  const encoding = String(req?.headers?.['content-encoding'] || '')
    .trim()
    .toLowerCase()

  if (!encoding || encoding === 'identity') {
    return collectRawBody(req, maxBytes)
  }
  if (encoding === 'zstd' || encoding === 'gzip') {
    return collectCompressedBody(req, maxBytes, encoding)
  }

  return new Promise((_, reject) => {
    drainAndFail(
      req,
      reject,
      makeError({
        type: ErrorType.INVALID_REQUEST,
        code: 'unsupported_content_encoding',
        message: `Unsupported Content-Encoding: ${encoding}`,
        status: 415,
        details: { content_encoding: encoding },
      }),
    )
  })
}

export function readBody(req, maxBytes) {
  return collectBody(req, maxBytes).then((buf) => {
    const raw = buf.toString('utf8')
    if (!raw) return {}
    try {
      return JSON.parse(raw)
    } catch (e) {
      throw makeError({
        type: ErrorType.INVALID_REQUEST,
        code: ErrorCode.INVALID_JSON,
        message: 'Request body is not valid JSON: ' + (e.message || 'parse error'),
        status: 400,
        details: { parse_error: String(e.message || e) },
      })
    }
  })
}

/**
 * Node 的 WHATWG URL 会拒绝未加括号的 IPv6、非 ASCII Host、空 Host。
 * 安装探活打的是 127.0.0.1，浏览器若用这类 Host 打开 /cc，旧代码在进路由前就 500。
 * Host 解析失败时仍用路径路由；路径本身非法才返回 null。
 */
export function parseRequestUrl(req) {
  const raw = req?.url || '/'
  const host = String(req?.headers?.host || '').trim()
  const bases = []
  if (host) bases.push(`http://${host}`)
  bases.push('http://127.0.0.1')
  for (const base of bases) {
    try {
      return new URL(raw, base)
    } catch {
      // try the next base
    }
  }
  return null
}

export function readRawBody(req, maxBytes) {
  return collectBody(req, maxBytes)
}

export function applySseSocketTuning(res, { tcpNodelay = true } = {}) {
  if (typeof res.flushHeaders === 'function') {
    try {
      res.flushHeaders()
    } catch {}
  }
  if (tcpNodelay !== false) {
    try {
      res.socket?.setNoDelay?.(true)
    } catch {}
  }
}

const OFFICIAL_RESPONSE_HEADER_EXACT = new Set([
  'request-id',
  'retry-after',
  'x-should-retry',
  'anthropic-organization-id',
  'anthropic-should-fallback',
  'cf-ray',
])

const RESERVED_GATEWAY_HEADERS = new Set([
  'content-type',
  'cache-control',
  'connection',
  'x-accel-buffering',
  'x-kin-rewrite',
  'x-kin-spec-stripped',
  'x-request-id',
  'x-kin-request-id',
  'set-cookie',
  'transfer-encoding',
  'content-length',
])

/**
 * Extract allowlisted official Anthropic/upstream HTTP response headers for
 * end-to-end client forwarding without ever overwriting gateway headers
 * (`x-request-id`, `x-kin-request-id`, `x-kin-rewrite`, `content-type`, CORS).
 */
export function extractOfficialResponseHeaders(upstreamHeaders = null) {
  if (!upstreamHeaders || typeof upstreamHeaders !== 'object' || Array.isArray(upstreamHeaders)) return {}
  const out = {}
  for (const [rawKey, rawValue] of Object.entries(upstreamHeaders)) {
    if (rawValue == null) continue
    const key = String(rawKey).trim().toLowerCase()
    if (!key || RESERVED_GATEWAY_HEADERS.has(key)) continue
    if (!OFFICIAL_RESPONSE_HEADER_EXACT.has(key) && !key.startsWith('anthropic-ratelimit-')) continue
    const value = Array.isArray(rawValue)
      ? rawValue
          .map((item) => String(item ?? '').trim())
          .filter(Boolean)
          .join(', ')
      : String(rawValue).trim()
    if (!value || /[\r\n]/.test(value)) continue
    out[key] = value
  }
  return out
}

export function createRespond(cfg, options = {}) {
  const resolveNodelay = () => {
    if (typeof options.tcpNodelay === 'function') return options.tcpNodelay() !== false
    return options.tcpNodelay !== false
  }

  function json(res, status, body, upstreamHeaders = null) {
    const data = JSON.stringify(body)
    const forwarded = extractOfficialResponseHeaders(upstreamHeaders)
    const headers = corsHeadersForRequest(requestFromResponse(res), {
      ...forwarded,
      'content-type': 'application/json; charset=utf-8',
      'x-kin-rewrite': cfg.rewrite.enabled ? 'on' : 'off',
    })
    if (res._kinRequestId) {
      headers['x-request-id'] = res._kinRequestId
      if (status >= 400) {
        headers[GATEWAY_RETRY_HEADER] = res._kinGatewayRetry || 'never'
        if (status === 429 && headers[GATEWAY_RETRY_HEADER] === 'never' && res._kinExternalFallback) {
          headers['x-vm2api-fallback'] = 'non-vm-channel'
        }
      }
    }
    if (res._kinSpecStripped) headers['x-kin-spec-stripped'] = res._kinSpecStripped
    if (body?.error?.details?.retryable === false && !Object.hasOwn(headers, 'x-should-retry')) {
      headers['x-should-retry'] = 'false'
    }
    res.writeHead(status, headers)
    res.end(data)
  }

  function writeSSEHeaders(res, upstreamHeaders = null) {
    const forwarded = extractOfficialResponseHeaders(upstreamHeaders)
    const headers = corsHeadersForRequest(requestFromResponse(res), {
      ...forwarded,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-kin-rewrite': cfg.rewrite.enabled ? 'on' : 'off',
    })
    if (res._kinRequestId) headers['x-request-id'] = res._kinRequestId
    if (res._kinSpecStripped) headers['x-kin-spec-stripped'] = res._kinSpecStripped
    if (Number.isFinite(res._kinLifecycleHoldMs) && res._kinLifecycleHoldMs > 0) {
      headers['x-vm2api-lifecycle-hold-ms'] = String(Math.round(res._kinLifecycleHoldMs))
    }
    res.writeHead(200, headers)
    applySseSocketTuning(res, { tcpNodelay: resolveNodelay() })
  }

  return { json, writeSSEHeaders, readBody, readRawBody, corsHeaders }
}
