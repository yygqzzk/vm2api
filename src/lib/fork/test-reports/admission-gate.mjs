import { isCodexVm } from '../../vm/vm-kind.mjs'
import { vmHasClaudeCredential } from '../../vm/vm-registry.mjs'
import { summarizeCodexSlot } from '../../vm/codex-slot.mjs'
import { readVmTempPark } from '../../oauth/oauth-credentials.mjs'
import { activeHoursOf, evaluateActiveHours } from '../../pool/active-hours.mjs'
import { proxyBlockedReason } from '../../vm/proxy-policy.mjs'
import { fableRequiresMaxEnabled, slotAllowsModel } from '../../pool/slot-model-gate.mjs'
import { resolvePolicyModelId } from '../../protocol/model-policy.mjs'
import { isUnschedulableReason, resolveSlotState } from '../../pool/schedule-state.mjs'
import { evaluateCodexQuotaSchedule } from '../../pool/codex-slot-pool.mjs'
import { codexQuotaPark, hasSpendableCodexCredits } from '../../protocol/codex-usage.mjs'
import {
  applyEffectiveWindows,
  headerHardBlocked,
  listQuotaFromHeaders,
  noResetRejectUntilMs,
  parseResetMs,
  WINDOW_5H_MS,
  WINDOW_7D_MS,
} from '../../pool/quota-window.mjs'

const HARD_DOWN_CLAUDE = new Set(['stopped', 'paused', 'dead', 'error', 'disabled'])
const HARD_DOWN_CODEX = new Set(['paused', 'dead', 'error', 'disabled'])

function vmForModelGate(vm) {
  if (!vm || typeof vm !== 'object') return vm
  if (vm.policy?.allowed_models != null || !Array.isArray(vm.allowed_models)) return vm
  return { ...vm, policy: { ...(vm.policy || {}), allowed_models: vm.allowed_models } }
}

function resolveClaudeAccount(vm, accountQuota) {
  if (!accountQuota || !vm?.id) return null
  try {
    return (
      accountQuota.repo?.getByVmId?.(vm.id) || accountQuota.repo?.list?.()?.find?.((a) => a?.vm_id === vm.id) || null
    )
  } catch {
    return null
  }
}

function hasVmCredential(vm, codex, projectRoot = null) {
  if (codex) {
    if (vm?.has_token || vm?.has_refresh || vm?.codex?.has_access || vm?.codex?.has_refresh) return true
    if (vm?.codex?.access_token || vm?.codex?.refresh_token) return true
    if (Array.isArray(vm?.codex_accounts) && vm.codex_accounts.length > 0) return true
    if (projectRoot && vm?.id) {
      const summary = summarizeCodexSlot(projectRoot, vm)
      return Boolean(summary?.has_token || summary?.has_refresh)
    }
    return false
  }
  if (vmHasClaudeCredential(vm)) return true
  return Boolean(vm?.has_token || vm?.has_refresh)
}

function futureMs(value, now) {
  const parsed = parseResetMs(value)
  return Number.isFinite(parsed) && parsed > now ? Math.trunc(parsed) : null
}

function utilRatio(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return n > 1.5 ? n / 100 : n
}

function isWindowLimited(win) {
  if (!win || typeof win !== 'object') return false
  const ratio = utilRatio(win.utilization)
  if (Number(win.utilization) > 1.5 && ratio != null && ratio < 1) return false
  const s = String(win.status || '').toLowerCase()
  if (s === 'rejected' || s === 'rate_limited') return true
  return ratio != null && ratio >= 1
}

function deferredResult(reason, text, untilMs, now, { isCodexQuota = false } = {}) {
  const retryAfterMs = untilMs && untilMs > now ? Math.max(1000, Math.trunc(untilMs - now)) : 60_000
  return {
    runnable: false,
    reason,
    text,
    deferred: true,
    retry_after_ms: retryAfterMs,
    is_codex_quota: isCodexQuota,
  }
}

function blockedResult(reason, text) {
  return {
    runnable: false,
    reason,
    text,
    deferred: false,
    retry_after_ms: null,
    is_codex_quota: false,
  }
}

function claudeQuotaCooldown(vm, accountQuota, now, acc = null) {
  if (!accountQuota) return null
  const account = acc ?? resolveClaudeAccount(vm, accountQuota)
  const keys = [...new Set([account?.account_id, vm?.claude?.account_uuid, vm?.account_uuid, vm.id].filter(Boolean))]
  let lastUsedAt = account?.last_used_at || null
  for (const key of keys) {
    let rt = null
    try {
      rt = accountQuota.runtimeRepo?.get?.(key)
    } catch {}
    if (!rt) continue
    if (!lastUsedAt && rt.last_used_at) lastUsedAt = rt.last_used_at
    const rlUntil = futureMs(rt.rate_limit_reset_at, now)
    if (rlUntil) return { reason: 'claude_quota_limited', text: '限流恢复中', until: rlUntil }
    const olUntil = futureMs(rt.overload_until, now)
    if (olUntil) return { reason: 'claude_quota_limited', text: '过载冷却中', until: olUntil }
    const cdUntil = futureMs(rt.cooldown_until, now)
    if (cdUntil) return { reason: 'claude_quota_limited', text: '账号冷却中', until: cdUntil }
  }
  const unified = account?.unified || null
  if (unified) {
    const rlUntil = futureMs(unified.rate_limit_reset_at, now)
    if (rlUntil) return { reason: 'claude_quota_limited', text: '限流恢复中', until: rlUntil }
    const olUntil = futureMs(unified.overload_until, now)
    if (olUntil) return { reason: 'claude_quota_limited', text: '过载冷却中', until: olUntil }

    const listed = listQuotaFromHeaders(unified, { now })
    const effective = applyEffectiveWindows(unified, {
      now,
      lastUsedAt,
      source: unified.source || unified.last_probe?.source || null,
    })

    for (const wKey of ['5h', '7d']) {
      if (headerHardBlocked(unified, wKey, now)) {
        const rawReset = futureMs(unified.headers?.[wKey]?.reset, now)
        const rejectUntil = noResetRejectUntilMs(unified, wKey)
        const until = rawReset || (rejectUntil && rejectUntil > now ? rejectUntil : now + 60_000)
        return { reason: 'claude_quota_limited', text: `${wKey} 限流拒绝中`, until }
      }
      const headerWin = listed?.[wKey]
      const officialWin = effective?.[wKey]
      const win =
        headerWin && (headerWin.utilization != null || headerWin.status || headerWin.reset) && !headerWin.stale
          ? headerWin
          : officialWin
      if (win && !win.stale && isWindowLimited(win)) {
        const resetMs = futureMs(win.reset, now) || futureMs(headerWin?.reset, now) || futureMs(officialWin?.reset, now)
        const duration = wKey === '5h' ? WINDOW_5H_MS : WINDOW_7D_MS
        if (resetMs || win.status === 'rejected' || win.status === 'rate_limited') {
          return {
            reason: 'claude_quota_limited',
            text: `${wKey} 额度耗尽，等待窗口重置`,
            until: resetMs || now + Math.min(duration, 60 * 60_000),
          }
        }
      }
    }

    const oiWin = unified.headers?.['7d_oi'] || unified['7d_oi']
    if (oiWin && typeof oiWin === 'object' && isWindowLimited(oiWin)) {
      const oiReset = futureMs(oiWin.reset, now)
      if (oiReset) {
        return { reason: 'claude_quota_limited', text: '7d_oi 额度耗尽，等待窗口重置', until: oiReset }
      }
    }
  }
  return null
}

/**
 * Unified pre-test admission gate shared by staggered and per-slot scheduled tests.
 * Keeps `vm.test_schedule_hold` runnable (when `allowTestHold=true`) so auto-paused
 * slots can continue testing and automatically recover, while skipping offline,
 * credential-dead, resting, and actively cooled/quota-limited slots.
 */
export function evaluateTestAdmission({
  vm,
  model = null,
  now = Date.now(),
  liveNode = null,
  accountQuota = null,
  routingConfig = null,
  projectRoot = null,
  allowTestHold = true,
  skipCooldown = true,
} = {}) {
  if (!vm?.id) return blockedResult('vm_missing', '槽位不存在')
  const codex = isCodexVm(vm)
  const status = String(vm.status || '').toLowerCase()
  const hardSet = codex ? HARD_DOWN_CODEX : HARD_DOWN_CLAUDE
  if (status && hardSet.has(status)) {
    return blockedResult('vm_offline', `槽位状态 ${status}，不可测试`)
  }
  if (vm.schedule_off === true || (vm.schedulable === false && vm.schedule_manual === true)) {
    return blockedResult('schedule_off', '槽位已人工关闭调度')
  }
  if (vm.unschedulable?.reason) {
    return blockedResult(`unschedulable:${vm.unschedulable.reason}`, `不可调度（${vm.unschedulable.reason}）`)
  }
  if (
    vm.schedulable === false &&
    !vm.schedule_hold &&
    !vm.test_schedule_hold &&
    vm.schedule_disabled_reason &&
    isUnschedulableReason(vm.schedule_disabled_reason)
  ) {
    return blockedResult(`unschedulable:${vm.schedule_disabled_reason}`, `不可调度（${vm.schedule_disabled_reason}）`)
  }
  if (
    liveNode?.schedulable === false &&
    liveNode?.unschedulable_reason &&
    liveNode.unschedulable_reason !== 'test_auto_pause' &&
    !(allowTestHold && vm.test_schedule_hold && liveNode.unschedulable_reason === 'schedulable_false')
  ) {
    return blockedResult(
      `unschedulable:${liveNode.unschedulable_reason}`,
      `节点不可调度（${liveNode.unschedulable_reason}）`,
    )
  }
  const claudeAccount = codex ? null : resolveClaudeAccount(vm, accountQuota)
  const codexSummary = codex && projectRoot && vm?.id ? summarizeCodexSlot(projectRoot, vm) : null
  const oauthRefreshError = codex
    ? vm?.codex?.refresh_error || vm?.refresh_error || codexSummary?.refresh_error || null
    : vm?.claude?.refresh_error || vm?.refresh_error || claudeAccount?.refresh_error || null
  if (oauthRefreshError) {
    return blockedResult(`oauth_invalid:${oauthRefreshError}`, `OAuth 凭证失效（${oauthRefreshError}）`)
  }
  if (!hasVmCredential(vm, codex, projectRoot)) {
    return blockedResult('no_credential', '缺少可用凭证')
  }
  const proxyErr = proxyBlockedReason(vm.proxy)
  if (proxyErr) {
    return blockedResult('proxy_blocked', `代理受阻（${proxyErr}）`)
  }
  if (!evaluateActiveHours(activeHoursOf(vm), now, vm.timezone).active) {
    return blockedResult('active_hours_rest', '当前处于休眠时段')
  }
  if (model) {
    const modelGate = slotAllowsModel({
      vm: vmForModelGate(vm),
      account: claudeAccount,
      model,
      fableRequiresMax: fableRequiresMaxEnabled(routingConfig),
    })
    if (!modelGate?.ok) {
      return blockedResult(modelGate?.reason || 'model_not_allowed', `模型 ${model} 不在允许列表`)
    }
  }
  if (vm.schedule_hold?.reason) {
    return blockedResult(`schedule_hold:${vm.schedule_hold.reason}`, `运维暂挂（${vm.schedule_hold.reason}）`)
  }
  if (!allowTestHold && vm.test_schedule_hold) {
    return blockedResult('test_schedule_hold', '处于测试自动停调状态')
  }
  const slotState = resolveSlotState({ vm, now })
  if (slotState.schedule_state === 'unschedulable') {
    return blockedResult(
      `unschedulable:${slotState.unschedulable_reason || 'unknown'}`,
      slotState.unschedulable_text ? `不可调度（${slotState.unschedulable_text}）` : '不可调度',
    )
  }
  if (slotState.schedule_state === 'off') {
    return blockedResult('schedule_off', '槽位调度已关闭')
  }
  if (skipCooldown === false) {
    return {
      runnable: true,
      reason: null,
      text: null,
      deferred: false,
      retry_after_ms: null,
      is_codex_quota: false,
    }
  }

  // Cooldown / quota gates -> defer cleanly without counting failures or mutating streaks.
  if (
    slotState.schedule_state === 'restricted' &&
    slotState.restriction_reason &&
    slotState.restriction_reason !== 'test_auto_pause'
  ) {
    return deferredResult(
      slotState.restriction_reason,
      slotState.restriction_text
        ? `槽位受限（${slotState.restriction_text}）`
        : `槽位受限（${slotState.restriction_reason}）`,
      futureMs(slotState.restriction_until, now) || now + 60_000,
      now,
      { isCodexQuota: codex && /^codex_quota|^quota_/.test(slotState.restriction_reason) },
    )
  }
  if (liveNode?.in_cooldown) {
    const until =
      futureMs(liveNode.cooldown_until_ms, now) ||
      (Number(liveNode.cooldown_left_ms) > 0 ? now + Number(liveNode.cooldown_left_ms) : now + 60_000)
    return deferredResult('node_cooldown', `节点冷却中（${liveNode.cooldown_reason || 'cooldown'}）`, until, now)
  }
  if (Array.isArray(liveNode?.model_cooldowns)) {
    const targetModel = String(model || '')
      .trim()
      .toLowerCase()
    const canonicalModel = targetModel
      ? String(resolvePolicyModelId(model) || '')
          .trim()
          .toLowerCase()
      : ''
    const match = liveNode.model_cooldowns.find((mc) => {
      if (!mc) return false
      const scope = String(mc.model_scope ?? mc.model ?? mc.model_id ?? '')
        .trim()
        .toLowerCase()
      if (!scope) return false
      if (scope === '*') return true
      if (!targetModel) return false
      return scope === targetModel || (canonicalModel && scope === canonicalModel)
    })
    if (match) {
      const until =
        futureMs(match.cooldown_until_ms, now) ||
        (Number(match.cooldown_left_ms) > 0 ? now + Number(match.cooldown_left_ms) : now + 60_000)
      if (until > now) {
        return deferredResult('model_cooldown', `模型 ${model || match.model_scope || '*'} 冷却中`, until, now)
      }
    }
  }
  const park = readVmTempPark(vm, { now })
  if (park.active) {
    const until = futureMs(park.until, now) || now + 60_000
    const isCodexQuota = codex && /quota|limit/i.test(String(park.reason || ''))
    return deferredResult(
      `temp_park:${park.reason || 'parked'}`,
      `临时停调冷却中（${park.reason || 'parked'}）`,
      until,
      now,
      {
        isCodexQuota,
      },
    )
  }
  const accountCoolUntil = futureMs(vm.cooldown_until, now)
  if (accountCoolUntil) {
    return deferredResult('account_cooldown', '账号处于冷却恢复期', accountCoolUntil, now)
  }

  if (codex) {
    const extra = vm?.codex?.extra || vm?.codex_extra || null
    const extraPark = extra
      ? codexQuotaPark(extra, now, { waiveWindowCaps: hasSpendableCodexCredits(vm, now) })
      : { limited: false, until: null }
    if (extraPark.limited) {
      return deferredResult(
        'codex_quota_limited',
        'Codex 额度已达上限，等待窗口重置',
        extraPark.until || now + 60_000,
        now,
        {
          isCodexQuota: true,
        },
      )
    }
    const evalQuota = evaluateCodexQuotaSchedule(vm, now, routingConfig?.codex?.quota || null)
    if (evalQuota.action === 'restrict' || evalQuota.action === 'restore') {
      const until = futureMs(evalQuota.until, now) || futureMs(vm?.codex_limited_until, now) || now + 60_000
      return deferredResult('codex_quota_limited', `Codex 额度限制（${evalQuota.reason || 'quota'}）`, until, now, {
        isCodexQuota: true,
      })
    }
    const directLimited = futureMs(vm?.codex_limited_until || vm?.codex?.extra?.codex_limited_until, now)
    if (directLimited) {
      return deferredResult('codex_quota_limited', 'Codex 限流冷却中', directLimited, now, { isCodexQuota: true })
    }
  } else {
    const claudeCool = claudeQuotaCooldown(vm, accountQuota, now, claudeAccount)
    if (claudeCool) {
      return deferredResult(claudeCool.reason, claudeCool.text, claudeCool.until, now)
    }
  }

  return {
    runnable: true,
    reason: null,
    text: null,
    deferred: false,
    retry_after_ms: null,
    is_codex_quota: false,
  }
}
