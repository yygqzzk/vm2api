import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { clearVmCooldown, resetVmCircuit } from '../../src/lib/admin/panel-api.mjs'

function seedVm(project, id = 'vm-11') {
  const dir = path.join(project, 'vms')
  fs.mkdirSync(dir, { recursive: true })
  const rec = {
    id,
    status: 'running',
    schedulable: true,
    account_uuid: 'acct-11',
    claude: { account_uuid: 'acct-11', has_refresh: true, has_access: true },
  }
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(rec))
  return rec
}

test('clearVmCooldown 404s unknown slots', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-cool-'))
  const out = await clearVmCooldown({ cfg: { paths: { project } }, id: 'vm-missing' })
  assert.equal(out.status, 404)
  assert.equal(out.body.ok, false)
})

test('clearVmCooldown drops runtime leftover and usage 429 flag', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-cool-'))
  seedVm(project)
  const runtime = new Map()
  runtime.set('acct-11', {
    account_id: 'acct-11',
    vm_id: 'vm-11',
    status: 'cooldown',
    cooldown_until: Date.now() + 600_000,
    cooldown_reason: 'authentication_failed_after_refresh',
    model_states: { 'claude-opus-5': { cooldown_until: Date.now() + 60_000 } },
  })
  const accounts = new Map()
  accounts.set('acct-11', {
    account_id: 'acct-11',
    vm_id: 'vm-11',
    unified: {
      usage_rate_limited_until: new Date(Date.now() + 60_000).toISOString(),
      last_probe: { ok: true, source: 'official-cc-usage', rate_limited: true },
    },
  })
  const releasedSessions = []
  const unrested = []
  let woken = 0
  const out = await clearVmCooldown({
    cfg: { paths: { project } },
    id: 'vm-11',
    accountQuota: {
      snapshot: () => ({ accounts: [...accounts.values()] }),
      repo: {
        get: (id) => accounts.get(id) || null,
        save: (row) => {
          accounts.set(row.account_id, row)
          return row
        },
      },
      runtimeRepo: {
        get: (id) => runtime.get(id) || null,
        clearAccountCooldown(id, { vmId } = {}) {
          const cur = runtime.get(id)
          if (!cur) return false
          runtime.set(id, {
            ...cur,
            vm_id: cur.vm_id || vmId,
            status: 'ready',
            cooldown_until: null,
            cooldown_reason: null,
            model_states: {},
          })
          return true
        },
      },
    },
    poolScheduler: {
      releaseAccountSessions: (arg) => releasedSessions.push(arg),
      unrestVmNode: (vmId) => unrested.push(vmId),
      notifyCapacity: () => {
        woken += 1
      },
    },
  })
  assert.equal(out.ok, true)
  assert.equal(out.data.cleared, true)
  assert.equal(out.data.cooldown_until, null)
  assert.equal(runtime.get('acct-11').cooldown_reason, null)
  assert.equal(runtime.get('acct-11').cooldown_until, null)
  assert.equal(accounts.get('acct-11').unified.usage_rate_limited_until, undefined)
  assert.equal(accounts.get('acct-11').unified.last_probe.rate_limited, false)
  assert.deepEqual(releasedSessions, [{ accountId: 'acct-11', vmId: 'vm-11' }])
  assert.deepEqual(unrested, ['vm-11'])
  assert.equal(woken, 1)
})

test('clearVmCooldown drops the on-disk park and refreshes a rejected 5h window', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-cool-'))
  const rec = seedVm(project)
  rec.claude.temp_unschedulable_until = Date.now() + 60_000
  rec.claude.temp_unschedulable_reason = 'quota_5h_header'
  rec.temp_unschedulable_until = rec.claude.temp_unschedulable_until
  rec.temp_unschedulable_reason = 'quota_5h_header'
  fs.writeFileSync(path.join(project, 'vms', 'vm-11.json'), JSON.stringify(rec))
  const accounts = new Map()
  accounts.set('acct-11', {
    account_id: 'acct-11',
    vm_id: 'vm-11',
    unified: {
      headers: {
        '5h': { utilization: 1, status: 'rejected', reset: '1790032800' },
      },
    },
  })
  const out = await clearVmCooldown({
    cfg: { paths: { project } },
    id: 'vm-11',
    accountQuota: {
      repo: {
        get: (id) => accounts.get(id) || null,
        save: (row) => {
          accounts.set(row.account_id, row)
          return row
        },
      },
    },
  })
  const saved = JSON.parse(fs.readFileSync(path.join(project, 'vms', 'vm-11.json'), 'utf8'))
  assert.equal(out.ok, true)
  assert.equal(out.data.refreshed, true)
  assert.equal(out.data.headers_refreshed, 1)
  assert.equal(out.data.temp_unschedulable_reason, null)
  assert.equal(saved.claude.temp_unschedulable_reason, undefined)
  assert.equal(accounts.get('acct-11').unified.headers['5h'].status, 'allowed')
  assert.equal(accounts.get('acct-11').unified.headers['5h'].stale_reason, 'operator_clear')
})

test('Codex manual clear waits for its own node and reports scheduler failure', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-cool-'))
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
  const id = 'vm-c-15'
  const vm = { ...seedVm(project, id), platform: 'openai', family: 'codex' }
  fs.writeFileSync(path.join(project, 'vms', id + '.json'), JSON.stringify(vm))
  const cleared = []
  const sticky = []
  const opts = {
    cfg: { paths: { project } },
    id,
    schedulerRuntime: {
      unrestNode: async (key) => {
        cleared.push(key)
        return { unrested: true }
      },
      deleteSticky: async ({ node_key }) => sticky.push(node_key),
    },
  }
  assert.equal((await clearVmCooldown(opts)).data.cleared, true)
  assert.deepEqual(cleared, ['codex_vm:vm-c-15'])
  assert.deepEqual(sticky, cleared)
  opts.schedulerRuntime.unrestNode = async () => {
    throw new Error('offline')
  }
  assert.equal((await clearVmCooldown(opts)).status, 503)
})

test('resetVmCircuit and clearVmCooldown unrest a Codex slot through unrestCodexNode, never the Claude-only unrestVmNode', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-cool-'))
  fs.mkdirSync(path.join(project, 'vms'), { recursive: true })
  fs.writeFileSync(
    path.join(project, 'vms', 'vm-x1.json'),
    JSON.stringify({
      id: 'vm-x1',
      status: 'running',
      schedulable: true,
      platform: 'openai',
      codex_kernel: true,
      codex: {},
    }),
  )
  fs.writeFileSync(
    path.join(project, 'vms', 'vm-c1.json'),
    JSON.stringify({ id: 'vm-c1', status: 'running', schedulable: true, claude: {} }),
  )
  const claude = []
  const codex = []
  const poolScheduler = {
    unrestVmNode: (vmId) => (claude.push(vmId), true),
    unrestCodexNode: (vmId) => (codex.push(vmId), true),
  }
  const cfg = { paths: { project } }

  const resetCodex = resetVmCircuit({ cfg, poolScheduler, id: 'vm-x1' })
  assert.equal(resetCodex.ok, true)
  assert.equal(resetCodex.data.unrested, true)
  assert.deepEqual(codex, ['vm-x1'])
  assert.deepEqual(claude, [])

  const clearCodex = await clearVmCooldown({ cfg, poolScheduler, id: 'vm-x1' })
  assert.equal(clearCodex.ok, true)
  assert.deepEqual(codex, ['vm-x1', 'vm-x1'])
  assert.deepEqual(claude, [])

  // A Claude slot keeps using the Claude-only path.
  resetVmCircuit({ cfg, poolScheduler, id: 'vm-c1' })
  await clearVmCooldown({ cfg, poolScheduler, id: 'vm-c1' })
  assert.deepEqual(claude, ['vm-c1', 'vm-c1'])
  assert.deepEqual(codex, ['vm-x1', 'vm-x1'])
})
