import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePoolAccessForKey } from '../../src/lib/admin/key-scope.mjs'
import { resolvePgConfig } from '../../src/lib/db/pg/config.mjs'
import { applyPgMigrations, PG_MIGRATIONS_DIR } from '../../src/lib/db/pg/migrations-runner.mjs'
import { createPgPool } from '../../src/lib/db/pg/pg-pool.mjs'
import { createPgSyncDb } from '../../src/lib/db/pg/pg-sync-db.mjs'
import { SchedulerPoolsRepo, bootstrapSchedulerPools } from '../../src/lib/db/repos/scheduler-pools-repo.mjs'
import { TestReports } from '../../src/lib/fork/test-reports/store.mjs'
import { openTestDatabase, withPgTestSchema } from '../lib/pg-test-db.mjs'

const reportsMigrationsDir = fileURLToPath(new URL('../../src/lib/fork/test-reports/pg-migrations/', import.meta.url))

function verifyLegacyCodexPools(db) {
  const timestamp = '2026-11-27T08:00:00.000Z'
  const codex = { id: 'vm_migration_codex', platform: 'openai' }
  const claude = { id: 'vm_migration_claude', platform: 'anthropic' }
  const staleCodex = { id: 'vm_migration_stale', family: 'codex' }
  const manualCodex = { id: 'vm_migration_manual', codex_kernel: true }
  const vms = [codex, claude, staleCodex, manualCodex]
  const legacyPool = db.prepare(
    'INSERT INTO vm_pools (id, name, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
  )
  const legacyMember = db.prepare('INSERT INTO vm_pool_members (pool_id, vm_id, created_at) VALUES (?, ?, ?)')
  const key = db.prepare(
    'INSERT INTO api_keys (id, name, key, status, vm_pool_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  const backfilledPool = db.prepare(`
    INSERT INTO scheduler_pools (id, slug, name, enabled, provider_scope, system_prompt_mode, created_at, updated_at)
    VALUES (?, ?, ?, 1, 'anthropic', 'inherit_global', ?, ?)
  `)
  const backfilledMember = db.prepare(`
    INSERT INTO scheduler_pool_members (pool_id, node_type, node_id, created_at, updated_at)
    VALUES (?, 'claude_vm', ?, ?, ?)
  `)
  const fresh = 'pool_migration_mixed'
  const stale = 'pool_migration_stale'
  const manual = 'pool_migration_manual'
  for (const [poolId, members] of [
    [fresh, [codex, claude]],
    [stale, [staleCodex]],
    [manual, [manualCodex]],
  ]) {
    legacyPool.run(poolId, poolId, timestamp, timestamp)
    for (const vm of members) legacyMember.run(poolId, vm.id, timestamp)
  }
  for (const [poolId, vm] of [
    [stale, staleCodex],
    [manual, manualCodex],
  ]) {
    backfilledPool.run(poolId, poolId, poolId, timestamp, timestamp)
    backfilledMember.run(poolId, vm.id, timestamp, timestamp)
  }
  // The legacy controller removed this slot after a rollback.
  backfilledMember.run(stale, 'vm_migration_deleted', timestamp, timestamp)
  key.run('key_migration_mixed', 'Migration Mixed', 'sk-migration-mixed', 'active', fresh, timestamp)
  key.run('key_migration_stale', 'Migration Stale', 'sk-migration-stale', 'active', stale, timestamp)
  const repo = new SchedulerPoolsRepo(db)
  repo.update(manual, { description: 'operator edit' })
  repo.setMembers(manual, [{ node_id: manualCodex.id, node_type: 'claude_vm', enabled: false }])
  const manualBefore = repo.get(manual)

  const result = bootstrapSchedulerPools({ db, vms })
  assert.equal(result.repairedMembers, 1)
  const freshPool = repo.get(fresh)
  const repairedPool = repo.get(stale)
  assert.equal(freshPool.provider_scope, 'mixed')
  assert.deepEqual(Object.fromEntries(freshPool.members.map((member) => [member.node_id, member.node_type])), {
    [claude.id]: 'claude_vm',
    [codex.id]: 'codex_vm',
  })
  assert.equal(repairedPool.provider_scope, 'openai')
  assert.equal(repairedPool.system_prompt_mode, 'passthrough')
  assert.deepEqual(
    repairedPool.members.map((member) => [member.node_id, member.node_type]),
    [[staleCodex.id, 'codex_vm']],
  )
  assert.deepEqual(repo.get(manual), manualBefore)
  for (const [keyId, vmId] of [
    ['key_migration_mixed', codex.id],
    ['key_migration_stale', staleCodex.id],
  ]) {
    const record = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(keyId)
    const access = resolvePoolAccessForKey({
      key: record,
      apiKeyKind: 'managed',
      model: 'gpt-5.5',
      poolsRepo: repo,
      vms,
    })
    assert.equal(access.ok, true)
    assert.deepEqual(access.allowedCodexVmIds, [vmId])
  }

  assert.equal(bootstrapSchedulerPools({ db, vms }).repairedMembers, 0)
  assert.deepEqual(repo.get(fresh), freshPool)
  assert.deepEqual(repo.get(stale), repairedPool)
  assert.deepEqual(repo.get(manual), manualBefore)
}

test('fresh fork PG18 schemas apply correlation and test-report migrations under distinct identities', async (t) => {
  for (const dir of [PG_MIGRATIONS_DIR, reportsMigrationsDir]) {
    const files = fs.readdirSync(dir).filter((file) => /^\d+.*\.sql$/.test(file))
    const versions = files.map((file) => file.split('_')[0])
    assert.equal(new Set(versions).size, files.length, `migration identity is the prefix in ${dir}`)
  }

  const pgDb = await openTestDatabase({ prefix: 'fork_mig_fresh' })
  t.after(() => pgDb.close())

  assert.equal(
    pgDb.db.prepare("SELECT name FROM schema_migrations WHERE version = '005forkcorr'").get().name,
    '005forkcorr_usage_logs_correlation.sql',
  )
  const cols = pgDb.db
    .prepare(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'usage_logs'",
    )
    .all()
    .map((c) => c.column_name)
  assert.ok(cols.includes('correlation_id'))
  assert.ok(cols.includes('retry_index'))

  const reports = new TestReports({ db: pgDb.db, vm: () => ({ id: 'vm-01', platform: 'openai' }) })
  assert.equal(
    pgDb.db.prepare("SELECT name FROM schema_migrations WHERE version = '001forktests'").get().name,
    '001forktests_reports.sql',
  )
  assert.equal(
    pgDb.db.prepare("SELECT name FROM schema_migrations WHERE version = '002forktests'").get().name,
    '002forktests_skipped_verdict.sql',
  )
  assert.equal(pgDb.db.prepare("SELECT name FROM schema_migrations WHERE version = '001'").get().name, '001_init.sql')
  assert.ok(reports.rule('vm-01'))
  assert.deepEqual(await applyPgMigrations(pgDb.pgPool), [])
})

test('upgrading PG18 schema with 005forkcorr preserves existing usage_logs and keeps reopen idempotent', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-pg-upgrade-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const staged = path.join(root, 'pg-migrations')
  fs.cpSync(PG_MIGRATIONS_DIR, staged, {
    recursive: true,
    filter: (file) => !file.endsWith('005forkcorr_usage_logs_correlation.sql'),
  })

  await withPgTestSchema(
    async (schemaUrl) => {
      const cfg = resolvePgConfig({ connectionString: schemaUrl })
      const pool = createPgPool(cfg, { maxOverride: 4 })
      let syncDb = null
      let reopened = null
      try {
        await applyPgMigrations(pool, { migrationsDir: staged })
        syncDb = await createPgSyncDb(cfg)
        syncDb.engine = 'postgres'
        syncDb
          .prepare('INSERT INTO usage_logs (id, request_id, created_at) VALUES (?, ?, ?)')
          .run('log_pre', 'outer-r1', '2026-11-16T00:00:00.000Z')
        fs.copyFileSync(
          path.join(PG_MIGRATIONS_DIR, '005forkcorr_usage_logs_correlation.sql'),
          path.join(staged, '005forkcorr_usage_logs_correlation.sql'),
        )
        const applied = await applyPgMigrations(pool, { migrationsDir: staged })
        assert.deepEqual(applied, ['005forkcorr_usage_logs_correlation.sql'])
        const row = syncDb.prepare('SELECT id, request_id, correlation_id, retry_index FROM usage_logs').get()
        assert.deepEqual({ ...row }, { id: 'log_pre', request_id: 'outer-r1', correlation_id: null, retry_index: null })
        await syncDb.close()
        syncDb = null

        reopened = await createPgSyncDb(cfg)
        reopened.engine = 'postgres'
        const afterReopen = reopened.prepare('SELECT id, request_id, correlation_id, retry_index FROM usage_logs').get()
        assert.deepEqual(
          { ...afterReopen },
          { id: 'log_pre', request_id: 'outer-r1', correlation_id: null, retry_index: null },
        )
        assert.deepEqual(await applyPgMigrations(pool, { migrationsDir: staged }), [])
      } finally {
        try {
          syncDb?.close?.()
        } catch {}
        try {
          reopened?.close?.()
        } catch {}
        await pool.end().catch(() => {})
      }
    },
    { prefix: 'fork_mig_upg' },
  )
})

test('legacy Codex pool bootstrap preserves provider membership and repairs untouched backfill on PG18', async (t) => {
  const pgDb = await openTestDatabase({ prefix: 'fork_mig_pools' })
  t.after(() => pgDb.close())
  verifyLegacyCodexPools(pgDb.db)
})
