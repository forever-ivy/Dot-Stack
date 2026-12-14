import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { MarkdownView } from '@/components/MarkdownView'
import { TokenAnalyticsView, type AnalyticsPayload } from '@/components/TokenAnalyticsView'
import { cn, formatCompactNumber } from '@/lib/utils'
import {
  PanelLeft,
  Copy,
  Check,
  RotateCcw,
  Plus,
  Trash2,
  Archive,
  ArchiveRestore,
  CheckSquare,
  Paperclip,
  BarChart3,
  Layers,
} from 'lucide-react'

interface SubagentReply {
  role: string
  path?: string
  agent_id?: string
  status?: string
  model?: string
  downgraded?: boolean
  effort?: string
  duration_ms?: number | null
  content: string
}

interface AgentItem {
  id: string
  path?: string
  role?: string
  status: string
  model?: string
  downgraded?: boolean
  effort?: string
  duration_ms?: number | null
}

interface DiffItem {
  name: string
  added: number
  removed: number
  unified_diff: string
}

interface JobDetail {
  job_id: string
  status: 'running' | 'done' | 'error' | 'cancelled' | 'interrupted'
  archived?: boolean
  archived_at?: string | null
  task: string
  prompt: string
  model?: string
  requested_model?: string
  model_downgrade?: {
    downgraded: boolean
    quarantined?: boolean
    recovered?: boolean
    retried?: boolean
    requested_model: string
    to_model?: string
    recovered_from?: string
    effective_models?: string[]
  } | null
  effort?: string
  count?: number
  mode?: string
  preset?: string | null
  strategy?: string
  elapsed_seconds: number
  matched_session_reason?: string | null
  parent_followup?: string | null
  followup?: string | null
  can_apply?: boolean
  can_revert?: boolean
  applied?: { at: string; files: string[] } | null
  reverted?: { at: string; files: string[] } | null
  packing_report?: {
    editable_count?: number
    readonly_count?: number
    bundled_readonly_count?: number
    sent_slots?: number
    total_kb?: number
    delta_saved_kb?: number
    media_probed?: { name: string; ok: boolean }[]
    media_cache_hits?: number
  } | null
  token_usage?: {
    total_tokens: number
    input_tokens: number
    cached_input_tokens: number
    output_tokens: number
    reasoning_tokens: number
    cache_hit_rate: number
    estimated?: boolean
  } | null
  progress?: { ts: string; text: string }[]
  agents?: AgentItem[]
  result?: {
    summary?: string
    consolidated_summary?: string
    subagent_replies?: SubagentReply[]
    diffs?: DiffItem[]
    reused_role_chains?: number
  } | null
  error?: string | null
}

interface JobSummary {
  job_id: string
  status: string
  archived?: boolean
  archived_at?: string | null
  task: string
  effort?: string
  elapsed_seconds: number
}

const STATUS_LABEL: Record<string, string> = {
  running: '进行中',
  done: '已完成',
  error: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}

async function api<T = any>(url: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data as T
}

function StatusDot({ status, size = 'md' }: { status: string; size?: 'sm' | 'md' }) {
  const dim = size === 'sm' ? 'h-1.5 w-1.5' : 'h-2 w-2'
  const isRunning = status === 'running' || status === 'started'
  const isErr = status === 'error' || status === 'offline'
  const isMuted = status === 'cancelled' || status === 'interrupted'
  return (
    <span
      className={cn(
        'inline-block shrink-0 rounded-full',
        dim,
        isRunning && 'bg-[var(--primary)] animate-status-pulse',
        isErr && 'bg-[var(--destructive)]',
        isMuted && 'bg-[var(--muted-foreground)]',
        !isRunning && !isErr && !isMuted && 'bg-[var(--primary)]'
      )}
    />
  )
}

export function App() {
  const [sys, setSys] = useState<any>(null)
  const [settings, setSettings] = useState<any>(null)
  const [jobs, setJobs] = useState<JobSummary[]>([])
  const [filter, setFilter] = useState<string>('all')
  const [batchMode, setBatchMode] = useState<boolean>(false)
  const [batchSelectedIds, setBatchSelectedIds] = useState<Set<string>>(new Set())
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  const [selectedJob, setSelectedJob] = useState<JobDetail | null>(null)

  const [activeView, setActiveView] = useState<'tasks' | 'analytics'>('tasks')
  const [statsWindow, setStatsWindow] = useState<'5h' | '24h' | '7d' | 'all'>('24h')
  const [stats, setStats] = useState<AnalyticsPayload | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [guideOpen, setGuideOpen] = useState(false)
  const [debugOpen, setDebugOpen] = useState(false)

  const [promptExpanded, setPromptExpanded] = useState(false)
  const [promptOverflows, setPromptOverflows] = useState(false)
  const [showRawSummary, setShowRawSummary] = useState(false)
  const [progressExpanded, setProgressExpanded] = useState(false)
  const [autoFollow, setAutoFollow] = useState(true)
  const [toast, setToast] = useState<string | null>(null)
  const [copiedFollowup, setCopiedFollowup] = useState(false)

  // Debug form state
  const [dbgPrompt, setDbgPrompt] = useState('')
  const [dbgCount, setDbgCount] = useState('auto')
  const [dbgEffort, setDbgEffort] = useState('__default__')
  const [dbgMode, setDbgMode] = useState('workspace_write')
  const [dbgStrategy, setDbgStrategy] = useState('auto')
  const [dbgModel, setDbgModel] = useState('gpt-6.3-astra')
  const [dbgSubagents, setDbgSubagents] = useState<{ role: string; effort: string; prompt: string }[]>([])
  const [dbgFiles, setDbgFiles] = useState<{ name: string; content: string }[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [applying, setApplying] = useState(false)

  const promptRef = useRef<HTMLHeadingElement | null>(null)
  const selectedIdRef = useRef<string | null>(null)
  const autoFollowRef = useRef<boolean>(true)
  selectedIdRef.current = selectedJobId
  autoFollowRef.current = autoFollow

  const showToast = useCallback((msg: string) => {
    setToast(msg)
  }, [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 1900)
    return () => clearTimeout(t)
  }, [toast])

  // Automatic system dark-mode synchronization (no manual button)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (dark: boolean) => {
      document.documentElement.classList.toggle('dark', dark)
    }
    apply(mq.matches)
    const handler = (e: MediaQueryListEvent) => apply(e.matches)
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])

  const loadState = useCallback(async () => {
    const data = await api('/api/state')
    setSys(data)
    setSettings(data.settings)
    if (data.settings?.default_model) setDbgModel(data.settings.default_model)
  }, [])

  const loadJobs = useCallback(async () => {
    const data = await api<{ jobs: JobSummary[] }>('/api/jobs?limit=100')
    setJobs(data.jobs || [])
    return data.jobs || []
  }, [])

  const loadStats = useCallback(async (win: '5h' | '24h' | '7d' | 'all' = statsWindow) => {
    setStatsLoading(true)
    try {
      const data = await api<AnalyticsPayload>(`/api/stats?window=${win}`)
      setStats(data)
    } catch {
      // ignore transient errors
    } finally {
      setStatsLoading(false)
    }
  }, [statsWindow])

  const selectJob = useCallback(async (id: string) => {
    setSelectedJobId(id)
    setShowRawSummary(false)
    setPromptExpanded(false)
    setProgressExpanded(false)
    setMobileDrawerOpen(false)
    setActiveView('tasks')
    try {
      const res = await api<{ job: JobDetail }>(`/api/jobs/${encodeURIComponent(id)}`)
      setSelectedJob(res.job)
    } catch (err: any) {
      showToast(err.message)
    }
  }, [showToast])

  // Check if clamped prompt overflows
  useEffect(() => {
    const el = promptRef.current
    if (!el || !selectedJob) {
      setPromptOverflows(false)
      return
    }
    if (promptExpanded) {
      setPromptOverflows(true)
      return
    }
    const check = () => {
      if (promptRef.current) {
        setPromptOverflows(promptRef.current.scrollHeight > promptRef.current.clientHeight + 2)
      }
    }
    const raf = requestAnimationFrame(check)
    return () => cancelAnimationFrame(raf)
  }, [selectedJob?.job_id, selectedJob?.prompt, promptExpanded])

  // Initial load + SSE live stream with coalesced refresh
  useEffect(() => {
    ;(async () => {
      await loadState()
      const list = await loadJobs()
      const firstActive = list.find(j => !j.archived) || list[0]
      if (firstActive) {
        await selectJob(firstActive.job_id)
      }
      loadStats('24h')
    })().catch(err => showToast(err.message))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadStats(statsWindow)
  }, [statsWindow, loadStats])

  useEffect(() => {
    const es = new EventSource('/api/events')
    let timer: ReturnType<typeof setTimeout> | null = null
    let inFlight = false
    let pending = false
    let pendingDetail = false
    let needStats = false

    const flush = async () => {
      if (inFlight) return
      inFlight = true
      try {
        while (pending) {
          const wantDetail = pendingDetail
          const wantStats = needStats
          pending = false
          pendingDetail = false
          needStats = false
          await loadJobs().catch(() => {})
          if (wantDetail && selectedIdRef.current) {
            const target = selectedIdRef.current
            const res = await api<{ job: JobDetail }>(`/api/jobs/${encodeURIComponent(target)}`).catch(() => null)
            if (res?.job && selectedIdRef.current === target) {
              setSelectedJob(res.job)
            }
          }
          if (wantStats) {
            loadStats().catch(() => {})
          }
        }
      } finally {
        inFlight = false
      }
    }

    const schedule = (jobId?: string, immediate = false, refreshStats = false) => {
      pending = true
      if (!jobId || selectedIdRef.current === jobId) pendingDetail = true
      if (refreshStats) needStats = true
      if (immediate) {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        flush()
        return
      }
      if (!timer) {
        timer = setTimeout(() => {
          timer = null
          flush()
        }, 130)
      }
    }

    es.addEventListener('settings_updated', (e: MessageEvent) => {
      try {
        setSettings(JSON.parse(e.data))
      } catch {}
    })

    es.addEventListener('job_created', async (e: MessageEvent) => {
      try {
        const d = JSON.parse(e.data)
        await loadJobs()
        if (autoFollowRef.current || !selectedIdRef.current) {
          await selectJob(d.job_id)
        }
      } catch {}
    })

    for (const ev of ['job_progress', 'job_agent']) {
      es.addEventListener(ev, (e: MessageEvent) => {
        try {
          const d = JSON.parse(e.data)
          schedule(d.job_id, false, false)
        } catch {}
      })
    }

    for (const ev of ['job_done', 'job_error', 'job_cancelled', 'job_applied', 'job_reverted', 'job_updated']) {
      es.addEventListener(ev, (e: MessageEvent) => {
        try {
          const d = JSON.parse(e.data)
          schedule(d.job_id, true, ev === 'job_done')
        } catch {}
      })
    }

    es.addEventListener('job_deleted', async (e: MessageEvent) => {
      try {
        const d = JSON.parse(e.data)
        const list = await loadJobs()
        if (selectedIdRef.current === d.job_id) {
          const next = list.find(j => !j.archived)
          if (next) {
            await selectJob(next.job_id)
          } else {
            setSelectedJobId(null)
            setSelectedJob(null)
          }
        }
      } catch {}
    })

    return () => {
      if (timer) clearTimeout(timer)
      es.close()
    }
  }, [loadJobs, loadStats, selectJob])

  // Live 1s elapsed ticker for running job
  useEffect(() => {
    const iv = setInterval(() => {
      setSelectedJob(prev =>
        prev && prev.status === 'running'
          ? { ...prev, elapsed_seconds: prev.elapsed_seconds + 1 }
          : prev
      )
    }, 1000)
    const stateIv = setInterval(() => {
      loadState().catch(() => {})
    }, 30000)
    return () => {
      clearInterval(iv)
      clearInterval(stateIv)
    }
  }, [loadState])

  const patchSettings = async (patch: Record<string, any>) => {
    try {
      const res = await api<{ settings: any }>('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      })
      setSettings(res.settings)
      showToast('已生效')
    } catch (err: any) {
      showToast(err.message)
    }
  }

  const handleToggleSidebar = () => {
    if (window.matchMedia('(max-width: 900px)').matches) {
      setMobileDrawerOpen(v => !v)
    } else {
      setSidebarCollapsed(v => !v)
    }
  }

  const handleApply = async () => {
    if (!selectedJobId) return
    setApplying(true)
    try {
      const res = await api<{ applied: any[] }>(`/api/jobs/${encodeURIComponent(selectedJobId)}/apply`, {
        method: 'POST',
        body: '{}',
      })
      showToast(`已落盘 ${res.applied.length} 个文件`)
      await selectJob(selectedJobId)
    } catch (err: any) {
      showToast(err.message)
    } finally {
      setApplying(false)
    }
  }

  const handleRevert = async () => {
    if (!selectedJobId) return
    setApplying(true)
    try {
      const res = await api<{ reverted: any[] }>(`/api/jobs/${encodeURIComponent(selectedJobId)}/revert`, {
        method: 'POST',
        body: '{}',
      })
      showToast(`已撤销 ${res.reverted.length} 个文件的落盘`)
      await selectJob(selectedJobId)
    } catch (err: any) {
      showToast(err.message)
    } finally {
      setApplying(false)
    }
  }

  const handleCancel = async () => {
    if (!selectedJobId) return
    try {
      await api(`/api/jobs/${encodeURIComponent(selectedJobId)}/cancel`, { method: 'POST', body: '{}' })
      showToast('已取消')
    } catch (err: any) {
      showToast(err.message)
    }
  }

  const advanceSelectionAfterRemoval = useCallback(
    async (removedIds: Set<string>, nextJobs: JobSummary[], currentFilter: string) => {
      if (!selectedIdRef.current || !removedIds.has(selectedIdRef.current)) return
      const visible = nextJobs.filter(j => {
        if (currentFilter === 'archived') return Boolean(j.archived)
        if (j.archived) return false
        if (currentFilter === 'all') return true
        if (currentFilter === 'error') return ['error', 'cancelled', 'interrupted'].includes(j.status)
        return j.status === currentFilter
      })
      if (visible.length > 0) {
        await selectJob(visible[0].job_id)
      } else {
        setSelectedJobId(null)
        setSelectedJob(null)
      }
    },
    [selectJob]
  )

  const handleArchiveJob = async (jobId: string, archived: boolean, e?: React.MouseEvent) => {
    e?.stopPropagation()
    try {
      await api(`/api/jobs/${encodeURIComponent(jobId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ archived }),
      })
      const list = await loadJobs()
      if ((archived && filter !== 'archived') || (!archived && filter === 'archived')) {
        await advanceSelectionAfterRemoval(new Set([jobId]), list, filter)
      } else if (selectedJobId === jobId) {
        await selectJob(jobId)
      }
      showToast(archived ? '已归档' : '已取消归档')
    } catch (err: any) {
      showToast(err.message)
    }
  }

  const handleDeleteJob = async (jobId: string, e?: React.MouseEvent) => {
    e?.stopPropagation()
    try {
      await api(`/api/jobs/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
      })
      setBatchSelectedIds(prev => {
        if (!prev.has(jobId)) return prev
        const next = new Set(prev)
        next.delete(jobId)
        return next
      })
      const list = await loadJobs()
      await advanceSelectionAfterRemoval(new Set([jobId]), list, filter)
      showToast('已删除')
    } catch (err: any) {
      showToast(err.message)
    }
  }

  const handleBatchAction = async (
    action: 'archive' | 'unarchive' | 'delete',
    opts: { jobIds?: string[]; presetFilter?: 'error' | 'archived' | 'done' } = {}
  ) => {
    try {
      const payload: Record<string, any> = { action }
      if (opts.jobIds && opts.jobIds.length > 0) payload.job_ids = opts.jobIds
      else if (opts.presetFilter) payload.filter = opts.presetFilter
      else return

      const res = await api<{ count: number; affected_ids: string[] }>('/api/jobs/batch', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      const removedSet = new Set(res.affected_ids || [])
      setBatchSelectedIds(new Set())
      if (res.count > 0) setBatchMode(false)
      const list = await loadJobs()
      await advanceSelectionAfterRemoval(removedSet, list, filter)
      const actionLabel = action === 'archive' ? '归档' : action === 'unarchive' ? '恢复' : '删除'
      showToast(`已${actionLabel} ${res.count} 项任务`)
    } catch (err: any) {
      showToast(err.message)
    }
  }

  const handleSubmitDebug = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!dbgPrompt.trim()) return showToast('请输入任务描述')
    setSubmitting(true)
    try {
      const subagents = dbgSubagents
        .filter(s => s.prompt.trim())
        .map(s => ({ role: s.role.trim() || undefined, effort: s.effort, prompt: s.prompt.trim() }))
      const payload: Record<string, any> = {
        prompt: dbgPrompt.trim(),
        mode: dbgMode,
        model: dbgModel,
        strategy: dbgStrategy,
        files: dbgFiles,
      }
      if (dbgCount !== 'auto') payload.count = Number(dbgCount)
      if (dbgEffort !== '__default__') payload.effort = dbgEffort
      if (subagents.length > 0) payload.subagents = subagents

      const res = await api<{ job: JobDetail }>('/api/jobs', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      setDbgPrompt('')
      setDbgSubagents([])
      setDbgFiles([])
      setDebugOpen(false)
      await loadJobs()
      await selectJob(res.job.job_id)
      showToast('已发送')
    } catch (err: any) {
      showToast(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  const handleAddFiles = async (list: FileList | null) => {
    if (!list) return
    const next = [...dbgFiles]
    for (const file of Array.from(list)) {
      if (next.length >= 20) break
      const content = await file.text()
      if (content.includes('\0')) continue
      const cleanName = file.name.replace(/[\\/]/g, '_')
      if (next.some(f => f.name === cleanName)) continue
      next.push({ name: cleanName, content })
    }
    setDbgFiles(next)
  }

  const efforts: string[] = sys?.valid_efforts || ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  const models: string[] = sys?.models || [settings?.default_model || 'gpt-6.3-astra']
  const presets: { name: string; label: string }[] = sys?.presets || []
  const bridgeOk = Boolean(sys?.bridge?.ok)
  const runningCount = jobs.filter(j => j.status === 'running').length
  const maxConc = settings?.max_concurrency ?? 2
  const archivedCount = jobs.filter(j => Boolean(j.archived)).length
  const failedActiveCount = jobs.filter(
    j => !j.archived && ['error', 'cancelled', 'interrupted'].includes(j.status)
  ).length
  const filteredJobs = jobs.filter(j => {
    if (filter === 'archived') return Boolean(j.archived)
    if (j.archived) return false
    if (filter === 'all') return true
    if (filter === 'error') return ['error', 'cancelled', 'interrupted'].includes(j.status)
    return j.status === filter
  })

  // Group [role] prefixed progress notes so each subagent card shows live/pre-abort findings
  const progressByRole = (() => {
    const map = new Map<string, { ts: string; text: string }[]>()
    for (const p of selectedJob?.progress || []) {
      const m = String(p.text || '').match(/^\[([^\]]+)\]\s*([\s\S]+)$/)
      if (m) {
        const key = m[1].trim().toLowerCase()
        const list = map.get(key) || []
        list.push({ ts: p.ts, text: m[2].trim() })
        map.set(key, list)
      }
    }
    return map
  })()

  // Subagent cards assembly (normalizing stranded statuses when job is no longer running)
  const subagentCards = (() => {
    if (!selectedJob) return []
    const jobIsRunning = selectedJob.status === 'running'
    const normalizeCardStatus = (rawStatus?: string) => {
      const s = rawStatus || (jobIsRunning ? 'started' : 'completed')
      if (!jobIsRunning && (s === 'started' || s === 'running')) {
        return selectedJob.status === 'error' ? 'error' : 'interrupted'
      }
      return s
    }
    const findRoleProgress = (roleName?: string, label?: string) => {
      const candidates = [
        roleName,
        label ? label.replace(/^\/root\//, '') : '',
      ]
        .filter(Boolean)
        .map(s => String(s).trim().toLowerCase())
      for (const k of candidates) {
        const hits = progressByRole.get(k)
        if (hits && hits.length > 0) return hits
      }
      return []
    }
    const cards: {
      label: string
      effort?: string
      model?: string
      downgraded?: boolean
      status: string
      duration_ms?: number | null
      content: string | null
      progressNotes: { ts: string; text: string }[]
    }[] = []
    const usedIds = new Set<string>()
    for (const rep of selectedJob.result?.subagent_replies || []) {
      if (rep.agent_id) usedIds.add(rep.agent_id)
      const label = rep.path || `/root/${rep.role || 'subagent'}`
      cards.push({
        label,
        effort: rep.effort || selectedJob.effort,
        model: rep.model,
        downgraded: rep.downgraded,
        status: normalizeCardStatus(rep.status || 'completed'),
        duration_ms: rep.duration_ms,
        content: rep.content,
        progressNotes: findRoleProgress(rep.role, label),
      })
    }
    for (const a of selectedJob.agents || []) {
      if (a.id && usedIds.has(a.id)) continue
      const label = a.path || `/root/${a.role || a.id || 'subagent'}`
      cards.push({
        label,
        effort: a.effort || selectedJob.effort,
        model: a.model,
        downgraded: a.downgraded,
        status: normalizeCardStatus(a.status || 'started'),
        duration_ms: a.duration_ms,
        content: null,
        progressNotes: findRoleProgress(a.role, label),
      })
    }
    return cards
  })()

  const hasConsolidatedBelow = Boolean(
    selectedJob?.result?.consolidated_summary || selectedJob?.result?.summary
  )

  const mcpPort = sys?.mcp_port || 14327
  const relayPrompt = [
    '你与 Dot-Stack（纯 delegate 多子代理大脑）按「你出手眼与验证，Dot 出多脑」协同工作：',
    '',
    '1. 派发前本地取证（≤ 10 秒）：',
    '   - 切勿把大段文件内容塞进 MCP JSON！直接给 `dot_delegate_async` 传本机绝对路径 `workspace_root`，并按需填 `editable_paths`（或 `editable_from_git: true`）、`readonly_paths` / `readonly_globs`（支持目录与 `src/**/*.js` 通配符）、`include_git_diff: true`、`include_repo_map: true`。',
    '   - 若有报错或测试日志，放入 `command_outputs: [{ name, content }]`；音视频传 `media_paths` 自动抽指标（带磁盘缓存秒读）。',
    '2. 单次调用编排（省额度 + 一步等待）：',
    '   - 对同一问题只调用 **1 次** `dot_delegate_async`，传 `wait_seconds: 35`（快任务 1 次调用直接返回结论与 Diff，未完再调 `dot_job(job_id, wait_seconds: 40)`）及稳定的 `session` 名称。',
    '   - 按场景选用预设 `preset`：`code_review` / `bug_hunt` / `media_qc`（单次云端合并多角色，省 50% 额度）/ `implement`（流水线实现+复核）。',
    '   - 面板为「Effort · 自动」时，对简单提取/小改动可传 `effort: "low"` 或 `"medium"` 省额度；面板锁死固定档位时请勿强传高档 `effort`。',
    '3. 安全落盘、一键回滚与验证闭环（最多自动回炉 2 轮）：',
    '   - 审阅 `diffs` 与 `subagent_replies`；合理则调 `dot_apply(job_id)` 原子写盘（自动备份原文件）并立刻跑本机测试。',
    '   - 如需恢复原状，调用 `dot_revert(job_id)` 一键无损还原；遇异常可调 `dot_config({})` 自检上游连通性、额度冷却与模型降级状态。',
  ].join('\n')

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[var(--background)] text-[var(--foreground)]">
      {/* Mobile / Narrow Side-Pane Backdrop */}
      {mobileDrawerOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[2px] min-[901px]:hidden"
          onClick={() => setMobileDrawerOpen(false)}
        />
      )}

      {/* Left History Sidebar */}
      <aside
        className={cn(
          'flex h-full w-64 shrink-0 flex-col justify-between border-r border-[var(--border)] bg-[var(--card)] p-3 transition-transform duration-200',
          'max-[900px]:fixed max-[900px]:inset-y-0 max-[900px]:left-0 max-[900px]:z-50 max-[900px]:w-[min(272px,84vw)]',
          mobileDrawerOpen ? 'max-[900px]:translate-x-0' : 'max-[900px]:-translate-x-full',
          sidebarCollapsed && 'min-[901px]:hidden'
        )}
      >
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex items-center justify-between px-1 pt-0.5">
            <span className="text-[13.5px] font-semibold tracking-tight">Dot-Stack</span>
            <Button variant="ghost" size="icon" onClick={handleToggleSidebar} aria-label="收起侧边栏">
              <PanelLeft className="h-4 w-4" />
            </Button>
          </div>

          <div className="flex items-center justify-between px-1 gap-1">
            <div className="flex items-center gap-1.5">
              <span className="text-[12.5px] font-medium text-[var(--muted-foreground)]">历史任务</span>
              {jobs.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setBatchMode(v => !v)
                    setBatchSelectedIds(new Set())
                  }}
                  className={cn(
                    'rounded-md px-1.5 py-0.5 text-[12px] transition-colors cursor-pointer',
                    batchMode
                      ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-medium'
                      : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]'
                  )}
                >
                  {batchMode ? '完成' : '批量'}
                </button>
              )}
            </div>
            <Select
              value={filter}
              onValueChange={v => {
                setFilter(v)
                setBatchSelectedIds(new Set())
              }}
            >
              <SelectTrigger className="h-7 w-28 border-none bg-transparent px-2 text-[12.5px] text-[var(--muted-foreground)] shadow-none">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部</SelectItem>
                <SelectItem value="running">进行中</SelectItem>
                <SelectItem value="done">已完成</SelectItem>
                <SelectItem value="error">失败</SelectItem>
                <SelectItem value="archived">
                  已归档{archivedCount > 0 ? ` (${archivedCount})` : ''}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {batchMode && filteredJobs.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--background)] px-2 py-1.5 text-[12px]">
              <button
                type="button"
                onClick={() => {
                  const allVisibleIds = filteredJobs.map(j => j.job_id)
                  const allChecked = allVisibleIds.every(id => batchSelectedIds.has(id))
                  setBatchSelectedIds(allChecked ? new Set() : new Set(allVisibleIds))
                }}
                className="inline-flex items-center gap-1 font-medium text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
              >
                <CheckSquare className="h-3.5 w-3.5" />
                {filteredJobs.every(j => batchSelectedIds.has(j.job_id))
                  ? '取消全选'
                  : `全选 (${filteredJobs.length})`}
              </button>

              <div className="flex items-center gap-1">
                {batchSelectedIds.size > 0 ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        handleBatchAction(filter === 'archived' ? 'unarchive' : 'archive', {
                          jobIds: Array.from(batchSelectedIds),
                        })
                      }
                      className="rounded-md bg-[var(--secondary)] px-2 py-0.5 font-medium text-[var(--foreground)] hover:bg-[var(--accent)] cursor-pointer"
                    >
                      {filter === 'archived' ? '恢复' : '归档'} ({batchSelectedIds.size})
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleBatchAction('delete', {
                          jobIds: Array.from(batchSelectedIds),
                        })
                      }
                      className="rounded-md bg-[var(--destructive-soft)] px-2 py-0.5 font-medium text-[var(--destructive-foreground)] cursor-pointer"
                    >
                      删除 ({batchSelectedIds.size})
                    </button>
                  </>
                ) : filter === 'archived' && archivedCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => handleBatchAction('delete', { presetFilter: 'archived' })}
                    className="rounded-md bg-[var(--destructive-soft)] px-2 py-0.5 font-medium text-[var(--destructive-foreground)] cursor-pointer"
                  >
                    清空归档
                  </button>
                ) : failedActiveCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => handleBatchAction('delete', { presetFilter: 'error' })}
                    className="rounded-md bg-[var(--secondary)] px-2 py-0.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
                  >
                    清理失败 ({failedActiveCount})
                  </button>
                ) : null}
              </div>
            </div>
          )}

          <ul className="flex-1 space-y-1 overflow-y-auto pr-0.5">
            {filteredJobs.length === 0 ? (
              <li className="py-8 text-center text-[13px] text-[var(--muted-foreground)]">
                {filter === 'archived' ? '暂无归档任务' : '暂无任务'}
              </li>
            ) : (
              filteredJobs.map(j => {
                const active = activeView === 'tasks' && selectedJobId === j.job_id
                const checked = batchSelectedIds.has(j.job_id)
                return (
                  <li key={j.job_id}>
                    <div
                      onClick={() => {
                        if (batchMode) {
                          setBatchSelectedIds(prev => {
                            const next = new Set(prev)
                            if (next.has(j.job_id)) next.delete(j.job_id)
                            else next.add(j.job_id)
                            return next
                          })
                        } else {
                          selectJob(j.job_id)
                        }
                      }}
                      className={cn(
                        'group flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors cursor-pointer select-none',
                        active && !batchMode
                          ? 'bg-[var(--accent)] font-medium text-[var(--foreground)]'
                          : checked
                          ? 'bg-[var(--secondary)] font-medium text-[var(--foreground)]'
                          : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]'
                      )}
                    >
                      {batchMode ? (
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {}}
                          className="h-3.5 w-3.5 shrink-0 accent-[var(--primary)] cursor-pointer"
                        />
                      ) : (
                        <StatusDot status={j.status} size="sm" />
                      )}
                      <span className="flex-1 truncate">{j.task || '未命名任务'}</span>

                      {!batchMode && (
                        <span
                          className={cn(
                            'flex shrink-0 items-center gap-0.5 transition-opacity',
                            active ? 'opacity-90' : 'opacity-0 group-hover:opacity-100'
                          )}
                        >
                          {j.status !== 'running' && (
                            <button
                              type="button"
                              aria-label={j.archived ? '取消归档' : '归档任务'}
                              onClick={e => handleArchiveJob(j.job_id, !j.archived, e)}
                              className="rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--background)] hover:text-[var(--foreground)] cursor-pointer"
                            >
                              {j.archived ? (
                                <ArchiveRestore className="h-3.5 w-3.5" />
                              ) : (
                                <Archive className="h-3.5 w-3.5" />
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label="删除任务"
                            onClick={e => handleDeleteJob(j.job_id, e)}
                            className="rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--background)] hover:text-[var(--destructive)] cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </span>
                      )}
                    </div>
                  </li>
                )
              })
            )}
          </ul>
        </div>

        <footer className="flex items-center justify-between border-t border-[var(--border)] px-1.5 pt-2.5 text-[12.5px]">
          <div className="flex items-center gap-2">
            <StatusDot status={bridgeOk ? 'done' : 'offline'} size="sm" />
            <span className="font-medium">{bridgeOk ? '在线' : '离线'}</span>
          </div>
          <span className="font-mono text-[var(--muted-foreground)] tabular-nums">
            {runningCount}/{maxConc}
          </span>
        </footer>
      </aside>

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col h-full">
        {/* Adaptive Top Control Bar (2 clean rows on narrow side-pane, 1 row on wide desktop) */}
        <header className="flex flex-col gap-2 border-b border-[var(--border)] bg-[var(--background)] px-3.5 py-2.5 min-[901px]:flex-row min-[901px]:items-center min-[901px]:justify-between min-[901px]:px-6">
          {/* Row 1 on narrow: Sidebar toggle + Status + View Switcher + Actions */}
          <div className="flex items-center justify-between gap-2 min-[901px]:contents">
            <div className="flex items-center gap-2 min-[901px]:order-1">
              <Button
                variant="ghost"
                size="icon"
                onClick={handleToggleSidebar}
                className={cn(!sidebarCollapsed && 'min-[901px]:hidden')}
                aria-label="展开侧边栏"
              >
                <PanelLeft className="h-4 w-4" />
              </Button>

              <div className="flex items-center gap-1.5 px-1 min-[901px]:hidden">
                <StatusDot status={bridgeOk ? 'done' : 'offline'} size="sm" />
                <span className="font-mono text-[12px] text-[var(--muted-foreground)] tabular-nums">
                  {runningCount}/{maxConc}
                </span>
              </div>

              {/* Primary View Switcher: Tasks vs Token Analytics */}
              <Tabs
                value={activeView}
                onValueChange={v => {
                  const next = v as 'tasks' | 'analytics'
                  setActiveView(next)
                  if (next === 'analytics') loadStats()
                }}
              >
                <TabsList className="h-8">
                  <TabsTrigger value="tasks" className="gap-1.5 px-2.5 text-[12.5px]">
                    <Layers className="h-3.5 w-3.5" />
                    任务
                  </TabsTrigger>
                  <TabsTrigger value="analytics" className="gap-1.5 px-2.5 text-[12.5px]">
                    <BarChart3 className="h-3.5 w-3.5" />
                    统计
                    {stats?.kpis?.total_tokens ? (
                      <span className="font-mono text-[11px] text-[var(--muted-foreground)] hidden sm:inline">
                        {formatCompactNumber(stats.kpis.total_tokens)}
                      </span>
                    ) : null}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            <div className="flex items-center gap-1 min-[901px]:order-3">
              <Button variant="ghost" size="sm" onClick={() => setGuideOpen(true)}>
                接入
              </Button>
              <Button
                variant={settingsOpen ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => setSettingsOpen(v => !v)}
              >
                设置
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setDebugOpen(true)}>
                调试
              </Button>
            </div>
          </div>

          {/* Row 2 on narrow / Center on desktop: 3 shadcn Select Pills */}
          {settings && (
            <div className="grid grid-cols-[1.35fr_1fr_0.82fr] gap-1.5 min-[901px]:order-2 min-[901px]:mr-auto min-[901px]:ml-2 min-[901px]:flex min-[901px]:items-center min-[901px]:gap-2">
              <Select
                value={settings.default_effort || 'auto'}
                onValueChange={v => patchSettings({ default_effort: v })}
              >
                <SelectTrigger className="min-[901px]:w-36">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">Effort · 自动</SelectItem>
                  {efforts.map(e => (
                    <SelectItem key={e} value={e}>
                      Effort · {e}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select
                value={String(settings.default_count ?? 'auto')}
                onValueChange={v => patchSettings({ default_count: v === 'auto' ? 'auto' : Number(v) })}
              >
                <SelectTrigger className="min-[901px]:w-28">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">自动代理</SelectItem>
                  <SelectItem value="1">1 代理</SelectItem>
                  <SelectItem value="2">2 代理</SelectItem>
                  <SelectItem value="3">3 代理</SelectItem>
                  <SelectItem value="4">4 代理</SelectItem>
                </SelectContent>
              </Select>

              <Select
                value={settings.default_mode || 'workspace_write'}
                onValueChange={v => patchSettings({ default_mode: v })}
              >
                <SelectTrigger className="min-[901px]:w-24">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="workspace_write">Diff</SelectItem>
                  <SelectItem value="readonly">只读</SelectItem>
                  <SelectItem value="auto">自动</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
        </header>

        {/* Collapsible shadcn Settings Drawer */}
        {settingsOpen && settings && (
          <section className="border-b border-[var(--border)] bg-[var(--card)] px-4 py-4 min-[901px]:px-6">
            <div className="mx-auto max-w-4xl space-y-4">
              <div className="grid grid-cols-2 gap-3 min-[901px]:grid-cols-4">
                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--muted-foreground)]">默认预设</label>
                  <Select
                    value={settings.default_preset || 'auto'}
                    onValueChange={v => patchSettings({ default_preset: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">自动</SelectItem>
                      {presets.map(p => (
                        <SelectItem key={p.name} value={p.name}>
                          {p.label || p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--muted-foreground)]">调度方式</label>
                  <Select
                    value={settings.default_strategy || 'auto'}
                    onValueChange={v => patchSettings({ default_strategy: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">自动</SelectItem>
                      <SelectItem value="cloud">云端单会话</SelectItem>
                      <SelectItem value="parallel">本地并行分档</SelectItem>
                      <SelectItem value="pipeline">本地流水线</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--muted-foreground)]">汇总 Effort</label>
                  <Select
                    value={settings.synthesis_effort || 'none'}
                    onValueChange={v => patchSettings({ synthesis_effort: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">不额外汇总 (省额度)</SelectItem>
                      {efforts.map(e => (
                        <SelectItem key={e} value={e}>
                          {e}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--muted-foreground)]">Effort 上限</label>
                  <Select
                    value={settings.max_effort || 'none'}
                    onValueChange={v => patchSettings({ max_effort: v === 'none' ? null : v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">不限制</SelectItem>
                      {efforts.map(e => (
                        <SelectItem key={e} value={e}>
                          {e}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--muted-foreground)]">模型</label>
                  <Select
                    value={models.includes(settings.default_model) ? settings.default_model : models[0]}
                    onValueChange={v => patchSettings({ default_model: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {models.map(m => (
                        <SelectItem key={m} value={m}>
                          {m}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--muted-foreground)]">并发上限</label>
                  <input
                    type="number"
                    min={1}
                    max={8}
                    defaultValue={settings.max_concurrency}
                    onBlur={e => patchSettings({ max_concurrency: Number(e.target.value) })}
                    className="h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 font-mono text-[13px]"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--muted-foreground)]">总超时 (秒)</label>
                  <input
                    type="number"
                    min={10}
                    max={3600}
                    defaultValue={Math.round(settings.job_timeout_ms / 1000)}
                    onBlur={e => patchSettings({ job_timeout_ms: Number(e.target.value) * 1000 })}
                    className="h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 font-mono text-[13px]"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--muted-foreground)]">静默超时 (秒)</label>
                  <input
                    type="number"
                    min={10}
                    max={3600}
                    defaultValue={Math.round(settings.idle_timeout_ms / 1000)}
                    onBlur={e => patchSettings({ idle_timeout_ms: Number(e.target.value) * 1000 })}
                    className="h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 font-mono text-[13px]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
                <div className="flex flex-wrap items-center gap-5 text-[13px]">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Switch
                      checked={Boolean(settings.structured_subagent_replies)}
                      onCheckedChange={c => patchSettings({ structured_subagent_replies: c })}
                    />
                    <span className="text-[var(--muted-foreground)]">分栏保留子代理回复</span>
                  </label>

                  <label className="flex items-center gap-2 cursor-pointer">
                    <Switch
                      checked={Boolean(settings.auto_match_session)}
                      onCheckedChange={c => patchSettings({ auto_match_session: c })}
                    />
                    <span className="text-[var(--muted-foreground)]">自动识别原对话</span>
                  </label>

                  <label className="flex items-center gap-2 cursor-pointer">
                    <Switch
                      checked={settings.anti_downgrade_retry !== false}
                      onCheckedChange={c => patchSettings({ anti_downgrade_retry: c })}
                    />
                    <span className="text-[var(--muted-foreground)]">防降智自动换链重试</span>
                  </label>

                  <label className="flex items-center gap-2 cursor-pointer">
                    <Switch checked={autoFollow} onCheckedChange={setAutoFollow} />
                    <span className="text-[var(--muted-foreground)]">自动跟随新任务</span>
                  </label>
                </div>

                <Button variant="ghost" size="sm" onClick={() => patchSettings({ reset: true })}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  恢复默认
                </Button>
              </div>
            </div>
          </section>
        )}

        {/* Main Scrollable Canvas */}
        <main className="flex-1 overflow-y-auto px-4 py-5 pb-16 min-[901px]:px-6 min-[901px]:py-7">
          {activeView === 'analytics' ? (
            <TokenAnalyticsView
              stats={stats}
              windowKey={statsWindow}
              onWindowChange={setStatsWindow}
              onRefresh={() => loadStats(statsWindow)}
              loading={statsLoading}
            />
          ) : !selectedJob ? (
            <section className="mx-auto mt-[14vh] flex max-w-md flex-col items-center gap-3 text-center">
              <h2 className="text-[18px] font-semibold tracking-tight">等待任务</h2>
              <p className="text-[14px] text-[var(--muted-foreground)]">
                在 Codex 或 Antigravity 中提问，此处自动实时展示各子代理独立回复与 Token 统计。
              </p>
              <div className="mt-2 flex items-center gap-2">
                <Button variant="secondary" onClick={() => setGuideOpen(true)}>
                  接入与协作指令
                </Button>
                <Button variant="ghost" onClick={() => setDebugOpen(true)}>
                  手动调试
                </Button>
              </div>
            </section>
          ) : (
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
              {/* Task Prompt Header */}
              <section className="flex flex-col gap-3 border-b border-[var(--border)] pb-4 min-[901px]:flex-row min-[901px]:items-start min-[901px]:justify-between">
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="space-y-1">
                    <h1
                      ref={promptRef}
                      onClick={() => {
                        if (!promptExpanded && promptOverflows) setPromptExpanded(true)
                      }}
                      className={cn(
                        'text-[17px] min-[901px]:text-[21px] font-semibold leading-snug tracking-tight break-words',
                        !promptExpanded && 'line-clamp-2 min-[901px]:line-clamp-3 cursor-pointer',
                        promptExpanded && 'whitespace-pre-wrap'
                      )}
                    >
                      {selectedJob.prompt || selectedJob.task}
                    </h1>
                    {(promptOverflows || promptExpanded) && (
                      <button
                        type="button"
                        onClick={() => setPromptExpanded(v => !v)}
                        className="text-[12.5px] font-medium text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
                      >
                        {promptExpanded ? '收起' : '展开全文'}
                      </button>
                    )}
                  </div>

                  {/* Metadata Row */}
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[12.5px] text-[var(--muted-foreground)]">
                    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--foreground)]">
                      <StatusDot status={selectedJob.status} size="sm" />
                      {STATUS_LABEL[selectedJob.status] || selectedJob.status}
                    </span>
                    <span>·</span>
                    <span className="font-mono">{selectedJob.effort || '-'}</span>
                    <span>·</span>
                    <span>{selectedJob.count || '-'} 代理</span>
                    <span>·</span>
                    <span className="font-mono tabular-nums">{selectedJob.elapsed_seconds}s</span>

                    {selectedJob.strategy === 'parallel' && (
                      <>
                        <span>·</span>
                        <span>本地并行</span>
                      </>
                    )}
                    {selectedJob.strategy === 'pipeline' && (
                      <>
                        <span>·</span>
                        <span>流水线</span>
                      </>
                    )}
                    {selectedJob.preset && (
                      <>
                        <span>·</span>
                        <span>预设 {selectedJob.preset}</span>
                      </>
                    )}
                    {selectedJob.packing_report && (
                      <>
                        <span>·</span>
                        <span>
                          {selectedJob.packing_report.bundled_readonly_count
                            ? `${(selectedJob.packing_report.editable_count || 0) + (selectedJob.packing_report.readonly_count || 0)} 文件(合并) · ${selectedJob.packing_report.total_kb} KB`
                            : `${selectedJob.packing_report.sent_slots} 文件 · ${selectedJob.packing_report.total_kb} KB`}
                        </span>
                        {selectedJob.packing_report.delta_saved_kb ? (
                          <Badge variant="emerald" className="text-[11px]">
                            省重传 {selectedJob.packing_report.delta_saved_kb} KB
                          </Badge>
                        ) : null}
                        {selectedJob.packing_report.media_probed?.length ? (
                          <span>
                            · {selectedJob.packing_report.media_cache_hits ? '音画秒读(缓存)' : '含音画指标'}
                          </span>
                        ) : null}
                      </>
                    )}

                    {/* Per-Job Token Telemetry Pill (click opens Analytics tab!) */}
                    {selectedJob.token_usage && (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveView('analytics')
                          loadStats()
                        }}
                        className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--secondary)] px-2.5 py-0.5 font-mono text-[11.5px] text-[var(--foreground)] hover:bg-[var(--accent)] cursor-pointer tabular-nums"
                      >
                        Token {formatCompactNumber(selectedJob.token_usage.total_tokens)}
                        {selectedJob.token_usage.cache_hit_rate > 0 && (
                          <span className="text-emerald-600 dark:text-emerald-400">
                            · 缓存 {selectedJob.token_usage.cache_hit_rate}%
                          </span>
                        )}
                      </button>
                    )}

                    {selectedJob.archived && <Badge variant="outline">已归档</Badge>}
                    {selectedJob.applied && <Badge variant="secondary">已落盘</Badge>}
                    {!selectedJob.applied && selectedJob.reverted && (
                      <Badge variant="outline">已撤销落盘</Badge>
                    )}
                    {selectedJob.model_downgrade?.downgraded && (
                      <Badge variant="destructive" className="font-mono">
                        降级 {selectedJob.model_downgrade.to_model} · 已熔断链
                      </Badge>
                    )}
                    {selectedJob.model_downgrade?.recovered && (
                      <Badge variant="emerald">已换链恢复</Badge>
                    )}
                    {(selectedJob.matched_session_reason || selectedJob.parent_followup) && (
                      <Badge variant="outline" className="text-[11px]">
                        {selectedJob.matched_session_reason === 'recovered_local_recap' ||
                        selectedJob.matched_session_reason === 'quarantined_clean_recap'
                          ? '干净摘要续接'
                          : selectedJob.result?.reused_role_chains
                          ? `已续接(${selectedJob.result.reused_role_chains}/${selectedJob.count || selectedJob.result.reused_role_chains}原链)`
                          : '已续接'}
                      </Badge>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {selectedJob.status === 'running' && (
                    <Button variant="destructive" size="sm" onClick={handleCancel}>
                      取消
                    </Button>
                  )}
                  {selectedJob.followup && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        navigator.clipboard?.writeText(selectedJob.followup!)
                        setCopiedFollowup(true)
                        setTimeout(() => setCopiedFollowup(false), 1500)
                      }}
                    >
                      {copiedFollowup ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedFollowup ? '已复制' : '复制续接'}
                    </Button>
                  )}
                  {selectedJob.status !== 'running' && (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={selectedJob.archived ? '取消归档' : '归档任务'}
                      onClick={() => handleArchiveJob(selectedJob.job_id, !selectedJob.archived)}
                    >
                      {selectedJob.archived ? (
                        <ArchiveRestore className="h-3.5 w-3.5" />
                      ) : (
                        <Archive className="h-3.5 w-3.5" />
                      )}
                      {selectedJob.archived ? '恢复' : '归档'}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="删除任务"
                    className="text-[var(--muted-foreground)] hover:text-[var(--destructive)]"
                    onClick={() => handleDeleteJob(selectedJob.job_id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </section>

              {/* Error & Model Downgrade Callouts */}
              {selectedJob.error && (
                <div className="rounded-xl bg-[var(--destructive-soft)] px-4 py-3 font-mono text-[13px] text-[var(--destructive-foreground)] whitespace-pre-wrap break-words">
                  {selectedJob.error}
                </div>
              )}

              {selectedJob.model_downgrade?.downgraded && (
                <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-4 py-3 text-[13px] leading-relaxed">
                  上游已将模型从 <code className="font-mono">{selectedJob.model_downgrade.requested_model}</code> 降级至{' '}
                  <code className="font-mono">
                    {(selectedJob.model_downgrade.effective_models || [selectedJob.model_downgrade.to_model]).join(', ')}
                  </code>
                  {selectedJob.model_downgrade.retried ? '（已自动换新链重试 1 次仍被降级）' : ''}。
                  已自动熔断并丢弃该污染会话链，后续追问不会继承降智状态；建议切换出口节点或在 14326 同步新号。
                </div>
              )}

              {selectedJob.model_downgrade?.recovered && (
                <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-4 py-3 text-[13px]">
                  上游首次请求曾降级至 <code className="font-mono">{selectedJob.model_downgrade.recovered_from}</code>
                  ，Dot-Stack 已自动切断旧链并开启干净新线程恢复至{' '}
                  <code className="font-mono">{selectedJob.model || selectedJob.requested_model}</code>。
                </div>
              )}

              {/* Sub-Agent Reply Cards */}
              {subagentCards.length === 0 && selectedJob.status === 'running' ? (
                <Card className="p-5 text-[13.5px] text-[var(--muted-foreground)]">正在拉起子代理…</Card>
              ) : (
                <section className="flex flex-col gap-3.5">
                  {subagentCards.map((c, idx) => {
                    const dur =
                      c.duration_ms != null
                        ? `${(c.duration_ms / 1000).toFixed(1)}s`
                        : selectedJob.status === 'running' && c.status === 'started'
                        ? '运行中…'
                        : c.status === 'error'
                        ? '失败'
                        : c.status === 'interrupted'
                        ? '已中断'
                        : ''
                    return (
                      <Card key={idx} className="group p-4 min-[901px]:p-5 space-y-3.5">
                        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5">
                          <div className="flex items-center gap-2 min-w-0">
                            <StatusDot status={c.status} />
                            <h2 className="truncate font-mono text-[13px] font-medium">{c.label}</h2>
                          </div>
                          <div className="flex items-center gap-2">
                            {c.downgraded && c.model && (
                              <Badge variant="destructive" className="font-mono text-[11.5px]">
                                降级 {c.model}
                              </Badge>
                            )}
                            {c.effort && (
                              <Badge variant="secondary" className="font-mono text-[11.5px]">
                                {c.effort}
                              </Badge>
                            )}
                            {dur && (
                              <span className="font-mono text-[12px] text-[var(--muted-foreground)] tabular-nums">
                                {dur}
                              </span>
                            )}
                            {c.content && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-6 px-2 text-[12px] opacity-80 group-hover:opacity-100"
                                onClick={() => {
                                  navigator.clipboard?.writeText(c.content!)
                                  showToast('已复制')
                                }}
                              >
                                复制
                              </Button>
                            )}
                          </div>
                        </header>
                        {c.content ? (
                          <MarkdownView content={c.content} />
                        ) : c.progressNotes.length > 0 ? (
                          <div className="space-y-3">
                            <div className="text-[12.5px] font-medium text-[var(--muted-foreground)]">
                              {selectedJob.status === 'running'
                                ? '思考中 · 已实时输出中间进展：'
                                : '终稿未返回 · 以下为中止前已捕获的中间输出：'}
                            </div>
                            <ol className="space-y-2.5 border-l border-[var(--border)] pl-3.5">
                              {c.progressNotes.map((note, nIdx) => {
                                const d = new Date(note.ts)
                                const hhmmss = Number.isFinite(d.getTime())
                                  ? `${String(d.getHours()).padStart(2, '0')}:${String(
                                      d.getMinutes()
                                    ).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
                                  : ''
                                return (
                                  <li key={nIdx} className="relative space-y-1">
                                    <span className="absolute -left-[17.5px] top-2 h-1.5 w-1.5 rounded-full bg-[var(--muted-foreground)]" />
                                    {hhmmss && (
                                      <div className="font-mono text-[11.5px] text-[var(--muted-foreground)] tabular-nums">
                                        {hhmmss}
                                      </div>
                                    )}
                                    <MarkdownView content={note.text} />
                                  </li>
                                )
                              })}
                            </ol>
                          </div>
                        ) : (
                          <div className="text-[13.5px] text-[var(--muted-foreground)]">
                            {selectedJob.status === 'running'
                              ? '思考中…'
                              : hasConsolidatedBelow
                              ? '见下方汇总'
                              : selectedJob.status === 'cancelled'
                              ? '任务已取消，未返回内容'
                              : '未返回内容（任务已中断或失败）'}
                          </div>
                        )}
                      </Card>
                    )
                  })}
                </section>
              )}

              {/* Consolidated Summary */}
              {selectedJob.result &&
                (selectedJob.result.consolidated_summary || selectedJob.result.summary) &&
                (!(selectedJob.result.subagent_replies?.length) ||
                  selectedJob.result.consolidated_summary !==
                    selectedJob.result.subagent_replies[0]?.content) && (
                  <section className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[13.5px] font-medium text-[var(--muted-foreground)]">
                        综合汇总
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setShowRawSummary(v => !v)}
                        >
                          {showRawSummary ? '汇总' : '原文'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            const txt =
                              selectedJob.result?.consolidated_summary ||
                              selectedJob.result?.summary ||
                              ''
                            if (txt) {
                              navigator.clipboard?.writeText(txt)
                              showToast('已复制')
                            }
                          }}
                        >
                          复制
                        </Button>
                      </div>
                    </div>
                    <Card className="p-4 min-[901px]:p-5">
                      {showRawSummary ? (
                        <pre className="overflow-x-auto font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words">
                          <code>{selectedJob.result.summary}</code>
                        </pre>
                      ) : (
                        <MarkdownView
                          content={
                            selectedJob.result.consolidated_summary ||
                            selectedJob.result.summary ||
                            ''
                          }
                        />
                      )}
                    </Card>
                  </section>
                )}

              {/* Progress / Intermediate Findings Timeline (always shown when running or failed/interrupted; collapsible when done) */}
              {(selectedJob.progress?.length || 0) > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[13.5px] font-medium text-[var(--muted-foreground)]">
                      {selectedJob.status === 'running'
                        ? '调度进度'
                        : selectedJob.status === 'done'
                        ? `调度记录 (${selectedJob.progress!.length})`
                        : `中止前调度记录 (${selectedJob.progress!.length})`}
                    </span>
                    {selectedJob.status === 'done' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setProgressExpanded(v => !v)}
                      >
                        {progressExpanded ? '收起' : '展开'}
                      </Button>
                    )}
                  </div>
                  {(selectedJob.status !== 'done' || progressExpanded) && (
                    <ol className="space-y-2 border-l border-[var(--border)] pl-4">
                      {(selectedJob.progress || []).map((p, idx) => {
                        const d = new Date(p.ts)
                        const hhmmss = Number.isFinite(d.getTime())
                          ? `${String(d.getHours()).padStart(2, '0')}:${String(
                              d.getMinutes()
                            ).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
                          : ''
                        return (
                          <li key={idx} className="relative text-[13px] text-[var(--muted-foreground)]">
                            <span className="absolute -left-[19.5px] top-2 h-1.5 w-1.5 rounded-full bg-[var(--muted-foreground)]" />
                            {hhmmss && (
                              <span className="mr-2 font-mono text-[11.5px] tabular-nums opacity-75">
                                {hhmmss}
                              </span>
                            )}
                            <span>{p.text}</span>
                          </li>
                        )
                      })}
                    </ol>
                  )}
                </section>
              )}

              {/* Unified Diffs + Atomic Apply & Revert */}
              {(selectedJob.result?.diffs?.length || 0) > 0 && (
                <section className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[13.5px] font-medium text-[var(--muted-foreground)]">
                      代码改动
                    </span>
                    <div className="flex items-center gap-2">
                      {selectedJob.can_revert && (
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={applying}
                          onClick={handleRevert}
                        >
                          撤销落盘
                        </Button>
                      )}
                      {selectedJob.can_apply && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={applying}
                          onClick={handleApply}
                        >
                          {selectedJob.applied ? '已落盘' : '落盘应用'}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          navigator.clipboard?.writeText(
                            `node bin/dot-cli.js apply ${selectedJob.job_id} --dry-run`
                          )
                          showToast('已复制')
                        }}
                      >
                        复制 CLI
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-3">
                    {(selectedJob.result?.diffs || []).map((d, idx) => (
                      <div
                        key={idx}
                        className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--card)]"
                      >
                        <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--secondary)] px-3.5 py-2 font-mono text-[12.5px]">
                          <div>
                            <strong>{d.name}</strong>
                            <span className="ml-2 text-[var(--diff-add-fg)]">+{d.added}</span>
                            <span className="ml-1.5 text-[var(--diff-del-fg)]">-{d.removed}</span>
                          </div>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[12px]"
                            onClick={() => {
                              navigator.clipboard?.writeText(d.unified_diff || '')
                              showToast('已复制')
                            }}
                          >
                            复制
                          </Button>
                        </div>
                        <pre className="overflow-x-auto py-2 font-mono text-[12.5px] leading-5">
                          {(d.unified_diff || '').split('\n').map((line, lIdx) => {
                            const isHunk =
                              line.startsWith('+++') ||
                              line.startsWith('---') ||
                              line.startsWith('@@')
                            const isAdd = !isHunk && line.startsWith('+')
                            const isDel = !isHunk && line.startsWith('-')
                            return (
                              <span
                                key={lIdx}
                                className={cn(
                                  'block px-3.5 whitespace-pre',
                                  isHunk && 'bg-[var(--secondary)] text-[var(--muted-foreground)]',
                                  isAdd && 'bg-[var(--diff-add-bg)] text-[var(--diff-add-fg)]',
                                  isDel && 'bg-[var(--diff-del-bg)] text-[var(--diff-del-fg)]',
                                  !isHunk && !isAdd && !isDel && 'text-[var(--muted-foreground)]'
                                )}
                              >
                                {line}
                              </span>
                            )
                          })}
                        </pre>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Guide Modal (shadcn Dialog) */}
      <Dialog open={guideOpen} onOpenChange={setGuideOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>接入配置与协作提示词</DialogTitle>
          </DialogHeader>
          <Tabs defaultValue="prompt">
            <TabsList className="w-full justify-start">
              <TabsTrigger value="prompt">协作指令</TabsTrigger>
              <TabsTrigger value="codex">Codex</TabsTrigger>
              <TabsTrigger value="ag">Antigravity</TabsTrigger>
            </TabsList>

            <TabsContent value="prompt" className="space-y-2">
              <div className="flex justify-end">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    navigator.clipboard?.writeText(relayPrompt)
                    showToast('已复制')
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制指令
                </Button>
              </div>
              <pre className="max-h-72 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--card)] p-3.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap">
                {relayPrompt}
              </pre>
            </TabsContent>

            <TabsContent value="codex" className="space-y-2">
              <pre className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-3.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap">
                {`# 添加到 ~/.codex/config.toml\n[mcp_servers.dot-stack]\nurl = "http://127.0.0.1:${mcpPort}/mcp"`}
              </pre>
            </TabsContent>

            <TabsContent value="ag" className="space-y-2">
              <pre className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-3.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap">
                {JSON.stringify(
                  { mcpServers: { 'dot-stack': { serverUrl: `http://127.0.0.1:${mcpPort}/mcp` } } },
                  null,
                  2
                )}
              </pre>
            </TabsContent>
          </Tabs>
        </DialogContent>
      </Dialog>

      {/* Debug Modal (shadcn Dialog) */}
      <Dialog open={debugOpen} onOpenChange={setDebugOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>手动派发任务</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmitDebug} className="space-y-3">
            <textarea
              rows={4}
              value={dbgPrompt}
              onChange={e => setDbgPrompt(e.target.value)}
              placeholder="输入任务描述（支持如：1(medium): 检查日志 2(xhigh): 深度审查架构）…"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--card)] p-3 text-[13.5px] focus:outline-none focus:ring-1 focus:ring-[var(--ring)]"
            />

            <div className="space-y-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] text-[var(--muted-foreground)]">子代理单独分档（可选）</span>
                <div className="flex items-center gap-2">
                  <Select value={dbgStrategy} onValueChange={setDbgStrategy}>
                    <SelectTrigger className="h-7 w-28 text-[12px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">自动调度</SelectItem>
                      <SelectItem value="parallel">并行分档</SelectItem>
                      <SelectItem value="pipeline">顺序流水线</SelectItem>
                      <SelectItem value="cloud">云端单会话</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      if (dbgSubagents.length >= 4) return showToast('最多 4 个子代理')
                      setDbgSubagents(prev => [
                        ...prev,
                        { role: `role_${prev.length + 1}`, effort: 'high', prompt: '' },
                      ])
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加角色
                  </Button>
                </div>
              </div>

              {dbgSubagents.map((row, idx) => (
                <div key={idx} className="grid grid-cols-[100px_96px_1fr_28px] gap-1.5 items-center">
                  <input
                    value={row.role}
                    onChange={e =>
                      setDbgSubagents(prev =>
                        prev.map((r, i) => (i === idx ? { ...r, role: e.target.value } : r))
                      )
                    }
                    placeholder="角色"
                    className="h-8 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 text-[12.5px]"
                  />
                  <Select
                    value={row.effort}
                    onValueChange={v =>
                      setDbgSubagents(prev =>
                        prev.map((r, i) => (i === idx ? { ...r, effort: v } : r))
                      )
                    }
                  >
                    <SelectTrigger className="h-8 text-[12px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {efforts.map(e => (
                        <SelectItem key={e} value={e}>
                          {e}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <input
                    value={row.prompt}
                    onChange={e =>
                      setDbgSubagents(prev =>
                        prev.map((r, i) => (i === idx ? { ...r, prompt: e.target.value } : r))
                      )
                    }
                    placeholder="职责描述"
                    className="h-8 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 text-[12.5px]"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={() => setDbgSubagents(prev => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>

            {dbgFiles.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {dbgFiles.map((f, i) => (
                  <Badge key={i} variant="secondary" className="font-mono gap-1.5">
                    {f.name}
                    <button
                      type="button"
                      onClick={() => setDbgFiles(prev => prev.filter((_, idx) => idx !== i))}
                      className="cursor-pointer opacity-70 hover:opacity-100"
                    >
                      ×
                    </button>
                  </Badge>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Select value={dbgCount} onValueChange={setDbgCount}>
                  <SelectTrigger className="h-8 w-24 text-[12.5px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">自动代理</SelectItem>
                    <SelectItem value="1">1 代理</SelectItem>
                    <SelectItem value="2">2 代理</SelectItem>
                    <SelectItem value="3">3 代理</SelectItem>
                    <SelectItem value="4">4 代理</SelectItem>
                  </SelectContent>
                </Select>

                <Select value={dbgEffort} onValueChange={setDbgEffort}>
                  <SelectTrigger className="h-8 w-28 text-[12.5px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__default__">默认档位</SelectItem>
                    {efforts.map(e => (
                      <SelectItem key={e} value={e}>
                        {e}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Select value={dbgMode} onValueChange={setDbgMode}>
                  <SelectTrigger className="h-8 w-20 text-[12.5px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="readonly">只读</SelectItem>
                    <SelectItem value="workspace_write">Diff</SelectItem>
                  </SelectContent>
                </Select>

                <label className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--card)] px-2.5 text-[12.5px] hover:bg-[var(--accent)]">
                  <Paperclip className="h-3.5 w-3.5" />
                  <span>附件{dbgFiles.length > 0 ? ` (${dbgFiles.length})` : ''}</span>
                  <input
                    type="file"
                    multiple
                    hidden
                    onChange={e => {
                      handleAddFiles(e.target.files)
                      e.target.value = ''
                    }}
                  />
                </label>
              </div>

              <Button type="submit" disabled={submitting}>
                {submitting ? '发送中…' : '发送'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-full bg-[var(--primary)] px-4 py-1.5 text-[13px] font-medium text-[var(--primary-foreground)] shadow-lg">
          {toast}
        </div>
      )}
    </div>
  )
}
