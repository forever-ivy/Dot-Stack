import React, { useState } from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import {
  RefreshCw,
  UserCheck,
  Monitor,
  Plus,
  Trash2,
  FolderCheck,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react'
import { cn } from '@/lib/utils'

export interface QuotaWindow {
  used_percent: number
  window_seconds: number
  reset_at: string | null
  reset_at_unix: number | null
}

export interface AccountQuota {
  plan_type: string | null
  allowed: boolean
  limit_reached: boolean
  primary: QuotaWindow | null
  secondary: QuotaWindow | null
  astra_available: boolean
  fetched_at: string
}

export interface PublicAccount {
  id: string
  email: string
  name: string
  label: string
  plan: string
  account_id: string
  user_id: string
  source: string
  is_local_codex: boolean
  is_active: boolean
  is_pinned: boolean
  masked_token: string
  room_id: string | null
  gateway_ready?: boolean
  expires_at: string | null
  expired: boolean
  days_left: number | null
  quota: AccountQuota | null
  updated_at: string | null
}

export interface AccountsState {
  selection_mode: 'auto' | 'pinned'
  active_account_id: string | null
  pinned_account_id: string | null
  local_codex_account_id: string | null
  codex_auth_file_exists: boolean
  active_account: PublicAccount | null
  accounts: PublicAccount[]
}

export interface ComputerUseState {
  status: 'available' | 'unavailable' | 'unknown'
  evidence: string
  mode: string
  message: string
  chatgpt_app: boolean
  exec_server: boolean
  sky_service: boolean
  sky_installed: boolean
  chrome_bridge: boolean
  account_aligned: boolean | null
  environment_tag: string | null
}

function formatResetCountdown(resetIso: string | null | undefined): string {
  if (!resetIso) return ''
  const target = Date.parse(resetIso)
  if (!Number.isFinite(target)) return ''
  const diffSec = Math.max(0, Math.round((target - Date.now()) / 1000))
  if (diffSec <= 0) return '即将重置'
  const days = Math.floor(diffSec / 86400)
  const hours = Math.floor((diffSec % 86400) / 3600)
  const mins = Math.floor((diffSec % 3600) / 60)
  if (days > 0) return `${days}天 ${hours}h 后重置`
  if (hours > 0) return `${hours}h ${mins}m 后重置`
  return `${mins}m 后重置`
}

function QuotaBar({
  label,
  win,
}: {
  label: string
  win: QuotaWindow | null | undefined
}) {
  const pct = win ? Math.min(100, Math.max(0, Number(win.used_percent) || 0)) : null
  const countdown = formatResetCountdown(win?.reset_at)
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[12px]">
        <span className="font-medium text-[var(--muted-foreground)]">{label}</span>
        <span className="font-mono tabular-nums text-[var(--foreground)]">
          {pct !== null ? (
            <>
              <strong className={cn(pct >= 85 && 'text-[var(--destructive)]')}>{pct}%</strong>
              {countdown && (
                <span className="ml-1.5 text-[11.5px] text-[var(--muted-foreground)]">
                  · {countdown}
                </span>
              )}
            </>
          ) : (
            <span className="text-[var(--muted-foreground)]">未查询</span>
          )}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--secondary)]">
        <div
          className="h-full rounded-full transition-all duration-300"
          style={{
            width: `${pct !== null ? Math.max(pct > 0 ? 2 : 0, pct) : 0}%`,
            backgroundColor:
              pct !== null && pct >= 85
                ? 'var(--destructive)'
                : pct !== null && pct >= 65
                ? 'var(--chart-output)'
                : 'var(--primary)',
          }}
        />
      </div>
    </div>
  )
}

export function AccountsView({
  accountsState,
  computerUse,
  allowedRoots,
  autoFailoverAccount,
  autoShardRooms,
  onSyncLocal,
  onSelectAccount,
  onRefreshQuota,
  onImportAccount,
  onRemoveAccount,
  onToggleGatewayReady,
  onPatchSettings,
  onUpdateAllowedRoots,
}: {
  accountsState: AccountsState | null
  computerUse: ComputerUseState | null
  allowedRoots: string[] | null
  autoFailoverAccount: boolean
  autoShardRooms: boolean
  onSyncLocal: () => Promise<void>
  onSelectAccount: (mode: 'auto' | 'pinned', accountId?: string) => Promise<void>
  onRefreshQuota: (opts: { accountId?: string; all?: boolean }) => Promise<void>
  onImportAccount: (opts: { input: string; label: string; pin: boolean }) => Promise<void>
  onRemoveAccount: (accountId: string) => Promise<void>
  onToggleGatewayReady: (accountId: string, ready: boolean) => Promise<void>
  onPatchSettings: (patch: Record<string, any>) => Promise<void>
  onUpdateAllowedRoots: (roots: string[] | null) => Promise<void>
}) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [importInput, setImportInput] = useState('')
  const [importLabel, setImportLabel] = useState('')
  const [importing, setImporting] = useState(false)
  const [newRootInput, setNewRootInput] = useState('')

  const accounts = accountsState?.accounts || []
  const isAuto = (accountsState?.selection_mode || 'auto') === 'auto'
  const cuReady = computerUse?.status === 'available'

  const handleRefreshAll = async () => {
    setRefreshingAll(true)
    try {
      await onSyncLocal()
      await onRefreshQuota({ all: true })
    } finally {
      setRefreshingAll(false)
    }
  }

  const handleImport = async (pin: boolean) => {
    if (!importInput.trim()) return
    setImporting(true)
    try {
      await onImportAccount({
        input: importInput.trim(),
        label: importLabel.trim(),
        pin,
      })
      setImportInput('')
      setImportLabel('')
    } finally {
      setImporting(false)
    }
  }

  const handleAddRoot = async (e: React.FormEvent) => {
    e.preventDefault()
    const clean = newRootInput.trim()
    if (!clean) return
    const current = Array.isArray(allowedRoots) ? allowedRoots : []
    if (!current.includes(clean)) {
      await onUpdateAllowedRoots([...current, clean])
    }
    setNewRootInput('')
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h1 className="text-[18px] font-semibold tracking-tight">账号中心与本机能力</h1>
          <p className="text-[13px] text-[var(--muted-foreground)]">
            直连 Calpico 原生 Dot 房间（零 Magpie 依赖）· 自动同步 ~/.codex/auth.json 并管理多账号实时配额
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={handleRefreshAll} disabled={refreshingAll}>
          <RefreshCw className={cn('h-3.5 w-3.5', refreshingAll && 'animate-spin')} />
          同步本机并刷新额度
        </Button>
      </div>

      {/* Top 2 Status Cards: Auto-Follow Account Strategy + Native Computer Use */}
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <Card className="p-4 flex flex-col justify-between gap-3">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <UserCheck className="h-4 w-4" />
                <span className="text-[14px] font-semibold">自动跟随本机 Codex 登录号</span>
              </div>
              <p className="text-[12.5px] text-[var(--muted-foreground)] leading-relaxed">
                开启后实时监听 <code className="font-mono">~/.codex/auth.json</code>，在 ChatGPT / Codex 切换账号时自动同步并把旧号归档进账号池。
              </p>
            </div>
            <Switch
              checked={isAuto}
              onCheckedChange={checked => {
                if (checked) {
                  onSelectAccount('auto')
                } else if (accountsState?.active_account_id) {
                  onSelectAccount('pinned', accountsState.active_account_id)
                }
              }}
            />
          </div>
          <div className="space-y-2 border-t border-[var(--border)] pt-2.5 text-[12px]">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={isAuto ? 'emerald' : 'secondary'}>
                {isAuto ? '模式：自动跟随本机' : '模式：已手动固定账号'}
              </Badge>
              {accountsState?.active_account && (
                <span className="font-mono text-[var(--muted-foreground)] truncate">
                  当前：{accountsState.active_account.email}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <Switch
                  checked={autoFailoverAccount}
                  onCheckedChange={c => onPatchSettings({ auto_failover_account: c })}
                />
                <span className="text-[var(--muted-foreground)]">5h 满额自动切备用号</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <Switch
                  checked={autoShardRooms}
                  onCheckedChange={c => onPatchSettings({ auto_shard_rooms: c })}
                />
                <span className="text-[var(--muted-foreground)]">多窗口忙时分流已配网关空闲号</span>
              </label>
            </div>
          </div>
        </Card>

        <Card className="p-4 flex flex-col justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Monitor className="h-4 w-4" />
                <span className="text-[14px] font-semibold">原生 Computer Use 状态</span>
              </div>
              <Badge variant={cuReady ? 'emerald' : 'outline'}>
                {cuReady
                  ? '原生直连就绪'
                  : computerUse?.mode === 'account_mismatch'
                  ? '账号未对齐'
                  : '待命 / 离线'}
              </Badge>
            </div>
            <p className="text-[12.5px] text-[var(--muted-foreground)] leading-relaxed">
              {computerUse?.message || '检测官方 ChatGPT.app 远程执行隧道与 SkyComputerUseService 状态'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2.5 text-[12px] text-[var(--muted-foreground)]">
            <span className="inline-flex items-center gap-1">
              {computerUse?.exec_server ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5" />
              )}
              执行隧道
            </span>
            <span>·</span>
            <span className="inline-flex items-center gap-1">
              {computerUse?.sky_service ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5" />
              )}
              桌面键鼠服务
            </span>
            <span>·</span>
            <span className="inline-flex items-center gap-1">
              {computerUse?.chrome_bridge ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5" />
              )}
              Chrome 桥接
            </span>
          </div>
        </Card>
      </div>

      {/* Multi-Account Pool Cards */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold">
            本地账号池 ({accounts.length})
          </h2>
          <span className="text-[12px] text-[var(--muted-foreground)]">
            各账号独立绑定专属 Dot 房间 ID，切换账号不串台
          </span>
        </div>

        {accounts.length === 0 ? (
          <Card className="p-6 text-center text-[13.5px] text-[var(--muted-foreground)]">
            暂未检测到本机 Codex 登录凭据，请先在 Codex 登录或在下方手动粘贴凭据导入。
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {accounts.map(acc => {
              const isBusy = busyId === acc.id
              return (
                <Card
                  key={acc.id}
                  className={cn(
                    'p-4 flex flex-col justify-between gap-3.5 transition-colors',
                    acc.is_active && 'ring-1 ring-[var(--primary)]'
                  )}
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[13.5px] font-semibold">
                          {acc.email}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <Badge variant="secondary" className="uppercase font-mono text-[10.5px]">
                            {acc.plan || 'plus'}
                          </Badge>
                          {acc.is_active && <Badge variant="emerald">当前使用</Badge>}
                          {acc.is_local_codex && <Badge variant="outline">本机实时号</Badge>}
                          {acc.is_pinned && <Badge variant="outline">手动固定</Badge>}
                          {acc.expired && <Badge variant="destructive">Token 已过期</Badge>}
                          <button
                            type="button"
                            onClick={() => onToggleGatewayReady(acc.id, !acc.gateway_ready)}
                            className={cn(
                              'rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors cursor-pointer',
                              acc.gateway_ready
                                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                                : 'border-[var(--border)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]'
                            )}
                          >
                            {acc.gateway_ready ? '✓ 已配网关' : '标记已配网关'}
                          </button>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7"
                          disabled={isBusy}
                          aria-label="刷新该账号额度"
                          onClick={async () => {
                            setBusyId(acc.id)
                            try {
                              await onRefreshQuota({ accountId: acc.id })
                            } finally {
                              setBusyId(null)
                            }
                          }}
                        >
                          <RefreshCw className={cn('h-3.5 w-3.5', isBusy && 'animate-spin')} />
                        </Button>
                        {!acc.is_local_codex && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-[var(--muted-foreground)] hover:text-[var(--destructive)]"
                            disabled={isBusy}
                            aria-label="移除账号"
                            onClick={() => onRemoveAccount(acc.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </div>

                    {/* 5h & 7d Live Quota Bars */}
                    <div className="space-y-2.5 rounded-lg border border-[var(--border)] bg-[var(--background)] p-3">
                      <QuotaBar label="5h 窗口已用" win={acc.quota?.primary} />
                      <QuotaBar label="7d 窗口已用" win={acc.quota?.secondary} />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5 text-[12px]">
                    <div className="font-mono text-[11.5px] text-[var(--muted-foreground)] truncate">
                      {acc.room_id ? `Room ${acc.room_id.slice(0, 10)}…` : '首次发消息自动绑定房间'}
                      {acc.days_left !== null ? ` · 剩 ${acc.days_left} 天` : ''}
                    </div>

                    {acc.is_active && isAuto && acc.is_local_codex ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 text-[12px]"
                        onClick={() => onSelectAccount('pinned', acc.id)}
                      >
                        固定此号
                      </Button>
                    ) : acc.is_pinned ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 text-[12px]"
                        onClick={() => onSelectAccount('auto')}
                      >
                        恢复自动跟随
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-7 text-[12px]"
                        onClick={() => onSelectAccount('pinned', acc.id)}
                      >
                        切换到此号
                      </Button>
                    )}
                  </div>
                </Card>
              )
            })}
          </div>
        )}
      </section>

      {/* Bottom 2 Panels: Manual Account Import + Authorized Workspace Roots (allowed_roots) */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card>
          <CardHeader className="pb-2.5">
            <CardTitle className="text-[14px]">手动添加备用账号</CardTitle>
            <CardDescription>
              粘贴另一个账号的 <code className="font-mono">auth.json</code> 全文或 JWT <code className="font-mono">access_token</code>（以 0600 权限保存在本机）
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            <input
              value={importLabel}
              onChange={e => setImportLabel(e.target.value)}
              placeholder="备注名称（可选，默认自动提取邮箱）"
              className="h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12.5px]"
            />
            <textarea
              rows={3}
              value={importInput}
              onChange={e => setImportInput(e.target.value)}
              placeholder='粘贴 {"tokens":{"access_token":"..."}} 或 eyJhbGci...'
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--background)] p-2.5 font-mono text-[12px] focus:outline-none focus:ring-1 focus:ring-[var(--ring)]"
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={importing || !importInput.trim()}
                onClick={() => handleImport(false)}
              >
                导入到账号池
              </Button>
              <Button
                variant="default"
                size="sm"
                disabled={importing || !importInput.trim()}
                onClick={() => handleImport(true)}
              >
                <Plus className="h-3.5 w-3.5" />
                导入并立即使用
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2.5">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-[14px] flex items-center gap-1.5">
                <FolderCheck className="h-4 w-4" />
                落盘目录白名单 (allowed_roots)
              </CardTitle>
              {Array.isArray(allowedRoots) && allowedRoots.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => onUpdateAllowedRoots(null)}
                >
                  <RotateCcw className="h-3 w-3" />
                  重置自动认领
                </Button>
              )}
            </div>
            <CardDescription>
              限制 <code className="font-mono">dot_apply / dot_revert</code> 允许写盘的本机目录；多项目开发时可添加父目录（如 <code className="font-mono">/Users/Code</code>）
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {!Array.isArray(allowedRoots) || allowedRoots.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[var(--border)] px-3 py-2.5 text-[12.5px] text-[var(--muted-foreground)]">
                当前未锁定白名单（首次执行 <code className="font-mono">dot_apply</code> 时将自动认领该项目根目录，也可在下方提前添加多个工作区目录）。
              </div>
            ) : (
              <ul className="max-h-28 space-y-1.5 overflow-y-auto">
                {allowedRoots.map(root => (
                  <li
                    key={root}
                    className="flex items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 font-mono text-[12px]"
                  >
                    <span className="truncate">{root}</span>
                    <button
                      type="button"
                      onClick={() => {
                        const next = allowedRoots.filter(r => r !== root)
                        onUpdateAllowedRoots(next.length > 0 ? next : null)
                      }}
                      className="shrink-0 text-[var(--muted-foreground)] hover:text-[var(--destructive)] cursor-pointer"
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <form onSubmit={handleAddRoot} className="flex items-center gap-2">
              <input
                value={newRootInput}
                onChange={e => setNewRootInput(e.target.value)}
                placeholder="输入绝对路径，例如 /Users/you/Projects"
                className="h-8 flex-1 rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 font-mono text-[12px]"
              />
              <Button type="submit" variant="secondary" size="sm" disabled={!newRootInput.trim()}>
                添加目录
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
