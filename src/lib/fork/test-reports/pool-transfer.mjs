import { randomUUID } from 'node:crypto'
import { evaluatePoolMemberConflicts } from '../../admin/scheduler-pools-routes.mjs'
import { isCodexVm } from '../../vm/vm-kind.mjs'

const nodeType = (vm) => (isCodexVm(vm) ? 'codex_vm' : 'claude_vm')

export function targetProblem(pool, vm) {
  if (!pool) return '降智目标分组不存在，请重新选择'
  if (!pool.enabled) return '降智目标分组已停用'
  if (!['mixed', isCodexVm(vm) ? 'openai' : 'anthropic'].includes(pool.provider_scope))
    return '降智目标分组与槽位平台不兼容'
  return null
}

// Share one snapshot across the rows of the report overview.
export function readPoolLayout(db, ids) {
  const pools = new Map()
  const nodes = new Map()
  try {
    for (const row of db
      .prepare(`SELECT id, name, slug, provider_scope, pool_role, enabled, exclusive_members,
        system_prompt_mode FROM scheduler_pools ORDER BY sort_order, name, id`)
      .all()) {
      pools.set(row.id, { ...row, enabled: !!Number(row.enabled), exclusive_members: !!Number(row.exclusive_members) })
    }
    if (ids.length && pools.size) {
      const rows = db
        .prepare(`SELECT * FROM scheduler_pool_members WHERE node_id IN (${ids.map(() => '?').join(',')})
        ORDER BY pool_id`)
        .all(...ids)
      for (const row of rows) {
        const key = `${row.node_type}:${row.node_id}`
        if (!nodes.has(key)) nodes.set(key, [])
        nodes.get(key).push({ ...row, enabled: !!Number(row.enabled), pool_name: pools.get(row.pool_id)?.name })
      }
    }
  } catch (e) {
    // Legacy SQLite fixtures initialize only settings and reports.
    if (db.engine === 'postgres' || !/no such table: scheduler_pools\b/.test(e.message)) throw e
  }
  return { pools, members: (vm) => nodes.get(`${nodeType(vm)}:${vm.id}`) || [] }
}

export function transferView(transfer, pools) {
  const before = [...transfer.original_memberships]
  if (transfer.target_membership_before) before.push(transfer.target_membership_before)
  return {
    ...transfer,
    target_pool_name: pools.get(transfer.target_pool_id)?.name ?? transfer.target_pool_name,
    original_pools: before.map((m) => ({
      id: m.pool_id,
      name: pools.get(m.pool_id)?.name ?? m.pool_name,
      exists: pools.has(m.pool_id),
    })),
  }
}

export function manuallyChanged(layout, vm, transfer) {
  const rows = layout.members(vm)
  if (!layout.pools.has(transfer.target_pool_id) || rows.length !== 1 || rows[0].pool_id !== transfer.target_pool_id)
    return true
  // Pool editors may rewrite timestamps even when editing a different node.
  const applied = transfer.applied_membership
  return (
    !!applied &&
    ['enabled', 'member_role', 'member_order', 'weight_tier_override', 'sub_weight_override'].some(
      (field) => applied[field] !== rows[0][field],
    )
  )
}

function writeMember(db, m, at) {
  db.prepare(`INSERT INTO scheduler_pool_members (pool_id, node_type, node_id, enabled, member_role,
      weight_tier_override, sub_weight_override, member_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    m.pool_id,
    m.node_type,
    m.node_id,
    Number(m.enabled),
    m.member_role,
    m.weight_tier_override,
    m.sub_weight_override,
    m.member_order,
    m.created_at,
    at,
  )
}

// Caller owns the transaction, including the settings row containing the recovery snapshot.
export function changePoolMemberships(db, vm, intent, transfer, routing, at) {
  const layout = readPoolLayout(db, [vm.id])
  const before = layout.members(vm)
  let after
  let missing = []
  if (intent.kind === 'transfer_pool') {
    const target = layout.pools.get(intent.target_pool_id)
    const problem = targetProblem(target, vm)
    if (problem) throw new Error(problem)
    const existing = before.find((m) => m.pool_id === target.id)
    transfer = {
      token: randomUUID(),
      at,
      report_id: intent.report_id,
      policy_revision: intent.policy_revision,
      outcome: intent.outcome,
      threshold: intent.threshold,
      node_type: nodeType(vm),
      target_pool_id: target.id,
      target_pool_name: target.name,
      original_memberships: before.filter((m) => m !== existing),
      had_target_membership: !!existing,
      target_membership_before: existing ?? null,
    }
    const order =
      existing?.member_order ??
      db
        .prepare('SELECT COALESCE(MAX(member_order), -1) + 1 AS n FROM scheduler_pool_members WHERE pool_id = ?')
        .get(target.id).n
    after = [
      {
        pool_id: target.id,
        node_id: vm.id,
        node_type: nodeType(vm),
        enabled: true,
        member_role: 'active',
        weight_tier_override: existing?.weight_tier_override ?? null,
        sub_weight_override: existing?.sub_weight_override ?? null,
        member_order: order,
        created_at: existing?.created_at ?? at,
      },
    ]
    transfer.applied_membership = after[0]
  } else {
    if (!transfer || transfer.token !== intent.expected_token) throw new Error('分组转移状态已变化，请刷新后重试')
    if (manuallyChanged(layout, vm, transfer)) return { manual: true }
    const originals = [...transfer.original_memberships]
    if (transfer.target_membership_before) originals.push(transfer.target_membership_before)
    after = originals.filter((m) => layout.pools.has(m.pool_id))
    missing = originals.filter((m) => !layout.pools.has(m.pool_id)).map((m) => m.pool_name)
  }
  // The conflict evaluator only compares other holders of this same node.
  const finalPools = after.map((m) => ({ ...layout.pools.get(m.pool_id), members: [m] }))
  const vmById = new Map([[vm.id, vm]])
  for (const pool of finalPools) {
    evaluatePoolMemberConflicts({
      targetPool: pool,
      members: pool.members,
      allPools: finalPools,
      vmById,
      routing,
    })
  }
  db.prepare('DELETE FROM scheduler_pool_members WHERE node_type = ? AND node_id = ?').run(nodeType(vm), vm.id)
  for (const member of after) writeMember(db, member, at)
  for (const id of new Set([...before, ...after].map((m) => m.pool_id))) {
    db.prepare('UPDATE scheduler_pools SET config_version = config_version + 1, updated_at = ? WHERE id = ?').run(
      at,
      id,
    )
  }
  const { target_pool_name, original_pools } = transferView(transfer, layout.pools)
  return {
    transfer: intent.kind === 'transfer_pool' ? transfer : null,
    evidence: { target_pool_name, original_pools, missing_pools: missing },
  }
}
