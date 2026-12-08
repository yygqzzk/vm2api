/**
 * Codex usage and rate-limit windows.
 *
 * extra keys (direct used %, never inverted):
 *   codex_5h_used_percent / codex_7d_used_percent
 *   codex_primary_* (7d fallback without minutes) / codex_secondary_* (5h fallback without minutes)
 * Normalization classifies windows by their actual positive `window_minutes`
 * (`300` -> `5h`, `1440` -> `24h`, `10080` -> `7d`, etc.) and ignores non-positive records.
 */

function num(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function int(value) {
  const n = num(value)
  return n == null ? null : Math.trunc(n)
}

function lowerActiveLimit(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (v == null) continue
    const s = String(v).trim()
    if (s) return s
  }
  return ''
}

/**
 * Upstream ChatGPT/Codex responses may stamp non-primary `x-codex-active-limit`
 * buckets (e.g. `codex_bengalfox`, `codex_spark`). Ignore non-primary buckets
 * so secondary/model-specific windows never overwrite the primary 5h/7d view.
 */
export function isNonPrimaryCodexActiveLimit(value) {
  const normalized = lowerActiveLimit(value)
  return Boolean(normalized && normalized !== 'codex')
}

function normalizeResetMs(rawResetAt, rawResetAfter, now = Date.now()) {
  const after = int(rawResetAfter)
  if (rawResetAt != null && rawResetAt !== '') {
    if (typeof rawResetAt === 'number' || /^-?\d+(?:\.\d+)?$/.test(String(rawResetAt).trim())) {
      const n = Number(rawResetAt)
      if (Number.isFinite(n) && n > 0) return n > 1e12 ? Math.trunc(n) : Math.trunc(n * 1000)
    } else {
      const parsed = Date.parse(String(rawResetAt))
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  return after != null ? now + after * 1000 : null
}

/**
 * Extract future reset epoch ms from Codex JSON error bodies / messages when
 * upstream omits `x-codex-*-reset-*` / `Retry-After` headers.
 */
export function parseCodexBodyResetMs(body, now = Date.now()) {
  const err = body?.error && typeof body.error === 'object' ? body.error : body
  if (!err || typeof err !== 'object') return null
  const candidateAt = err.resets_at ?? err.reset_at ?? err.limited_until
  const atMs = normalizeResetMs(candidateAt, null, now)
  if (atMs != null && atMs > now) return atMs

  const inSec = num(err.resets_in_seconds ?? err.reset_after_seconds ?? err.retry_after_seconds ?? err.retry_after)
  if (inSec != null && inSec > 0) return Math.trunc(now + inSec * 1000)

  const msg = String(err.message || '').trim()
  if (!msg) return null
  let totalSec = 0
  let matchedRel = false
  for (const [, rawNum, rawUnit] of msg.matchAll(
    /(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)/gi,
  )) {
    const val = Number(rawNum)
    if (!Number.isFinite(val) || val <= 0) continue
    matchedRel = true
    const u = rawUnit.toLowerCase()
    if (u.startsWith('s')) totalSec += val
    else if (u.startsWith('m')) totalSec += val * 60
    else if (u.startsWith('h')) totalSec += val * 3600
    else if (u.startsWith('d')) totalSec += val * 86400
  }
  if (matchedRel && totalSec > 0) return Math.trunc(now + totalSec * 1000)

  const isoMatch = msg.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/)
  if (isoMatch) {
    const isoMs = Date.parse(isoMatch[0])
    if (Number.isFinite(isoMs) && isoMs > now) return isoMs
  }
  return null
}

/**
 * Parse SSE / WebSocket `codex.rate_limits` events into extra keys matching
 * `extraFromCodexHeaders`. Ignores non-primary `limit_id` / `limit_name` /
 * `active_limit` / `metered_feature` buckets.
 */
export function extraFromCodexRateLimitEvent(event, now = Date.now()) {
  if (!event || typeof event !== 'object') return null
  let src =
    event.rate_limits && typeof event.rate_limits === 'object'
      ? event.rate_limits
      : event.rateLimits && typeof event.rateLimits === 'object'
        ? event.rateLimits
        : event
  if (!src || typeof src !== 'object') return null

  const outerMeta = [
    src.limit_id,
    src.limitId,
    src.limit_name,
    src.limitName,
    src.active_limit,
    src.activeLimit,
    src.metered_feature,
    src.meteredFeature,
    event.limit_id,
    event.limitId,
    event.limit_name,
    event.limitName,
    event.active_limit,
    event.activeLimit,
    event.metered_feature,
    event.meteredFeature,
  ]
  if (src.primary == null && src.secondary == null && src.codex && typeof src.codex === 'object') {
    src = src.codex
  }
  const bucketTag = firstNonEmpty(
    src.limit_id,
    src.limitId,
    src.limit_name,
    src.limitName,
    src.active_limit,
    src.activeLimit,
    src.metered_feature,
    src.meteredFeature,
    ...outerMeta,
  )
  if (isNonPrimaryCodexActiveLimit(bucketTag)) return null

  const extra = {}
  let seen = false
  for (const role of ['primary', 'secondary']) {
    const w = src[role]
    if (!w || typeof w !== 'object') continue
    const used = num(w.used_percent ?? w.usedPercent)
    let minutes = int(w.window_minutes ?? w.windowMinutes)
    if (minutes == null) {
      const winSec = num(w.limit_window_seconds ?? w.limitWindowSeconds)
      if (winSec != null && winSec > 0) minutes = Math.round(winSec / 60)
    }
    const rawResetAt = w.resets_at ?? w.resetsAt ?? w.reset_at ?? w.resetAt
    const rawResetAfter = w.reset_after_seconds ?? w.resetAfterSeconds ?? w.resets_in_seconds ?? w.resetsInSeconds
    if (used == null && minutes == null && rawResetAt == null && rawResetAfter == null) continue
    seen = true
    const resetMs = normalizeResetMs(rawResetAt, rawResetAfter, now)
    extra[`codex_${role}_used_percent`] = used
    extra[`codex_${role}_window_minutes`] = minutes
    extra[`codex_${role}_reset_at`] = resetMs == null ? null : new Date(resetMs).toISOString()
    extra[`codex_${role}_reset_after_seconds`] =
      rawResetAfter != null
        ? int(rawResetAfter)
        : resetMs == null
          ? null
          : Math.max(0, Math.round((resetMs - now) / 1000))
  }
  if (!seen) return null
  const reached = firstNonEmpty(src.rate_limit_reached_type, event.rate_limit_reached_type)
  extra.codex_rate_limit_reached_type = reached || null
  extra.codex_usage_updated_at = new Date(now).toISOString()
  return extra
}

/**
 * Live `x-codex-*` rate-limit headers -> extra keys.
 *
 * The ChatGPT Codex backend stamps the metered windows on every Responses
 * reply (the 429 included). `-reset-at` is absolute unix seconds; older
 * builds only send the relative `-reset-after-seconds`, so both are read and
 * the absolute form wins. Window lengths are never assumed: `window_minutes`
 * decides which side is the 5h and which is the 7d window.
 */
export function extraFromCodexHeaders(headers = {}, now = Date.now()) {
  const h = lowerHeaders(headers)
  if (!h) return null
  const activeLimit = firstNonEmpty(h['x-codex-active-limit'], h['x-codex-limit-name'])
  if (isNonPrimaryCodexActiveLimit(activeLimit)) return null
  const extra = {}
  let seen = false
  for (const role of ['primary', 'secondary']) {
    const used = num(h[`x-codex-${role}-used-percent`])
    const minutes = int(h[`x-codex-${role}-window-minutes`])
    const resetAtEpoch = int(h[`x-codex-${role}-reset-at`])
    const resetAfter = int(h[`x-codex-${role}-reset-after-seconds`])
    if (used == null && minutes == null && resetAtEpoch == null && resetAfter == null) continue
    seen = true
    const resetMs =
      resetAtEpoch != null && resetAtEpoch > 0
        ? resetAtEpoch * 1000
        : resetAfter != null
          ? now + resetAfter * 1000
          : null
    extra[`codex_${role}_used_percent`] = used
    extra[`codex_${role}_window_minutes`] = minutes
    extra[`codex_${role}_reset_at`] = resetMs == null ? null : new Date(resetMs).toISOString()
    extra[`codex_${role}_reset_after_seconds`] =
      resetAfter != null ? resetAfter : resetMs == null ? null : Math.max(0, Math.round((resetMs - now) / 1000))
  }
  if (!seen) return null
  const overSecondary = num(h['x-codex-primary-over-secondary-limit-percent'])
  if (overSecondary != null) extra.codex_primary_over_secondary_percent = overSecondary
  const reached = String(h['x-codex-rate-limit-reached-type'] || '').trim()
  extra.codex_rate_limit_reached_type = reached || null
  extra.codex_usage_updated_at = new Date(now).toISOString()
  return extra
}

/** Fallback park when upstream says "spent" but ships no reset clock. */
export const CODEX_DEFAULT_PARK_MS = 60_000

/**
 * Fallback park for an explicit usage-limit failure (HTTP 400 without
 * rate-limit headers). Quota cannot recover within seconds, so the generic
 * 60s fallback bounces a genuinely spent slot back into the eligible pool
 * every minute, where it keeps burning request failover attempts and
 * surfacing "usage limit" errors to clients. Bounded at 10 minutes:
 * header-carrying replies and usage probes refine it to the real window
 * reset, and a misclassified slot is never stranded for hours.
 */
export const CODEX_USAGE_LIMIT_PARK_MS = 10 * 60_000

/** Fallback park duration for a quota-related hop failure. */
export function codexFailureParkFallbackMs({ usageLimitReached = false } = {}) {
  return usageLimitReached ? CODEX_USAGE_LIMIT_PARK_MS : CODEX_DEFAULT_PARK_MS
}

/**
 * Park verdict for a slot: a window at its cap with a future reset, or an
 * explicit `usage_limit_reached`, means the credential is spent until the
 * soonest window reset. `waiveWindowCaps` (spendable credits) ignores the
 * window caps; an explicit park still holds.
 */
export function codexQuotaPark(extra = {}, now = Date.now(), { waiveWindowCaps = false } = {}) {
  const windows = waiveWindowCaps ? [] : extractCodexWindows(extraToCodexSnapshot(extra))
  let until = null
  let liveCap = false
  for (const win of windows) {
    const used = num(win.used_percent)
    const resetMs = Date.parse(win.reset_at || '')
    if (used == null || used < 100) continue
    if (Number.isFinite(resetMs) && resetMs <= now) continue
    liveCap = true
    if (Number.isFinite(resetMs) && resetMs > now && (until == null || resetMs < until)) until = resetMs
  }
  const manual = Date.parse(extra?.codex_limited_until || '')
  const manualLive = Number.isFinite(manual) && manual > now
  if (manualLive && (until == null || manual < until)) until = manual
  if (liveCap && until == null && !Number.isFinite(manual)) until = now + CODEX_DEFAULT_PARK_MS
  return { limited: until != null, until }
}

/**
 * How long a credits reading may waive the window caps. Each Responses reply
 * refreshes it, so only an idle or parked slot ages out.
 */
export const CODEX_CREDITS_TTL_MS = 10 * 60_000

function flag(value) {
  if (typeof value === 'boolean') return value
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
  if (text === 'true' || text === '1') return true
  if (text === 'false' || text === '0') return false
  return null
}

function creditBalance(value) {
  if (typeof value === 'string') return value.trim() || null
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null
}

/**
 * ChatGPT credits (`/wham/usage` `credits`, or `x-codex-credits-*` headers).
 * Both flags are required, as in the Codex CLI. `balance` stays a string so a
 * long decimal is never rounded through a float.
 */
export function normalizeCodexCredits(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null
  const hasCredits = flag(raw.has_credits ?? raw.hasCredits)
  const unlimited = flag(raw.unlimited)
  if (hasCredits == null || unlimited == null) return null
  return {
    has_credits: hasCredits,
    unlimited,
    balance: creditBalance(raw.balance),
    fetched_at: new Date(now).toISOString(),
  }
}

export function codexCreditsFromHeaders(headers = {}, now = Date.now()) {
  const h = lowerHeaders(headers)
  if (!h) return null
  return normalizeCodexCredits(
    {
      has_credits: h['x-codex-credits-has-credits'],
      unlimited: h['x-codex-credits-unlimited'],
      balance: h['x-codex-credits-balance'],
    },
    now,
  )
}

/**
 * A fresh reading that says the account can still buy past its 5h/7d windows.
 * It only earns the slot another try; the upstream 429 stays the authority.
 */
export function hasSpendableCodexCredits(vm, now = Date.now()) {
  const credits = vm?.codex?.credits ?? vm?.codex_credits
  const fetchedAt = Date.parse(credits?.fetched_at || '')
  if (!Number.isFinite(fetchedAt) || now - fetchedAt > CODEX_CREDITS_TTL_MS) return false
  return credits.unlimited === true || credits.has_credits === true
}

function lowerHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null
  const out = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value == null) continue
    out[String(key).toLowerCase()] = Array.isArray(value) ? value.join(',') : String(value)
  }
  return out
}

function ownDefined(obj, key) {
  return Object.hasOwn(obj, key) && obj[key] !== undefined
}

export function extraToCodexSnapshot(extra = {}) {
  if (!extra || typeof extra !== 'object') return emptySnapshot()
  const primaryWindow = ownDefined(extra, 'codex_primary_window_minutes')
    ? extra.codex_primary_window_minutes
    : extra.codex_7d_window_minutes
  const secondaryWindow = ownDefined(extra, 'codex_secondary_window_minutes')
    ? extra.codex_secondary_window_minutes
    : extra.codex_5h_window_minutes
  return {
    primary_used_percent: num(
      ownDefined(extra, 'codex_primary_used_percent') ? extra.codex_primary_used_percent : extra.codex_7d_used_percent,
    ),
    primary_reset_after_seconds: int(
      ownDefined(extra, 'codex_primary_reset_after_seconds')
        ? extra.codex_primary_reset_after_seconds
        : extra.codex_7d_reset_after_seconds,
    ),
    primary_window_minutes: int(primaryWindow),
    primary_reset_at:
      (ownDefined(extra, 'codex_primary_reset_at') ? extra.codex_primary_reset_at : extra.codex_7d_reset_at) || null,
    secondary_used_percent: num(
      ownDefined(extra, 'codex_secondary_used_percent')
        ? extra.codex_secondary_used_percent
        : extra.codex_5h_used_percent,
    ),
    secondary_reset_after_seconds: int(
      ownDefined(extra, 'codex_secondary_reset_after_seconds')
        ? extra.codex_secondary_reset_after_seconds
        : extra.codex_5h_reset_after_seconds,
    ),
    secondary_window_minutes: int(secondaryWindow),
    secondary_reset_at:
      (ownDefined(extra, 'codex_secondary_reset_at') ? extra.codex_secondary_reset_at : extra.codex_5h_reset_at) ||
      null,
    primary_over_secondary_percent: num(extra.codex_primary_over_secondary_percent),
    updated_at: extra.codex_usage_updated_at || extra.updated_at || null,
  }
}

/**
 * Synthesize the claude-shaped `unified` view the usage probe monitor reasons
 * over, from a codex slot's quota data. Codex quota lives on the slot file, not
 * in the accounts repo, so without this the monitor is blind to codex windows:
 * an elapsed 5h/7d reset never schedules the one /usage hop that would
 * refresh the stale snapshot (claude slots get this via `account.unified`).
 *
 * Accepts either a built usage view (`vm.codex_usage`, what a summarized slot
 * carries — summarization drops the slot-file extra) or the raw extra (what a
 * slot-file vm carries). Only the fields the monitor reads: per-window
 * `reset` for liveness, and the newest sample time (`codex_usage_updated_at`
 * is stamped by both sampling paths — live `x-codex-*` headers and the usage
 * endpoint).
 */
export function codexUnifiedForUsageProbe(viewOrExtra = {}) {
  const input = viewOrExtra && typeof viewOrExtra === 'object' ? viewOrExtra : {}
  const view = Array.isArray(input.windows) ? input : buildCodexUsageView(extraToCodexSnapshot(input))
  const rows = Array.isArray(view.windows) ? view.windows : []
  const sampled = view.snapshot?.updated_at || null
  const byId = new Map(rows.map((w) => [String(w?.id || ''), w]))
  const window = (id) => {
    const reset = byId.get(id)?.reset_at
    return reset ? { reset } : null
  }
  return {
    headers: {
      sampled_at: sampled,
      '5h': window('5h'),
      '7d': window('7d'),
    },
    last_probe: sampled ? { at: sampled } : null,
  }
}

function emptySnapshot() {
  return {
    primary_used_percent: null,
    primary_reset_after_seconds: null,
    primary_window_minutes: null,
    primary_reset_at: null,
    secondary_used_percent: null,
    secondary_reset_after_seconds: null,
    secondary_window_minutes: null,
    secondary_reset_at: null,
    primary_over_secondary_percent: null,
    updated_at: null,
  }
}

export function codexWindowIdFromMinutes(minutes) {
  const mins = int(minutes)
  if (mins == null || mins <= 0) return null
  if (mins === 300) return '5h'
  if (mins === 10080) return '7d'
  if (mins === 1440) return '24h'
  if (mins > 1440 && mins % 1440 === 0) return `${mins / 1440}d`
  if (mins % 60 === 0) return `${mins / 60}h`
  return `${mins}m`
}

function rawWindowSlot(snapshot, role) {
  const minutes = int(snapshot[`${role}_window_minutes`])
  const used = num(snapshot[`${role}_used_percent`])
  const resetAfter = int(snapshot[`${role}_reset_after_seconds`])
  const resetAt = snapshot[`${role}_reset_at`] || null
  return {
    role,
    minutes,
    used,
    resetAfter,
    resetAt,
    hasData: used != null || resetAfter != null || resetAt != null,
  }
}

/**
 * Extract valid rate-limit windows classified by actual duration.
 * Records with `window_minutes <= 0` are ignored instead of being bucketed
 * into `5h` or `7d`. Legacy snapshots without `window_minutes` keep the
 * historical fallback (`primary` -> `7d`, `secondary` -> `5h`) when populated.
 */
export function extractCodexWindows(snapshot = {}) {
  const slots = [rawWindowSlot(snapshot, 'primary'), rawWindowSlot(snapshot, 'secondary')]
  const explicitIds = new Set(
    slots.map((slot) => (slot.minutes != null && slot.minutes > 0 ? codexWindowIdFromMinutes(slot.minutes) : null)),
  )
  const byId = new Map()
  for (const slot of slots) {
    if (slot.minutes != null && slot.minutes <= 0) continue
    let id = null
    let windowMinutes = slot.minutes
    if (slot.minutes != null) {
      id = codexWindowIdFromMinutes(slot.minutes)
    } else if (slot.hasData) {
      if (slot.role === 'primary') {
        id = explicitIds.has('7d') && !explicitIds.has('5h') ? '5h' : '7d'
      } else {
        id = explicitIds.has('5h') && !explicitIds.has('7d') ? '7d' : '5h'
      }
      windowMinutes = id === '5h' ? 300 : 10080
    } else {
      continue
    }
    if (!id) continue
    const entry = {
      id,
      label: id,
      used_percent: slot.used,
      reset_at: slot.resetAt,
      reset_after_seconds: slot.resetAfter,
      window_minutes: windowMinutes,
    }
    const prev = byId.get(id)
    if (!prev || (prev.used_percent == null && entry.used_percent != null)) {
      byId.set(id, entry)
    }
  }
  return [...byId.values()].sort((a, b) => (a.window_minutes ?? Infinity) - (b.window_minutes ?? Infinity))
}

export function normalizeCodexLimits(snapshot = {}) {
  const windows = extractCodexWindows(snapshot)
  const w5 = windows.find((w) => w.id === '5h') || null
  const w7 = windows.find((w) => w.id === '7d') || null
  return {
    used_5h_percent: w5?.used_percent ?? null,
    reset_5h_seconds: w5?.reset_after_seconds ?? null,
    window_5h_minutes: w5?.window_minutes ?? null,
    reset_5h_at: w5?.reset_at ?? null,
    used_7d_percent: w7?.used_percent ?? null,
    reset_7d_seconds: w7?.reset_after_seconds ?? null,
    window_7d_minutes: w7?.window_minutes ?? null,
    reset_7d_at: w7?.reset_at ?? null,
  }
}

function pctToRatio(percent) {
  if (percent == null) return null
  return Math.max(0, Math.min(1, Number(percent) / 100))
}

/**
 * A window whose reset already elapsed is a leftover reading from the window
 * that ended — not a real sample of the new one. Scheduling already treats
 * such caps as expired (`isLiveCap` requires `reset > now`), but the quota
 * view still surfaced the stale percent, pinning the panel at 100%/limited
 * until some traffic happened to refresh the headers. Drop elapsed readings
 * to "unknown" so the view agrees with the eligibility gate; the next real
 * sample (header or usage probe) fills the fresh window in.
 */
function windowReadingExpired(resetAt, now) {
  if (resetAt == null || resetAt === '') return false
  const ms = Number.isFinite(resetAt) ? resetAt : Date.parse(resetAt)
  return Number.isFinite(ms) && ms <= now
}

export function codexLimitsToQuota(limits = {}, now = Date.now()) {
  const expired5h = windowReadingExpired(limits.reset_5h_at, now)
  const expired7d = windowReadingExpired(limits.reset_7d_at, now)
  return {
    utilization_5h: expired5h ? null : pctToRatio(limits.used_5h_percent),
    utilization_7d: expired7d ? null : pctToRatio(limits.used_7d_percent),
    // The elapsed reset belongs to the closed window; the fresh window's
    // reset is unknown until the next sample.
    reset_5h: expired5h ? null : limits.reset_5h_at || null,
    reset_7d: expired7d ? null : limits.reset_7d_at || null,
    status_5h: expired5h ? null : statusFromPercent(limits.used_5h_percent),
    status_7d: expired7d ? null : statusFromPercent(limits.used_7d_percent),
  }
}

function statusFromPercent(percent) {
  if (percent == null) return null
  if (percent >= 100) return 'limited'
  if (percent >= 90) return 'warn'
  if (percent >= 75) return 'caution'
  return 'ok'
}

function isCodexSnapshot(value) {
  return !!value && typeof value === 'object' && Object.hasOwn(value, 'primary_used_percent')
}

/** Accepts extra, a snapshot, or a previously built view (`{ snapshot, ... }`). */
export function buildCodexUsageView(extraOrSnapshot = {}, now = Date.now()) {
  const input = extraOrSnapshot && typeof extraOrSnapshot === 'object' ? extraOrSnapshot : {}
  const snapshot = isCodexSnapshot(input)
    ? input
    : isCodexSnapshot(input.snapshot)
      ? input.snapshot
      : extraToCodexSnapshot(input)
  const extracted = extractCodexWindows(snapshot)
  const limits = normalizeCodexLimits(snapshot)
  const quota = codexLimitsToQuota(limits, now)
  const hasNonStandardWindow = extracted.some((w) => w.id !== '5h' && w.id !== '7d')
  const windows = hasNonStandardWindow
    ? extracted
    : [
        {
          id: '5h',
          label: '5h',
          used_percent: limits.used_5h_percent,
          reset_at: limits.reset_5h_at,
          reset_after_seconds: limits.reset_5h_seconds,
          window_minutes: limits.window_5h_minutes,
        },
        {
          id: '7d',
          label: '7d',
          used_percent: limits.used_7d_percent,
          reset_at: limits.reset_7d_at,
          reset_after_seconds: limits.reset_7d_seconds,
          window_minutes: limits.window_7d_minutes,
        },
      ]
  return {
    snapshot,
    limits,
    quota,
    unit: 'percent_used',
    windows,
  }
}
