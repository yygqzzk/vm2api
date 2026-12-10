import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { fmtExpiresAt } from '@/lib/format'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { QueryGate } from '@/components/query-gate'
import { SCHEDULER_POOLS_KEY } from '@/features/pools/queries'
import {
  PAUSE_OUTCOMES,
  REPORT_API,
  REPORT_KEY,
  type AutoPolicy,
  type AutoSchedule,
  type PauseOutcome,
  type PoolOption,
  type SlotOption,
  type TestScheduleSummary,
} from './types'

type Payload = {
  pools: PoolOption[]
  can_move_pool: boolean
  automatic: AutoSchedule
  rule_enabled: boolean
  test_schedule: TestScheduleSummary
}
const defaults: AutoPolicy = {
  enabled: false,
  action_mode: 'pause',
  degraded_pool_id: null,
  pause_on: ['pending'],
  pause_after: 3,
  resume_enabled: true,
  resume_after: 2,
  revision: null,
}

export function policyFormError(
  policy: AutoPolicy,
  targets: number,
  ready: boolean,
  pools: PoolOption[] = []
) {
  if (!targets) return '请选择至少一个槽位'
  if (!policy.pause_on.length) return '请选择至少一个停调条件'
  if (
    ![policy.pause_after, policy.resume_after].every(
      (n) => Number.isSafeInteger(n) && n >= 1
    )
  )
    return '连续次数须为正整数'
  if (
    policy.action_mode === 'move_pool' &&
    policy.enabled &&
    !pools.some((p) => p.id === policy.degraded_pool_id && p.enabled)
  )
    return '请选择已启用且平台兼容的降智目标分组'
  if (policy.enabled && !ready)
    return '请先启用定时测试，并配置所选条件需要的内容判定规则'
  return null
}

export function AutoScheduleEditor({
  vmId,
  vms,
  initialIds,
  onClose,
  onSavingChange,
}: {
  vmId: string
  vms: SlotOption[]
  initialIds?: string[]
  onClose: () => void
  onSavingChange?: (saving: boolean) => void
}) {
  const qc = useQueryClient()
  const base = useRef<AutoPolicy | null>(null)
  const loaded = useRef(false)
  const query = useQuery({
    queryKey: [...REPORT_KEY, 'auto-schedule', vmId],
    queryFn: ({ signal }) =>
      api<Payload>(
        `${REPORT_API}/auto-schedule?vm_id=${encodeURIComponent(vmId)}`,
        { signal }
      ),
    refetchInterval: 30_000,
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
  })
  const [policy, setPolicy] = useState<AutoPolicy>(defaults)
  const [targets, setTargets] = useState(initialIds || [vmId])
  const [pausedAction, setPausedAction] = useState<
    'manual' | 'release' | 'keep_pool' | 'restore_pool' | null
  >(null)
  const [confirming, setConfirming] = useState(false)
  const stale =
    loaded.current &&
    !!query.data &&
    base.current?.revision !== query.data.automatic.policy.revision
  const adopt = (value: AutoPolicy) => {
    base.current = value
    setPolicy({ ...value, pause_on: [...value.pause_on] })
    setConfirming(false)
    setPausedAction(null)
  }
  useEffect(() => {
    if (!query.data || query.isFetching || loaded.current) return
    loaded.current = true
    adopt(query.data.automatic.policy)
  }, [query.data, query.isFetching])
  const data = query.data
  const ready =
    !targets.includes(vmId) ||
    !!(
      data?.test_schedule.enabled &&
      (policy.pause_on.includes('error') || data.rule_enabled)
    )
  const move = policy.action_mode === 'move_pool'
  const platforms = targets.map((id) => vms.find((v) => v.id === id)?.platform)
  const pools = (data?.pools ?? []).filter(
    (pool) =>
      pool.provider_scope === 'mixed' ||
      platforms.every((platform) => platform === pool.provider_scope)
  )
  const imagePool =
    move &&
    pools.some(
      (p) => p.id === policy.degraded_pool_id && p.pool_role === 'image_only'
    )
  const error = policyFormError(policy, targets.length, ready, pools)
  const readOnly =
    !data?.can_move_pool &&
    (base.current?.action_mode === 'move_pool' ||
      targets.some((id) => vms.find((vm) => vm.id === id)?.auto_transferred))
  const transferredTargets = targets.filter((id) => {
    const vm = vms.find((v) => v.id === id)
    const transferred =
      id === vmId ? data?.automatic.transferred : vm?.auto_transferred
    const target =
      id === vmId
        ? data?.automatic.pool_transfer?.target_pool_id
        : vm?.degraded_pool_id
    return (
      transferred &&
      (!policy.enabled || !move || target !== policy.degraded_pool_id)
    )
  })
  const needsPoolChoice = transferredTargets.length > 0
  const pausedTargets = targets.filter((id) =>
    id === vmId
      ? data?.automatic.paused || data?.automatic.pending_action === 'hold'
      : vms.find((vm) => vm.id === id)?.auto_paused
  )
  const mixedIsolation =
    pausedTargets.length > 0 &&
    targets.some((id) =>
      id === vmId
        ? data?.automatic.transferred
        : vms.find((v) => v.id === id)?.auto_transferred
    )
  const needsPausedChoice =
    (!policy.enabled || move) && pausedTargets.length > 0
  const save = useMutation({
    onMutate: () => onSavingChange?.(true),
    onSettled: () => onSavingChange?.(false),
    mutationFn: () =>
      api<{
        updated: number
        action_errors: { id: string; message: string }[]
      }>(`${REPORT_API}/auto-schedule`, {
        method: 'PUT',
        body: JSON.stringify({
          vm_ids: targets,
          policy,
          paused_action:
            needsPausedChoice || needsPoolChoice ? pausedAction : null,
        }),
      }),
    onSuccess: (saved) => {
      void qc.invalidateQueries({ queryKey: SCHEDULER_POOLS_KEY })
      void qc.invalidateQueries({ queryKey: REPORT_KEY })
      void qc.invalidateQueries({ queryKey: ['panel', 'vms'] })
      void qc.invalidateQueries({ queryKey: ['panel', 'vm'] })
      void qc.invalidateQueries({ queryKey: ['panel', 'dashboard'] })
      if (saved.action_errors.length) {
        toast.warning(
          `策略已保存，但 ${saved.action_errors.length} 个槽位的调度动作未完成：${saved.action_errors[0].message}`
        )
      } else
        toast.success(
          `已保存 ${saved.updated} 个槽位的自动调度策略，从新测试开始计数`
        )
      onClose()
    },
    onError: (reason: Error) => {
      setConfirming(false)
      toast.error(reason.message)
    },
  })
  const busy = save.isPending || readOnly
  const patch = (change: Partial<AutoPolicy>) => {
    setPausedAction(null)
    setPolicy((previous) => ({ ...previous, ...change }))
    setConfirming(false)
  }
  return (
    <QueryGate
      loading={query.isLoading || (!loaded.current && query.isFetching)}
      error={query.error}
      skeleton={<p className='text-sm text-muted-foreground'>读取自动策略…</p>}
    >
      <div className='space-y-5'>
        {stale ? (
          <div
            className='rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-amber-700 dark:text-amber-400'
            role='alert'
          >
            此策略已在别处修改，请载入最新配置后继续。
            <Button
              size='sm'
              variant='ghost'
              onClick={() => data && adopt(data.automatic.policy)}
            >
              载入最新
            </Button>
          </div>
        ) : null}
        <div className='flex items-center justify-between gap-3 rounded-xl border bg-muted/30 p-4'>
          <div className='space-y-1'>
            <Label htmlFor='test-auto-enabled'>启用自动调度策略</Label>
            <p className='text-xs text-muted-foreground'>
              仅影响本槽位的新定时测试，默认不接管现有调度。
            </p>
          </div>
          <Switch
            id='test-auto-enabled'
            checked={policy.enabled}
            disabled={busy}
            onCheckedChange={(enabled) => patch({ enabled })}
          />
        </div>
        {readOnly && <p role='status'>分组转移策略由管理员管理。</p>}
        {data?.can_move_pool && (
          <fieldset disabled={busy} className='space-y-3 rounded-xl border p-4'>
            <legend className='px-1 text-sm font-medium'>触发动作</legend>
            <div className='flex flex-wrap gap-4'>
              {(['pause', 'move_pool'] as const).map((mode) => (
                <label key={mode} className='flex items-center gap-2 text-sm'>
                  <input
                    type='radio'
                    name='auto-action-mode'
                    checked={policy.action_mode === mode}
                    onChange={() =>
                      patch({ action_mode: mode, degraded_pool_id: null })
                    }
                  />
                  {mode === 'pause' ? '停止调度' : '移入降智分组'}
                </label>
              ))}
            </div>
            {move && (
              <>
                <label className='block text-sm' htmlFor='auto-target-pool'>
                  降智目标分组池{policy.enabled ? '（必选）' : ''}
                </label>
                <select
                  id='auto-target-pool'
                  name='degraded_pool_id'
                  className='w-full rounded-md border bg-background p-2 text-sm'
                  required={policy.enabled}
                  value={
                    pools.some((p) => p.id === policy.degraded_pool_id)
                      ? (policy.degraded_pool_id ?? '')
                      : ''
                  }
                  onChange={(e) => {
                    const target = pools.find((p) => p.id === e.target.value)
                    patch({
                      degraded_pool_id: target?.id ?? null,
                      ...(target?.pool_role === 'image_only'
                        ? {
                            pause_on: ['fail'],
                            pause_after: 1,
                            resume_enabled: true,
                            resume_after: 1,
                          }
                        : {}),
                    })
                  }}
                >
                  <option value=''>请选择分组池</option>
                  {pools.map((p) => (
                    <option key={p.id} value={p.id} disabled={!p.enabled}>
                      {p.name} ·{' '}
                      {p.provider_scope === 'mixed'
                        ? '混合'
                        : p.provider_scope === 'openai'
                          ? 'Codex'
                          : 'Claude'}
                      {p.pool_role === 'image_only'
                        ? ' · 生图专用'
                        : p.pool_role === 'downgrade'
                          ? ' · 降级池'
                          : ''}
                      {p.enabled ? '' : ' · 已停用'}
                    </option>
                  ))}
                </select>
                {!pools.some((p) => p.enabled) && (
                  <p className='text-sm'>
                    没有适用于所有已选槽位的分组。
                    <a className='underline' href='/pools'>
                      前往分组池创建
                    </a>
                  </p>
                )}
                <p className='text-xs text-muted-foreground'>
                  {imagePool
                    ? '一次内容不通过即移入生图池，定时复测通过一次即恢复原分组。'
                    : '移组后槽位保持可调度，定时复测继续。未绑定分组的密钥仍可能使用该槽位。'}
                </p>
              </>
            )}
          </fieldset>
        )}
        <fieldset
          className='space-y-3 rounded-xl border p-4'
          disabled={busy || imagePool}
        >
          <legend className='px-1 text-sm font-medium'>
            {move ? '移入条件' : '停止调度'}
          </legend>
          <div className='flex flex-wrap items-center gap-2 text-sm'>
            <span>当连续</span>
            <Input
              aria-label={move ? '移入分组的连续次数' : '停止调度的连续次数'}
              className='w-24 tabular-nums'
              type='number'
              min={1}
              step={1}
              value={Number.isNaN(policy.pause_after) ? '' : policy.pause_after}
              onChange={(event) =>
                patch({ pause_after: event.target.valueAsNumber })
              }
            />
            <span>次结果命中以下任一条件</span>
          </div>
          <div className='flex flex-wrap gap-4'>
            {(Object.entries(PAUSE_OUTCOMES) as [PauseOutcome, string][]).map(
              ([value, label]) => (
                <label key={value} className='flex items-center gap-2 text-sm'>
                  <Checkbox
                    checked={policy.pause_on.includes(value)}
                    onCheckedChange={(checked) =>
                      patch({
                        pause_on:
                          checked === true
                            ? [...policy.pause_on, value]
                            : policy.pause_on.filter((item) => item !== value),
                      })
                    }
                  />
                  {label}
                </label>
              )
            )}
          </div>
          <p className='text-xs text-muted-foreground'>
            其他定时结果会中断计数。勾选多个条件时，按命中任意条件的连续次数计数。
          </p>
        </fieldset>
        <div className='space-y-3 rounded-xl border p-4'>
          <div className='flex items-center justify-between'>
            <Label htmlFor='test-auto-resume'>自动恢复</Label>
            <Switch
              id='test-auto-resume'
              checked={policy.resume_enabled}
              disabled={busy || imagePool}
              onCheckedChange={(resume_enabled) => patch({ resume_enabled })}
            />
          </div>
          <div className='flex flex-wrap items-center gap-2 text-sm'>
            <span>{move ? '移入降智分组后，连续' : '自动停调后，连续'}</span>
            <Input
              aria-label='恢复调度的连续成功次数'
              className='w-24 tabular-nums'
              type='number'
              min={1}
              step={1}
              disabled={!policy.resume_enabled || busy || imagePool}
              value={
                Number.isNaN(policy.resume_after) ? '' : policy.resume_after
              }
              onChange={(event) =>
                patch({ resume_after: event.target.valueAsNumber })
              }
            />
            <span>{move ? '次成功后移回原分组' : '次成功后解除测试停调'}</span>
          </div>
          <p className='text-xs text-muted-foreground'>
            成功与绿色色块一致：有判定规则时须匹配通过；未启用规则时按调用成功判断。不会解除人工关闭、凭证故障或其他限制。
          </p>
        </div>
        <div className='space-y-2 rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground'>
          <p>仅定时测试参与 · 连续计数 · 手动测试不推进也不打断计数</p>
          <p>
            {data?.test_schedule.enabled
              ? `下次测试：${data.test_schedule.next_run_at ? fmtExpiresAt(data.test_schedule.next_run_at) : '等待计划'}`
              : '当前尚未启用定时测试，请先到槽位的“测试”页保存并启用计划。'}
          </p>
          <p>
            保存后重新计数，不追溯历史；已触发的停调不会因为修改配置而自动放行。真实复测会消耗账号额度。
          </p>
        </div>
        {vms.length > 1 ? (
          <fieldset disabled={save.isPending} className='space-y-2'>
            <legend className='mb-2 text-sm font-medium'>
              应用槽位 · 已选 {targets.length} 个
            </legend>
            <div className='grid max-h-40 gap-2 overflow-y-auto rounded-lg border p-3 sm:grid-cols-2'>
              {vms.map((vm) => (
                <label
                  key={vm.id}
                  className='flex min-w-0 items-center gap-2 text-sm'
                >
                  <Checkbox
                    checked={targets.includes(vm.id)}
                    onCheckedChange={(checked) => {
                      setPausedAction(null)
                      setTargets((previous) =>
                        checked === true
                          ? [...previous, vm.id]
                          : previous.filter((id) => id !== vm.id)
                      )
                      setConfirming(false)
                    }}
                  />
                  <span className='truncate' title={vm.id}>
                    {vm.name || vm.id}
                    {vm.id === vmId ? '（当前）' : ''}
                  </span>
                </label>
              ))}
            </div>
            <p className='text-xs text-muted-foreground'>
              只复制自动策略，不复制题目、模型、测试时间、运行计数或人工关闭状态。每个目标须满足启用前置条件，否则全部不保存。
            </p>
          </fieldset>
        ) : null}
        {needsPausedChoice ? (
          <fieldset
            disabled={busy}
            className='space-y-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3'
          >
            <legend className='px-1 text-sm font-medium'>
              本次修改涉及 {pausedTargets.length} 个槽位已停调或等待调度动作
            </legend>
            <label className='flex items-center gap-2 text-sm'>
              <input
                type='radio'
                name='auto-disable-action'
                checked={pausedAction === 'manual'}
                onChange={() => setPausedAction('manual')}
              />
              保持关闭，转为人工关闭
            </label>
            <label className='flex items-center gap-2 text-sm'>
              <input
                type='radio'
                name='auto-disable-action'
                checked={pausedAction === 'release'}
                onChange={() => setPausedAction('release')}
              />
              只解除测试停调，保留其他限制
            </label>
          </fieldset>
        ) : null}
        {needsPoolChoice && (
          <fieldset
            disabled={busy}
            className='space-y-2 rounded-lg border p-3 text-sm'
          >
            <legend>处理 {transferredTargets.length} 个已移组槽位</legend>
            {(['restore_pool', 'keep_pool'] as const).map((action) => (
              <label key={action} className='flex items-center gap-2'>
                <input
                  type='radio'
                  name='pool-disposition'
                  checked={pausedAction === action}
                  onChange={() => setPausedAction(action)}
                />
                {action === 'restore_pool'
                  ? '立即移回原分组'
                  : '保留在降智分组，转为人工管理'}
              </label>
            ))}
          </fieldset>
        )}
        {mixedIsolation && (
          <p role='status'>同时包含停调和已移组槽位，请分批处理。</p>
        )}
        {confirming ? (
          <div
            className='space-y-2 rounded-lg border border-amber-500/30 p-3 text-sm'
            role='alert'
          >
            <p>即将覆盖 {targets.length} 个槽位的自动策略并重新计数：</p>
            <p className='text-xs break-words text-muted-foreground'>
              {targets
                .map((id) => vms.find((vm) => vm.id === id)?.name || id)
                .join('、')}
            </p>
            <p>
              {policy.enabled
                ? `连续 ${policy.pause_after} 次${policy.pause_on.map((value) => PAUSE_OUTCOMES[value]).join('或')}${move ? '移入降智分组' : '停调'}；${policy.resume_enabled ? `连续成功 ${policy.resume_after} 次恢复` : '仅人工恢复'}。`
                : '停用后不再自动处理新的测试。'}
            </p>
          </div>
        ) : null}
        {error ? (
          <p
            className='text-sm text-amber-700 dark:text-amber-400'
            role='status'
          >
            {error}
          </p>
        ) : null}
        <div className='flex justify-end gap-2 border-t pt-4'>
          <Button variant='outline' onClick={onClose} disabled={save.isPending}>
            取消
          </Button>
          <Button
            loading={save.isPending}
            disabled={
              !data ||
              busy ||
              !!error ||
              stale ||
              mixedIsolation ||
              (needsPausedChoice &&
                !['manual', 'release'].includes(pausedAction ?? '')) ||
              (needsPoolChoice &&
                !['restore_pool', 'keep_pool'].includes(pausedAction ?? ''))
            }
            onClick={() => {
              if (targets.length > 1 && !confirming) setConfirming(true)
              else save.mutate()
            }}
          >
            {confirming ? '确认覆盖并保存' : '保存策略'}
          </Button>
        </div>
      </div>
    </QueryGate>
  )
}
