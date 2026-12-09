import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Pause, Play } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { SCHEDULER_POOLS_KEY } from '@/features/pools/queries'
import { vmQueryOptions, vmsListQueryOptions } from '@/features/vm/queries'
import { REPORT_API, REPORT_KEY, type SlotHistory } from './types'

export function ScheduleActions({
  row,
  canMovePool = false,
}: {
  row: SlotHistory
  canMovePool?: boolean
}) {
  const qc = useQueryClient()
  const refresh = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: REPORT_KEY }),
      qc.invalidateQueries({ queryKey: SCHEDULER_POOLS_KEY }),
      qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
      qc.invalidateQueries({ queryKey: vmQueryOptions(row.vm_id).queryKey }),
      qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
    ])
  }
  const manualOffMutation = useMutation({
    mutationFn: () =>
      api<{ schedulable: boolean }>(
        `/api/panel/vms/${encodeURIComponent(row.vm_id)}/schedulable`,
        {
          method: 'POST',
          body: JSON.stringify({ schedulable: false }),
        }
      ),
    onSuccess: async () => {
      toast.success('已人工关闭调度；在途请求不会被中断')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const release = useMutation({
    mutationFn: (mode?: 'restore' | 'keep_pool') =>
      api(`${REPORT_API}/auto-schedule/release`, {
        method: 'POST',
        body: JSON.stringify({ vm_id: row.vm_id, mode }),
      }),
    onSuccess: async (_, mode) => {
      toast.success(
        mode === 'keep_pool'
          ? '已留在降智分组，转人工管理'
          : mode === 'restore'
            ? '已处理分组恢复'
            : '已解除测试停调；人工关闭、凭证和其他限制保持不变'
      )
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const manualOff =
    row.scheduling.schedule_off || row.scheduling.schedule_state === 'off'
  if (manualOff) return null
  if (row.automatic.transferred && canMovePool)
    return (
      <div className='flex flex-wrap items-center gap-2'>
        <Button
          size='sm'
          variant='outline'
          disabled={release.isPending}
          onClick={() => release.mutate('restore')}
        >
          移回原分组
        </Button>
        <Button
          size='sm'
          variant='ghost'
          disabled={release.isPending}
          onClick={() => release.mutate('keep_pool')}
        >
          留在降智分组
        </Button>
      </div>
    )
  if (!row.automatic.paused) return null
  const busy = manualOffMutation.isPending || release.isPending
  return (
    <div className='flex flex-wrap items-center gap-2'>
      <Button
        size='sm'
        variant='outline'
        disabled={busy}
        loading={release.isPending}
        onClick={() => release.mutate(undefined)}
        aria-label={`解除 ${row.vm_name} 的测试停调`}
      >
        <Play />
        解除停调
      </Button>
      <Button
        size='sm'
        variant='ghost'
        disabled={busy}
        loading={manualOffMutation.isPending}
        onClick={() => manualOffMutation.mutate()}
        aria-label={`将 ${row.vm_name} 转为人工关闭`}
      >
        <Pause />
        转人工关闭
      </Button>
    </div>
  )
}
