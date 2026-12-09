import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { withTransaction } from '../../db/database.mjs'
import { SettingsRepo } from '../../db/repos/settings-repo.mjs'
import { getVm } from '../../vm/vm-registry.mjs'
import { isCodexVm } from '../../vm/vm-kind.mjs'
import { resolveSlotState } from '../../pool/schedule-state.mjs'
import { readPoolLayout } from './pool-transfer.mjs'
import { TestAutoSchedule } from './auto-schedule.mjs'
import { answerSample, DEFAULT_RULE, evaluateRule, normalizeRule, TestReportError } from './rules.mjs'

export const REPORT_LIMIT_PER_VM = 30
const TEXT_LIMIT = 2000
const ruleKey = (vmId) => `fork_test_rule:${vmId}`

function numberOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function decode(row) {
  if (!row) return null
  try {
    return { id: row.id, ...JSON.parse(row.record_json) }
  } catch (error) {
    throw new Error(`测试记录 ${row.id} 的持久化数据无法解析`, { cause: error })
  }
}

function summary(record) {
  const { request, rule, evaluation, text, ...rest } = record
  return { ...rest, rule_enabled: rule.enabled, reason: evaluation.reason, text_preview: text?.slice(0, 160) || null }
}

function sha256Hex(s) {
  return createHash('sha256').update(s).digest('hex')
}

function applyForkMigrations(db, migrationsDir) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    name TEXT,
    checksum TEXT,
    applied_at TEXT
  )`)
  const files = fs.existsSync(migrationsDir)
    ? fs
        .readdirSync(migrationsDir)
        .filter((f) => /^\d+.*\.sql$/.test(f))
        .sort()
    : []
  const appliedRows = db.prepare('SELECT version, checksum FROM schema_migrations').all()
  const applied = new Map(appliedRows.map((r) => [String(r.version), String(r.checksum || '')]))
  const insert = db.prepare('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)')
  for (const file of files) {
    const version = file.split('_')[0]
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8')
    const lf = sql.replace(/\r\n/g, '\n')
    const canonical = sha256Hex(lf)
    const variants = new Set([sha256Hex(sql), canonical, sha256Hex(lf.replace(/\n/g, '\r\n'))])
    if (applied.has(version)) {
      const stored = applied.get(version)
      if (stored && !variants.has(stored)) {
        throw new Error(`migration checksum mismatch for ${file}: applied=${stored} current=${canonical}`)
      }
      if (stored !== canonical) {
        db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?').run(canonical, version)
      }
      continue
    }
    withTransaction(db, () => {
      db.exec(sql)
      insert.run(version, file, canonical, new Date().toISOString())
    })
  }
}

export class TestReports {
  constructor({
    db,
    projectRoot,
    vm = (id) => getVm(projectRoot, id),
    now = () => Date.now(),
    schedule = null,
    stagger = null,
    routing,
    onPoolsChanged,
  }) {
    const migrationsDir = fileURLToPath(
      new URL(db?.engine === 'postgres' ? './pg-migrations/' : './migrations/', import.meta.url),
    )
    applyForkMigrations(db, migrationsDir)
    this.db = db
    this.settings = new SettingsRepo(db)
    this.vm = vm
    this.now = now
    this.schedule = schedule
    this.stagger = stagger
    this.auto = new TestAutoSchedule({
      settings: this.settings,
      projectRoot,
      vm,
      rule: (id) => this.rule(id),
      now,
      stagger,
      routing,
      onPoolsChanged,
    })
    this.insert = db.prepare(
      'INSERT INTO fork_test_reports (vm_id, source, model, verdict, started_at, record_json) VALUES (?, ?, ?, ?, ?, ?)',
    )
    this.prune = db.prepare(
      'DELETE FROM fork_test_reports WHERE vm_id = ? AND id NOT IN (SELECT id FROM fork_test_reports WHERE vm_id = ? ORDER BY started_at DESC, id DESC LIMIT ?)',
    )
  }

  rule(vmId) {
    return this.settings.get(ruleKey(vmId), DEFAULT_RULE)
  }

  saveRule(vmIds, input) {
    const rule = normalizeRule(input)
    withTransaction(this.db, () => {
      for (const id of vmIds) {
        this.settings.set(ruleKey(id), rule)
        this.auto.sync(id)
      }
    })
    return rule
  }

  begin(vmId, source, params) {
    const vm = this.vm(vmId)
    if (!vm) throw new TestReportError('vm not found', 404)
    const ruleOverride =
      params?.rule_override && typeof params.rule_override === 'object' && params.rule_override.enabled === true
        ? {
            enabled: true,
            contains: Array.isArray(params.rule_override.contains) ? [...params.rule_override.contains] : [],
            mode: params.rule_override.mode === 'any' ? 'any' : 'all',
            when_unmatched: params.rule_override.when_unmatched === 'pending' ? 'pending' : 'fail',
            ...(params.rule_override.match_scope === 'last_line' ? { match_scope: 'last_line' } : {}),
            revision: params.rule_override.revision ?? null,
            ...(params.rule_override.source ? { source: String(params.rule_override.source) } : {}),
          }
        : null
    return {
      run_id: randomUUID(),
      auto_generation: source === 'scheduled' ? this.auto.capture(vmId) : null,
      vm_id: vmId,
      vm_name: vm.name || vmId,
      platform: isCodexVm(vm) ? 'openai' : 'anthropic',
      source,
      started_at: new Date(this.now()).toISOString(),
      model: String(params.model || '').slice(0, 200),
      request: {
        prompt: String(params.prompt || '').slice(0, 16000),
        prompt_truncated: String(params.prompt || '').length > 16000,
        max_tokens: params.max_tokens == null ? null : numberOrNull(Number(params.max_tokens)),
        reasoning_effort: params.reasoning_effort == null ? null : String(params.reasoning_effort).slice(0, 64),
        ...(params?.prompt_meta && typeof params.prompt_meta === 'object'
          ? {
              prompt_mode: String(params.prompt_meta.mode || ''),
              ...(params.prompt_meta.family ? { prompt_family: String(params.prompt_meta.family) } : {}),
            }
          : {}),
      },
      rule: ruleOverride || structuredClone(this.rule(vmId)),
    }
  }

  finish(context, result) {
    // A removed slot must not be resurrected by a late manual test.
    if (!context || !this.vm(context.vm_id)) return null
    const existingSql =
      this.db?.engine === 'postgres'
        ? "SELECT id, record_json FROM fork_test_reports WHERE vm_id = ? AND (record_json::jsonb ->> 'run_id') = ?"
        : "SELECT id, record_json FROM fork_test_reports WHERE vm_id = ? AND json_extract(record_json, '$.run_id') = ?"
    const existing = this.db.prepare(existingSql).get(context.vm_id, context.run_id)
    if (existing) return decode(existing)
    const { auto_generation, ...snapshot } = context
    const ok = result?.ok === true
    const sample = answerSample(result)
    const evaluation = evaluateRule(context.rule, sample, ok)
    const usage = result?.usage
    const record = {
      ...snapshot,
      model: String(result?.model || context.model).slice(0, 200),
      request: {
        ...context.request,
        prompt: String(result?.prompt ?? context.request.prompt).slice(0, 16000),
        prompt_truncated:
          result?.prompt == null ? context.request.prompt_truncated : String(result.prompt).length > 16000,
        max_tokens: numberOrNull(result?.max_tokens) ?? context.request.max_tokens,
      },
      ok,
      duration_ms: numberOrNull(result?.duration_ms) ?? Math.max(0, this.now() - Date.parse(context.started_at)),
      status: result?.status ?? null,
      stop_reason: result?.stop_reason ?? null,
      input_tokens: numberOrNull(usage?.input_tokens),
      output_tokens: numberOrNull(usage?.output_tokens),
      cache_read_tokens: numberOrNull(usage?.cache_read_input_tokens ?? usage?.input_tokens_details?.cached_tokens),
      error: ok ? null : String(result?.error?.message || result?.error?.code || 'test failed').slice(0, 300),
      text: ok ? sample.text.slice(0, TEXT_LIMIT) || null : null,
      text_truncated: ok && sample.text.length > TEXT_LIMIT,
      sample_complete: sample.complete,
      evaluation,
      verdict: evaluation.verdict,
    }
    const saved = withTransaction(this.db, () => {
      const inserted = this.insert.run(
        record.vm_id,
        record.source,
        record.model,
        record.verdict,
        record.started_at,
        JSON.stringify(record),
      )
      record.id = Number(inserted.lastInsertRowid)
      record.automation = this.auto.consume(record, auto_generation)
      this.db
        .prepare('UPDATE fork_test_reports SET record_json = ? WHERE id = ?')
        .run(JSON.stringify(record), record.id)
      this.prune.run(record.vm_id, record.vm_id, REPORT_LIMIT_PER_VM)
      return record
    })
    const action = this.auto.applyPending(record.vm_id)
    if (saved.automation.action && action?.report_id === saved.id) {
      if (action.target_pool_name) {
        saved.automation.target_pool_name = action.target_pool_name
        saved.automation.original_pools = action.original_pools
        saved.automation.missing_pools = action.missing_pools
      }
      saved.automation.action_status = action.kind === 'manual_pool_change' ? 'skipped' : action.status
      saved.automation.action_error = this.auto.view(record.vm_id).action_error
      this.db.prepare('UPDATE fork_test_reports SET record_json = ? WHERE id = ?').run(JSON.stringify(saved), saved.id)
    }
    return saved
  }

  recordSkip(vmId, source, params = {}, gate = null, nowOverride = null) {
    const vm = this.vm(vmId)
    if (!vm) return null
    const atMs = Number.isFinite(nowOverride) ? nowOverride : this.now()
    const reason = String(gate?.reason || 'admission_blocked').slice(0, 120)
    const text = String(gate?.text || reason || '不满足测试准入条件，已跳过').slice(0, 300)
    const ruleSnapshot = structuredClone(this.rule(vmId))
    const record = {
      run_id: randomUUID(),
      vm_id: vmId,
      vm_name: vm.name || vmId,
      platform: isCodexVm(vm) ? 'openai' : 'anthropic',
      source: source === 'manual' ? 'manual' : 'scheduled',
      started_at: new Date(atMs).toISOString(),
      model: String(params?.model || '').slice(0, 200),
      request: {
        prompt: String(params?.prompt || '').slice(0, 16000),
        prompt_truncated: String(params?.prompt || '').length > 16000,
        max_tokens: params?.max_tokens == null ? null : numberOrNull(Number(params.max_tokens)),
        reasoning_effort: params?.reasoning_effort == null ? null : String(params.reasoning_effort).slice(0, 64),
        ...(params?.prompt_meta && typeof params.prompt_meta === 'object'
          ? {
              prompt_mode: String(params.prompt_meta.mode || ''),
              ...(params.prompt_meta.family ? { prompt_family: String(params.prompt_meta.family) } : {}),
            }
          : {}),
      },
      rule: ruleSnapshot,
      ok: false,
      skipped: true,
      skip_reason: reason,
      skip_text: text,
      duration_ms: 0,
      status: null,
      stop_reason: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      error: null,
      text: null,
      text_truncated: false,
      sample_complete: false,
      evaluation: { verdict: 'skipped', reason: 'skipped', matched: [], missing: [] },
      verdict: 'skipped',
      automation: { participating: false, reason: 'skipped', action: null },
    }
    withTransaction(this.db, () => {
      const inserted = this.insert.run(
        record.vm_id,
        record.source,
        record.model,
        record.verdict,
        record.started_at,
        JSON.stringify(record),
      )
      record.id = Number(inserted.lastInsertRowid)
      this.db
        .prepare('UPDATE fork_test_reports SET record_json = ? WHERE id = ?')
        .run(JSON.stringify(record), record.id)
      this.prune.run(record.vm_id, record.vm_id, REPORT_LIMIT_PER_VM)
    })
    return record
  }

  list(vmIds, { vm_id, source, verdict, model, limit = 50, offset = 0 } = {}) {
    limit = Number(limit)
    offset = Number(offset)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new TestReportError('分页须为 limit 1–100，offset 非负整数')
    }
    if (source && !['manual', 'scheduled'].includes(source)) throw new TestReportError('测试来源无效')
    if (verdict && !['pass', 'pending', 'fail', 'skipped'].includes(verdict)) throw new TestReportError('判定无效')
    if (vm_id) vmIds = vmIds.filter((id) => id === vm_id)
    if (!vmIds.length) return { items: [], total: 0, limit, offset }
    const predicates = [`vm_id IN (${vmIds.map(() => '?').join(',')})`]
    const values = [...vmIds]
    for (const [key, value] of Object.entries({ source, verdict, model })) {
      if (value) {
        predicates.push(`${key} = ?`)
        values.push(value)
      }
    }
    const where = predicates.join(' AND ')
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM fork_test_reports WHERE ${where}`).get(...values).n
    const rows = this.db
      .prepare(
        `SELECT id, record_json FROM fork_test_reports WHERE ${where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...values, limit, offset)
    return { items: rows.map((row) => summary(decode(row))), total, limit, offset }
  }

  detail(vmIds, id) {
    if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) throw new TestReportError('记录不存在', 404)
    const row = this.db.prepare('SELECT id, vm_id, record_json FROM fork_test_reports WHERE id = ?').get(Number(id))
    return row && vmIds.includes(row.vm_id) ? decode(row) : null
  }

  overview(vms) {
    if (!vms.length) return []
    const histories = new Map(vms.map((vm) => [vm.id, []]))
    const rows = this.db
      .prepare(
        `SELECT id, vm_id, record_json FROM fork_test_reports
       WHERE vm_id IN (${vms.map(() => '?').join(',')}) ORDER BY started_at DESC, id DESC`,
      )
      .all(...vms.map((vm) => vm.id))
    for (const row of rows) histories.get(row.vm_id).push(decode(row))
    const layout = readPoolLayout(
      this.db,
      vms.map((vm) => vm.id),
    )
    return vms.map((vm) => {
      const records = histories.get(vm.id).slice(0, REPORT_LIMIT_PER_VM)
      const raw = this.vm(vm.id) || vm
      const schedule = this.schedule?.(vm.id)
      const staggerStatus = this.stagger?.slotStatus?.(vm.id, raw) || null
      const scheduling = vm.schedule_state ? vm : resolveSlotState({ vm: raw })
      const testScheduleEnabled =
        staggerStatus?.managed === true || schedule?.enabled === true || this.auto.plan(vm.id)?.enabled === true
      return {
        vm_id: vm.id,
        vm_name: vm.name || vm.id,
        platform: isCodexVm(vm) ? 'openai' : 'anthropic',
        scheduling: {
          availability_state:
            scheduling.availability_state ??
            (scheduling.schedule_state === 'off' || scheduling.schedule_state === 'unschedulable'
              ? 'unavailable'
              : 'available'),
          restricted: scheduling.restricted ?? scheduling.schedule_state === 'restricted',
          restrict_reasons: scheduling.restrict_reasons || [],
          unavailable_reasons: scheduling.unavailable_reasons || [],
          schedule_state: scheduling.schedule_state,
          restriction_reason: scheduling.restriction_reason,
          restriction_text: scheduling.restriction_text,
          restriction_until: scheduling.restriction_until,
          unschedulable_text: scheduling.unschedulable_text,
          schedule_off: raw.schedule_off === true,
          schedulable: raw.schedulable !== false,
          status: raw.status || null,
        },
        automatic: this.auto.view(vm.id, layout),
        test_schedule: staggerStatus?.managed
          ? {
              enabled: true,
              managed_by: 'stagger',
              next_run_at: staggerStatus.next_run_at || schedule?.next_run_at || null,
              parse_error: false,
            }
          : schedule
            ? { enabled: schedule.enabled, next_run_at: schedule.next_run_at, parse_error: schedule.parse_error }
            : { enabled: testScheduleEnabled, next_run_at: null },
        stagger: staggerStatus,
        latest: records[0] ? summary(records[0]) : null,
        history: records.map(
          ({ id, started_at, ok, verdict, rule, source, automation, skipped, skip_reason, skip_text }) => ({
            id,
            started_at,
            ok,
            verdict,
            rule_enabled: rule.enabled,
            source,
            participating: automation?.participating === true,
            ...(skipped
              ? {
                  skipped: true,
                  skip_reason: skip_reason || null,
                  skip_text: skip_text || null,
                }
              : {}),
          }),
        ),
      }
    })
  }

  remove(vmId, { slotDeleted = false } = {}) {
    if (slotDeleted) {
      this.db.prepare('DELETE FROM fork_test_reports WHERE vm_id = ?').run(vmId)
      this.settings.remove(ruleKey(vmId))
      this.auto.remove(vmId)
    } else {
      this.db.prepare("DELETE FROM fork_test_reports WHERE vm_id = ? AND source = 'scheduled'").run(vmId)
      this.auto.sync(vmId)
    }
  }
}

export async function runReportedTest(reports, vmId, params, run) {
  const context = reports?.begin(vmId, 'manual', params)
  let result
  try {
    result = await run()
  } catch (error) {
    reports?.finish(context, { ok: false, error })
    throw error
  }
  reports?.finish(context, result)
  return result
}
