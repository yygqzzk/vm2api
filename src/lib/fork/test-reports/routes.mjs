import { withTransaction } from '../../db/database.mjs'
import { isCodexVm } from '../../vm/vm-kind.mjs'
import { normalizeRule, TestReportError } from './rules.mjs'
import { staggerOwnerKey } from './stagger-scheduler.mjs'
import { readPoolLayout } from './pool-transfer.mjs'
import { staggerPlanProvidesRule } from './prompt-pool.mjs'

const ROOT = '/api/panel/fork/test-reports'

function platformOfVm(vm) {
  return isCodexVm(vm) ? 'openai' : 'anthropic'
}

export async function handleTestReports(
  req,
  res,
  url,
  {
    reports,
    visibleVms,
    summaryVms = visibleVms,
    json,
    readBody,
    ownerKey = undefined,
    role = undefined,
    userId = undefined,
    vmTestSchedule = null,
  },
) {
  const resolveOwnerKey = () => (ownerKey !== undefined ? ownerKey : staggerOwnerKey({ role, userId }))
  const vms = visibleVms()
  const ids = vms.map((vm) => vm.id)
  const path = url.pathname
  try {
    if (req.method === 'GET' && path === ROOT) {
      const { vm_id, source, verdict, model, limit, offset } = Object.fromEntries(url.searchParams)
      return json(res, 200, {
        ok: true,
        data: reports.list(ids, {
          vm_id,
          source,
          verdict,
          model,
          ...(limit != null ? { limit } : {}),
          ...(offset != null ? { offset } : {}),
        }),
      })
    }
    if (req.method === 'GET' && path === `${ROOT}/summary`) {
      const vmId = url.searchParams.get('vm_id')
      const summaries = await summaryVms()
      const currentIds = new Set(visibleVms().map((vm) => vm.id))
      return json(res, 200, {
        ok: true,
        data: { items: reports.overview(summaries.filter((vm) => currentIds.has(vm.id) && (!vmId || vm.id === vmId))) },
      })
    }
    if (path === `${ROOT}/rules` && req.method === 'GET') {
      const id = url.searchParams.get('vm_id')
      if (!ids.includes(id)) throw new TestReportError('vm not found', 404)
      return json(res, 200, { ok: true, data: { rule: reports.rule(id) } })
    }
    if (path === `${ROOT}/stagger` && req.method === 'GET') {
      if (!reports.stagger) throw new TestReportError('错峰调度器未初始化', 503)
      const resolvedOwnerKey = resolveOwnerKey()
      const configs = reports.stagger.getAll(resolvedOwnerKey)
      const managed_counts = {
        anthropic: vms.filter((vm) => platformOfVm(vm) === 'anthropic' && reports.stagger.isManaged(vm.id, vm)).length,
        openai: vms.filter((vm) => platformOfVm(vm) === 'openai' && reports.stagger.isManaged(vm.id, vm)).length,
      }
      return json(res, 200, { ok: true, data: { configs, managed_counts } })
    }
    if (path === `${ROOT}/stagger` && req.method === 'PUT') {
      if (!reports.stagger) throw new TestReportError('错峰调度器未初始化', 503)
      const resolvedOwnerKey = resolveOwnerKey()
      let body
      try {
        body = await readBody(req, 256 * 1024)
      } catch {
        throw new TestReportError('无效的 JSON 或请求体过大')
      }
      const platform = String(body?.platform || body?.config?.platform || '')
        .trim()
        .toLowerCase()
      if (!['anthropic', 'openai'].includes(platform)) {
        throw new TestReportError('platform 须为 anthropic 或 openai')
      }
      const writableVms = visibleVms()
      const vmById = new Map(writableVms.map((vm) => [vm.id, vm]))
      const configInput = body?.config && typeof body.config === 'object' ? body.config : body
      if (Array.isArray(configInput?.vm_ids)) {
        for (const id of configInput.vm_ids) {
          const vm = typeof id === 'string' ? vmById.get(id) : null
          if (!vm) throw new TestReportError('vm not found', 404)
          if (platformOfVm(vm) !== platform) throw new TestReportError('所选槽位平台与错峰配置不匹配')
        }
      }
      if (Array.isArray(body?.vm_ids)) {
        for (const id of body.vm_ids) {
          const vm = typeof id === 'string' ? vmById.get(id) : null
          if (!vm) throw new TestReportError('vm not found', 404)
          if (platformOfVm(vm) !== platform) throw new TestReportError('所选槽位平台与错峰配置不匹配')
        }
      }
      const preparedConfig = reports.stagger.prepare(resolvedOwnerKey, platform, { ...configInput, platform })
      const normalizedRule = body?.rule != null ? normalizeRule(body.rule) : null
      const platformVms = writableVms.filter((vm) => platformOfVm(vm) === platform)
      const targets = Array.isArray(body?.vm_ids)
        ? [...new Set(body.vm_ids)]
        : preparedConfig.scope === 'selected'
          ? [...new Set(preparedConfig.vm_ids)]
          : platformVms.map((vm) => vm.id)

      const prevStaggerRaw = reports.stagger.getRaw?.(resolvedOwnerKey, platform)
      const staggerUsesOwnStore = reports.stagger._settings?.()?.db !== reports.db
      const prevSchedules = new Map()
      const runnerUsesOwnStore = vmTestSchedule?._settings?.()?.db !== reports.db

      let rule = null
      let policy = null
      let cleared_slot_crons = 0
      const clearedIds = []
      try {
        withTransaction(reports.db, () => {
          reports.stagger.commitPrepared(resolvedOwnerKey, platform, preparedConfig)
          if (normalizedRule && targets.length) {
            rule = reports.saveRule(targets, normalizedRule)
          }
          if (body?.policy != null && targets.length) {
            policy = reports.auto.save(targets, body.policy, body.paused_action, { deferApply: true, role })
          }
          if (body?.clear_slot_cron === true && vmTestSchedule) {
            for (const id of targets) {
              const rawPrev = vmTestSchedule._settings?.().get?.(`vm_test_schedule:${id}`)
              const existing = vmTestSchedule.get?.(id)
              if (existing && existing.enabled === true && existing.mode !== 'preheat') {
                if (runnerUsesOwnStore) prevSchedules.set(id, rawPrev)
                vmTestSchedule.save(id, { ...existing, enabled: false }, { deferJobSync: true })
                clearedIds.push(id)
                cleared_slot_crons += 1
              }
            }
          }
          for (const vm of platformVms) {
            reports.auto.sync(vm.id)
          }
        })
      } catch (err) {
        if (staggerUsesOwnStore) {
          try {
            reports.stagger.restoreRaw?.(resolvedOwnerKey, platform, prevStaggerRaw)
          } catch {}
        }
        if (runnerUsesOwnStore && prevSchedules.size) {
          for (const [id, rawPrev] of prevSchedules) {
            try {
              if (rawPrev == null) vmTestSchedule._settings?.().remove?.(`vm_test_schedule:${id}`)
              else vmTestSchedule._settings?.().set?.(`vm_test_schedule:${id}`, rawPrev)
            } catch {}
          }
        }
        throw err
      }

      let action_errors = []
      if (body?.policy != null && targets.length) {
        for (const id of targets) {
          reports.auto.applyPending(id)
          const message = reports.auto.view(id).action_error
          if (message) action_errors.push({ id, message })
        }
      }
      for (const id of clearedIds) {
        vmTestSchedule?.syncStoredJob?.(id)
      }
      reports.stagger.reconcileDeferred()

      return json(res, 200, {
        ok: true,
        data: {
          config: preparedConfig,
          rule,
          policy,
          action_errors,
          cleared_slot_crons,
          updated: targets.length,
        },
      })
    }
    if (path === `${ROOT}/auto-schedule` && req.method === 'GET') {
      const id = url.searchParams.get('vm_id')
      if (!ids.includes(id)) throw new TestReportError('vm not found', 404)
      const layout = readPoolLayout(reports.db, [id])
      const plan = reports.auto.plan(id)
      const schedule = reports.schedule?.(id) || plan
      const staggerStatus = reports.stagger?.slotStatus?.(id) || null
      return json(res, 200, {
        ok: true,
        data: {
          automatic: reports.auto.view(id, layout),
          pools: role === 'admin' ? [...layout.pools.values()] : [],
          can_move_pool: role === 'admin',
          rule_enabled: reports.rule(id).enabled || Boolean(plan?.managed && staggerPlanProvidesRule(plan)),
          stagger: staggerStatus,
          test_schedule: staggerStatus?.managed
            ? {
                enabled: true,
                managed_by: 'stagger',
                next_run_at: staggerStatus.next_run_at || schedule?.next_run_at || null,
              }
            : { enabled: schedule?.enabled === true, next_run_at: schedule?.next_run_at || null },
        },
      })
    }
    if (path === `${ROOT}/auto-schedule/release` && req.method === 'POST') {
      let body
      try {
        body = await readBody(req, 8192)
      } catch {
        throw new TestReportError('无效的 JSON 或请求体过大')
      }
      if (!visibleVms().some((vm) => vm.id === body?.vm_id)) throw new TestReportError('vm not found', 404)
      const automatic = reports.auto.release(body.vm_id, { mode: body.mode, role })
      if (automatic.action_error) throw new TestReportError(automatic.action_error, 409)
      return json(res, 200, { ok: true, data: { automatic } })
    }
    if ([`${ROOT}/rules`, `${ROOT}/auto-schedule`].includes(path) && req.method === 'PUT') {
      let body
      try {
        body = await readBody(req, 64 * 1024)
      } catch {
        throw new TestReportError('无效的 JSON 或请求体过大')
      }
      if (!Array.isArray(body?.vm_ids) || !body.vm_ids.length || body.vm_ids.length > 500)
        throw new TestReportError('请选择 1–500 个槽位')
      // Slot ownership may change while the request body is being read.
      const writableIds = visibleVms().map((vm) => vm.id)
      if (body.vm_ids.some((id) => typeof id !== 'string' || !writableIds.includes(id)))
        throw new TestReportError('vm not found', 404)
      const targets = [...new Set(body.vm_ids)]
      if (path === `${ROOT}/auto-schedule`) {
        const policy = reports.auto.save(targets, body.policy, body.paused_action, { role })
        const action_errors = targets.flatMap((id) => {
          const message = reports.auto.view(id).action_error
          return message ? [{ id, message }] : []
        })
        return json(res, 200, { ok: true, data: { policy, updated: targets.length, action_errors } })
      }
      const rule = reports.saveRule(targets, body.rule)
      return json(res, 200, { ok: true, data: { rule, updated: targets.length } })
    }
    if (req.method === 'GET' && /^\d+$/.test(path.slice(ROOT.length + 1))) {
      const item = reports.detail(ids, path.slice(ROOT.length + 1))
      if (!item) throw new TestReportError('记录不存在', 404)
      return json(res, 200, { ok: true, data: { item } })
    }
    return json(res, 404, { ok: false, error: { message: 'not found' } })
  } catch (error) {
    if (!(error instanceof TestReportError)) throw error
    return json(res, error.status, { ok: false, error: { code: 'test_report_error', message: error.message } })
  }
}

export function testReportsRouteAllowed(method, path, role) {
  if (
    method === 'GET' &&
    [ROOT, `${ROOT}/summary`, `${ROOT}/rules`, `${ROOT}/auto-schedule`, `${ROOT}/stagger`].includes(path)
  )
    return true
  if (method === 'GET' && new RegExp(`^${ROOT}/[0-9]+$`).test(path)) return true
  if (method === 'POST' && path === `${ROOT}/auto-schedule/release`) return ['user', 'super'].includes(role)
  return (
    method === 'PUT' && [`${ROOT}/rules`, `${ROOT}/auto-schedule`, `${ROOT}/stagger`].includes(path) && role === 'user'
  )
}

export { staggerOwnerKey }
