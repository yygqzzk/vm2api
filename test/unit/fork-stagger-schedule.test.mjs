import '../fixtures/kin-computer-test-env.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SettingsRepo } from '../../src/lib/db/repos/settings-repo.mjs'
import { evaluateTestAdmission } from '../../src/lib/fork/test-reports/admission-gate.mjs'
import {
  deterministicJitterMs,
  normalizeStaggerConfig,
  StaggerTestScheduler,
  staggerOwnerKey,
} from '../../src/lib/fork/test-reports/stagger-scheduler.mjs'
import { TestReports } from '../../src/lib/fork/test-reports/store.mjs'
import { VmTestScheduleRunner } from '../../src/lib/admin/vm-test-schedule.mjs'

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-stagger-'))
const previousDataDir = process.env.KIN_DATA_DIR
process.env.KIN_DATA_DIR = data
after(() => {
  if (previousDataDir == null) delete process.env.KIN_DATA_DIR
  else process.env.KIN_DATA_DIR = previousDataDir
  fs.rmSync(data, { recursive: true, force: true })
})

const { authorizePanelRoute } = await import('../../src/lib/admin/panel-acl.mjs')
const { createPanelHandler } = await import('../../src/lib/admin/panel-routes.mjs')
const ROOT = '/api/panel/fork/test-reports'

function makeDb(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
  return db
}

function writeVmFile(projectRoot, vm) {
  const dir = path.join(projectRoot, 'vms')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${vm.id}.json`), JSON.stringify(vm))
}

test('evaluateTestAdmission separates hard skips, cooldown defers, and keeps test_schedule_hold testable', () => {
  const now = Date.parse('2026-12-06T10:00:00.000Z')
  const healthyClaude = {
    id: 'vm-c1',
    platform: 'anthropic',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  }
  assert.equal(evaluateTestAdmission({ vm: healthyClaude, model: 'claude-sonnet-4-6', now }).runnable, true)
  assert.equal(
    evaluateTestAdmission({
      vm: { ...healthyClaude, test_schedule_hold: { token: 'hold-1', at: new Date(now).toISOString() } },
      model: 'claude-sonnet-4-6',
      now,
      allowTestHold: true,
    }).runnable,
    true,
  )
  assert.equal(evaluateTestAdmission({ vm: { ...healthyClaude, schedule_off: true }, now }).reason, 'schedule_off')
  assert.equal(
    evaluateTestAdmission({ vm: { ...healthyClaude, unschedulable: { reason: 'oauth_revoked' } }, now }).reason,
    'unschedulable:oauth_revoked',
  )
  assert.equal(evaluateTestAdmission({ vm: { ...healthyClaude, status: 'stopped' }, now }).reason, 'vm_offline')
  assert.equal(
    evaluateTestAdmission({ vm: { ...healthyClaude, has_token: false, has_refresh: false }, now }).reason,
    'no_credential',
  )

  const nodeCool = evaluateTestAdmission({
    vm: healthyClaude,
    model: 'claude-sonnet-4-6',
    now,
    liveNode: { in_cooldown: true, cooldown_until_ms: now + 30_000, cooldown_reason: 'rate_limit429' },
  })
  assert.equal(nodeCool.runnable, false)
  assert.equal(nodeCool.deferred, true)
  assert.equal(nodeCool.reason, 'node_cooldown')
  assert.equal(nodeCool.retry_after_ms, 30_000)

  const modelCool = evaluateTestAdmission({
    vm: healthyClaude,
    model: 'claude-sonnet-4-6',
    now,
    liveNode: {
      in_cooldown: false,
      model_cooldowns: [{ model: 'claude-sonnet-4-6', cooldown_until_ms: now + 45_000 }],
    },
  })
  assert.equal(modelCool.runnable, false)
  assert.equal(modelCool.deferred, true)
  assert.equal(modelCool.reason, 'model_cooldown')
  assert.equal(
    evaluateTestAdmission({
      vm: healthyClaude,
      model: 'claude-haiku-4-5',
      now,
      liveNode: {
        in_cooldown: false,
        model_cooldowns: [{ model: 'claude-sonnet-4-6', cooldown_until_ms: now + 45_000 }],
      },
    }).runnable,
    true,
  )

  const codexLimited = evaluateTestAdmission({
    vm: {
      id: 'vm-gpt-1',
      platform: 'openai',
      status: 'running',
      schedulable: true,
      has_token: true,
      proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
      codex: {
        extra: {
          codex_5h_used_percent: 100,
          codex_5h_window_minutes: 300,
          codex_5h_reset_at: new Date(now + 120_000).toISOString(),
        },
      },
    },
    model: 'gpt-5.4',
    now,
  })
  assert.equal(codexLimited.runnable, false)
  assert.equal(codexLimited.deferred, true)
  assert.equal(codexLimited.is_codex_quota, true)
  assert.equal(codexLimited.retry_after_ms, 120_000)

  const claudeQuotaCool = evaluateTestAdmission({
    vm: healthyClaude,
    model: 'claude-sonnet-4-6',
    now,
    accountQuota: {
      repo: { getByVmId: () => ({ account_id: 'acc-1', unified: {} }) },
      runtimeRepo: { get: () => ({ rate_limit_reset_at: now + 90_000 }) },
    },
  })
  assert.equal(claudeQuotaCool.runnable, false)
  assert.equal(claudeQuotaCool.deferred, true)
  assert.equal(claudeQuotaCool.reason, 'claude_quota_limited')
  assert.equal(claudeQuotaCool.retry_after_ms, 90_000)
})

test('StaggerTestScheduler rotates 1 slot/min across 60m, passes keyword 21 without action, skips cooled slots, and retests after recovery', async (t) => {
  const root = fs.mkdtempSync(path.join(data, 'stagger-run-'))
  let now = Date.parse('2026-12-06T12:00:00.000Z')
  const db = makeDb(t)
  const settings = new SettingsRepo(db)

  const cooldownUntil = new Map([['vm-a', now + 120_000]])
  const vms = ['vm-a', 'vm-b', 'vm-c'].map((id) => ({
    id,
    name: id,
    platform: 'anthropic',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  }))
  for (const vm of vms) writeVmFile(root, vm)
  const readVm = (id) => JSON.parse(fs.readFileSync(path.join(root, 'vms', `${id}.json`), 'utf8'))

  const tested = []
  let reports = null
  const scheduler = new StaggerTestScheduler({
    settings,
    listVms: () => vms.map((v) => readVm(v.id)),
    getVm: (id) => readVm(id),
    now: () => now,
    admissionGate: (vm, model, tNow) => {
      const cd = cooldownUntil.get(vm.id) || 0
      return evaluateTestAdmission({
        vm,
        model,
        now: tNow,
        liveNode: cd > tNow ? { in_cooldown: true, cooldown_until_ms: cd, cooldown_reason: 'rate_limit429' } : null,
      })
    },
    runTest: async (vmId) => {
      tested.push({ vmId, at: now })
      return { ok: true, text: '结果是 21', stop_reason: 'end_turn', duration_ms: 42 }
    },
  })
  reports = new TestReports({ db, projectRoot: root, vm: readVm, now: () => now, stagger: scheduler })
  scheduler.testReports = reports

  scheduler.save('global', 'anthropic', {
    enabled: true,
    window_minutes: 60,
    slots_per_minute: 1,
    scope: 'all',
    model: 'claude-sonnet-4-6',
    prompt: '请只回复21',
  })
  reports.saveRule(['vm-a', 'vm-b', 'vm-c'], {
    enabled: true,
    mode: 'all',
    contains: ['21'],
    when_unmatched: 'pending',
  })
  reports.auto.save(['vm-a', 'vm-b', 'vm-c'], {
    enabled: true,
    pause_on: ['pending', 'fail'],
    pause_after: 2,
    resume_enabled: true,
    resume_after: 1,
  })

  // Minute 0: vm-a is cooled -> skipped (1 persisted skipped record, runTest NOT called!), vm-b runs and passes keyword 21
  const r1 = await scheduler.tick(now)
  assert.deepEqual(r1.ran, ['vm-b'])
  assert.equal(r1.skipped[0].vm_id, 'vm-a')
  const vmASkippedList = reports.list(['vm-a'], { vm_id: 'vm-a' })
  assert.equal(vmASkippedList.total, 1)
  assert.equal(vmASkippedList.items[0].verdict, 'skipped')
  assert.equal(vmASkippedList.items[0].skipped, true)
  assert.equal(vmASkippedList.items[0].skip_reason, 'node_cooldown')
  const vmBHistory = reports.list(['vm-b'], { vm_id: 'vm-b' })
  assert.equal(vmBHistory.total, 1)
  assert.equal(vmBHistory.items[0].verdict, 'pass')
  assert.equal(vmBHistory.items[0].automation.action, null)
  assert.equal(readVm('vm-b').test_schedule_hold ?? null, null)
  assert.equal(reports.auto.view('vm-a').pause_streak, 0)

  const expectedJitter = deterministicJitterMs('vm-a', now + 120_000, 5, 30)
  assert.equal(
    scheduler.slotStatus('vm-a', readVm('vm-a')).deferred_retest_at,
    new Date(now + 120_000 + expectedJitter).toISOString(),
  )

  // Minute 1: rotates to vm-c
  now += 60_000
  const r2 = await scheduler.tick(now)
  assert.deepEqual(r2.ran, ['vm-c'])

  // Minute 2 (+120s): cooldown ended at 120s, but jitter (5-30s) has not elapsed yet -> vm-a not due yet, vm-b/vm-c still within 60m window
  now += 60_000
  const r3 = await scheduler.tick(now)
  assert.deepEqual(r3.deferred_ran, [])
  assert.deepEqual(r3.ran, [])

  // After jitter (+31s): deferred retest runs for vm-a!
  now += 31_000
  const r4 = await scheduler.tick(now)
  assert.deepEqual(r4.deferred_ran, ['vm-a'])
  const vmARecoveredList = reports.list(['vm-a'], { vm_id: 'vm-a' })
  assert.equal(vmARecoveredList.total, 2)
  assert.equal(vmARecoveredList.items[0].verdict, 'pass')
  assert.equal(vmARecoveredList.items[1].verdict, 'skipped')
  assert.equal(scheduler.slotStatus('vm-a', readVm('vm-a')).deferred_retest_at, null)
})

test('StaggerTestScheduler runs zero-token Codex quota probe on quota recovery before burning inference tokens', async (t) => {
  const root = fs.mkdtempSync(path.join(data, 'stagger-codex-probe-'))
  let now = Date.parse('2026-12-06T12:00:00.000Z')
  const db = makeDb(t)
  const settings = new SettingsRepo(db)

  let vmState = {
    id: 'vm-codex-1',
    name: 'GPT-1',
    platform: 'openai',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
    codex: {
      extra: {
        codex_5h_used_percent: 100,
        codex_5h_window_minutes: 300,
        codex_5h_reset_at: new Date(now + 60_000).toISOString(),
      },
    },
  }
  writeVmFile(root, vmState)
  const readVm = () => JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-codex-1.json'), 'utf8'))

  let probeCalls = 0
  let probeUnlocks = false
  let inferenceCalls = 0
  const scheduler = new StaggerTestScheduler({
    settings,
    listVms: () => [readVm()],
    getVm: () => readVm(),
    now: () => now,
    admissionGate: (vm, model, tNow) => evaluateTestAdmission({ vm, model, now: tNow }),
    probeCodexQuota: async () => {
      probeCalls += 1
      vmState = {
        ...vmState,
        codex: {
          extra: probeUnlocks
            ? {
                codex_5h_used_percent: 5,
                codex_5h_window_minutes: 300,
                codex_5h_reset_at: new Date(now + 3600_000).toISOString(),
              }
            : {
                codex_5h_used_percent: 100,
                codex_5h_window_minutes: 300,
                codex_5h_reset_at: new Date(now + 300_000).toISOString(),
              },
        },
      }
      writeVmFile(root, vmState)
    },
    runTest: async () => {
      inferenceCalls += 1
      return { ok: true, text: '21' }
    },
  })
  scheduler.testReports = new TestReports({
    db,
    projectRoot: root,
    vm: () => readVm(),
    now: () => now,
    stagger: scheduler,
  })

  scheduler.save('global', 'openai', {
    enabled: true,
    window_minutes: 60,
    slots_per_minute: 1,
    model: 'gpt-5.4',
    prompt: '回复21',
  })

  // First tick: quota capped -> skipped and deferred
  const first = await scheduler.tick(now)
  assert.equal(first.ran.length, 0)
  assert.equal(first.skipped.length, 1)
  assert.equal(inferenceCalls, 0)

  // Advance past 60s + max 30s jitter, clear old timestamp manually to simulate reset elapsed in probe still returning 100%
  now += 95_000
  vmState.codex.extra.codex_5h_reset_at = new Date(now - 1000).toISOString()
  writeVmFile(root, vmState)
  const second = await scheduler.tick(now)
  assert.equal(probeCalls, 1)
  assert.equal(inferenceCalls, 0, 'probe showed still capped -> must NOT burn inference request')
  assert.equal(second.deferred_ran.length, 0)

  // Now allow probe to report 5% used after next reset
  now += 340_000
  vmState.codex.extra.codex_5h_reset_at = new Date(now - 1000).toISOString()
  writeVmFile(root, vmState)
  probeUnlocks = true
  const third = await scheduler.tick(now)
  assert.equal(probeCalls, 2)
  assert.equal(inferenceCalls, 1)
  assert.deepEqual(third.deferred_ran, ['vm-codex-1'])
})

test('VmTestScheduleRunner deduplicates stagger-managed test crons while preserving preheat and auto_renew', async (t) => {
  const root = fs.mkdtempSync(path.join(data, 'stagger-preheat-'))
  const db = makeDb(t)
  const settings = new SettingsRepo(db)
  const vms = [
    {
      id: 'vm-managed',
      platform: 'anthropic',
      status: 'running',
      schedulable: true,
      has_token: true,
      proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
    },
    {
      id: 'vm-preheat',
      platform: 'openai',
      status: 'running',
      schedulable: true,
      has_token: true,
      proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
    },
  ]
  for (const vm of vms) writeVmFile(root, vm)
  const readVm = (id) => JSON.parse(fs.readFileSync(path.join(root, 'vms', `${id}.json`), 'utf8'))

  const scheduler = new StaggerTestScheduler({
    settings,
    listVms: () => vms.map((v) => readVm(v.id)),
    getVm: (id) => readVm(id),
    admissionGate: (vm, model, tNow) => evaluateTestAdmission({ vm, model, now: tNow }),
    runTest: async () => ({ ok: true, text: '21' }),
  })
  const reports = new TestReports({ db, projectRoot: root, vm: readVm, stagger: scheduler })
  scheduler.testReports = reports

  scheduler.save('global', 'anthropic', {
    enabled: true,
    window_minutes: 60,
    slots_per_minute: 1,
    scope: 'selected',
    vm_ids: ['vm-managed'],
    model: 'claude-sonnet-4-6',
    prompt: '回复21',
  })

  const runnerCalls = []
  const deferredHooks = []
  let cooledForRunner = false
  const runner = new VmTestScheduleRunner({
    testReports: reports,
    projectRoot: root,
    settings,
    list: () => vms.map((v) => readVm(v.id)),
    runTest: async (vmId) => {
      runnerCalls.push(vmId)
      return { ok: true, text: 'ok' }
    },
    windowState: () => ({ hasCredential: true, schedulable: true, windowLive: false }),
    isStaggerManaged: (vmId, vm) => scheduler.isManaged(vmId, vm),
    testAdmissionGate: (vm, model, now) =>
      evaluateTestAdmission({
        vm,
        model,
        now,
        liveNode: cooledForRunner ? { in_cooldown: true, cooldown_until_ms: now + 30_000 } : null,
      }),
    onTestDeferred: (vmId, gate, schedule, now) => deferredHooks.push({ vmId, gate, schedule, now }),
  })
  runner.started = true

  runner.save('vm-managed', {
    enabled: true,
    mode: 'test',
    frequency: 'hourly',
    minute: 0,
    timezone: 'Asia/Shanghai',
    model: 'claude-sonnet-4-6',
    prompt: 'hi',
    max_tokens: 64,
  })
  runner.save('vm-preheat', {
    enabled: true,
    mode: 'preheat',
    auto_renew: true,
    frequency: 'hourly',
    minute: 5,
    timezone: 'Asia/Shanghai',
    model: 'gpt-5.4',
    prompt: 'hi',
    reasoning_effort: 'medium',
  })

  // Stagger manages vm-managed -> per-slot runner skips without calling runTest
  await runner._run('vm-managed')
  assert.deepEqual(runnerCalls, [])

  // Preheat + auto_renew is NEVER suppressed by stagger
  await runner._run('vm-preheat')
  assert.deepEqual(runnerCalls, ['vm-preheat'])

  // Standalone per-slot test under cooldown skips cleanly, persists a skipped record, and calls onTestDeferred
  scheduler.save('global', 'anthropic', { enabled: false })
  cooledForRunner = true
  await runner._run('vm-managed')
  const managedReports = reports.list(['vm-managed'], { vm_id: 'vm-managed' })
  assert.equal(managedReports.total, 1)
  assert.equal(managedReports.items[0].verdict, 'skipped')
  assert.equal(managedReports.items[0].skip_reason, 'node_cooldown')
  assert.equal(deferredHooks.length, 1)
  assert.equal(deferredHooks[0].gate.reason, 'node_cooldown')
  assert.equal(runner.get('vm-managed').last_skipped, 'node_cooldown')
})

test('stagger panel routes enforce tenant scope, clear only non-preheat crons, and satisfy ACL', async (t) => {
  const root = fs.mkdtempSync(path.join(data, 'stagger-api-'))
  writeVmFile(root, {
    id: 'vm-u1',
    name: 'Mine',
    platform: 'anthropic',
    owner_user_id: 'u-1',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  })
  writeVmFile(root, {
    id: 'vm-u1-pre',
    name: 'Mine Preheat',
    platform: 'anthropic',
    owner_user_id: 'u-1',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  })
  writeVmFile(root, {
    id: 'vm-u2',
    name: 'Other',
    platform: 'anthropic',
    owner_user_id: 'u-2',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  })

  const db = makeDb(t)
  const settings = new SettingsRepo(db)
  const readAll = () =>
    ['vm-u1', 'vm-u1-pre', 'vm-u2'].map((id) =>
      JSON.parse(fs.readFileSync(path.join(root, 'vms', `${id}.json`), 'utf8')),
    )
  const readOne = (id) => readAll().find((v) => v.id === id) || null

  const scheduler = new StaggerTestScheduler({
    settings,
    listVms: readAll,
    getVm: readOne,
    admissionGate: (vm, model, now) => evaluateTestAdmission({ vm, model, now }),
    runTest: async () => ({ ok: true, text: '21' }),
  })
  const reports = new TestReports({ db, projectRoot: root, vm: readOne, stagger: scheduler })
  scheduler.testReports = reports

  const runner = new VmTestScheduleRunner({
    testReports: reports,
    projectRoot: root,
    settings,
    list: readAll,
    runTest: async () => ({ ok: true }),
  })
  reports.schedule = (id) => runner.get(id)

  runner.save('vm-u1', {
    enabled: true,
    mode: 'test',
    frequency: 'hourly',
    minute: 0,
    timezone: 'Asia/Shanghai',
    model: 'claude-sonnet-4-6',
    prompt: 'old',
    max_tokens: 64,
  })
  runner.save('vm-u1-pre', {
    enabled: true,
    mode: 'preheat',
    auto_renew: true,
    frequency: 'hourly',
    minute: 5,
    timezone: 'Asia/Shanghai',
    model: 'claude-sonnet-4-6',
    prompt: 'keep',
    max_tokens: 64,
  })

  const cfg = { paths: { project: root }, api_key: 'master', web: { admin: 'admin' } }
  let response
  const handler = createPanelHandler({
    cfg,
    accountQuota: { list: () => [], repo: { list: () => [] } },
    routingConfig: {},
    poolScheduler: { sync: () => {}, setScheduleOff: () => {} },
    stats: {},
    testReports: reports,
    vmTestSchedule: runner,
    requireAuth(req) {
      Object.assign(req, { panelUser: 'u1', panelRole: 'user', panelUserId: 'u-1' })
      return true
    },
    readBody: async () => response?.nextBody,
    json(_res, status, payload) {
      response.result = { status, body: payload }
      return true
    },
  })

  assert.equal(authorizePanelRoute('GET', `${ROOT}/stagger`, 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', `${ROOT}/stagger`, 'super').ok, true)
  assert.equal(authorizePanelRoute('PUT', `${ROOT}/stagger`, 'user').ok, true)
  assert.equal(authorizePanelRoute('PUT', `${ROOT}/stagger`, 'super').ok, false)
  assert.equal(authorizePanelRoute('PUT', `${ROOT}/stagger`, 'admin').ok, true)

  const call = async (method, pathAndQuery, body) => {
    response = { nextBody: body, result: null }
    await handler({ method, headers: {} }, {}, new URL(`http://localhost${pathAndQuery}`))
    return response.result
  }

  // Foreign vm_id rejected 404
  const foreignPut = await call('PUT', `${ROOT}/stagger`, {
    platform: 'anthropic',
    config: { enabled: true, scope: 'selected', vm_ids: ['vm-u2'], model: 'claude-sonnet-4-6', prompt: '21' },
  })
  assert.equal(foreignPut.status, 404)

  const deniedPool = await call('PUT', ROOT + '/stagger', {
    platform: 'anthropic',
    config: { enabled: true, scope: 'selected', vm_ids: ['vm-u1'], model: 'claude-sonnet-4-6', prompt: '21' },
    policy: {
      enabled: true,
      resume_enabled: true,
      resume_after: 1,
      pause_after: 1,
      pause_on: ['error'],
      action_mode: 'move_pool',
      degraded_pool_id: 'target',
    },
  })
  assert.equal(deniedPool.status, 403)
  assert.equal(reports.auto.view('vm-u1').policy.enabled, false)

  // Save stagger + rule 21 + policy + clear_slot_cron=true for tenant u-1
  const okPut = await call('PUT', `${ROOT}/stagger`, {
    platform: 'anthropic',
    config: {
      enabled: true,
      window_minutes: 60,
      slots_per_minute: 1,
      scope: 'all',
      model: 'claude-sonnet-4-6',
      prompt: '请只回复21',
    },
    rule: { enabled: true, mode: 'all', contains: ['21'], when_unmatched: 'pending' },
    policy: { enabled: true, pause_on: ['pending'], pause_after: 3, resume_enabled: true, resume_after: 2 },
    clear_slot_cron: true,
  })
  assert.equal(okPut.status, 200)
  assert.equal(okPut.body.data.updated, 2)
  assert.equal(okPut.body.data.cleared_slot_crons, 1)
  assert.equal(runner.get('vm-u1').enabled, false, 'legacy mode=test cron closed')
  assert.equal(runner.get('vm-u1-pre').enabled, true, 'preheat + auto_renew MUST remain enabled')
  assert.equal(reports.rule('vm-u1').contains[0], '21')
  assert.equal(reports.auto.view('vm-u1').blocked_reason, null, 'stagger satisfies active test plan requirement')
  assert.equal(reports.auto.view('vm-u1').policy.enabled, true)

  const getStagger = await call('GET', `${ROOT}/stagger`)
  assert.equal(getStagger.status, 200)
  assert.equal(getStagger.body.data.configs.anthropic.enabled, true)
  assert.equal(getStagger.body.data.managed_counts.anthropic, 2)
  assert.equal(scheduler.get(staggerOwnerKey({ role: 'user', userId: 'u-1' }), 'anthropic').enabled, true)
})

test('normalizeStaggerConfig validates bounds and defaults', () => {
  const cfg = normalizeStaggerConfig({ enabled: true, scope: 'all', model: 'gpt-5.4', prompt: '21' }, 'openai')
  assert.equal(cfg.window_minutes, 60)
  assert.equal(cfg.slots_per_minute, 1)
  assert.equal(cfg.retest_jitter_min_sec, 5)
  assert.equal(cfg.retest_jitter_max_sec, 30)
  assert.equal(cfg.max_tokens, 64)
  assert.equal(normalizeStaggerConfig({ max_tokens: null }, 'openai').max_tokens, null)
  assert.equal(normalizeStaggerConfig({ max_tokens: 128 }, 'openai').max_tokens, 128)
  assert.equal(normalizeStaggerConfig({ max_tokens: null }, 'anthropic').max_tokens, 64)
  assert.throws(() => normalizeStaggerConfig({ enabled: true, scope: 'selected', vm_ids: [] }, 'openai'))
  assert.throws(() => normalizeStaggerConfig({ window_minutes: 0 }, 'anthropic'))
})

test('staggerOwnerKey and /stagger routes fail closed on missing userId or invalid role', async (t) => {
  assert.throws(() => staggerOwnerKey({ role: 'user', userId: '' }), { status: 403 })
  assert.throws(() => staggerOwnerKey({ role: 'viewer', userId: 'u-1' }), { status: 403 })

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-stagger-acl-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const db = makeDb(t)
  const settings = new SettingsRepo(db)
  const scheduler = new StaggerTestScheduler({
    settings,
    listVms: () => [],
    getVm: () => null,
    admissionGate: (vm, model, now) => evaluateTestAdmission({ vm, model, now }),
    runTest: async () => ({ ok: true, text: '21' }),
  })
  scheduler.save('global', 'anthropic', {
    enabled: true,
    scope: 'all',
    model: 'claude-sonnet-4-6',
    prompt: '21',
  })
  const reports = new TestReports({ db, projectRoot: root, vm: () => null, stagger: scheduler })
  const cfg = { paths: { project: root }, api_key: 'master', web: { admin: 'admin' } }
  let response
  const handler = createPanelHandler({
    cfg,
    accountQuota: { list: () => [], repo: { list: () => [] } },
    routingConfig: {},
    poolScheduler: { sync: () => {}, setScheduleOff: () => {} },
    stats: {},
    testReports: reports,
    requireAuth(req) {
      Object.assign(req, { panelUser: 'u-anon', panelRole: 'user', panelUserId: '' })
      return true
    },
    readBody: async () => response?.nextBody,
    json(_res, status, payload) {
      response.result = { status, body: payload }
      return true
    },
  })
  const call = async (method, body) => {
    response = { nextBody: body, result: null }
    await handler({ method, headers: {} }, {}, new URL(`http://localhost${ROOT}/stagger`))
    return response.result
  }

  const getRes = await call('GET')
  assert.equal(getRes.status, 403)
  const putRes = await call('PUT', {
    platform: 'anthropic',
    config: { enabled: false, scope: 'all', model: 'claude-sonnet-4-6', prompt: '21' },
  })
  assert.equal(putRes.status, 403)
  assert.equal(scheduler.get('global', 'anthropic').enabled, true)
})

test('PUT /stagger rolls back atomically on invalid rule or wrong-platform target', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-stagger-atomic-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeVmFile(root, {
    id: 'vm-a1',
    name: 'Claude 1',
    platform: 'anthropic',
    owner_user_id: 'u-1',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  })
  writeVmFile(root, {
    id: 'vm-o1',
    name: 'OpenAI 1',
    platform: 'openai',
    owner_user_id: 'u-1',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  })

  const db = makeDb(t)
  const settings = new SettingsRepo(db)
  const vms = ['vm-a1', 'vm-o1'].map((id) => JSON.parse(fs.readFileSync(path.join(root, 'vms', `${id}.json`), 'utf8')))
  const getVm = (id) => vms.find((v) => v.id === id) || null
  const scheduler = new StaggerTestScheduler({
    settings,
    listVms: () => vms,
    getVm,
    admissionGate: (vm, model, now) => evaluateTestAdmission({ vm, model, now }),
    runTest: async () => ({ ok: true, text: '21' }),
  })
  const reports = new TestReports({ db, projectRoot: root, vm: getVm, stagger: scheduler })
  const runner = new VmTestScheduleRunner({
    testReports: reports,
    projectRoot: root,
    settings,
    list: () => vms,
    runTest: async () => ({ ok: true }),
  })
  runner.save('vm-a1', {
    enabled: true,
    mode: 'test',
    frequency: 'hourly',
    minute: 0,
    timezone: 'Asia/Shanghai',
    model: 'claude-sonnet-4-6',
    prompt: 'old',
    max_tokens: 64,
  })

  const cfg = { paths: { project: root }, api_key: 'master', web: { admin: 'admin' } }
  let response
  const handler = createPanelHandler({
    cfg,
    accountQuota: { list: () => [], repo: { list: () => [] } },
    routingConfig: {},
    poolScheduler: { sync: () => {}, setScheduleOff: () => {} },
    stats: {},
    testReports: reports,
    vmTestSchedule: runner,
    requireAuth(req) {
      Object.assign(req, { panelUser: 'u1', panelRole: 'user', panelUserId: 'u-1' })
      return true
    },
    readBody: async () => response?.nextBody,
    json(_res, status, payload) {
      response.result = { status, body: payload }
      return true
    },
  })
  const putStagger = async (body) => {
    response = { nextBody: body, result: null }
    await handler({ method: 'PUT', headers: {} }, {}, new URL(`http://localhost${ROOT}/stagger`))
    return response.result
  }

  const badRule = await putStagger({
    platform: 'anthropic',
    config: { enabled: true, scope: 'all', model: 'claude-sonnet-4-6', prompt: '21' },
    rule: { enabled: true, contains: [] },
    clear_slot_cron: true,
  })
  assert.equal(badRule.status, 400)
  assert.equal(scheduler.get('user:u-1', 'anthropic').enabled, false)
  assert.equal(runner.get('vm-a1').enabled, true)

  const wrongPlatform = await putStagger({
    platform: 'anthropic',
    config: { enabled: true, scope: 'selected', vm_ids: ['vm-o1'], model: 'claude-sonnet-4-6', prompt: '21' },
  })
  assert.equal(wrongPlatform.status, 400)
  assert.equal(scheduler.get('user:u-1', 'anthropic').enabled, false)
})

test('deferred retests cancel on disable/scope/owner changes, reload edited prompt, and hold on Codex probe error', async (t) => {
  let now = Date.parse('2026-12-06T12:00:00.000Z')
  const db = makeDb(t)
  const settings = new SettingsRepo(db)
  let quotaUntil = now + 20_000
  const calls = []
  let probeOk = true
  let vmOwner = 'u-1'
  const vm = {
    id: 'vm-gpt-def',
    platform: 'openai',
    family: 'codex',
    get owner_user_id() {
      return vmOwner
    },
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  }
  const scheduler = new StaggerTestScheduler({
    settings,
    now: () => now,
    listVms: () => [vm],
    getVm: (id) => (id === vm.id ? vm : null),
    admissionGate: (slot, model, at) =>
      evaluateTestAdmission({
        vm:
          quotaUntil > at
            ? {
                ...slot,
                codex: {
                  extra: {
                    codex_5h_used_percent: 100,
                    codex_5h_window_minutes: 300,
                    codex_5h_reset_at: new Date(quotaUntil).toISOString(),
                  },
                },
              }
            : slot,
        model,
        now: at,
      }),
    probeCodexQuota: async () => (probeOk ? { ok: true } : { ok: false, reason: 'upstream_timeout' }),
    runTest: async (_vmId, params) => {
      calls.push({ prompt: params.prompt, model: params.model, at: now })
      return { ok: true, text: '21' }
    },
  })

  // 1. Register defer, then edit prompt/model before due -> uses updated config
  scheduler.save('user:u-1', 'openai', {
    enabled: true,
    scope: 'all',
    model: 'gpt-5.4',
    prompt: 'old-prompt',
    retest_jitter_min_sec: 5,
    retest_jitter_max_sec: 5,
  })
  await scheduler.tick()
  const dueAt = Date.parse(scheduler.slotStatus(vm.id, vm).deferred_retest_at)
  assert.ok(dueAt > quotaUntil)

  scheduler.save('user:u-1', 'openai', {
    enabled: true,
    scope: 'all',
    model: 'gpt-5.4-mini',
    prompt: 'new-prompt',
    retest_jitter_min_sec: 5,
    retest_jitter_max_sec: 5,
  })
  quotaUntil = 0
  probeOk = false
  now = dueAt + 100
  await scheduler.tick()
  assert.equal(calls.length, 0, 'transient Codex probe failure must not burn inference tokens')
  const probeRetryAt = Date.parse(scheduler.slotStatus(vm.id, vm).deferred_retest_at)
  assert.ok(probeRetryAt > now)

  // Now probe recovers and fires with new prompt/model
  probeOk = true
  now = probeRetryAt + 100
  await scheduler.tick()
  assert.equal(calls.length, 1)
  assert.deepEqual({ prompt: calls[0].prompt, model: calls[0].model }, { prompt: 'new-prompt', model: 'gpt-5.4-mini' })

  // 2. Register defer again, then disable -> cancelled immediately & never fires
  now += 61 * 60_000
  quotaUntil = now + 20_000
  await scheduler.tick()
  const secondDue = Date.parse(scheduler.slotStatus(vm.id, vm).deferred_retest_at)
  assert.ok(secondDue > 0)
  scheduler.save('user:u-1', 'openai', {
    enabled: false,
    scope: 'all',
    model: 'gpt-5.4-mini',
    prompt: 'new-prompt',
  })
  assert.equal(scheduler.slotStatus(vm.id, vm)?.deferred_retest_at ?? null, null)
  quotaUntil = 0
  now = secondDue + 1000
  await scheduler.tick()
  assert.equal(calls.length, 1)

  // 3. Register defer under user:u-1, then change vm.owner_user_id -> invalidated
  quotaUntil = now + 20_000
  scheduler.save('user:u-1', 'openai', {
    enabled: true,
    scope: 'all',
    model: 'gpt-5.4',
    prompt: '21',
    retest_jitter_min_sec: 5,
    retest_jitter_max_sec: 5,
  })
  await scheduler.tick()
  const thirdDue = Date.parse(scheduler.slotStatus(vm.id, vm).deferred_retest_at)
  assert.ok(thirdDue > 0)
  vmOwner = 'u-other'
  quotaUntil = 0
  now = thirdDue + 1000
  await scheduler.tick()
  assert.equal(calls.length, 1)
})

test('evaluateTestAdmission enforces hard gates with skipCooldown=false, model allowlists, model_cooldowns, raw Codex creds, and Claude utilization', async (t) => {
  const now = Date.parse('2026-12-06T12:00:00.000Z')
  const baseClaude = {
    id: 'vm-cl',
    platform: 'anthropic',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  }

  // skipCooldown=false still blocks hard gates while allowing cooled slots
  assert.equal(
    evaluateTestAdmission({
      vm: { ...baseClaude, schedule_off: true },
      model: 'claude-sonnet-4-6',
      now,
      skipCooldown: false,
    }).reason,
    'schedule_off',
  )
  assert.equal(
    evaluateTestAdmission({
      vm: { ...baseClaude, cooldown_until_ms: now + 60_000 },
      model: 'claude-sonnet-4-6',
      now,
      skipCooldown: false,
    }).runnable,
    true,
  )

  // Model allowlist on both vm.policy.allowed_models and summarized vm.allowed_models
  assert.equal(
    evaluateTestAdmission({
      vm: { ...baseClaude, policy: { allowed_models: ['claude-haiku-4-5'] } },
      model: 'claude-sonnet-4-6',
      now,
    }).reason,
    'model_not_allowed',
  )
  assert.equal(
    evaluateTestAdmission({
      vm: { ...baseClaude, allowed_models: ['claude-haiku-4-5'] },
      model: 'claude-sonnet-4-6',
      now,
    }).reason,
    'model_not_allowed',
  )
  assert.equal(
    evaluateTestAdmission({
      vm: { ...baseClaude, policy: { allowed_models: ['claude-sonnet-4-6'] } },
      model: 'claude-sonnet-4-6',
      now,
    }).runnable,
    true,
  )

  // liveNode.model_cooldowns matches model_scope and wildcard '*'
  assert.equal(
    evaluateTestAdmission({
      vm: baseClaude,
      model: 'claude-sonnet-4-6',
      now,
      liveNode: { model_cooldowns: [{ model_scope: 'claude-sonnet-4-6', cooldown_until_ms: now + 30_000 }] },
    }).reason,
    'model_cooldown',
  )
  assert.equal(
    evaluateTestAdmission({
      vm: baseClaude,
      model: 'claude-sonnet-4-6',
      now,
      liveNode: { model_cooldowns: [{ model_scope: '*', cooldown_until_ms: now + 30_000 }] },
    }).reason,
    'model_cooldown',
  )

  // Raw Codex vm without summary flags passes no_credential when projectRoot has codex-credentials.json
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-raw-cred-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const rawCodexVm = {
    id: 'vm-raw-codex',
    platform: 'openai',
    family: 'codex',
    status: 'running',
    schedulable: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  }
  assert.equal(evaluateTestAdmission({ vm: rawCodexVm, model: 'gpt-5.4', now }).reason, 'no_credential')
  fs.mkdirSync(path.join(root, 'vms', rawCodexVm.id), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'vms', rawCodexVm.id, 'codex-credentials.json'),
    JSON.stringify({ accounts: [{ access_token: 'at-1', refresh_token: 'rt-1' }] }),
  )
  assert.equal(evaluateTestAdmission({ vm: rawCodexVm, model: 'gpt-5.4', now, projectRoot: root }).runnable, true)

  // Claude quota percentages vs ratio + Unix-second reset + status=rejected without reset + expired rollover
  const claudeQuotaWith = (unified) => ({
    repo: {
      getByVmId: () => ({ vm_id: 'vm-cl', account_id: 'acc-cl', unified }),
    },
  })
  const resetUnixSec = Math.floor(now / 1000) + 180
  assert.equal(
    evaluateTestAdmission({
      vm: baseClaude,
      model: 'claude-sonnet-4-6',
      now,
      accountQuota: claudeQuotaWith({
        headers: { '5h': { utilization: 26, reset: resetUnixSec, status: 'allowed' } },
      }),
    }).runnable,
    true,
  )
  const fullRes = evaluateTestAdmission({
    vm: baseClaude,
    model: 'claude-sonnet-4-6',
    now,
    accountQuota: claudeQuotaWith({
      headers: { '5h': { utilization: 1, reset: resetUnixSec, status: 'rejected' } },
    }),
  })
  assert.equal(fullRes.deferred, true)
  assert.equal(fullRes.retry_after_ms, 180_000)

  const rejectedRes = evaluateTestAdmission({
    vm: baseClaude,
    model: 'claude-sonnet-4-6',
    now,
    accountQuota: claudeQuotaWith({
      headers: { sampled_at: new Date(now).toISOString(), '5h': { status: 'rejected' } },
    }),
  })
  assert.equal(rejectedRes.deferred, true)
  assert.ok(rejectedRes.retry_after_ms > 0)

  assert.equal(
    evaluateTestAdmission({
      vm: baseClaude,
      model: 'claude-sonnet-4-6',
      now,
      accountQuota: claudeQuotaWith({
        headers: { '5h': { utilization: 1, reset: Math.floor(now / 1000) - 10, status: 'rejected' } },
      }),
    }).runnable,
    true,
  )
})

test('TestAutoSchedule.consume resets pause_streak when normal and increments resume_streak toward release on keyword pass', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-streak-pass-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const vmState = {
    id: 'vm-streak',
    platform: 'anthropic',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  }
  writeVmFile(root, vmState)
  const db = makeDb(t)
  const schedulePlan = {
    enabled: true,
    mode: 'test',
    cron: '0 * * * *',
    frequency: 'hourly',
    minute: 0,
    timezone: 'Asia/Shanghai',
    model: 'claude-sonnet-4-6',
    prompt: '21',
    max_tokens: 64,
  }
  const reports = new TestReports({
    db,
    projectRoot: root,
    schedule: (id) => (id === 'vm-streak' ? schedulePlan : null),
    vm: (id) =>
      id === 'vm-streak' ? JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-streak.json'), 'utf8')) : null,
  })
  new SettingsRepo(db).set('vm_test_schedule:vm-streak', schedulePlan)
  reports.saveRule(['vm-streak'], { enabled: true, mode: 'any', contains: ['21'], when_unmatched: 'fail' })
  reports.auto.save(['vm-streak'], {
    enabled: true,
    pause_on: ['fail', 'error'],
    pause_after: 2,
    resume_enabled: true,
    resume_after: 2,
  })
  const runScheduled = (result) => {
    const ctx = reports.begin('vm-streak', 'scheduled', { model: 'claude-sonnet-4-6', prompt: '21' })
    return reports.finish(ctx, result.ok ? { stop_reason: 'end_turn', ...result } : result)
  }

  // Fail once -> pause_streak becomes 1, then keyword 21 pass resets pause_streak to 0
  runScheduled({ ok: true, text: 'wrong' })
  assert.equal(reports.auto.view('vm-streak').pause_streak, 1)

  runScheduled({ ok: true, text: 'answer 21' })
  assert.equal(reports.auto.view('vm-streak').pause_streak, 0)
  assert.equal(reports.auto.view('vm-streak').hold, null)

  // Fail twice -> enters test_schedule_hold, then 2 consecutive keyword 21 passes release hold
  runScheduled({ ok: false, error: 'err1' })
  runScheduled({ ok: false, error: 'err2' })
  assert.ok(reports.auto.view('vm-streak').hold)

  runScheduled({ ok: true, text: '21' })
  assert.equal(reports.auto.view('vm-streak').resume_streak, 1)
  assert.ok(reports.auto.view('vm-streak').hold)

  runScheduled({ ok: true, text: '21' })
  const finalView = reports.auto.view('vm-streak')
  assert.equal(finalView.hold, null)
  assert.equal(finalView.last_action?.kind, 'resume')
  const vmAfter = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-streak.json'), 'utf8'))
  assert.equal(vmAfter.test_schedule_hold ?? null, null)
})

test('StaggerTestScheduler retries transient truncated/network-error answers after short cooldown without triggering fail pause, and caps retries at 2', async (t) => {
  const root = fs.mkdtempSync(path.join(data, 'stagger-transient-retry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let now = Date.parse('2026-12-06T12:00:00.000Z')
  const db = makeDb(t)
  const settings = new SettingsRepo(db)

  writeVmFile(root, {
    id: 'vm-tr',
    platform: 'openai',
    family: 'codex',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  })
  const readVm = () => JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-tr.json'), 'utf8'))

  const scriptedResults = [
    { ok: true, stop_reason: 'max_tokens', text: 'partial' }, // transient 1 -> 2m + 5s retry
    { ok: false, error: new Error('network timeout') }, // transient 2 -> 4m + 5s retry
    { ok: true, stop_reason: 'completed', text: '' }, // transient 3 -> capped (no 3rd retry)
    { ok: true, stop_reason: 'completed', text: '21' }, // next window pass
    { ok: true, stop_reason: 'completed', text: '19' }, // complete wrong answer -> fail -> pauses
  ]
  const scheduler = new StaggerTestScheduler({
    settings,
    now: () => now,
    listVms: () => [readVm()],
    getVm: (id) => (id === 'vm-tr' ? readVm() : null),
    admissionGate: (vm, model, at) => evaluateTestAdmission({ vm, model, now: at }),
    runTest: async () => scriptedResults.shift(),
  })
  const reports = new TestReports({ db, projectRoot: root, vm: readVm, now: () => now, stagger: scheduler })
  scheduler.testReports = reports

  scheduler.save('global', 'openai', {
    enabled: true,
    window_minutes: 60,
    slots_per_minute: 1,
    scope: 'all',
    model: 'gpt-6.1-sol',
    prompt: 'test',
    retest_jitter_min_sec: 5,
    retest_jitter_max_sec: 5,
  })
  reports.saveRule(['vm-tr'], { enabled: true, mode: 'all', contains: ['21'], when_unmatched: 'fail' })
  reports.auto.save(['vm-tr'], {
    enabled: true,
    pause_on: ['fail'],
    pause_after: 1,
    resume_enabled: true,
    resume_after: 2,
  })

  // 1. Truncated response -> verdict pending, NO pause, short retry in 2m + 5s
  const t1 = await scheduler.tick(now)
  assert.deepEqual(t1.ran, ['vm-tr'])
  assert.equal(readVm().test_schedule_hold ?? null, null)
  const retry1At = Date.parse(scheduler.slotStatus('vm-tr', readVm()).deferred_retest_at)
  assert.equal(retry1At, now + 2 * 60_000 + 5_000)

  // 2. Network error on retry 1 -> NO pause, backoff retry in 4m + 5s
  now = retry1At
  const t2 = await scheduler.tick(now)
  assert.deepEqual(t2.deferred_ran, ['vm-tr'])
  assert.equal(readVm().test_schedule_hold ?? null, null)
  const retry2At = Date.parse(scheduler.slotStatus('vm-tr', readVm()).deferred_retest_at)
  assert.equal(retry2At, now + 4 * 60_000 + 5_000)

  // 3. Empty answer on retry 2 -> NO pause, and transient retry cap (2) reached so no 3rd short retry
  now = retry2At
  const t3 = await scheduler.tick(now)
  assert.deepEqual(t3.deferred_ran, ['vm-tr'])
  assert.equal(readVm().test_schedule_hold ?? null, null)
  assert.equal(scheduler.slotStatus('vm-tr', readVm()).deferred_retest_at, null)

  // 4. Next cycle (61m later) returns complete "21" -> pass, clears counter
  now += 61 * 60_000
  const t4 = await scheduler.tick(now)
  assert.deepEqual(t4.ran, ['vm-tr'])
  assert.equal(readVm().test_schedule_hold ?? null, null)
  assert.equal(scheduler.slotStatus('vm-tr', readVm()).deferred_retest_at, null)

  // 5. Next cycle returns complete "19" -> unmatched complete answer fails & pauses without transient retry
  now += 61 * 60_000
  const t5 = await scheduler.tick(now)
  assert.deepEqual(t5.ran, ['vm-tr'])
  assert.ok(readVm().test_schedule_hold)
  assert.equal(scheduler.slotStatus('vm-tr', readVm()).deferred_retest_at, null)
})

test('StaggerTestScheduler dynamic and pool prompt modes generate varied prompts, apply per-run rule_override, allow auto-schedule, and skip transient retry on invalid_prompt', async (t) => {
  const root = fs.mkdtempSync(path.join(data, 'stagger-dynamic-pool-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let now = Date.parse('2026-12-06T12:00:00.000Z')
  const db = makeDb(t)
  const settings = new SettingsRepo(db)

  writeVmFile(root, {
    id: 'vm-dyn',
    platform: 'openai',
    family: 'codex',
    status: 'running',
    schedulable: true,
    has_token: true,
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  })
  const readVm = () => JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-dyn.json'), 'utf8'))

  const seenCalls = []
  let mode = 'match'
  const scheduler = new StaggerTestScheduler({
    settings,
    now: () => now,
    listVms: () => [readVm()],
    getVm: (id) => (id === 'vm-dyn' ? readVm() : null),
    admissionGate: (vm, model, at) => evaluateTestAdmission({ vm, model, now: at }),
    runTest: async (_vmId, params) => {
      seenCalls.push(params)
      if (mode === 'policy_error') {
        return {
          ok: false,
          status: 400,
          error: {
            code: 'invalid_prompt',
            message: 'Invalid prompt: flagged as potentially violating our usage policy',
          },
        }
      }
      if (mode === 'wrong_with_intermediate') {
        return {
          ok: true,
          stop_reason: 'completed',
          text: `中间步骤出现过 ${nextExpectedAnswer}，但最后错误答成：\n999999`,
        }
      }
      // Echo the correct answer by re-reading from report rule in test via helper:
      return { ok: true, stop_reason: 'completed', text: mode === 'custom' ? mode : nextExpectedAnswer }
    },
  })
  let nextExpectedAnswer = ''
  const reports = new TestReports({ db, projectRoot: root, vm: readVm, now: () => now, stagger: scheduler })
  const origBegin = reports.begin.bind(reports)
  reports.begin = (vmId, source, params) => {
    const ctx = origBegin(vmId, source, params)
    nextExpectedAnswer = ctx.rule?.contains?.[0] || ''
    return ctx
  }
  scheduler.testReports = reports

  // Dynamic mode allows enabling auto-schedule without manual per-slot fixed rule
  scheduler.save('global', 'openai', {
    enabled: true,
    window_minutes: 60,
    slots_per_minute: 1,
    scope: 'all',
    model: 'gpt-6.1-sol',
    prompt_mode: 'dynamic',
    dynamic_preset: 'pigeonhole_mix',
    dynamic_when_unmatched: 'fail',
  })
  reports.auto.save(['vm-dyn'], {
    enabled: true,
    pause_on: ['fail'],
    pause_after: 2,
    resume_enabled: true,
    resume_after: 1,
  })
  assert.equal(reports.auto.blocked('vm-dyn', reports.auto.view('vm-dyn').policy), null)

  await scheduler.tick(now)
  now += 61 * 60_000
  await scheduler.tick(now)
  assert.equal(seenCalls.length, 2)
  assert.notEqual(seenCalls[0].prompt, seenCalls[1].prompt)
  const listDyn = reports.list(['vm-dyn'], { vm_id: 'vm-dyn' }).items
  assert.equal(listDyn[0].verdict, 'pass')
  assert.equal(listDyn[1].verdict, 'pass')

  // Answer with expected number in body but wrong last line must fail
  now += 61 * 60_000
  mode = 'wrong_with_intermediate'
  await scheduler.tick(now)
  const wrongRec = reports.list(['vm-dyn'], { vm_id: 'vm-dyn', limit: 1 }).items[0]
  assert.equal(wrongRec.verdict, 'fail')

  // Policy 400 invalid_prompt does NOT schedule 2-minute transient retry
  now += 61 * 60_000
  mode = 'policy_error'
  await scheduler.tick(now)
  assert.equal(scheduler.slotStatus('vm-dyn', readVm()).deferred_retest_at, null)

  // Pool mode rotates questions and applies per-item rule_override
  mode = 'match'
  scheduler.save('global', 'openai', {
    enabled: true,
    window_minutes: 60,
    slots_per_minute: 1,
    scope: 'all',
    model: 'gpt-6.1-sol',
    prompt_mode: 'pool',
    prompt_pool: [
      { prompt: 'Compute 12+13', contains: ['25'], mode: 'all', when_unmatched: 'fail' },
      { prompt: 'Compute 14+15', contains: ['29'], mode: 'all', when_unmatched: 'fail' },
    ],
  })
  now += 61 * 60_000
  await scheduler.tick(now)
  now += 61 * 60_000
  await scheduler.tick(now)
  assert.notEqual(seenCalls[4].prompt, seenCalls[5].prompt)
  const listPool = reports.list(['vm-dyn'], { vm_id: 'vm-dyn', limit: 2 }).items
  assert.equal(listPool[0].verdict, 'pass')
  assert.equal(listPool[1].verdict, 'pass')
})

test('evaluateTestAdmission and StaggerTestScheduler skip OAuth-revoked and paused slots once per window with skipped report', async (t) => {
  const root = fs.mkdtempSync(path.join(data, 'stagger-oauth-skip-'))
  let now = Date.parse('2026-12-08T01:00:00.000Z')
  const db = makeDb(t)
  const settings = new SettingsRepo(db)

  const vms = new Map([
    [
      'vm-revoked',
      {
        id: 'vm-revoked',
        name: 'Revoked Codex',
        platform: 'openai',
        status: 'running',
        schedulable: true,
        codex: { has_access: true, has_refresh: true, refresh_error: 'oauth_revoked' },
        proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
      },
    ],
    [
      'vm-paused',
      {
        id: 'vm-paused',
        name: 'Paused Codex',
        platform: 'openai',
        status: 'paused',
        schedulable: true,
        codex: { has_access: true, has_refresh: true },
        proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
      },
    ],
  ])

  let runCount = 0
  const scheduler = new StaggerTestScheduler({
    db,
    settings,
    now: () => now,
    listVms: () => [...vms.values()],
    getVm: (id) => vms.get(id) || null,
    admissionGate: (vm, model, tNow, opts) =>
      evaluateTestAdmission({ vm, model, now: tNow, projectRoot: root, skipCooldown: opts?.skipCooldown }),
    runTest: async () => {
      runCount += 1
      return { ok: true, text: '42', stop_reason: 'completed', duration_ms: 10 }
    },
  })
  const reports = new TestReports({
    db,
    projectRoot: root,
    vm: (id) => vms.get(id),
    now: () => now,
    stagger: scheduler,
  })
  scheduler.testReports = reports

  scheduler.save('global', 'openai', {
    enabled: true,
    window_minutes: 60,
    slots_per_minute: 5,
    scope: 'all',
    model: 'gpt-6.1-sol',
    prompt_mode: 'dynamic',
    dynamic_preset: 'pigeonhole_mix',
  })
  reports.auto.save(['vm-revoked', 'vm-paused'], {
    enabled: true,
    pause_on: ['fail'],
    pause_after: 1,
    resume_enabled: true,
    resume_after: 2,
  })

  const r1 = await scheduler.tick(now)
  assert.deepEqual(r1.ran, [])
  assert.equal(runCount, 0)
  assert.equal(r1.skipped.length, 2)

  // Immediate next tick within window must NOT spam another skip record
  now += 60_000
  const r2 = await scheduler.tick(now)
  assert.deepEqual(r2.skipped, [])

  const revokedRecs = reports.list(['vm-revoked'], { vm_id: 'vm-revoked' })
  assert.equal(revokedRecs.total, 1)
  assert.equal(revokedRecs.items[0].verdict, 'skipped')
  assert.equal(revokedRecs.items[0].skipped, true)
  assert.equal(revokedRecs.items[0].skip_reason, 'oauth_invalid:oauth_revoked')
  assert.equal(reports.auto.view('vm-revoked').paused, false)
  assert.equal(reports.auto.view('vm-revoked').pause_streak, 0)

  const pausedRecs = reports.list(['vm-paused'], { vm_id: 'vm-paused' })
  assert.equal(pausedRecs.total, 1)
  assert.equal(pausedRecs.items[0].verdict, 'skipped')
  assert.equal(pausedRecs.items[0].skip_reason, 'vm_offline')
})

test('evaluateTestAdmission allows test_schedule_hold recovery when Rust liveNode reports schedulable_false, while blocking real unschedulable/cooldowns', () => {
  const now = Date.parse('2026-12-08T04:00:00.000Z')
  const holdVm = {
    id: 'vm-hold-rust',
    platform: 'openai',
    status: 'running',
    schedulable: false,
    test_schedule_hold: { token: 'hold-tok', at: '2026-12-08T03:00:00.000Z' },
    codex: { has_access: true, has_refresh: true },
    proxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
  }

  assert.equal(
    evaluateTestAdmission({
      vm: holdVm,
      model: 'gpt-6.1-sol',
      now,
      liveNode: { schedulable: false, unschedulable_reason: 'schedulable_false' },
      allowTestHold: true,
    }).runnable,
    true,
  )

  const noHoldGate = evaluateTestAdmission({
    vm: { ...holdVm, test_schedule_hold: null },
    model: 'gpt-6.1-sol',
    now,
    liveNode: { schedulable: false, unschedulable_reason: 'schedulable_false' },
    allowTestHold: true,
  })
  assert.equal(noHoldGate.runnable, false)
  assert.equal(noHoldGate.reason, 'unschedulable:schedulable_false')

  const realRevokedGate = evaluateTestAdmission({
    vm: holdVm,
    model: 'gpt-6.1-sol',
    now,
    liveNode: { schedulable: false, unschedulable_reason: 'oauth_revoked' },
    allowTestHold: true,
  })
  assert.equal(realRevokedGate.runnable, false)
  assert.equal(realRevokedGate.reason, 'unschedulable:oauth_revoked')

  const cooledHoldGate = evaluateTestAdmission({
    vm: holdVm,
    model: 'gpt-6.1-sol',
    now,
    liveNode: {
      schedulable: false,
      unschedulable_reason: 'schedulable_false',
      in_cooldown: true,
      cooldown_until_ms: now + 60_000,
    },
    allowTestHold: true,
  })
  assert.equal(cooledHoldGate.runnable, false)
  assert.equal(cooledHoldGate.deferred, true)
  assert.equal(cooledHoldGate.reason, 'node_cooldown')
})
