import { createHash, randomUUID } from 'node:crypto'
import { Cron } from 'croner'
import { validTimezone } from '../../core/timezone.mjs'
import { isValidVmId } from '../../vm/vm-file.mjs'
import { isCodexVm } from '../../vm/vm-kind.mjs'
import { vmOwnerId } from '../../admin/resource-owner.mjs'
import { VM_TEST_SCHEDULE_PREFIX } from '../../admin/vm-test-schedule.mjs'
import { TestReportError } from './rules.mjs'
import { PROMPT_MODES, normalizeDynamicPreset, normalizePromptPool, resolveStaggerPrompt } from './prompt-pool.mjs'

export const STAGGER_KEY_PREFIX = 'fork.test_stagger.'
const PLATFORMS = new Set(['anthropic', 'openai'])
const SCOPES = new Set(['all', 'selected'])
const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const MAX_TRANSIENT_RETRIES = 2
const TRANSIENT_RETRY_COOLDOWN_MS = 2 * 60_000
const TRANSIENT_EVAL_REASONS = new Set(['incomplete_sample', 'empty_answer', 'execution_error'])
const DEFAULT_MODELS = Object.freeze({
  anthropic: 'claude-sonnet-4-6',
  openai: 'gpt-5.4',
})

export const DEFAULT_STAGGER_CONFIG = Object.freeze({
  enabled: false,
  platform: 'anthropic',
  window_minutes: 60,
  slots_per_minute: 1,
  scope: 'all',
  vm_ids: [],
  model: '',
  prompt_mode: 'single',
  prompt: '请只回复21',
  prompt_pool: [],
  dynamic_preset: 'pigeonhole_mix',
  dynamic_when_unmatched: 'fail',
  max_tokens: 64,
  reasoning_effort: 'medium',
  skip_cooldown: true,
  retest_on_recovery: true,
  retest_jitter_min_sec: 5,
  retest_jitter_max_sec: 30,
  timezone: 'Asia/Shanghai',
  updated_at: null,
  revision: null,
})

export function staggerOwnerKey({ role = '', userId = null } = {}) {
  const r = String(role || '')
    .trim()
    .toLowerCase()
  if (r === 'admin' || r === 'super') return 'global'
  if (r === 'user') {
    const uid = userId != null ? String(userId).trim() : ''
    if (!uid) throw new TestReportError('缺少租户身份标识', 403)
    return `user:${uid}`
  }
  throw new TestReportError('无权访问错峰调度配置', 403)
}

export function staggerKey(ownerKey, platform) {
  return `${STAGGER_KEY_PREFIX}${ownerKey}.${platform}`
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) return fallback
  return n
}

export function deterministicJitterMs(vmId, anchorMs, minSec = 5, maxSec = 30) {
  const lo = Math.max(0, Math.trunc(Number(minSec) || 0))
  const hi = Math.max(lo, Math.trunc(Number(maxSec) || lo))
  if (hi === lo) return lo * 1000
  const hash = createHash('sha256')
    .update(JSON.stringify([String(vmId || ''), Math.trunc(Number(anchorMs) || 0)]))
    .digest()
    .readUInt32BE(0)
  return (lo + (hash % (hi - lo + 1))) * 1000
}

export function normalizeStaggerConfig(input = {}, platform = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TestReportError('错峰调度配置必须是对象')
  }
  const plat = String(platform || input.platform || DEFAULT_STAGGER_CONFIG.platform)
    .trim()
    .toLowerCase()
  if (!PLATFORMS.has(plat)) throw new TestReportError('platform 须为 anthropic 或 openai')

  const enabled = input.enabled === true
  const windowMinutes = Number(input.window_minutes ?? DEFAULT_STAGGER_CONFIG.window_minutes)
  if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) {
    throw new TestReportError('错峰周期 window_minutes 须为 1–1440 的整数')
  }
  const slotsPerMinute = Number(input.slots_per_minute ?? DEFAULT_STAGGER_CONFIG.slots_per_minute)
  if (!Number.isInteger(slotsPerMinute) || slotsPerMinute < 1 || slotsPerMinute > 50) {
    throw new TestReportError('每分钟测试槽位数 slots_per_minute 须为 1–50 的整数')
  }
  const scope = String(input.scope || DEFAULT_STAGGER_CONFIG.scope).trim()
  if (!SCOPES.has(scope)) throw new TestReportError('scope 须为 all 或 selected')

  const vmIds = Array.isArray(input.vm_ids)
    ? [...new Set(input.vm_ids.map((id) => String(id || '').trim()).filter((id) => isValidVmId(id)))]
    : []
  if (enabled && scope === 'selected' && !vmIds.length) {
    throw new TestReportError('选择指定范围时请至少勾选一个槽位')
  }

  const rawModel = String(input.model ?? DEFAULT_MODELS[plat])
    .trim()
    .slice(0, 200)
  const promptMode = String(input.prompt_mode ?? DEFAULT_STAGGER_CONFIG.prompt_mode)
    .trim()
    .toLowerCase()
  if (!PROMPT_MODES.includes(promptMode)) {
    throw new TestReportError(`prompt_mode 须为 ${PROMPT_MODES.join(' / ')}`)
  }
  const rawPrompt = String(input.prompt ?? DEFAULT_STAGGER_CONFIG.prompt)
    .trim()
    .slice(0, 16_000)
  const promptPool = normalizePromptPool(input.prompt_pool)
  const dynamicPreset = normalizeDynamicPreset(input.dynamic_preset ?? DEFAULT_STAGGER_CONFIG.dynamic_preset, {
    fallback: DEFAULT_STAGGER_CONFIG.dynamic_preset,
    strict: true,
  })
  const dynamicWhenUnmatched = String(input.dynamic_when_unmatched ?? DEFAULT_STAGGER_CONFIG.dynamic_when_unmatched)
    .trim()
    .toLowerCase()
  if (!['pending', 'fail'].includes(dynamicWhenUnmatched)) {
    throw new TestReportError('dynamic_when_unmatched 须为 pending 或 fail')
  }
  if (enabled && !rawModel) {
    throw new TestReportError('启用错峰定时测试时请填写测试模型')
  }
  if (enabled && promptMode === 'single' && !rawPrompt) {
    throw new TestReportError('启用错峰定时测试时请填写测试模型与测试题')
  }
  if (enabled && promptMode === 'pool' && !promptPool.length) {
    throw new TestReportError('题库模式至少需要配置 1 道测试题')
  }

  let maxTokens = DEFAULT_STAGGER_CONFIG.max_tokens
  if (plat === 'openai' && input.max_tokens === null) maxTokens = null
  else if (input.max_tokens != null && input.max_tokens !== '') maxTokens = Number(input.max_tokens)
  if (maxTokens != null && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 16384)) {
    throw new TestReportError('max_tokens 须为 1–16384 的整数')
  }
  let reasoningEffort =
    input.reasoning_effort == null || String(input.reasoning_effort).trim() === ''
      ? plat === 'openai'
        ? DEFAULT_STAGGER_CONFIG.reasoning_effort
        : null
      : String(input.reasoning_effort).trim().toLowerCase()
  if (reasoningEffort != null && !EFFORTS.has(reasoningEffort)) {
    throw new TestReportError('reasoning_effort 无效')
  }

  const minSec = clampInt(input.retest_jitter_min_sec, 0, 300, DEFAULT_STAGGER_CONFIG.retest_jitter_min_sec)
  const maxSec = clampInt(
    input.retest_jitter_max_sec,
    minSec,
    600,
    Math.max(minSec, DEFAULT_STAGGER_CONFIG.retest_jitter_max_sec),
  )
  const timezone = validTimezone(input.timezone || DEFAULT_STAGGER_CONFIG.timezone)
  if (!timezone) throw new TestReportError('timezone 必须是有效的 IANA 时区')

  return {
    enabled,
    platform: plat,
    window_minutes: windowMinutes,
    slots_per_minute: slotsPerMinute,
    scope,
    vm_ids: scope === 'selected' ? vmIds : [],
    model: rawModel || DEFAULT_MODELS[plat],
    prompt_mode: promptMode,
    prompt: rawPrompt || DEFAULT_STAGGER_CONFIG.prompt,
    prompt_pool: promptPool,
    dynamic_preset: dynamicPreset,
    dynamic_when_unmatched: dynamicWhenUnmatched,
    max_tokens: maxTokens,
    reasoning_effort: plat === 'openai' ? reasoningEffort : null,
    skip_cooldown: input.skip_cooldown !== false,
    retest_on_recovery: input.retest_on_recovery !== false,
    retest_jitter_min_sec: minSec,
    retest_jitter_max_sec: maxSec,
    timezone,
    updated_at: typeof input.updated_at === 'string' ? input.updated_at : null,
    revision: typeof input.revision === 'string' && input.revision ? input.revision : null,
  }
}

function platformOfVm(vm) {
  return isCodexVm(vm) ? 'openai' : 'anthropic'
}

export class StaggerTestScheduler {
  constructor({
    settings,
    listVms,
    getVm = null,
    admissionGate,
    runTest,
    testReports = null,
    probeCodexQuota = null,
    now = () => Date.now(),
    onTestError = null,
    rng = Math.random,
  } = {}) {
    this.settingsFactory = typeof settings === 'function' ? settings : () => settings
    this.listVms = listVms
    this.getVm =
      typeof getVm === 'function' ? getVm : (id) => (this.listVms?.() || []).find((v) => v?.id === id) || null
    this.admissionGate = admissionGate
    this.runTest = runTest
    this.testReports = testReports
    this.probeCodexQuota = typeof probeCodexQuota === 'function' ? probeCodexQuota : null
    this.now = now
    this.onTestError = typeof onTestError === 'function' ? onTestError : null
    this.rng = typeof rng === 'function' ? rng : Math.random

    this.ticker = null
    this.started = false
    this.ticking = false
    this.running = new Set()
    this.lastTestedAt = new Map()
    this.lastSkipByVm = new Map()
    this.lastPoolIndexByVm = new Map()
    /** vmId -> { dueAtMs, reason, text, isCodexQuota, ownerKey, platform, params } */
    this.deferredRetests = new Map()
    /** vmId -> consecutive transient truncation/execution retry count within cycle */
    this.transientRetryCounts = new Map()
  }

  _buildStaggerTestParams(plan, vmId) {
    const resolved = resolveStaggerPrompt(plan, vmId, {
      lastPoolIndexByVm: this.lastPoolIndexByVm,
      rng: this.rng,
    })
    return {
      model: plan.model,
      prompt: resolved.prompt,
      max_tokens: plan.max_tokens ?? null,
      reasoning_effort: plan.reasoning_effort ?? null,
      rule_override: resolved.rule_override,
      prompt_meta: resolved.prompt_meta,
    }
  }

  _settings() {
    const s = this.settingsFactory()
    if (!s || typeof s.get !== 'function' || typeof s.set !== 'function') {
      throw new Error('SettingsRepo is unavailable for StaggerTestScheduler')
    }
    return s
  }

  _defaultConfig(platform) {
    return {
      ...DEFAULT_STAGGER_CONFIG,
      platform,
      model: DEFAULT_MODELS[platform],
      reasoning_effort: platform === 'openai' ? DEFAULT_STAGGER_CONFIG.reasoning_effort : null,
    }
  }

  _assertOwnerKey(ownerKey) {
    if (typeof ownerKey !== 'string' || !ownerKey.trim()) {
      throw new TestReportError('缺少租户身份标识', 403)
    }
    return ownerKey.trim()
  }

  getRaw(ownerKey, platform = 'anthropic') {
    const key = staggerKey(this._assertOwnerKey(ownerKey), String(platform || '').toLowerCase())
    return this._settings().get(key)
  }

  restoreRaw(ownerKey, platform, previousRaw) {
    const key = staggerKey(this._assertOwnerKey(ownerKey), String(platform || '').toLowerCase())
    if (previousRaw == null) this._settings().remove?.(key)
    else this._settings().set(key, previousRaw)
  }

  get(ownerKey, platform = 'anthropic') {
    const resolvedOwner = this._assertOwnerKey(ownerKey)
    const plat = String(platform || '').toLowerCase()
    if (!PLATFORMS.has(plat)) throw new TestReportError('platform 须为 anthropic 或 openai')
    const raw = this._settings().get(staggerKey(resolvedOwner, plat))
    if (!raw || typeof raw !== 'object') return this._defaultConfig(plat)
    try {
      return normalizeStaggerConfig(raw, plat)
    } catch {
      return this._defaultConfig(plat)
    }
  }

  getAll(ownerKey) {
    const resolvedOwner = this._assertOwnerKey(ownerKey)
    return {
      anthropic: this.get(resolvedOwner, 'anthropic'),
      openai: this.get(resolvedOwner, 'openai'),
    }
  }

  prepare(ownerKey, platform = 'anthropic', input = {}) {
    this._assertOwnerKey(ownerKey)
    const plat = String(platform || '').toLowerCase()
    return normalizeStaggerConfig(
      {
        ...input,
        platform: plat,
        updated_at: new Date(this.now()).toISOString(),
        revision: randomUUID(),
      },
      plat,
    )
  }

  commitPrepared(ownerKey, platform = 'anthropic', normalized) {
    const resolvedOwner = this._assertOwnerKey(ownerKey)
    const plat = String(platform || '').toLowerCase()
    this._settings().set(staggerKey(resolvedOwner, plat), normalized)
    return normalized
  }

  save(ownerKey, platform = 'anthropic', input = {}) {
    const normalized = this.prepare(ownerKey, platform, input)
    this.commitPrepared(ownerKey, platform, normalized)
    this.reconcileDeferred()
    return normalized
  }

  _listConfiguredEntries() {
    const all = this._settings().all?.() || {}
    const out = []
    for (const [key, raw] of Object.entries(all)) {
      if (!key.startsWith(STAGGER_KEY_PREFIX) || !raw || typeof raw !== 'object') continue
      const tail = key.slice(STAGGER_KEY_PREFIX.length)
      const dot = tail.lastIndexOf('.')
      if (dot <= 0) continue
      const ownerKey = tail.slice(0, dot)
      const platform = tail.slice(dot + 1)
      if (!PLATFORMS.has(platform)) continue
      try {
        const cfg = normalizeStaggerConfig(raw, platform)
        out.push({ ownerKey, platform, cfg })
      } catch {}
    }
    return out
  }

  _configMatchesVm(entry, vm, enabledTenantOwners) {
    if (!entry?.cfg?.enabled || !vm?.id) return false
    if (platformOfVm(vm) !== entry.platform) return false
    const owner = vmOwnerId(vm)
    if (entry.ownerKey.startsWith('user:')) {
      const uid = entry.ownerKey.slice(5)
      if (!uid || owner !== uid) return false
    } else if (entry.ownerKey === 'global') {
      if (owner && enabledTenantOwners.has(`${owner}:${entry.platform}`)) return false
    } else {
      return false
    }
    if (entry.cfg.scope === 'selected') {
      return entry.cfg.vm_ids.includes(vm.id)
    }
    return true
  }

  _enabledTenantOwners(entries) {
    const set = new Set()
    for (const entry of entries) {
      if (entry.cfg.enabled && entry.ownerKey.startsWith('user:')) {
        set.add(`${entry.ownerKey.slice(5)}:${entry.platform}`)
      }
    }
    return set
  }

  activePlanFor(vmId, vm = null) {
    const target = vm || this.getVm(vmId)
    if (!target) return null
    const entries = this._listConfiguredEntries()
    const tenantOwners = this._enabledTenantOwners(entries)
    for (const entry of entries) {
      if (this._configMatchesVm(entry, target, tenantOwners)) {
        return {
          ...entry.cfg,
          ownerKey: entry.ownerKey,
          managed: true,
        }
      }
    }
    return null
  }

  isManaged(vmId, vm = null) {
    return Boolean(this.activePlanFor(vmId, vm))
  }

  _resolveLiveDeferred(entry, vm = null) {
    const target = vm || this.getVm(entry.vmId)
    if (!target || vmOwnerId(target) !== entry.ownerUserId) return { valid: false }
    if (entry.source === 'stagger') {
      const livePlan = this.activePlanFor(entry.vmId, target)
      if (!livePlan?.enabled || livePlan.retest_on_recovery === false || livePlan.ownerKey !== entry.ownerKey) {
        return { valid: false }
      }
      return {
        valid: true,
        params: () => this._buildStaggerTestParams(livePlan, entry.vmId),
        model: livePlan.model,
        jitterCfg: livePlan,
        retestOnRecovery: true,
      }
    }
    if (entry.source === 'standalone') {
      if (this.isManaged(entry.vmId, target)) return { valid: false }
      const raw = this._settings().get(`${VM_TEST_SCHEDULE_PREFIX}${entry.vmId}`)
      if (!raw || typeof raw !== 'object' || raw.enabled !== true || raw.mode === 'preheat') {
        return { valid: false }
      }
      if (entry.planRevision && String(raw.revision || '') !== String(entry.planRevision)) {
        return { valid: false }
      }
      return {
        valid: true,
        params: {
          model: String(raw.model || ''),
          prompt: String(raw.prompt || ''),
          max_tokens: raw.max_tokens ?? null,
          reasoning_effort: raw.reasoning_effort ?? null,
        },
        jitterCfg: raw,
        retestOnRecovery: true,
      }
    }
    return { valid: false }
  }

  reconcileDeferred() {
    for (const [vmId, entry] of this.deferredRetests.entries()) {
      const resolved = this._resolveLiveDeferred(entry)
      if (!resolved.valid) {
        this.deferredRetests.delete(vmId)
        this.transientRetryCounts.delete(vmId)
      }
    }
  }

  slotStatus(vmId, vm = null) {
    const plan = this.activePlanFor(vmId, vm)
    let deferred = this.deferredRetests.get(vmId) || null
    if (deferred) {
      const resolved = this._resolveLiveDeferred(deferred, vm)
      if (!resolved.valid) {
        this.deferredRetests.delete(vmId)
        deferred = null
      }
    }
    const skip = this.lastSkipByVm.get(vmId) || null
    const lastTested = this.lastTestedAt.get(vmId) || null
    if (!plan && !deferred && !skip) return null
    const intervalMs = plan ? plan.window_minutes * 60_000 : null
    const nextDueMs = plan && lastTested ? lastTested + intervalMs : null
    return {
      managed: Boolean(plan),
      platform: plan?.platform || (vm ? platformOfVm(vm) : null),
      window_minutes: plan?.window_minutes ?? null,
      slots_per_minute: plan?.slots_per_minute ?? null,
      next_run_at: nextDueMs ? new Date(nextDueMs).toISOString() : null,
      last_tested_at: lastTested ? new Date(lastTested).toISOString() : null,
      deferred_retest_at: deferred ? new Date(deferred.dueAtMs).toISOString() : null,
      deferred_reason: deferred?.reason || null,
      last_skipped_at: skip ? new Date(skip.atMs).toISOString() : null,
      last_skipped_reason: skip?.reason || null,
      last_skipped_text: skip?.text || null,
      running: this.running.has(vmId),
    }
  }

  scheduleDeferred(vmId, gate, cfg, now = this.now(), meta = {}) {
    if (!vmId || !gate || gate.runnable !== false || !gate.deferred) return null
    const retryMs = Number(gate.retry_after_ms)
    if (!Number.isFinite(retryMs) || retryMs <= 0) return null
    const minSec = cfg?.retest_jitter_min_sec ?? DEFAULT_STAGGER_CONFIG.retest_jitter_min_sec
    const maxSec = cfg?.retest_jitter_max_sec ?? DEFAULT_STAGGER_CONFIG.retest_jitter_max_sec
    const anchorMs = now + retryMs
    const dueAtMs = anchorMs + deterministicJitterMs(vmId, anchorMs, minSec, maxSec)
    const source = meta.source || 'stagger'
    const ownerKey = meta.ownerKey ?? cfg?.ownerKey ?? null
    const ownerUserId = meta.ownerUserId !== undefined ? meta.ownerUserId : vmOwnerId(this.getVm(vmId))
    const planRevision = meta.planRevision ?? cfg?.revision ?? null
    const prev = this.deferredRetests.get(vmId)
    if (
      prev &&
      Math.abs(prev.dueAtMs - dueAtMs) < 5_000 &&
      prev.reason === gate.reason &&
      prev.source === source &&
      prev.ownerKey === ownerKey &&
      prev.ownerUserId === ownerUserId &&
      prev.planRevision === planRevision
    ) {
      return prev
    }
    const entry = {
      vmId,
      dueAtMs,
      reason: gate.reason || 'cooldown',
      text: gate.text || null,
      isCodexQuota: gate.is_codex_quota === true,
      source,
      ownerKey,
      ownerUserId,
      planRevision,
    }
    this.deferredRetests.set(vmId, entry)
    return entry
  }

  scheduleStandaloneDeferred(vmId, gate, schedule, now = this.now()) {
    if (!schedule || schedule.mode === 'preheat') return null
    const vm = this.getVm(vmId)
    this.lastSkipByVm.set(vmId, { atMs: now, reason: gate.reason, text: gate.text || null })
    return this.scheduleDeferred(vmId, gate, schedule, now, {
      source: 'standalone',
      ownerKey: null,
      ownerUserId: vmOwnerId(vm),
      planRevision: schedule.revision || null,
    })
  }

  _transientRetryReason(savedReport, rawResult) {
    const errCode = String(rawResult?.error?.code || '').toLowerCase()
    const errMsg = String(rawResult?.error?.message || savedReport?.error || '').toLowerCase()
    const status = Number(rawResult?.status ?? savedReport?.status ?? 0)
    if (
      errCode === 'invalid_prompt' ||
      errCode === 'policy_blocked' ||
      errCode === 'refusal_guard' ||
      errMsg.includes('usage policy') ||
      (status === 400 && (errMsg.includes('invalid prompt') || errMsg.includes('policy')))
    ) {
      return null
    }
    if (savedReport && typeof savedReport === 'object' && savedReport.evaluation?.reason) {
      return TRANSIENT_EVAL_REASONS.has(savedReport.evaluation.reason) ? savedReport.evaluation.reason : null
    }
    if (!savedReport && rawResult?.ok === false) return 'execution_error'
    return null
  }

  async _executeTest(vmId, params, now, retryMeta = null) {
    if (this.running.has(vmId)) return null
    this.running.add(vmId)
    const report = this.testReports?.begin?.(vmId, 'scheduled', params) || null
    let result
    try {
      result = await this.runTest(vmId, {
        model: params.model,
        prompt: params.prompt,
        max_tokens: params.max_tokens ?? null,
        reasoning_effort: params.reasoning_effort ?? null,
      })
    } catch (error) {
      result = { ok: false, error }
      try {
        this.onTestError?.({ vmId, error })
      } catch {}
    } finally {
      this.running.delete(vmId)
    }
    this.lastTestedAt.set(vmId, now)
    this.lastSkipByVm.delete(vmId)
    this.deferredRetests.delete(vmId)
    const saved = report && this.testReports?.finish ? this.testReports.finish(report, result) : null
    const transientReason = this._transientRetryReason(saved, result)
    if (transientReason && retryMeta && retryMeta.retestOnRecovery !== false) {
      const nextAttempt = (this.transientRetryCounts.get(vmId) || 0) + 1
      if (nextAttempt <= MAX_TRANSIENT_RETRIES) {
        this.transientRetryCounts.set(vmId, nextAttempt)
        this.scheduleDeferred(
          vmId,
          {
            runnable: false,
            deferred: true,
            reason: `transient_${transientReason}`,
            text:
              transientReason === 'execution_error' ? '测试请求异常，短暂冷却后重试' : '回答截断或为空，短暂冷却后重试',
            retry_after_ms: TRANSIENT_RETRY_COOLDOWN_MS * nextAttempt,
            is_codex_quota: false,
          },
          retryMeta.jitterCfg,
          now,
          {
            source: retryMeta.source,
            ownerKey: retryMeta.ownerKey,
            ownerUserId: retryMeta.ownerUserId,
            planRevision: retryMeta.planRevision,
          },
        )
      } else {
        this.transientRetryCounts.delete(vmId)
      }
    } else if (!transientReason) {
      this.transientRetryCounts.delete(vmId)
    }
    return saved ?? result
  }

  async _runDueDeferred(now) {
    const dueEntries = []
    for (const entry of this.deferredRetests.values()) {
      if (entry.dueAtMs <= now) dueEntries.push(entry)
    }
    dueEntries.sort((a, b) => a.dueAtMs - b.dueAtMs || a.vmId.localeCompare(b.vmId))

    const triggered = []
    for (const entry of dueEntries) {
      let vm = this.getVm(entry.vmId)
      let live = this._resolveLiveDeferred(entry, vm)
      if (!live.valid) {
        this.deferredRetests.delete(entry.vmId)
        this.transientRetryCounts.delete(entry.vmId)
        continue
      }
      const liveModel = live.model || (typeof live.params === 'function' ? null : live.params?.model)
      let gate = this.admissionGate
        ? await Promise.resolve(this.admissionGate(vm, liveModel, now, { skipCooldown: true }))
        : { runnable: true }
      if (gate.runnable && entry.isCodexQuota && isCodexVm(vm) && this.probeCodexQuota) {
        let probeOk = true
        try {
          const probeRes = await this.probeCodexQuota(entry.vmId)
          if (probeRes && probeRes.ok === false) probeOk = false
        } catch {
          probeOk = false
        }
        vm = this.getVm(entry.vmId) || vm
        live = this._resolveLiveDeferred(entry, vm)
        if (!live.valid) {
          this.deferredRetests.delete(entry.vmId)
          continue
        }
        const refreshedModel = live.model || (typeof live.params === 'function' ? null : live.params?.model)
        gate = this.admissionGate
          ? await Promise.resolve(this.admissionGate(vm, refreshedModel, now, { skipCooldown: true }))
          : { runnable: true }
        if (gate.runnable && !probeOk) {
          this.lastSkipByVm.set(entry.vmId, {
            atMs: now,
            reason: 'codex_probe_failed',
            text: 'Codex 额度探测失败，暂缓补测',
          })
          this.scheduleDeferred(
            entry.vmId,
            {
              runnable: false,
              deferred: true,
              reason: 'codex_probe_failed',
              retry_after_ms: 60_000,
              is_codex_quota: true,
            },
            live.jitterCfg,
            now,
            entry,
          )
          continue
        }
      }
      if (!gate.runnable) {
        this.lastSkipByVm.set(entry.vmId, { atMs: now, reason: gate.reason, text: gate.text || null })
        if (gate.deferred && live.retestOnRecovery) {
          this.scheduleDeferred(entry.vmId, gate, live.jitterCfg, now, entry)
        } else {
          this.deferredRetests.delete(entry.vmId)
        }
        continue
      }
      this.deferredRetests.delete(entry.vmId)
      const resolvedParams = typeof live.params === 'function' ? live.params() : live.params
      await this._executeTest(entry.vmId, resolvedParams, now, {
        source: entry.source,
        ownerKey: entry.ownerKey,
        ownerUserId: entry.ownerUserId,
        planRevision: entry.planRevision,
        jitterCfg: live.jitterCfg,
        retestOnRecovery: live.retestOnRecovery,
      })
      triggered.push(entry.vmId)
    }
    return triggered
  }

  async tick(nowOverride = null) {
    if (this.ticking) return { ran: [], deferred_ran: [], skipped: [] }
    this.ticking = true
    const now = Number.isFinite(nowOverride) ? nowOverride : this.now()
    const ran = []
    const skipped = []
    try {
      this.reconcileDeferred()
      const deferred_ran = await this._runDueDeferred(now)
      const deferredSet = new Set(deferred_ran)
      const entries = this._listConfiguredEntries()
      const tenantOwners = this._enabledTenantOwners(entries)
      const allVms = this.listVms?.() || []

      for (const entry of entries) {
        if (!entry.cfg.enabled) continue
        const intervalMs = entry.cfg.window_minutes * 60_000
        const candidates = allVms
          .filter((vm) => this._configMatchesVm(entry, vm, tenantOwners))
          .filter((vm) => {
            if (this.deferredRetests.has(vm.id) || deferredSet.has(vm.id) || this.running.has(vm.id)) return false
            const skip = this.lastSkipByVm.get(vm.id)
            const skipAt =
              skip && skip.throttle !== false && skip.planRevision === entry.cfg.revision ? skip.atMs || 0 : 0
            const last = Math.max(this.lastTestedAt.get(vm.id) || 0, skipAt)
            return !last || now - last >= intervalMs
          })
          .sort((a, b) => {
            const da = this.lastTestedAt.get(a.id) || 0
            const db = this.lastTestedAt.get(b.id) || 0
            return da - db || String(a.id).localeCompare(String(b.id))
          })

        let budget = entry.cfg.slots_per_minute
        for (const vm of candidates) {
          if (budget <= 0) break
          if (this.admissionGate) {
            const gate = await Promise.resolve(
              this.admissionGate(vm, entry.cfg.model, now, { skipCooldown: entry.cfg.skip_cooldown !== false }),
            )
            if (!gate.runnable) {
              const retestScheduled = Boolean(gate.deferred && entry.cfg.retest_on_recovery !== false)
              this.lastSkipByVm.set(vm.id, {
                atMs: now,
                reason: gate.reason,
                text: gate.text || null,
                throttle: !retestScheduled,
                planRevision: entry.cfg.revision || null,
              })
              if (retestScheduled) {
                this.scheduleDeferred(vm.id, gate, entry.cfg, now, {
                  source: 'stagger',
                  ownerKey: entry.ownerKey,
                  ownerUserId: vmOwnerId(vm),
                  planRevision: entry.cfg.revision,
                })
              }
              this.testReports?.recordSkip?.(
                vm.id,
                'scheduled',
                {
                  model: entry.cfg.model,
                  prompt: entry.cfg.prompt_mode === 'dynamic' ? '' : entry.cfg.prompt,
                  max_tokens: entry.cfg.max_tokens,
                  reasoning_effort: entry.cfg.reasoning_effort,
                  prompt_meta: {
                    mode: entry.cfg.prompt_mode || 'static',
                    ...(entry.cfg.dynamic_preset ? { family: entry.cfg.dynamic_preset } : {}),
                  },
                },
                gate,
                now,
              )
              skipped.push({ vm_id: vm.id, reason: gate.reason })
              continue
            }
          }
          budget -= 1
          await this._executeTest(vm.id, this._buildStaggerTestParams(entry.cfg, vm.id), now, {
            source: 'stagger',
            ownerKey: entry.ownerKey,
            ownerUserId: vmOwnerId(vm),
            planRevision: entry.cfg.revision,
            jitterCfg: entry.cfg,
            retestOnRecovery: entry.cfg.retest_on_recovery !== false,
          })
          ran.push(vm.id)
        }
      }
      return { ran, deferred_ran, skipped }
    } finally {
      this.ticking = false
    }
  }

  start() {
    if (this.started) return
    this.started = true
    this.ticker = new Cron('10 * * * * *', { mode: '6-part', catch: true, unref: true }, () => {
      void this.tick().catch(() => {})
    })
  }

  stop() {
    this.started = false
    this.ticker?.stop?.()
    this.ticker = null
  }
}
