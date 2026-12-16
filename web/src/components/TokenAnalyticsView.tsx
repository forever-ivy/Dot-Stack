import React, { useState } from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { RefreshCw, Zap, Database, Activity, ShieldCheck, AlertTriangle } from 'lucide-react'
import { formatCompactNumber } from '@/lib/utils'

export interface TimelineBucket {
  ts: number
  label: string
  turns: number
  cached_input: number
  uncached_input: number
  visible_output: number
  reasoning_output: number
  output_and_reasoning: number
  total: number
  delegate_tokens: number
  v1_tokens: number
}

export interface EffortStat {
  effort: string
  turns: number
  totalTokens: number
  cachedInputTokens: number
  uncachedInputTokens: number
  outputAndReasoningTokens: number
  sharePct: number
}

export interface RecentTurn {
  key: string
  at: string
  channel: 'delegate' | 'v1'
  model: string
  requestedModel: string
  downgraded: boolean
  effort: string
  durationMs: number
  inputTokens: number
  cachedInputTokens: number
  uncachedInputTokens: number
  outputTokens: number
  visibleOutputTokens?: number
  reasoningTokens: number
  totalTokens: number
}

export interface AnalyticsPayload {
  window: '5h' | '24h' | '7d' | 'all'
  updated_at: string
  kpis: {
    turns: number
    delegate_turns: number
    v1_turns: number
    total_tokens: number
    input_tokens: number
    cached_input_tokens: number
    uncached_input_tokens: number
    output_tokens: number
    visible_output_tokens: number
    reasoning_tokens: number
    cache_hit_rate: number
    concurrent_jobs?: number
    unattributable_turns?: number
    unattributable_tokens?: number
    delta_saved_kb: number
    delta_hits: number
    delegate_tokens: number
    v1_tokens: number
    downgrade_count: number
    avg_duration_sec: number
  }
  rolling_5h: {
    turns: number
    delegate_turns: number
    v1_turns: number
    total_tokens: number
    weighted_load: number
  }
  timeline: TimelineBucket[]
  by_effort: EffortStat[]
  by_model: { model: string; turns: number; totalTokens: number; downgraded: boolean }[]
  recent_turns: RecentTurn[]
}

function DonutChart({
  segments,
  centerTop,
  centerBottom,
}: {
  segments: { label: string; value: number; color: string }[]
  centerTop: string
  centerBottom: string
}) {
  const total = segments.reduce((acc, s) => acc + s.value, 0)
  const radius = 50
  const circumference = 2 * Math.PI * radius
  let cumulative = 0

  return (
    <div className="flex flex-col sm:flex-row items-center gap-5">
      <div className="relative h-32 w-32 shrink-0">
        <svg viewBox="0 0 128 128" className="h-full w-full -rotate-90">
          <circle
            cx="64"
            cy="64"
            r={radius}
            fill="none"
            stroke="var(--secondary)"
            strokeWidth="14"
          />
          {total > 0 &&
            segments.map((seg, idx) => {
              if (seg.value <= 0) return null
              const frac = seg.value / total
              const dash = frac * circumference
              const offset = -cumulative * circumference
              cumulative += frac
              return (
                <circle
                  key={idx}
                  cx="64"
                  cy="64"
                  r={radius}
                  fill="none"
                  stroke={seg.color}
                  strokeWidth="14"
                  strokeDasharray={`${dash} ${circumference}`}
                  strokeDashoffset={offset}
                  className="transition-all duration-300"
                />
              )
            })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="font-mono text-[16px] font-semibold tabular-nums leading-tight">
            {centerTop}
          </span>
          <span className="text-[12px] text-[var(--muted-foreground)]">{centerBottom}</span>
        </div>
      </div>

      <div className="flex-1 w-full space-y-2">
        {segments.map((seg, idx) => {
          const pct = total > 0 ? Math.round((seg.value / total) * 1000) / 10 : 0
          return (
            <div key={idx} className="flex items-center justify-between gap-2 text-[13px]">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-xs"
                  style={{ backgroundColor: seg.color }}
                />
                <span className="truncate text-[var(--muted-foreground)]">{seg.label}</span>
              </div>
              <div className="flex items-center gap-2 font-mono tabular-nums">
                <span className="font-medium text-[var(--foreground)]">
                  {formatCompactNumber(seg.value)}
                </span>
                <span className="w-12 text-right text-[12px] text-[var(--muted-foreground)]">
                  {pct}%
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function StackedTimelineChart({ buckets }: { buckets: TimelineBucket[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const maxTotal = Math.max(1, ...buckets.map(b => b.total))

  const latestNonEmptyIdx = (() => {
    for (let i = buckets.length - 1; i >= 0; i--) {
      if (buckets[i].total > 0) return i
    }
    return Math.max(0, buckets.length - 1)
  })()
  const activeIdx = hoverIdx !== null ? hoverIdx : latestNonEmptyIdx
  const active = buckets[activeIdx] || null

  const activeInput = active ? active.cached_input + active.uncached_input : 0
  const activeHitRate = activeInput > 0 ? Math.round((active!.cached_input / activeInput) * 100) : 0
  const tickStep = Math.max(2, Math.ceil(buckets.length / 4))

  return (
    <div className="space-y-3">
      {/* Interactive Inspector Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--background)] px-3.5 py-2.5 text-[12.5px]">
        {active && active.total > 0 ? (
          <>
            <div className="flex items-center gap-2">
              <span className="font-mono font-semibold text-[var(--foreground)]">{active.label}</span>
              <Badge variant="secondary" className="font-mono text-[12px]">
                {active.turns} 轮 · 共 {formatCompactNumber(active.total)}
              </Badge>
              {activeInput > 0 && (
                <span className="font-mono text-[12px] text-emerald-600 dark:text-emerald-400">
                  缓存 {activeHitRate}%
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
              <span className="flex items-center gap-1.5 text-[var(--muted-foreground)]">
                <span className="h-2.5 w-2.5 rounded-xs bg-[var(--chart-cached)]" />
                缓存 {formatCompactNumber(active.cached_input)}
              </span>
              <span className="flex items-center gap-1.5 text-[var(--muted-foreground)]">
                <span className="h-2.5 w-2.5 rounded-xs bg-[var(--chart-uncached)]" />
                新输入 {formatCompactNumber(active.uncached_input)}
              </span>
              <span className="flex items-center gap-1.5 text-[var(--foreground)]">
                <span className="h-2.5 w-2.5 rounded-xs bg-[var(--chart-emerald)]" />
                文本 {formatCompactNumber(active.visible_output)}
              </span>
              <span className="flex items-center gap-1.5 text-[var(--foreground)] font-medium">
                <span className="h-2.5 w-2.5 rounded-xs bg-[var(--chart-output)]" />
                推理 {formatCompactNumber(active.reasoning_output)}
              </span>
            </div>
          </>
        ) : (
          <span className="text-[var(--muted-foreground)]">该时间段暂无 Token 调用记录</span>
        )}
      </div>

      {/* Responsive Stacked Bar Chart */}
      <div className="relative h-48 w-full select-none">
        {/* Horizontal dashed reference lines */}
        <div className="pointer-events-none absolute inset-0 flex flex-col justify-between pb-6">
          <div className="flex items-center justify-between border-b border-dashed border-[var(--border)]/70 pb-0.5">
            <span className="font-mono text-[11.5px] text-[var(--muted-foreground)]">
              {formatCompactNumber(maxTotal)}
            </span>
          </div>
          <div className="flex items-center justify-between border-b border-dashed border-[var(--border)]/50 pb-0.5">
            <span className="font-mono text-[11.5px] text-[var(--muted-foreground)]">
              {formatCompactNumber(Math.round(maxTotal / 2))}
            </span>
          </div>
          <div className="border-b border-[var(--border)]" />
        </div>

        {/* Bars Row */}
        <div
          className="relative z-10 flex h-full items-end gap-[3px] sm:gap-1.5 pt-5 pb-6 pl-10 pr-1"
          onMouseLeave={() => setHoverIdx(null)}
        >
          {buckets.map((b, idx) => {
            const hTotalPct = (b.total / maxTotal) * 100
            const cachedFrac = b.total > 0 ? (b.cached_input / b.total) * 100 : 0
            const uncachedFrac = b.total > 0 ? (b.uncached_input / b.total) * 100 : 0
            const visOutFrac = b.total > 0 ? (b.visible_output / b.total) * 100 : 0
            const reasOutFrac = b.total > 0 ? (b.reasoning_output / b.total) * 100 : 0
            const isSelected = idx === activeIdx
            const showTick =
              idx === 0 ||
              idx === buckets.length - 1 ||
              (idx % tickStep === 0 && buckets.length - 1 - idx >= Math.floor(tickStep / 2))

            return (
              <div
                key={b.ts}
                onMouseEnter={() => setHoverIdx(idx)}
                onClick={() => setHoverIdx(idx)}
                className="group relative flex h-full flex-1 flex-col justify-end items-center cursor-pointer"
              >
                <div
                  className={`w-full max-w-[26px] rounded-t-sm flex flex-col justify-end overflow-hidden transition-opacity ${
                    isSelected ? 'opacity-100 ring-1 ring-[var(--foreground)]/40' : 'opacity-85 group-hover:opacity-100'
                  }`}
                  style={{ height: `${Math.max(b.total > 0 ? 4 : 0, hTotalPct)}%` }}
                >
                  {reasOutFrac > 0 && (
                    <div
                      style={{ height: `${reasOutFrac}%`, backgroundColor: 'var(--chart-output)' }}
                      className="w-full min-h-[2px]"
                    />
                  )}
                  {visOutFrac > 0 && (
                    <div
                      style={{ height: `${visOutFrac}%`, backgroundColor: 'var(--chart-emerald)' }}
                      className="w-full min-h-[2px]"
                    />
                  )}
                  {uncachedFrac > 0 && (
                    <div
                      style={{ height: `${uncachedFrac}%`, backgroundColor: 'var(--chart-uncached)' }}
                      className="w-full min-h-[2px]"
                    />
                  )}
                  {cachedFrac > 0 && (
                    <div
                      style={{ height: `${cachedFrac}%`, backgroundColor: 'var(--chart-cached)' }}
                      className="w-full"
                    />
                  )}
                </div>

                {showTick && (
                  <span className="absolute -bottom-5 font-mono text-[11px] text-[var(--muted-foreground)] whitespace-nowrap">
                    {b.label}
                  </span>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

export function TokenAnalyticsView({
  stats,
  windowKey,
  onWindowChange,
  onRefresh,
  loading,
  liveQuota5h,
  liveQuota7d,
  activeEmail,
}: {
  stats: AnalyticsPayload | null
  windowKey: '5h' | '24h' | '7d' | 'all'
  onWindowChange: (w: '5h' | '24h' | '7d' | 'all') => void
  onRefresh: () => void
  loading: boolean
  liveQuota5h?: number | null
  liveQuota7d?: number | null
  activeEmail?: string | null
}) {
  const k = stats?.kpis
  const r5 = stats?.rolling_5h

  const loadPct =
    liveQuota5h !== undefined && liveQuota5h !== null
      ? Math.min(100, Math.max(0, liveQuota5h))
      : Math.min(100, Math.round(((r5?.weighted_load || 0) / 65) * 100))

  const visibleOut = k?.visible_output_tokens ?? Math.max(0, (k?.output_tokens || 0) - (k?.reasoning_tokens || 0))
  const donutSegments = [
    { label: '缓存命中输入', value: k?.cached_input_tokens || 0, color: 'var(--chart-cached)' },
    { label: '未缓存新输入', value: k?.uncached_input_tokens || 0, color: 'var(--chart-uncached)' },
    { label: '文本生成输出', value: visibleOut, color: 'var(--chart-emerald)' },
    { label: '深度推理思考', value: k?.reasoning_tokens || 0, color: 'var(--chart-output)' },
  ]

  const totalChan = (k?.delegate_tokens || 0) + (k?.v1_tokens || 0)
  const delegatePct = totalChan > 0 ? Math.round(((k?.delegate_tokens || 0) / totalChan) * 1000) / 10 : 100
  const maxEffortTokens = Math.max(1, ...(stats?.by_effort || []).map(e => e.totalTokens))

  return (
    <div className="w-full max-w-4xl mx-auto flex flex-col gap-4">
      {/* Analytics Header & Time Window Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h1 className="text-[18px] font-semibold tracking-tight">Token 与额度统计</h1>
          <p className="text-[13px] text-[var(--muted-foreground)]">
            实时同步上游账本 · 精准拆分缓存命中、新输入、文本与深度推理开销
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Tabs value={windowKey} onValueChange={v => onWindowChange(v as '5h' | '24h' | '7d' | 'all')}>
            <TabsList>
              <TabsTrigger value="5h">5h</TabsTrigger>
              <TabsTrigger value="24h">24h</TabsTrigger>
              <TabsTrigger value="7d">7d</TabsTrigger>
              <TabsTrigger value="all">全部</TabsTrigger>
            </TabsList>
          </Tabs>

          <Button variant="outline" size="icon" onClick={onRefresh} aria-label="刷新统计">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </Button>
        </div>
      </div>

      {/* 4 KPI Metric Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card className="p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-[var(--muted-foreground)]">
            <span className="text-[13px] font-medium">总 Token 消耗</span>
            <Zap className="h-4 w-4" />
          </div>
          <div>
            <div className="font-mono text-[22px] font-semibold tabular-nums tracking-tight">
              {formatCompactNumber(k?.total_tokens)}
            </div>
            <div className="text-[12.5px] text-[var(--muted-foreground)] font-mono tabular-nums">
              {k?.turns || 0} 轮 · 均耗 {k?.avg_duration_sec || 0}s
            </div>
          </div>
        </Card>

        <Card className="p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-[var(--muted-foreground)]">
            <span className="text-[13px] font-medium">Prompt 缓存率</span>
            <Database className="h-4 w-4 text-emerald-500" />
          </div>
          <div>
            <div className="font-mono text-[22px] font-semibold tabular-nums tracking-tight">
              {k?.cache_hit_rate ?? 0}%
            </div>
            <div className="text-[12.5px] text-[var(--muted-foreground)] truncate">
              {k?.delta_saved_kb
                ? `免重传 ${k.delta_saved_kb} KB · 命中 ${formatCompactNumber(k?.cached_input_tokens)}`
                : `命中 ${formatCompactNumber(k?.cached_input_tokens)}`}
            </div>
          </div>
        </Card>

        <Card className="p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-[var(--muted-foreground)]">
            <span className="text-[13px] font-medium">
              {liveQuota5h !== undefined && liveQuota5h !== null ? '当前号官方额度' : '5h 窗口热度'}
            </span>
            <Activity className="h-4 w-4" />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between">
              {liveQuota5h !== undefined && liveQuota5h !== null ? (
                <>
                  <span className="font-mono text-[22px] font-semibold tabular-nums tracking-tight">
                    {liveQuota5h}%{' '}
                    <span className="text-[12px] font-normal text-[var(--muted-foreground)]">5h</span>
                  </span>
                  <span className="font-mono text-[12px] text-[var(--muted-foreground)]">
                    7d {liveQuota7d ?? '-'}%
                  </span>
                </>
              ) : (
                <>
                  <span className="font-mono text-[22px] font-semibold tabular-nums tracking-tight">
                    {r5?.turns || 0}{' '}
                    <span className="text-[12.5px] font-normal text-[var(--muted-foreground)]">轮</span>
                  </span>
                  <span className="font-mono text-[12px] text-[var(--muted-foreground)]">
                    权重 {r5?.weighted_load || 0}
                  </span>
                </>
              )}
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--secondary)]">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${loadPct}%`,
                  backgroundColor: loadPct >= 80 ? 'var(--destructive)' : 'var(--primary)',
                }}
              />
            </div>
            {activeEmail && (
              <div className="truncate font-mono text-[11px] text-[var(--muted-foreground)]">
                {activeEmail}
              </div>
            )}
          </div>
        </Card>

        <Card className="p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-[var(--muted-foreground)]">
            <span className="text-[13px] font-medium">总产出与防降智</span>
            {(k?.downgrade_count || 0) > 0 ? (
              <AlertTriangle className="h-4 w-4 text-[var(--destructive)]" />
            ) : (
              <ShieldCheck className="h-4 w-4 text-emerald-500" />
            )}
          </div>
          <div>
            <div className="font-mono text-[22px] font-semibold tabular-nums tracking-tight">
              {formatCompactNumber(k?.output_tokens || 0)}
            </div>
            <div className="text-[12.5px] text-[var(--muted-foreground)] truncate">
              {(k?.downgrade_count || 0) > 0 ? (
                <span className="text-[var(--destructive)]">检测到 {k?.downgrade_count} 次降级</span>
              ) : (
                <span>推理 {formatCompactNumber(k?.reasoning_tokens || 0)} · 0 降级</span>
              )}
            </div>
          </div>
        </Card>
      </div>

      {/* Main Stacked Timeline Chart */}
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>Token 时序分布</CardTitle>
              <CardDescription>悬停或点击柱体查看各时段缓存命中、新输入与推理明细</CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <StackedTimelineChart buckets={stats?.timeline || []} />
        </CardContent>
      </Card>

      {/* 2-Column Breakdown: Token Donut + Effort Tier Stacked Distribution */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>Token 结构与通道占比</CardTitle>
            <CardDescription>
              Dot Delegate 占比 {delegatePct}%（{k?.delegate_turns || 0} 轮 Delegate / {k?.v1_turns || 0} 轮 v1）
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <DonutChart
              segments={donutSegments}
              centerTop={`${k?.cache_hit_rate ?? 0}%`}
              centerBottom="缓存率"
            />

            {/* Channel split bar */}
            <div className="space-y-1.5 pt-2 border-t border-[var(--border)]">
              <div className="flex items-center justify-between text-[12.5px]">
                <span className="font-medium">Dot Delegate ({formatCompactNumber(k?.delegate_tokens)})</span>
                <span className="text-[var(--muted-foreground)]">
                  /v1 直调 ({formatCompactNumber(k?.v1_tokens)})
                </span>
              </div>
              <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--secondary)]">
                <div
                  className="h-full bg-[var(--chart-emerald)] transition-all"
                  style={{ width: `${delegatePct}%` }}
                />
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle>按 Effort 档位消耗分布</CardTitle>
            <CardDescription>分段展示各档位缓存、新输入与生成占比，日常推荐「自动」</CardDescription>
          </CardHeader>
          <CardContent>
            {(stats?.by_effort || []).length === 0 ? (
              <div className="py-8 text-center text-[13px] text-[var(--muted-foreground)]">暂无数据</div>
            ) : (
              <div className="space-y-3.5">
                {(stats?.by_effort || []).map(item => {
                  const barWidthPct = Math.max(4, (item.totalTokens / maxEffortTokens) * 100)
                  const cachedPart = item.totalTokens > 0 ? (item.cachedInputTokens / item.totalTokens) * 100 : 0
                  const uncachedPart = item.totalTokens > 0 ? (item.uncachedInputTokens / item.totalTokens) * 100 : 0
                  const outPart = item.totalTokens > 0 ? (item.outputAndReasoningTokens / item.totalTokens) * 100 : 0
                  return (
                    <div key={item.effort} className="space-y-1.5">
                      <div className="flex items-center justify-between text-[13px]">
                        <div className="flex items-center gap-2">
                          <Badge variant="secondary" className="font-mono text-[12px]">
                            {item.effort}
                          </Badge>
                          <span className="text-[12.5px] text-[var(--muted-foreground)]">
                            {item.turns} 轮
                          </span>
                        </div>
                        <div className="font-mono text-[12.5px] tabular-nums">
                          <span className="font-medium">{formatCompactNumber(item.totalTokens)}</span>
                          <span className="ml-2 text-[var(--muted-foreground)]">{item.sharePct}%</span>
                        </div>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-[var(--secondary)]">
                        <div
                          className="flex h-full overflow-hidden rounded-full transition-all duration-300"
                          style={{ width: `${barWidthPct}%` }}
                        >
                          {cachedPart > 0 && (
                            <div style={{ width: `${cachedPart}%`, backgroundColor: 'var(--chart-cached)' }} />
                          )}
                          {uncachedPart > 0 && (
                            <div style={{ width: `${uncachedPart}%`, backgroundColor: 'var(--chart-uncached)' }} />
                          )}
                          {outPart > 0 && (
                            <div style={{ width: `${outPart}%`, backgroundColor: 'var(--chart-emerald)' }} />
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Recent Upstream Turns Ledger */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>最近调用明细</CardTitle>
          <CardDescription>最新 {stats?.recent_turns?.length || 0} 条上游完成记录（删除或归档历史任务不影响账本统计）</CardDescription>
        </CardHeader>
        <CardContent>
          {(stats?.recent_turns || []).length === 0 ? (
            <div className="py-6 text-center text-[13px] text-[var(--muted-foreground)]">暂无记录</div>
          ) : (
            <div className="w-full overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--background)]">
              <table className="w-full border-collapse text-left text-[12.5px]">
                <thead>
                  <tr className="border-b border-[var(--border)] bg-[var(--secondary)] text-[var(--muted-foreground)]">
                    <th className="px-3 py-2 font-medium">时间</th>
                    <th className="px-3 py-2 font-medium">通道</th>
                    <th className="px-3 py-2 font-medium">模型 / 档位</th>
                    <th className="px-3 py-2 font-medium text-right">输入 (缓存率)</th>
                    <th className="px-3 py-2 font-medium text-right">输出 (推理)</th>
                    <th className="px-3 py-2 font-medium text-right">总计</th>
                    <th className="px-3 py-2 font-medium text-right">耗时</th>
                  </tr>
                </thead>
                <tbody>
                  {(stats?.recent_turns || []).map(t => {
                    const hitPct =
                      t.inputTokens > 0 ? Math.round((t.cachedInputTokens / t.inputTokens) * 100) : 0
                    const d = new Date(t.at)
                    const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(
                      d.getMinutes()
                    ).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
                    return (
                      <tr
                        key={t.key}
                        className="border-t border-[var(--border)] hover:bg-[var(--secondary)]/50"
                      >
                        <td className="px-3 py-2 font-mono tabular-nums text-[var(--muted-foreground)] whitespace-nowrap">
                          {timeStr}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <Badge
                            variant={t.channel === 'delegate' ? 'emerald' : 'outline'}
                            className="font-mono text-[11.5px]"
                          >
                            {t.channel === 'delegate' ? 'Delegate' : 'v1'}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[12.5px]">{t.model}</span>
                            {t.downgraded && <Badge variant="destructive">降级</Badge>}
                            <Badge variant="secondary" className="font-mono text-[11.5px]">
                              {t.effort}
                            </Badge>
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                          <span>{formatCompactNumber(t.inputTokens)}</span>
                          <span className="ml-1 text-[var(--muted-foreground)]">({hitPct}%)</span>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                          <span>{formatCompactNumber(t.outputTokens)}</span>
                          {t.reasoningTokens > 0 && (
                            <span className="ml-1 text-[var(--muted-foreground)]">
                              ({formatCompactNumber(t.reasoningTokens)})
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-medium tabular-nums whitespace-nowrap">
                          {formatCompactNumber(t.totalTokens)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-[var(--muted-foreground)] whitespace-nowrap">
                          {(t.durationMs / 1000).toFixed(1)}s
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
