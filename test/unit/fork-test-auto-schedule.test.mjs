import { openTestDatabase } from '../lib/pg-test-db.mjs'
import { createSchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TestReports } from '../../src/lib/fork/test-reports/store.mjs'
import { normalizeAutoPolicy, DEFAULT_AUTO_POLICY } from '../../src/lib/fork/test-reports/auto-schedule.mjs'
import { reportOutcome } from '../../src/lib/fork/test-reports/rules.mjs'
import { VmTestScheduleRunner } from '../../src/lib/admin/vm-test-schedule.mjs'
import {
  getVm,
  patchVmRecord,
  setScheduleOff,
  markUnschedulable,
  setScheduleHold,
} from '../../src/lib/vm/vm-registry.mjs'
import { pickScheduleFields, resolveSlotState } from '../../src/lib/pool/schedule-state.mjs'
import { buildRecreatedVmRecord } from '../../src/lib/vm/vm-recreate.mjs'
import { evaluateSlotGate } from '../../src/lib/pool/schedule-eligibility.mjs'
import { pickCodexSlots } from '../../src/lib/pool/codex-slot-pool.mjs'

const policy = (extra = {}) => ({ ...DEFAULT_AUTO_POLICY, enabled: true, ...extra })
const rule = (extra = {}) => ({ enabled: true, contains: ['answer'], mode: 'all', when_unmatched: 'pending', ...extra })
const result = (text = 'answer', extra = {}) => ({
  ok: true,
  text,
  body: { output_text: text },
  stop_reason: 'completed',
  ...extra,
})
const plan = {
  enabled: true,
  frequency: 'hourly',
  minute: 0,
  timezone: 'UTC',
  model: 'claude-test',
  prompt: 'question',
  max_tokens: 128,
  reasoning_effort: null,
}

function fixture(t, { poolDb, onPoolsChanged } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-auto-schedule-'))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(
    path.join(root, 'vms/vm-01.json'),
    JSON.stringify({
      id: 'vm-01',
      name: 'One',
      status: 'running',
      schedulable: true,
      platform: 'anthropic',
      claude: { has_access: true },
      proxy_cli_enabled: true,
      proxy: { host: '127.0.0.1', port: 1080 },
    }),
  )
  const database = path.join(root, 'reports.sqlite')
  let db = poolDb ?? new DatabaseSync(database)
  if (!poolDb) db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
  let clock = 1793232000000
  let reports = new TestReports({ db, projectRoot: root, now: () => ++clock, onPoolsChanged })
  const runner = new VmTestScheduleRunner({
    projectRoot: root,
    settings: reports.settings,
    testReports: reports,
    runTest: async () => result(),
  })
  runner.save('vm-01', plan)
  reports.saveRule(['vm-01'], rule())
  reports.auto.save(['vm-01'], policy())
  t.after(() => {
    runner.stop()
    if (!poolDb) db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  return {
    root,
    runner,
    get reports() {
      return reports
    },
    vm: () => getVm(root, 'vm-01'),
    add(text = 'answer', extra = {}, source = 'scheduled') {
      return reports.finish(reports.begin('vm-01', source, plan), result(text, extra))
    },
    reopen() {
      db.close()
      db = new DatabaseSync(database)
      reports = new TestReports({ db, projectRoot: root, now: () => ++clock, onPoolsChanged })
      return reports
    },
  }
}

test('policy validation and execution-first outcomes match the block semantics', () => {
  for (const invalid of [
    { enabled: 'true' },
    { pause_after: 0 },
    { resume_after: 1.5 },
    { pause_on: [] },
    { pause_on: ['pass'] },
    { resume_enabled: null },
    { pause_after: Number.MAX_SAFE_INTEGER + 1 },
  ])
    assert.throws(() => normalizeAutoPolicy(policy(invalid)))
  assert.deepEqual(normalizeAutoPolicy(policy({ pause_on: ['pending', 'pending'] })).pause_on, ['pending'])
  assert.equal(reportOutcome({ ok: false, rule: { enabled: true }, verdict: 'pending' }), 'error')
  assert.equal(reportOutcome({ ok: true, rule: { enabled: false }, verdict: 'pending' }), 'pass')
  for (const verdict of ['pass', 'pending', 'fail']) {
    assert.equal(reportOutcome({ ok: true, rule: { enabled: true }, verdict }), verdict)
  }
})

test('only consecutive scheduled outcomes pause and recover; manual tests do not advance or reset either streak', (t) => {
  const f = fixture(t)
  f.add('miss')
  f.add('miss')
  f.add('answer', {}, 'manual')
  assert.equal(f.reports.auto.view('vm-01').pause_streak, 2)
  const paused = f.add('miss')
  assert.equal(paused.automation.action, 'pause')
  assert.equal(paused.automation.action_status, 'applied')
  assert.equal(f.vm().schedulable, false)
  assert.equal(f.vm().status, 'running')
  assert.equal(f.vm().schedule_off, undefined)
  assert.equal(resolveSlotState({ vm: f.vm() }).restriction_reason, 'test_auto_pause')
  assert.deepEqual(evaluateSlotGate(f.vm()), { ok: false, reason: 'vm_unschedulable' })
  f.add('answer')
  f.add('miss', {}, 'manual')
  assert.equal(f.reports.auto.view('vm-01').resume_streak, 1)
  f.add('miss')
  assert.equal(f.reports.auto.view('vm-01').resume_streak, 0)
  f.add('answer')
  const resumed = f.add('answer')
  assert.equal(resumed.automation.action, 'resume')
  assert.equal(f.vm().test_schedule_hold, undefined)
  assert.equal(f.vm().schedulable, true)
  assert.equal(f.reports.auto.view('vm-01').pause_streak, 0)
  f.add('miss')
  f.add('answer')
  assert.equal(f.reports.auto.view('vm-01').pause_streak, 0)
})

test('transport failures are not yellow; selected outcomes form one consecutive condition and recovery can be disabled', (t) => {
  const f = fixture(t)
  f.add('miss')
  f.add('', { ok: false, error: { message: 'network' } })
  assert.equal(f.reports.auto.view('vm-01').pause_streak, 0)
  f.reports.auto.save(['vm-01'], policy({ pause_on: ['pending', 'error'], pause_after: 2, resume_enabled: false }))
  f.add('miss')
  f.add('', { ok: false })
  assert.ok(f.vm().test_schedule_hold)
  for (let i = 0; i < 3; i++) f.add('answer')
  assert.ok(f.vm().test_schedule_hold)
  assert.equal(f.reports.auto.view('vm-01').resume_streak, 0)
})

test('without a quality rule, successful invocation is green rather than pending', (t) => {
  const f = fixture(t)
  f.reports.saveRule(['vm-01'], rule({ enabled: false }))
  assert.throws(() => f.reports.auto.save(['vm-01'], policy()), /内容判定/)
  f.reports.auto.save(['vm-01'], policy({ pause_on: ['error'], pause_after: 1 }))
  f.add('', { ok: false })
  assert.ok(f.vm().test_schedule_hold)
  assert.equal(f.add('anything').verdict, 'pending')
  f.add('anything')
  assert.equal(f.vm().schedulable, true)
})

test('automatic recovery and explicit test release never clear credential, maintenance, or quota restrictions', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.add('miss')
  markUnschedulable(f.root, 'vm-01', 'oauth_revoked')
  setScheduleHold(f.root, 'vm-01', 'maintenance', { tag: 'upgrade' })
  patchVmRecord(f.root, 'vm-01', (vm) => {
    vm.temp_unschedulable_until = Date.now() + 60_000
  })
  f.add('answer')
  f.add('answer')
  assert.equal(f.vm().test_schedule_hold, undefined)
  assert.equal(f.vm().schedulable, false)
  assert.equal(f.vm().unschedulable.reason, 'oauth_revoked')
  assert.equal(f.vm().schedule_hold.detail.tag, 'upgrade')
  assert.ok(f.vm().temp_unschedulable_until > Date.now())
  f.add('miss')
  f.reports.auto.release('vm-01')
  assert.equal(f.vm().schedulable, false)
  assert.equal(f.vm().unschedulable.reason, 'oauth_revoked')
  assert.equal(f.vm().schedule_hold.reason, 'maintenance')
})

test('manual off wins over late tests and resets observation when manually reopened', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.add('miss')
  const late = f.reports.begin('vm-01', 'scheduled', plan)
  setScheduleOff(f.root, 'vm-01', true)
  assert.equal(f.vm().test_schedule_hold, undefined)
  f.reports.finish(late, result())
  for (let i = 0; i < 3; i++) f.add('answer')
  assert.equal(f.vm().schedule_off, true)
  assert.equal(f.vm().schedulable, false)
  assert.equal(f.reports.auto.view('vm-01').resume_streak, 0)
  setScheduleOff(f.root, 'vm-01', false)
  assert.equal(f.reports.auto.view('vm-01').pause_streak, 0)
  f.add('miss')
  assert.ok(f.vm().test_schedule_hold)
})

test('policy, plan, rule and owner revisions isolate old in-flight tests and never silently release a park', (t) => {
  const f = fixture(t)
  for (const change of [
    () => f.reports.auto.save(['vm-01'], policy()),
    () => f.runner.save('vm-01', { ...plan, prompt: 'new question' }),
    () => f.reports.saveRule(['vm-01'], rule()),
  ]) {
    f.add('miss')
    const late = f.reports.begin('vm-01', 'scheduled', plan)
    change()
    assert.equal(f.reports.auto.view('vm-01').pause_streak, 0)
    assert.equal(f.reports.finish(late, result('miss')).automation.reason, 'stale_test')
  }
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.add('miss')
  f.reports.saveRule(['vm-01'], rule({ contains: ['new'] }))
  assert.ok(f.vm().test_schedule_hold)
  const late = f.reports.begin('vm-01', 'scheduled', plan)
  patchVmRecord(f.root, 'vm-01', { owner_user_id: 'new-owner' })
  f.reports.finish(late, result('new'))
  assert.ok(f.vm().test_schedule_hold)
  assert.equal(f.reports.auto.view('vm-01').policy.enabled, false)
})

test('disabling a parked policy requires an explicit release or conversion to manual off', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.add('miss')
  assert.throws(() => f.reports.auto.save(['vm-01'], policy({ enabled: false })), /请选择/)
  f.reports.auto.save(['vm-01'], policy({ enabled: false }), 'manual')
  assert.equal(f.vm().schedule_off, true)
  assert.equal(f.vm().test_schedule_hold, undefined)
  setScheduleOff(f.root, 'vm-01', false)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.add('miss')
  f.reports.auto.save(['vm-01'], policy({ enabled: false }), 'release')
  assert.equal(f.vm().schedulable, true)
})

test('retention and restart do not lose counters; replaying a finished run cannot count it twice', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 35 }))
  for (let i = 0; i < 32; i++) f.add('miss')
  assert.equal(f.reports.list(['vm-01']).total, 30)
  f.reopen()
  assert.equal(f.reports.auto.view('vm-01').pause_streak, 32)
  const context = f.reports.begin('vm-01', 'scheduled', plan)
  const first = f.reports.finish(context, result('miss'))
  assert.equal(f.reports.finish(context, result('miss')).id, first.id)
  assert.equal(f.reports.auto.view('vm-01').pause_streak, 33)
  f.add('miss')
  f.add('miss')
  assert.ok(f.vm().test_schedule_hold)
  assert.deepEqual(pickScheduleFields(f.vm()).test_schedule_hold, f.vm().test_schedule_hold)
  const codex = { ...f.vm(), platform: 'openai', has_token: true }
  assert.equal(pickCodexSlots([codex]).error, 'no_codex_vm')
  assert.deepEqual(pickCodexSlots([codex], { pin: codex.id }).ids, [codex.id])
})

test('a committed decision survives a crash before its VM projection and respects a later manual override', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  const apply = f.reports.auto.applyPending
  f.reports.auto.applyPending = () => null
  f.add('miss')
  assert.equal(f.vm().test_schedule_hold, undefined)
  f.reports.auto.applyPending = apply
  f.reopen().auto.reconcile()
  assert.ok(f.vm().test_schedule_hold)
  f.reports.auto.release('vm-01')
  f.reports.auto.applyPending = () => null
  f.add('miss')
  setScheduleOff(f.root, 'vm-01', true)
  f.reopen().auto.reconcile()
  assert.equal(f.vm().test_schedule_hold, undefined)
  assert.equal(f.vm().schedule_off, true)
})

test('pausing or deleting the test plan retains the park, but prevents automatic recovery until testing resumes', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.add('miss')
  f.runner.save('vm-01', { ...plan, enabled: false })
  assert.match(f.reports.auto.view('vm-01').blocked_reason, /定时测试/)
  f.add('answer')
  assert.ok(f.vm().test_schedule_hold)
  f.runner.remove('vm-01')
  assert.ok(f.vm().test_schedule_hold)
  assert.equal(f.reports.auto.view('vm-01').resume_streak, 0)
  f.runner.save('vm-01', plan)
  f.add('answer')
  f.add('answer')
  assert.equal(f.vm().schedulable, true)
})

test('failed VM writes remain visibly pending and can be reconciled without counting the result again', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.reports.auto.projectRoot = path.join(f.root, 'missing')
  const saved = f.add('miss')
  assert.equal(saved.automation.action_status, 'failed')
  assert.ok(f.reports.auto.view('vm-01').action_error)
  assert.equal(f.reports.auto.view('vm-01').pending_action, 'hold')
  assert.equal(f.vm().schedulable, true)
  f.reports.auto.projectRoot = f.root
  f.reports.auto.reconcile()
  assert.equal(f.reports.auto.view('vm-01').action_error, null)
  assert.ok(f.vm().test_schedule_hold)
  f.reports.auto.release('vm-01')
  f.reports.auto.projectRoot = path.join(f.root, 'missing')
  f.add('miss')
  f.reports.auto.projectRoot = f.root
  f.reports.auto.save(['vm-01'], policy({ enabled: false }), 'manual')
  assert.equal(f.vm().schedule_off, true)
  assert.equal(f.vm().test_schedule_hold, undefined)
})

test('a failed manual conversion keeps its operator revision until the VM write actually succeeds', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.add('miss')
  const rename = fs.renameSync
  fs.renameSync = (...args) => {
    if (args[1] === path.join(f.root, 'vms/vm-01.json')) throw new Error('simulated atomic rename failure')
    return rename(...args)
  }
  try {
    f.reports.auto.save(['vm-01'], policy({ enabled: false }), 'manual')
  } finally {
    fs.renameSync = rename
  }
  assert.equal(f.vm().schedule_off, undefined)
  assert.equal(f.reports.auto.view('vm-01').pending_action, 'manual')
  assert.ok(f.reports.auto.view('vm-01').action_error)
  f.reports.auto.reconcile()
  assert.equal(f.vm().schedule_off, true)
  assert.equal(f.vm().test_schedule_hold, undefined)
  assert.equal(f.reports.auto.view('vm-01').pending_action, null)
  assert.equal(f.reports.auto.view('vm-01').action_error, null)
})

test('runtime rebuilds preserve a test park independently of credentials and keep/fresh mode', (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.add('miss')
  for (const mode of ['keep', 'traits']) {
    const next = buildRecreatedVmRecord(f.vm(), null, { mode })
    assert.deepEqual(next.test_schedule_hold, f.vm().test_schedule_hold)
    assert.equal(next.schedulable, false)
  }
  const late = f.reports.begin('vm-01', 'scheduled', plan)
  patchVmRecord(f.root, 'vm-01', (vm) => {
    vm.claude.account_uuid = 'replacement-account'
  })
  assert.equal(f.reports.finish(late, result()).automation.reason, 'stale_test')
})

test('the actual schedule runner keeps testing a parked slot and restores it without a browser', async (t) => {
  const f = fixture(t)
  f.reports.auto.save(['vm-01'], policy({ pause_after: 1 }))
  f.runner.runTest = async () => result('miss')
  f.runner.start()
  await f.runner.jobs.get('vm-01').trigger()
  assert.ok(f.vm().test_schedule_hold)
  f.runner.runTest = async () => result('answer')
  await f.runner.jobs.get('vm-01').trigger()
  await f.runner.jobs.get('vm-01').trigger()
  assert.equal(f.vm().schedulable, true)
  assert.equal(f.reports.list(['vm-01']).total, 3)
})

const move = (extra = {}) =>
  policy({ action_mode: 'move_pool', degraded_pool_id: 'degraded', pause_after: 1, ...extra })
const admin = { role: 'admin' }

function poolFixture(t, poolDb) {
  const notifications = []
  const f = fixture(t, { poolDb, onPoolsChanged: (reason) => notifications.push(reason) })
  const db = f.reports.db
  if (!poolDb) {
    const ddl = fs.readFileSync(
      new URL('../../src/lib/db/pg/pg-migrations/008_scheduler_center.sql', import.meta.url),
      'utf8',
    )
    db.exec(ddl.split('CREATE TABLE IF NOT EXISTS api_key_pool_bindings')[0])
  }
  const pool = (id, scope = 'mixed', exclusive = 0, prompt = 'official') =>
    db
      .prepare(
        'INSERT INTO scheduler_pools (id,slug,name,provider_scope,exclusive_members,system_prompt_mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
      )
      .run(id, id, id, scope, exclusive, prompt, 'then', 'then')
  const member = (id, enabled = 1, node = 'claude_vm') =>
    db
      .prepare(
        "INSERT INTO scheduler_pool_members (pool_id,node_id,node_type,enabled,member_role,weight_tier_override,sub_weight_override,member_order,created_at,updated_at) VALUES (?,'vm-01',?,?,'standby',7,81,5,'then','then')",
      )
      .run(id, node, enabled)
  const rows = () =>
    db
      .prepare(
        "SELECT pool_id, enabled, member_role, weight_tier_override, sub_weight_override, member_order, created_at FROM scheduler_pool_members WHERE node_id = 'vm-01' ORDER BY pool_id",
      )
      .all()
  pool('degraded', 'mixed', 1, 'zero_inject')
  const save = (input = move(), choice = null) => f.reports.auto.save(['vm-01'], input, choice, admin)
  const view = () => f.reports.auto.view('vm-01')
  return { f, db, notifications, pool, member, rows, save, view }
}

for (const engine of ['sqlite', 'postgres']) {
  test('move/restore on ' + engine + ' preserves all members and reaches the scheduler snapshot', async (t) => {
    const pg = engine === 'postgres' ? await openTestDatabase() : null
    if (pg) t.after(() => pg.close())
    const { f, pool, member, rows, save, view, notifications, db } = poolFixture(t, pg?.db)
    patchVmRecord(f.root, 'vm-01', { runtime_kind: 'cli-node' })
    pool('a')
    pool('b')
    member('a')
    member('b', 0)
    member('degraded', 0)
    const before = rows()
    save()
    const moved = f.add('miss')
    assert.equal(moved.automation.action_status, 'applied', moved.automation.action_error)
    assert.equal(moved.automation.target_pool_name, 'degraded')
    assert.deepEqual(
      rows().map((m) => [m.pool_id, m.enabled, m.member_role]),
      [['degraded', 1, 'active']],
    )
    assert.equal(view().transferred, true)
    assert.equal(f.vm().schedulable, true)
    assert.equal(f.vm().test_schedule_hold, undefined)
    let snapshot
    if (pg) {
      const runtime = createSchedulerRuntime({ getDb: () => db, getVms: () => [f.vm()], getRoutingConfig: () => ({}) })
      snapshot = () => runtime.buildConfigSnapshot().pools
      const pools = snapshot()
      assert.equal(pools.find((p) => p.id === 'a').members.length, 0)
      assert.equal(pools.find((p) => p.id === 'degraded').members[0].node_key, 'claude_vm:vm-01')
    }
    const stale = f.reports.begin('vm-01', 'scheduled', plan)
    f.reports.saveRule(['vm-01'], rule())
    assert.equal(f.reports.finish(stale, result()).automation.reason, 'stale_test')
    assert.equal(view().transferred, true)
    f.add('answer')
    const restored = f.add('answer')
    assert.equal(restored.automation.action, 'restore_pool')
    assert.equal(restored.automation.action_status, 'applied', restored.automation.action_error)
    assert.deepEqual(rows(), before)
    assert.equal(view().transferred, false)
    assert.deepEqual(notifications, ['test_auto_pool_transfer', 'test_auto_pool_restore'])
    assert.deepEqual(
      f.reports.detail(['vm-01'], restored.id).automation.original_pools.map((p) => p.id),
      ['a', 'b', 'degraded'],
    )
    if (snapshot) assert.equal(snapshot().find((p) => p.id === 'a').members[0].member_role, 'standby')
  })
}

test('manual pool edits and deleted targets relinquish recovery and invalidate in-flight results', (t) => {
  const { f, pool, member, rows, save, view, db } = poolFixture(t)
  pool('other')
  save()
  f.add('miss')
  const stale = f.reports.begin('vm-01', 'scheduled', plan)
  member('other')
  assert.equal(view().last_action.kind, 'manual_pool_change')
  assert.equal(f.reports.finish(stale, result()).automation.reason, 'stale_test')
  assert.deepEqual(
    rows().map((r) => r.pool_id),
    ['degraded', 'other'],
  )
  f.add('miss')
  db.prepare('DELETE FROM scheduler_pool_members WHERE pool_id = ?').run('degraded')
  assert.equal(view().transferred, false)
  f.add('miss')
  db.prepare('DELETE FROM scheduler_pools WHERE id = ?').run('degraded')
  assert.match(view().blocked_reason, /不存在/)
  assert.equal(view().last_action.kind, 'manual_pool_change')
})

test('pool dispositions require an explicit choice and admin for each path; no originals and missing originals recover', (t) => {
  const { f, pool, member, rows, save, view, db } = poolFixture(t)
  pool('a')
  pool('b')
  save()
  f.add('miss')
  f.add()
  f.add()
  assert.deepEqual(rows(), [])
  member('a')
  member('b')
  f.add('miss')
  const disabled = move({ enabled: false })
  for (const next of [disabled, policy(), move({ degraded_pool_id: 'b' })]) {
    assert.throws(
      () => save(next),
      (e) => e.status === 409,
    )
  }
  for (const role of ['user', 'super', undefined]) {
    assert.throws(
      () => f.reports.auto.save(['vm-01'], policy(), 'restore_pool', { role }),
      (e) => e.status === 403,
    )
    assert.throws(
      () => f.reports.auto.release('vm-01', { role }),
      (e) => e.status === 403,
    )
  }
  db.prepare("DELETE FROM scheduler_pools WHERE id = 'a'").run()
  save(disabled, 'restore_pool')
  assert.deepEqual(
    rows().map((r) => r.pool_id),
    ['b'],
  )
  assert.deepEqual(view().last_action.missing_pools, ['a'])
  save()
  f.add('miss')
  db.prepare("DELETE FROM scheduler_pools WHERE id = 'b'").run()
  f.reports.auto.release('vm-01', admin)
  assert.deepEqual(rows(), [])
  assert.deepEqual(view().last_action.missing_pools, ['b'])
  f.add('miss')
  save(disabled, 'keep_pool')
  assert.equal(view().transferred, false)
  assert.deepEqual(
    rows().map((r) => r.pool_id),
    ['degraded'],
  )
})

test('targets match the VM provider and are enabled; old policy rows default to pause', (t) => {
  const { f, db, pool, save, view } = poolFixture(t)
  const key = 'fork_test_auto_schedule:vm-01'
  const old = f.reports.settings.get(key)
  delete old.policy.action_mode
  delete old.policy.degraded_pool_id
  f.reports.settings.set(key, old)
  assert.equal(view().policy.action_mode, 'pause')
  assert.equal(view().policy.degraded_pool_id, null)
  pool('o', 'openai')
  pool('c', 'anthropic')
  assert.throws(() => save(move({ degraded_pool_id: 'o' })), /不兼容/)
  assert.throws(() => save(move({ degraded_pool_id: 'missing' })), /不存在/)
  assert.throws(() => save(move({ degraded_pool_id: '' })), /请选择/)
  patchVmRecord(f.root, 'vm-01', { platform: 'openai' })
  assert.throws(() => save(move({ degraded_pool_id: 'c' })), /不兼容/)
  save(move({ degraded_pool_id: 'o' }))
  f.add('miss')
  assert.equal(view().pool_transfer.node_type, 'codex_vm')
  f.reports.auto.release('vm-01', admin)
  db.prepare("UPDATE scheduler_pools SET enabled=0 WHERE id='o'").run()
  assert.throws(() => save(move({ degraded_pool_id: 'o' })), /停用/)
})

test('conflicting restoration rolls back and survives reopen; manual edits during a pending retry win', (t) => {
  const { f, db, pool, member, rows, save, view, notifications } = poolFixture(t)
  pool('a')
  pool('b')
  member('a')
  member('b')
  patchVmRecord(f.root, 'vm-01', { runtime_kind: 'cli-node' })
  save()
  f.add('miss')
  db.prepare("UPDATE scheduler_pools SET system_prompt_mode='override' WHERE id='a'").run()
  f.add()
  const failed = f.add()
  assert.equal(failed.automation.action_status, 'failed')
  assert.match(view().action_error, /Prompt/)
  assert.deepEqual(
    rows().map((r) => r.pool_id),
    ['degraded'],
  )
  db.prepare("UPDATE scheduler_pools SET system_prompt_mode='official' WHERE id='a'").run()
  // Force a SQL failure after deletion, not just a pre-write conflict.
  db.exec(
    "CREATE TRIGGER reject_restore BEFORE INSERT ON scheduler_pool_members WHEN NEW.pool_id='b' BEGIN SELECT RAISE(ABORT,'test write failure'); END",
  )
  f.reports.auto.reconcile()
  assert.match(view().action_error, /test write failure/)
  assert.deepEqual(
    rows().map((r) => r.pool_id),
    ['degraded'],
  )
  assert.equal(notifications.length, 1)
  db.exec('DROP TRIGGER reject_restore')
  f.reopen().auto.reconcile()
  assert.equal(view().transferred, false)
  assert.deepEqual(
    view().current_pools.map((p) => p.id),
    ['a', 'b'],
  )
  f.add('miss')
  f.reports.db.prepare("UPDATE scheduler_pools SET exclusive_members=1 WHERE id='b'").run()
  f.add()
  f.add()
  assert.match(view().action_error, /独占/)
  f.reports.db.prepare("DELETE FROM scheduler_pool_members WHERE pool_id='degraded'").run()
  f.reports.auto.reconcile()
  assert.equal(view().last_action.kind, 'manual_pool_change')
  assert.deepEqual(view().current_pools, [])
})

test('replacing credentials, rebuilding and editing the plan fence older tests while preserving the transfer', (t) => {
  const { f, save, view, db } = poolFixture(t)
  save()
  f.add('miss')
  const token = view().pool_transfer.token
  for (const change of [
    () => patchVmRecord(f.root, 'vm-01', { claude: { has_access: true, account_uuid: 'replacement' } }),
    () => patchVmRecord(f.root, 'vm-01', { fingerprint: { device_id: 'rebuilt' } }),
    () => f.runner.save('vm-01', { ...plan, prompt: 'updated' }),
  ]) {
    const late = f.reports.begin('vm-01', 'scheduled', plan)
    change()
    assert.equal(f.reports.finish(late, result()).automation.reason, 'stale_test')
    assert.equal(view().pool_transfer.token, token)
    assert.equal(view().resume_streak, 0)
  }
  db.exec("UPDATE scheduler_pool_members SET member_role='standby' WHERE pool_id='degraded'")
  assert.equal(view().last_action.kind, 'manual_pool_change')
  assert.equal(view().transferred, false)
  assert.equal(
    db.prepare("SELECT member_role FROM scheduler_pool_members WHERE pool_id='degraded'").get().member_role,
    'standby',
  )
})

test('image-only pool moves and restores a Codex slot on the first conclusive scheduled result', (t) => {
  const { f, db, rows, pool, member, save } = poolFixture(t)
  patchVmRecord(f.root, 'vm-01', { platform: 'openai', family: 'codex' })
  db.exec("UPDATE scheduler_pools SET provider_scope='openai', pool_role='image_only' WHERE id='degraded'")
  f.reports.saveRule(['vm-01'], rule({ when_unmatched: 'fail' }))
  pool('normal', 'openai')
  member('normal', 1, 'codex_vm')
  const before = rows()
  assert.throws(() => save(move({ pause_on: ['error'] })), /一次内容不通过/)
  save(move({ pause_on: ['fail'], resume_after: 1 }))
  f.add('wrong', {}, 'manual')
  f.add('wrong', { ok: false })
  f.add('wrong', { stop_reason: null })
  assert.deepEqual(rows(), before)
  assert.equal(f.add('wrong').automation.action_status, 'applied')
  assert.deepEqual(
    rows().map((m) => m.pool_id),
    ['degraded'],
  )
  f.add('wrong')
  f.add('answer', {}, 'manual')
  assert.deepEqual(
    rows().map((m) => m.pool_id),
    ['degraded'],
  )
  assert.equal(f.add('answer').automation.action_status, 'applied')
  assert.deepEqual(rows(), before)
})
