import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { withTransaction } from '../../db/database.mjs'
import { VM_TEST_SCHEDULE_PREFIX } from '../../admin/vm-test-schedule.mjs'
import { vmOwnerId } from '../../admin/resource-owner.mjs'
import { isCodexVm } from '../../vm/vm-kind.mjs'
import { patchVmRecord } from '../../vm/vm-registry.mjs'
import { stopIdleCodexKernel } from '../../transport/codex-kernel-supervisor.mjs'
import { applyScheduleOff, deriveScheduleFields } from '../../pool/schedule-state.mjs'
import { reportOutcome, TestReportError } from './rules.mjs'
import { staggerPlanHasPrompt, staggerPlanProvidesRule } from './prompt-pool.mjs'
import {
  changePoolMemberships,
  manuallyChanged,
  readPoolLayout,
  targetProblem,
  transferView,
} from './pool-transfer.mjs'

const PREFIX = 'fork_test_auto_schedule:'
const keyFor = (id) => `${PREFIX}${id}`
export const DEFAULT_AUTO_POLICY = Object.freeze({
  enabled: false,
  action_mode: 'pause',
  degraded_pool_id: null,
  pause_on: ['pending'],
  pause_after: 3,
  resume_enabled: true,
  resume_after: 2,
  revision: null,
})

export function normalizeAutoPolicy(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TestReportError('策略必须是对象')
  if (typeof input.enabled !== 'boolean' || typeof input.resume_enabled !== 'boolean') {
    throw new TestReportError('启用策略和自动恢复必须为布尔值')
  }
  if (
    !Array.isArray(input.pause_on) ||
    !input.pause_on.length ||
    input.pause_on.length > 3 ||
    input.pause_on.some((value) => !['pending', 'fail', 'error'].includes(value))
  ) {
    throw new TestReportError('请选择待定、内容不通过或调用失败作为停调条件')
  }
  for (const key of ['pause_after', 'resume_after']) {
    if (!Number.isSafeInteger(input[key]) || input[key] < 1) throw new TestReportError('连续次数须为正整数')
  }
  const action_mode = input.action_mode === undefined ? 'pause' : input.action_mode
  if (!['pause', 'move_pool'].includes(action_mode)) throw new TestReportError('无效的触发动作')
  const degraded_pool_id =
    action_mode === 'move_pool' && typeof input.degraded_pool_id === 'string'
      ? input.degraded_pool_id.trim() || null
      : null
  if (input.enabled && action_mode === 'move_pool' && !degraded_pool_id) throw new TestReportError('请选择降智目标分组')
  return {
    enabled: input.enabled,
    action_mode,
    degraded_pool_id,
    pause_on: [...new Set(input.pause_on)],
    pause_after: input.pause_after,
    resume_enabled: input.resume_enabled,
    resume_after: input.resume_after,
    revision: randomUUID(),
  }
}

const poolIntent = (intent) => ['transfer_pool', 'restore_pool'].includes(intent?.kind)
const poolPolicyChanged = (old, next) =>
  !next.enabled || old.action_mode !== next.action_mode || old.degraded_pool_id !== next.degraded_pool_id

/** Automation may change its own hold or pool memberships, never another scheduling gate. */
export class TestAutoSchedule {
  constructor({ settings, projectRoot, vm, rule, now, stagger = null, routing = () => ({}), onPoolsChanged }) {
    this.settings = settings
    this.projectRoot = projectRoot
    this.vm = vm
    this.rule = rule
    this.now = now
    this.routing = routing
    this.onPoolsChanged = onPoolsChanged
    this.stagger = stagger
  }

  plan(id) {
    const staggerPlan = this.stagger?.activePlanFor?.(id, this.vm(id))
    if (staggerPlan?.enabled) return staggerPlan
    return this.settings.get(`${VM_TEST_SCHEDULE_PREFIX}${id}`)
  }

  environment(id) {
    const vm = this.vm(id)
    return {
      owner_user_id: vmOwnerId(vm),
      operator_revision: vm?.schedule_operator_revision || 0,
      account_id: vm?.claude?.account_uuid || vm?.codex?.chatgpt_account_id || null,
      device_id: vm?.fingerprint?.device_id || vm?.device_id || null,
      plan_revision: this.plan(id)?.revision || null,
      rule_revision: this.rule(id).revision,
    }
  }

  freshState(id, previous = {}) {
    return {
      ...previous,
      ...this.environment(id),
      generation: randomUUID(),
      pause_streak: 0,
      resume_streak: 0,
      hold: Object.hasOwn(previous, 'hold') ? previous.hold : this.vm(id)?.test_schedule_hold || null,
      pending: null,
      error: null,
    }
  }

  sync(id, layout) {
    const saved = this.settings.get(keyFor(id))
    if (!saved) return { policy: DEFAULT_AUTO_POLICY, state: this.freshState(id) }
    saved.policy = { ...DEFAULT_AUTO_POLICY, ...saved.policy }
    const env = this.environment(id)
    const changed = Object.keys(env).some((key) => env[key] !== saved.state[key])
    const transfer = saved.state.pool_transfer
    const drift =
      transfer &&
      !saved.state.pending &&
      manuallyChanged(layout ?? readPoolLayout(this.settings.db, [id]), this.vm(id), transfer)
    if (!changed && !drift) return saved
    const ownerChanged = env.owner_user_id !== saved.state.owner_user_id
    const operatorChanged = env.operator_revision !== saved.state.operator_revision
    const state = this.freshState(id, saved.state)
    if (ownerChanged || operatorChanged) {
      state.hold = this.vm(id)?.test_schedule_hold || null
      state.last_action = {
        kind: ownerChanged ? 'owner_changed' : this.vm(id)?.schedule_off ? 'manual_off' : 'manual_on',
        at: new Date(this.now()).toISOString(),
        status: 'applied',
      }
    } else {
      // A changed test must not silently release a park, or lose a committed but unapplied decision.
      state.hold = saved.state.hold
      state.pending = saved.state.pending
      state.error = saved.state.error
    }
    if (drift) {
      state.error = null
      state.pool_transfer = null
      state.last_action = { kind: 'manual_pool_change', at: new Date(this.now()).toISOString(), status: 'applied' }
    }
    const policy = ownerChanged ? { ...saved.policy, enabled: false, revision: randomUUID() } : saved.policy
    const current = { policy, state }
    this.settings.set(keyFor(id), current)
    return current
  }

  blocked(id, policy, layout) {
    const plan = this.plan(id)
    if (!plan?.enabled) return '请先启用定时测试；已停调的槽位不会因此自动放行'
    const hasPrompt = plan.managed ? staggerPlanHasPrompt(plan) : Boolean(plan.prompt)
    if (!plan.model || !hasPrompt || (!plan.managed && (!plan.cron || !plan.timezone))) {
      return '定时测试计划不完整，请重新保存计划'
    }
    const hasRule = this.rule(id).enabled || (plan.managed && staggerPlanProvidesRule(plan))
    if (!policy.pause_on.includes('error') && !hasRule) return '请先启用内容判定规则，才能按待定或内容不通过停调'
    if (policy.action_mode === 'move_pool') {
      const { pools } = layout ?? readPoolLayout(this.settings.db, [])
      const target = pools.get(policy.degraded_pool_id)
      if (
        target?.pool_role === 'image_only' &&
        (!hasRule ||
          policy.pause_on.length !== 1 ||
          policy.pause_on[0] !== 'fail' ||
          policy.pause_after !== 1 ||
          !policy.resume_enabled ||
          policy.resume_after !== 1)
      )
        return '生图专用池需要启用内容判定，并设置一次内容不通过移入、一次通过恢复'
      return targetProblem(target, this.vm(id))
    }
    return null
  }

  view(id, layout = readPoolLayout(this.settings.db, [id])) {
    const { policy, state } = this.sync(id, layout)
    const vm = this.vm(id)
    return {
      policy,
      pause_streak: state.pause_streak,
      resume_streak: state.resume_streak,
      paused: !!vm?.test_schedule_hold,
      transferred: !!state.pool_transfer,
      pool_transfer: state.pool_transfer ? transferView(state.pool_transfer, layout.pools) : null,
      current_pools: vm ? layout.members(vm).map((m) => ({ id: m.pool_id, name: m.pool_name })) : [],
      degraded_pool_name: layout.pools.get(policy.degraded_pool_id)?.name ?? null,
      pending_action: state.pending?.kind || null,
      hold: vm?.test_schedule_hold || null,
      blocked_reason: policy.enabled ? this.blocked(id, policy, layout) : null,
      last_action: state.last_action || null,
      action_error: state.error,
    }
  }

  capture(id) {
    const { state } = this.sync(id)
    if (!state.pending) return state.generation
    this.applyPending(id)
    return this.sync(id).state.generation
  }

  save(ids, input, pausedAction = null, { deferApply = false, role } = {}) {
    const policy = normalizeAutoPolicy(input)
    const holdChoices = ['manual', 'release']
    const poolChoices = ['keep_pool', 'restore_pool']
    if (pausedAction != null && ![...holdChoices, ...poolChoices].includes(pausedAction))
      throw new TestReportError('无效的隔离处理方式')
    withTransaction(this.settings.db, () => {
      const layout = readPoolLayout(this.settings.db, ids)
      const changes = ids.map((id) => {
        const vm = this.vm(id)
        if (!vm) throw new TestReportError('vm not found', 404)
        const previous = this.sync(id, layout)
        const poolManaged =
          previous.policy.action_mode === 'move_pool' ||
          previous.state.pool_transfer ||
          poolIntent(previous.state.pending)
        if (
          role !== 'admin' &&
          (policy.action_mode === 'move_pool' || poolManaged || poolChoices.includes(pausedAction))
        )
          throw new TestReportError('仅管理员可配置分组转移策略', 403)
        if (policy.enabled) {
          const blocked = this.blocked(id, policy, layout)
          if (blocked) throw new TestReportError(`${vm.name || id}：${blocked}`)
        }
        const changing = poolPolicyChanged(previous.policy, policy)
        const hold = vm.test_schedule_hold || previous.state.hold || previous.state.pending?.kind === 'manual'
        const transfer = previous.state.pool_transfer
        return { id, previous, changing, hold, transfer }
      })
      const hasHolds = changes.some((c) => c.hold)
      const hasTransfers = changes.some((c) => c.transfer)
      if (hasHolds && hasTransfers) throw new TestReportError('同时包含停调和已移组槽位，请分批处理', 409)
      if (changes.some((c) => c.changing && c.hold) && !holdChoices.includes(pausedAction))
        throw new TestReportError('请选择保持人工关闭，或解除测试停调', 409)
      if (changes.some((c) => c.changing && c.transfer) && !poolChoices.includes(pausedAction))
        throw new TestReportError('请选择移回原分组，或留在降智分组', 409)
      for (const { id, previous, changing, hold, transfer } of changes) {
        const state = this.freshState(id, previous.state)
        if (!changing) {
          state.pending = previous.state.pending
          state.error = previous.state.error
        }
        if (changing && previous.state.pending?.kind === 'transfer_pool') {
          state.last_action = {
            kind: 'cancel_pool_transfer',
            at: new Date(this.now()).toISOString(),
            status: 'applied',
          }
        }
        if (changing && transfer) {
          this.choosePoolDisposition(state, pausedAction)
        } else if (changing && hold) {
          state.pending = {
            kind: pausedAction === 'manual' ? 'manual' : 'release',
            expected_token: this.vm(id)?.test_schedule_hold?.token || null,
          }
          state.hold = null
          state.last_action = {
            kind: pausedAction === 'manual' ? 'disable_manual' : 'release',
            at: new Date(this.now()).toISOString(),
            status: 'pending',
          }
        }
        this.settings.set(keyFor(id), { policy, state })
      }
    })
    if (!deferApply) {
      for (const id of ids) this.applyPending(id)
    }
    return policy
  }

  choosePoolDisposition(state, choice) {
    state.last_action = {
      at: new Date(this.now()).toISOString(),
      kind: choice === 'keep_pool' ? 'keep_degraded_pool' : 'manual_restore_pool',
      status: choice === 'keep_pool' ? 'applied' : 'pending',
    }
    if (choice === 'keep_pool') state.pool_transfer = null
    else state.pending = { kind: 'restore_pool', expected_token: state.pool_transfer.token }
  }

  release(id, { mode, role } = {}) {
    if (mode !== undefined && !['restore', 'keep_pool'].includes(mode)) throw new TestReportError('无效的分组处理方式')

    const { policy, state: previous } = this.sync(id)
    const state = this.freshState(id, previous)
    if (
      previous.pool_transfer ||
      poolIntent(previous.pending) ||
      mode === 'keep_pool' ||
      (mode === 'restore' && !state.hold)
    ) {
      if (role !== 'admin') throw new TestReportError('仅管理员可处理分组转移', 403)
      if (!previous.pool_transfer) throw new TestReportError('槽位当前没有已完成的分组转移', 409)
      this.choosePoolDisposition(state, mode)
    } else {
      state.hold = null
      state.pending = { kind: 'release', expected_token: this.vm(id)?.test_schedule_hold?.token || null }
      state.last_action = { kind: 'release', at: new Date(this.now()).toISOString(), status: 'pending' }
    }
    this.settings.set(keyFor(id), { policy, state })
    this.applyPending(id)
    return this.view(id)
  }

  consume(record, generation) {
    const ignored = (reason) => ({ participating: false, reason, action: null })
    if (record.source !== 'scheduled') return ignored('manual_test')
    if (record.skipped) return ignored('skipped')
    const { policy, state } = this.sync(record.vm_id)
    if (!policy.enabled) return ignored('disabled')
    if (generation !== state.generation) return ignored('stale_test')
    if (state.pending) return ignored('action_pending')
    const vm = this.vm(record.vm_id)
    if (vm?.schedule_off || vm?.schedule_manual) return ignored('manual_off')
    const layout = policy.action_mode === 'move_pool' ? readPoolLayout(this.settings.db, [record.vm_id]) : undefined
    if (this.blocked(record.vm_id, policy, layout)) return ignored('not_ready')
    if (record.id <= (state.last_report_id || 0) || record.run_id === state.last_run_id) return ignored('duplicate')
    if (layout?.pools.get(policy.degraded_pool_id)?.pool_role === 'image_only' && !record.rule?.enabled)
      return ignored('not_ready')
    const outcome = reportOutcome(record)
    let action = null
    let threshold = null
    if (state.hold || state.pool_transfer) {
      state.pause_streak = 0
      state.resume_streak = policy.resume_enabled && outcome === 'pass' ? state.resume_streak + 1 : 0
      if (policy.resume_enabled && state.resume_streak >= policy.resume_after) {
        threshold = policy.resume_after
        if (state.pool_transfer) {
          action = 'restore_pool'
          state.pending = { kind: action, expected_token: state.pool_transfer.token }
        } else {
          action = 'resume'
          state.pending = { kind: 'release', expected_token: state.hold.token }
          state.hold = null
        }
      }
    } else {
      state.resume_streak = 0
      state.pause_streak = policy.pause_on.includes(outcome) ? state.pause_streak + 1 : 0
      if (state.pause_streak >= policy.pause_after) {
        threshold = policy.pause_after
        const evidence = {
          report_id: record.id,
          policy_revision: policy.revision,
          outcome,
          threshold,
        }
        if (policy.action_mode === 'move_pool') {
          action = 'transfer_pool'
          state.pending = { kind: action, target_pool_id: policy.degraded_pool_id, ...evidence }
        } else {
          action = 'pause'
          state.hold = { token: randomUUID(), at: new Date(this.now()).toISOString(), ...evidence }
          state.pending = { kind: 'hold', expected_token: null }
        }
      }
    }
    const decision = {
      participating: true,
      reason: 'counted',
      outcome,
      pause_streak: state.pause_streak,
      resume_streak: state.resume_streak,
      policy_revision: policy.revision,
      action,
      threshold,
    }
    if (action) {
      if (layout && poolIntent(state.pending)) {
        const transfer = state.pool_transfer && transferView(state.pool_transfer, layout.pools)
        decision.target_pool_name = transfer?.target_pool_name ?? layout.pools.get(policy.degraded_pool_id)?.name
        decision.original_pools =
          transfer?.original_pools ??
          layout.members(vm).map((m) => ({
            id: m.pool_id,
            name: m.pool_name,
            exists: true,
          }))
      }
      state.last_action = {
        kind: action,
        at: new Date(this.now()).toISOString(),
        report_id: record.id,
        outcome,
        threshold,
        status: 'pending',
      }
      state.pause_streak = 0
      state.resume_streak = 0
    }
    state.last_report_id = record.id
    state.last_run_id = record.run_id
    this.settings.set(keyFor(record.vm_id), { policy, state })
    return decision
  }

  applyPending(id) {
    const saved = this.sync(id)
    const { state } = saved
    const intent = state.pending
    if (!intent) return null
    if (poolIntent(intent)) return this.applyPoolPending(id, intent)
    try {
      const current = this.vm(id)
      if (!current) return null
      const token = current.test_schedule_hold?.token || null
      if (token !== intent.expected_token && token !== state.hold?.token) {
        throw new Error('测试停调状态已变化，请刷新后重试')
      }
      const updated = patchVmRecord(this.projectRoot, id, (vm) => {
        if (vmOwnerId(vm) !== state.owner_user_id || (vm.schedule_operator_revision || 0) !== state.operator_revision) {
          throw new Error('槽位归属或人工调度状态已变化，请刷新后重试')
        }
        const liveToken = vm.test_schedule_hold?.token || null
        if (liveToken !== intent.expected_token && liveToken !== state.hold?.token) {
          throw new Error('测试停调状态已变化，请刷新后重试')
        }
        if (intent.kind === 'hold' && (vm.schedule_off || vm.schedule_manual)) {
          throw new Error('槽位已被人工关闭，不再执行自动停调')
        }
        if (intent.kind === 'manual') applyScheduleOff(vm, true)
        else {
          if (intent.kind === 'hold') vm.test_schedule_hold = state.hold
          else delete vm.test_schedule_hold
          deriveScheduleFields(vm)
        }
      })
      if (!updated) throw new Error('槽位已删除')
      state.operator_revision = updated.schedule_operator_revision || 0
      state.pending = null
      state.error = null
      state.last_action.status = 'applied'
      if ((intent.kind === 'hold' || intent.kind === 'manual') && updated.schedulable === false && isCodexVm(updated)) {
        void stopIdleCodexKernel({
          vmId: id,
          homeDir: path.join(this.projectRoot, 'vms', id, 'cli-home'),
        }).catch(() => {})
      }
    } catch (error) {
      state.error = `调度动作未完成：${error.code || error.message}`.slice(0, 240)
      state.last_action.status = 'failed'
    }
    this.settings.set(keyFor(id), saved)
    return state.last_action
  }

  applyPoolPending(id, intent) {
    const db = this.settings.db
    let result
    let action
    const load = () => {
      const query = 'SELECT value FROM settings WHERE key = ?' + (db.engine === 'postgres' ? ' FOR UPDATE' : '')
      return JSON.parse(db.prepare(query).get(keyFor(id))?.value ?? 'null')
    }
    const matches = (saved) =>
      saved &&
      saved.state.pending?.kind === intent.kind &&
      (intent.kind === 'transfer_pool'
        ? saved.state.pending.report_id === intent.report_id
        : saved.state.pending.expected_token === intent.expected_token)
    try {
      withTransaction(db, () => {
        // Serialize the snapshot and membership replacement with concurrent panel writes.
        if (db.engine === 'postgres')
          db.exec('LOCK TABLE scheduler_pool_members, scheduler_pools IN SHARE ROW EXCLUSIVE MODE')
        const saved = load()
        if (!matches(saved)) return
        const { state } = saved
        const vm = this.vm(id)
        if (
          !vm ||
          vmOwnerId(vm) !== state.owner_user_id ||
          (vm.schedule_operator_revision || 0) !== state.operator_revision
        )
          throw new Error('槽位归属或人工调度状态已变化')
        if (intent.kind === 'transfer_pool' && (vm.schedule_off || vm.schedule_manual || vm.test_schedule_hold))
          throw new Error('槽位已关闭或测试停调，无法移入降智分组')
        result = changePoolMemberships(
          db,
          vm,
          intent,
          state.pool_transfer,
          this.routing(),
          new Date(this.now()).toISOString(),
        )
        if (result.manual) {
          Object.assign(state, this.freshState(id, state))
          state.last_action = { ...state.last_action, kind: 'manual_pool_change' }
        }
        state.pool_transfer = result.transfer ?? null
        state.pending = null
        state.error = null
        action = state.last_action = { ...state.last_action, ...result.evidence, status: 'applied' }
        this.settings.set(keyFor(id), saved)
      })
    } catch (error) {
      return withTransaction(db, () => {
        const saved = load()
        if (!matches(saved)) return null
        saved.state.error = `调度动作未完成：${error.message}`.slice(0, 240)
        saved.state.last_action.status = 'failed'
        this.settings.set(keyFor(id), saved)
        return saved.state.last_action
      })
    }
    if (result && !result.manual)
      this.onPoolsChanged?.(intent.kind === 'transfer_pool' ? 'test_auto_pool_transfer' : 'test_auto_pool_restore')
    return action
  }

  reconcile() {
    for (const key of Object.keys(this.settings.all())) {
      if (!key.startsWith(PREFIX)) continue
      const id = key.slice(PREFIX.length)
      if (!this.vm(id)) this.remove(id)
      else this.applyPending(id)
    }
  }

  remove(id) {
    this.settings.remove(keyFor(id))
  }
}
