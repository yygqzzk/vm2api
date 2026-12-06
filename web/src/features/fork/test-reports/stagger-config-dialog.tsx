import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { QueryGate } from '@/components/query-gate'
import {
  REPORT_API,
  REPORT_KEY,
  type PauseOutcome,
  type SlotOption,
  type StaggerConfig,
} from './types'

type StaggerPayload = {
  configs: {
    anthropic: StaggerConfig
    openai: StaggerConfig
  }
  managed_counts: {
    anthropic: number
    openai: number
  }
}

type Platform = 'anthropic' | 'openai'

const DEFAULTS: Record<Platform, { model: string; prompt: string }> = {
  anthropic: { model: 'claude-sonnet-4-6', prompt: '请只回复21' },
  openai: { model: 'gpt-5.4', prompt: '请只回复21' },
}

export function StaggerConfigDialog({
  open,
  onOpenChange,
  vms = [],
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  vms?: SlotOption[]
}) {
  const qc = useQueryClient()
  const [platform, setPlatform] = useState<Platform>('anthropic')
  const query = useQuery({
    queryKey: [...REPORT_KEY, 'stagger'],
    queryFn: ({ signal }) =>
      api<StaggerPayload>(`${REPORT_API}/stagger`, { signal }),
    enabled: open,
    retry: false,
  })

  const [enabled, setEnabled] = useState(false)
  const [windowMinutes, setWindowMinutes] = useState('60')
  const [slotsPerMinute, setSlotsPerMinute] = useState('1')
  const [scope, setScope] = useState<'all' | 'selected'>('all')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [model, setModel] = useState(DEFAULTS.anthropic.model)
  const [prompt, setPrompt] = useState(DEFAULTS.anthropic.prompt)
  const [maxTokens, setMaxTokens] = useState('64')
  const [reasoningEffort, setReasoningEffort] = useState('medium')
  const [skipCooldown, setSkipCooldown] = useState(true)
  const [retestOnRecovery, setRetestOnRecovery] = useState(true)

  const [applyRule, setApplyRule] = useState(true)
  const [ruleEnabled, setRuleEnabled] = useState(true)
  const [ruleContains, setRuleContains] = useState('21')

  const [applyAuto, setApplyAuto] = useState(false)
  const [autoEnabled, setAutoEnabled] = useState(true)
  const [pauseAfter, setPauseAfter] = useState('3')
  const [resumeAfter, setResumeAfter] = useState('2')
  const [clearSlotCron, setClearSlotCron] = useState(true)

  const adopt = (cfg: StaggerConfig, targetPlatform: Platform) => {
    setEnabled(cfg.enabled)
    setWindowMinutes(String(cfg.window_minutes ?? 60))
    setSlotsPerMinute(String(cfg.slots_per_minute ?? 1))
    setScope(cfg.scope === 'selected' ? 'selected' : 'all')
    setSelectedIds(Array.isArray(cfg.vm_ids) ? cfg.vm_ids : [])
    setModel(cfg.model || DEFAULTS[targetPlatform].model)
    setPrompt(cfg.prompt || DEFAULTS[targetPlatform].prompt)
    setMaxTokens(cfg.max_tokens == null ? '64' : String(cfg.max_tokens))
    setReasoningEffort(cfg.reasoning_effort || 'medium')
    setSkipCooldown(cfg.skip_cooldown !== false)
    setRetestOnRecovery(cfg.retest_on_recovery !== false)
  }

  useEffect(() => {
    if (!open || !query.data?.configs) return
    adopt(query.data.configs[platform], platform)
  }, [open, platform, query.data])

  const platformVms = vms.filter((vm) =>
    platform === 'openai' ? vm.platform === 'openai' : vm.platform !== 'openai'
  )

  const save = useMutation({
    mutationFn: () => {
      const winMin = Number.parseInt(windowMinutes, 10)
      const perMin = Number.parseInt(slotsPerMinute, 10)
      const tokensNum = maxTokens.trim() ? Number.parseInt(maxTokens, 10) : null
      const keywords = ruleContains
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)

      const payload: Record<string, unknown> = {
        platform,
        config: {
          enabled,
          platform,
          window_minutes: Number.isFinite(winMin) ? winMin : 60,
          slots_per_minute: Number.isFinite(perMin) ? perMin : 1,
          scope,
          vm_ids: scope === 'selected' ? selectedIds : [],
          model: model.trim(),
          prompt: prompt.trim(),
          max_tokens: tokensNum,
          reasoning_effort: platform === 'openai' ? reasoningEffort : null,
          skip_cooldown: skipCooldown,
          retest_on_recovery: retestOnRecovery,
        },
        clear_slot_cron: clearSlotCron,
      }

      if (applyRule) {
        payload.rule = {
          enabled: ruleEnabled,
          mode: 'all',
          when_unmatched: 'pending',
          contains: keywords,
        }
      }

      if (applyAuto) {
        const pAfter = Number.parseInt(pauseAfter, 10)
        const rAfter = Number.parseInt(resumeAfter, 10)
        payload.policy = {
          enabled: autoEnabled,
          pause_on: ['pending', 'fail', 'error'] as PauseOutcome[],
          pause_after: Number.isFinite(pAfter) && pAfter > 0 ? pAfter : 3,
          resume_enabled: true,
          resume_after: Number.isFinite(rAfter) && rAfter > 0 ? rAfter : 2,
        }
      }

      return api<{ updated: number; cleared_slot_crons: number }>(
        `${REPORT_API}/stagger`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        }
      )
    },
    onSuccess: (data) => {
      toast.success(
        `已保存${platform === 'openai' ? ' GPT' : ' Claude'} 错峰定时测试（覆盖 ${data.updated} 个槽${data.cleared_slot_crons ? `，已关闭 ${data.cleared_slot_crons} 个旧普通定时` : ''}）`
      )
      void qc.invalidateQueries({ queryKey: REPORT_KEY })
      onOpenChange(false)
    },
    onError: (err: Error) => toast.error(err.message),
  })

  const validationError = (() => {
    const win = Number.parseInt(windowMinutes, 10)
    const rate = Number.parseInt(slotsPerMinute, 10)
    if (!Number.isInteger(win) || win < 1 || win > 1440)
      return '错峰周期须为 1–1440 分钟'
    if (!Number.isInteger(rate) || rate < 1 || rate > 50)
      return '每分钟测槽数须为 1–50 个'
    if (enabled && (!model.trim() || !prompt.trim()))
      return '请填写测试模型与测试 Prompt'
    if (enabled && scope === 'selected' && !selectedIds.length)
      return '选择指定槽位时至少勾选 1 个槽位'
    if (applyRule && ruleEnabled && !ruleContains.trim())
      return '启用关键字判定规则时请填写期望关键字（例如 21）'
    return null
  })()

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!save.isPending) onOpenChange(next)
      }}
    >
      <DialogContent className='max-h-[90vh] overflow-y-auto sm:max-w-2xl'>
        <DialogHeader>
          <DialogTitle>错峰定时测试</DialogTitle>
          <DialogDescription>
            在设定周期内每分钟轮询少量槽位（如 60 分钟内每分钟测 1
            个槽），命中关键字即判绿通过：正常槽位保持调度并清零异常计数，测试自动停调槽位累计成功次数并在达标后自动恢复；冷却或额度受限槽自动跳过，恢复后再带随机抖动补测。
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={platform}
          onValueChange={(value) => setPlatform(value as Platform)}
        >
          <TabsList className='w-full'>
            <TabsTrigger value='anthropic' disabled={save.isPending}>
              Claude 槽位
            </TabsTrigger>
            <TabsTrigger value='openai' disabled={save.isPending}>
              GPT / Codex 槽位
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <QueryGate
          loading={query.isLoading}
          error={query.error}
          skeleton={
            <p className='text-sm text-muted-foreground'>加载错峰配置…</p>
          }
        >
          <div className='space-y-4'>
            <div className='flex items-center justify-between rounded-lg border px-3 py-2.5'>
              <div>
                <Label htmlFor='stagger-enabled'>启用本平台错峰定时测试</Label>
                <p className='text-xs text-muted-foreground'>
                  启用后将接管范围内部署了普通定时测试的槽位，避免并发扎堆测试。
                </p>
              </div>
              <Switch
                id='stagger-enabled'
                checked={enabled}
                onCheckedChange={setEnabled}
              />
            </div>

            <div className='grid grid-cols-2 gap-3'>
              <div className='space-y-1.5'>
                <Label htmlFor='stagger-window'>错峰周期（分钟）</Label>
                <Input
                  id='stagger-window'
                  type='number'
                  min={1}
                  max={1440}
                  value={windowMinutes}
                  onChange={(e) => setWindowMinutes(e.target.value)}
                />
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='stagger-rate'>每分钟测试槽数</Label>
                <Input
                  id='stagger-rate'
                  type='number'
                  min={1}
                  max={50}
                  value={slotsPerMinute}
                  onChange={(e) => setSlotsPerMinute(e.target.value)}
                />
              </div>
            </div>

            <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
              <div className='space-y-1.5'>
                <Label htmlFor='stagger-model'>测试模型</Label>
                <Input
                  id='stagger-model'
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={DEFAULTS[platform].model}
                />
              </div>
              <div className='grid grid-cols-2 gap-2'>
                <div className='space-y-1.5'>
                  <Label htmlFor='stagger-tokens'>max_tokens</Label>
                  <Input
                    id='stagger-tokens'
                    type='number'
                    min={1}
                    max={16384}
                    value={maxTokens}
                    onChange={(e) => setMaxTokens(e.target.value)}
                  />
                </div>
                {platform === 'openai' ? (
                  <div className='space-y-1.5'>
                    <Label>推理强度</Label>
                    <Select
                      value={reasoningEffort}
                      onValueChange={setReasoningEffort}
                    >
                      <SelectTrigger aria-label='推理强度'>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value='low'>low</SelectItem>
                        <SelectItem value='medium'>medium</SelectItem>
                        <SelectItem value='high'>high</SelectItem>
                        <SelectItem value='xhigh'>xhigh</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
              </div>
            </div>

            <div className='space-y-1.5'>
              <Label htmlFor='stagger-prompt'>测试题目（Prompt）</Label>
              <Textarea
                id='stagger-prompt'
                rows={2}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </div>

            <div className='space-y-2 rounded-lg border p-3'>
              <div className='flex items-center justify-between'>
                <Label>
                  生效槽位范围（{platformVms.length} 个可见同平台槽）
                </Label>
                <Select
                  value={scope}
                  onValueChange={(val) => setScope(val as 'all' | 'selected')}
                >
                  <SelectTrigger className='w-40' aria-label='生效范围'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='all'>全部同平台槽</SelectItem>
                    <SelectItem value='selected'>仅指定槽位</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {scope === 'selected' ? (
                <div className='grid max-h-36 grid-cols-2 gap-2 overflow-y-auto pt-1 sm:grid-cols-3'>
                  {platformVms.map((vm) => (
                    <label
                      key={vm.id}
                      className='flex items-center gap-2 truncate text-xs'
                    >
                      <Checkbox
                        checked={selectedIds.includes(vm.id)}
                        onCheckedChange={(checked) =>
                          setSelectedIds((prev) =>
                            checked === true
                              ? [...new Set([...prev, vm.id])]
                              : prev.filter((id) => id !== vm.id)
                          )
                        }
                      />
                      <span className='truncate'>{vm.name || vm.id}</span>
                    </label>
                  ))}
                </div>
              ) : null}
            </div>

            <div className='space-y-2 rounded-lg border p-3'>
              <label className='flex items-center justify-between text-sm'>
                <span>冷却与额度受限时跳过测试（不计失败、不耗额度）</span>
                <Switch
                  checked={skipCooldown}
                  onCheckedChange={setSkipCooldown}
                />
              </label>
              <label className='flex items-center justify-between text-sm'>
                <span>
                  冷却恢复后自动补测（5–30s 错峰抖动，Codex 优先零 Token 查额）
                </span>
                <Switch
                  checked={retestOnRecovery}
                  onCheckedChange={setRetestOnRecovery}
                />
              </label>
            </div>

            <div className='space-y-2 rounded-lg border p-3'>
              <label className='flex items-center justify-between text-sm font-medium'>
                <span>同步下发关键字判定规则（如 21）</span>
                <Switch checked={applyRule} onCheckedChange={setApplyRule} />
              </label>
              {applyRule ? (
                <div className='space-y-2 pt-1'>
                  <div className='flex items-center justify-between text-xs'>
                    <span className='text-muted-foreground'>
                      正常槽位命中关键字即通过且清零异常计数；自动停调槽位命中后累计成功以触发自动恢复
                    </span>
                    <Switch
                      checked={ruleEnabled}
                      onCheckedChange={setRuleEnabled}
                    />
                  </div>
                  {ruleEnabled ? (
                    <Input
                      aria-label='期望关键字'
                      value={ruleContains}
                      onChange={(e) => setRuleContains(e.target.value)}
                      placeholder='21'
                    />
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className='space-y-2 rounded-lg border p-3'>
              <label className='flex items-center justify-between text-sm font-medium'>
                <span>同步更新自动调度策略</span>
                <Switch checked={applyAuto} onCheckedChange={setApplyAuto} />
              </label>
              {applyAuto ? (
                <div className='grid grid-cols-3 gap-2 pt-1 text-xs'>
                  <div className='flex items-center justify-between'>
                    <span>启用自动停调</span>
                    <Switch
                      checked={autoEnabled}
                      onCheckedChange={setAutoEnabled}
                    />
                  </div>
                  <div className='space-y-1'>
                    <Label htmlFor='stagger-pause-after'>连续失败停调</Label>
                    <Input
                      id='stagger-pause-after'
                      type='number'
                      min={1}
                      value={pauseAfter}
                      onChange={(e) => setPauseAfter(e.target.value)}
                    />
                  </div>
                  <div className='space-y-1'>
                    <Label htmlFor='stagger-resume-after'>连续成功恢复</Label>
                    <Input
                      id='stagger-resume-after'
                      type='number'
                      min={1}
                      value={resumeAfter}
                      onChange={(e) => setResumeAfter(e.target.value)}
                    />
                  </div>
                </div>
              ) : null}
              <label className='flex items-center gap-2 pt-1 text-xs text-muted-foreground'>
                <Checkbox
                  checked={clearSlotCron}
                  onCheckedChange={(v) => setClearSlotCron(v === true)}
                />
                <span>
                  同时关闭范围内部署的旧单槽普通定时测试（保留 preheat
                  续热与自动续窗）
                </span>
              </label>
            </div>

            {validationError ? (
              <p className='text-sm text-destructive' role='alert'>
                {validationError}
              </p>
            ) : null}
          </div>
        </QueryGate>

        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => onOpenChange(false)}
            disabled={save.isPending}
          >
            取消
          </Button>
          <Button
            onClick={() => save.mutate()}
            disabled={!query.data || !!validationError || save.isPending}
            loading={save.isPending}
          >
            保存错峰配置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
