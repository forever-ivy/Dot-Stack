'use strict'

const state = {
  sys: null,
  settings: null,
  jobs: [],
  selectedJobId: null,
  selectedJob: null,
  showRawSummary: false,
  promptExpanded: false,
  autoFollow: true,
  files: [],
  filter: 'all',
  sse: null,
}

const $ = id => document.getElementById(id)

const STATUS_LABEL = {
  running: '进行中',
  done: '已完成',
  error: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}

function showToast(msg) {
  const el = $('toast')
  el.textContent = msg
  el.hidden = false
  clearTimeout(showToast._t)
  showToast._t = setTimeout(() => { el.hidden = true }, 1800)
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatInline(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
}

function parseTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(c => c.trim())
}

function isTableSeparator(line) {
  const t = line.trim()
  if (!t.includes('-')) return false
  return /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(t)
}

function renderMarkdown(md) {
  const raw = String(md || '').replace(/\r\n/g, '\n')
  if (!raw.trim()) return ''

  const codeBlocks = []
  let text = raw.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, _lang, code) => {
    const idx = codeBlocks.length
    codeBlocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`)
    return `\u0000CODEBLOCK_${idx}\u0000`
  })

  text = escapeHtml(text)
  const lines = text.split('\n')
  const out = []
  let inUl = false
  const closeUl = () => { if (inUl) { out.push('</ul>'); inUl = false } }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    if (/^\u0000CODEBLOCK_\d+\u0000$/.test(trimmed)) {
      closeUl()
      out.push(trimmed)
      continue
    }

    // GFM Markdown Table -> Stitch standard table component
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      closeUl()
      const headers = parseTableRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('#')) {
        rows.push(parseTableRow(lines[i]))
        i++
      }
      i--

      const ths = headers.map(h => `<th scope="col">${formatInline(h)}</th>`).join('')
      const trs = rows.map(cells => {
        const tds = cells.map((cell, idx) => {
          const isShortBadge = idx === cells.length - 1 && cells.length >= 3 && cell.length <= 10 && !cell.includes('`')
          const inner = isShortBadge
            ? `<span class="table-pill">${formatInline(cell)}</span>`
            : formatInline(cell)
          return `<td>${inner}</td>`
        }).join('')
        return `<tr>${tds}</tr>`
      }).join('')

      out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`)
      continue
    }

    const h = line.match(/^(#{1,4})\s+(.+)$/)
    if (h) {
      closeUl()
      const level = Math.min(4, h[1].length)
      out.push(`<h${level}>${formatInline(h[2])}</h${level}>`)
      continue
    }

    const li = line.match(/^\s*[-*]\s+(.+)$/)
    if (li) {
      if (!inUl) { out.push('<ul>'); inUl = true }
      out.push(`<li>${formatInline(li[1])}</li>`)
      continue
    }

    closeUl()
    if (trimmed) {
      out.push(`<p>${formatInline(line)}</p>`)
    }
  }
  closeUl()
  return out.join('\n').replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] || '')
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function populateGuideSnippets() {
  const mcpPort = state.sys?.mcp_port || 14327
  $('relayPromptCode').textContent = [
    '你与 Dot-Stack（纯 delegate 多子代理大脑）按「你出手眼与验证，Dot 出多脑」协同工作：',
    '',
    '1. 派发前本地取证（≤ 10 秒）：',
    '   - 切勿把大段文件内容塞进 MCP JSON！直接给 `dot_delegate_async` 传本机绝对路径 `workspace_root`，并按需填 `editable_paths`（或 `editable_from_git: true` 自动纳入当前 git 修改文件）、`readonly_paths` / `readonly_globs`（支持目录与 `src/**/*.js` 通配符）、`include_git_diff: true`、`include_repo_map: true`。',
    '   - 若有报错或测试日志，直接放进 `command_outputs: [{ name, content }]`。',
    '   - 若涉及视频/音频审查，传 `media_paths: ["相对路径.mp4"]`，Dot-Stack 会自动抽客观音画指标（带本地磁盘缓存秒开）。',
    '2. 单次调用编排（省额度 + 一步等待）：',
    '   - 对同一问题只调用 **1 次** `dot_delegate_async`，传 `wait_seconds: 35`（快任务 1 次工具调用直接拿完整结果与 Diff，若超时未完再调 `dot_job(job_id, wait_seconds: 40)`）及稳定的 `session` 名称。',
    '   - 按场景选用预设 `preset`：`code_review` / `bug_hunt` / `media_qc`（单次云端合并多角色，省 50% 额度）/ `implement`（流水线实现+复核）。',
    '   - 面板为「Effort · 自动」时，对简单提取/选数/小改动可传 `effort: "low"` 或 `"medium"` 省额度；面板锁死固定档位时请勿强传 `model` 与高档 `effort`。',
    '3. 安全落盘、一键回滚与验证闭环（硬上限最多自动回炉 2 轮）：',
    '   - 审阅返回的 `diffs` 与 `subagent_replies`；若改动合理，调用 `dot_apply(job_id)` 原子写盘（会自动备份原文件），随后立即跑本地测试验证。',
    '   - 若落盘后发现方向不对需立刻恢复原状，调用 `dot_revert(job_id)` 一键无损还原；若测试小报错，放入 `command_outputs` 回炉修复（最多 2 轮）。',
    '   - 若遇异常可调 `dot_config({})` 自检上游连通性、凭据有效期及是否处于额度冷却/模型降级状态。',
    '4. 最终忠实呈现各子代理核心结论、改动结果、验证输出与 `followup` ID。',
  ].join('\n')

  $('agMcpCode').textContent = JSON.stringify({
    mcpServers: {
      'dot-stack': {
        serverUrl: `http://127.0.0.1:${mcpPort}/mcp`,
      },
    },
  }, null, 2)

  $('codexSetupCode').textContent = [
    '# 添加到 ~/.codex/config.toml（纯本机直连，无需任何公网隧道）',
    '[mcp_servers.dot-stack]',
    `url = "http://127.0.0.1:${mcpPort}/mcp"`,
    '',
    '# 然后把「协作指令」粘贴到项目的 AGENTS.md 或系统指令中即可。',
  ].join('\n')
}

function renderHeader() {
  if (!state.sys) return
  const ok = Boolean(state.sys.bridge?.ok)
  $('bridgeDot').className = ok ? 'status-dot' : 'status-dot offline'
  $('bridgeBadge').textContent = ok ? '在线' : '离线'
  const running = state.jobs.filter(j => j.status === 'running').length
  const maxC = state.settings?.max_concurrency ?? 2
  $('concurrencyBadge').textContent = `${running}/${maxC}`
  if ($('topBridgeDot')) $('topBridgeDot').className = ok ? 'status-dot sm' : 'status-dot sm offline'
  if ($('topConcurrencyBadge')) $('topConcurrencyBadge').textContent = `${running}/${maxC}`
}

function syncHeaderPillLabels() {
  const effSel = $('defaultEffortSelect')
  const cntSel = $('defaultCountSelect')
  const modeSel = $('defaultModeSelect')
  if ($('effortPillLabel') && effSel?.selectedOptions?.[0]) {
    $('effortPillLabel').textContent = effSel.selectedOptions[0].textContent
  }
  if ($('countPillLabel') && cntSel?.selectedOptions?.[0]) {
    $('countPillLabel').textContent = cntSel.selectedOptions[0].textContent
  }
  if ($('modePillLabel') && modeSel?.selectedOptions?.[0]) {
    $('modePillLabel').textContent = modeSel.selectedOptions[0].textContent
  }
}

function renderControls() {
  if (!state.sys || !state.settings) return
  const efforts = state.sys.valid_efforts || []
  const s = state.settings

  const effSel = $('defaultEffortSelect')
  effSel.innerHTML = '<option value="auto">Effort · 自动</option>' +
    efforts.map(e => `<option value="${e}">Effort · ${e}</option>`).join('')
  effSel.value = s.default_effort || 'auto'

  $('defaultCountSelect').value = String(s.default_count)
  $('defaultModeSelect').value = s.default_mode
  syncHeaderPillLabels()
  $('defaultStrategySelect').value = s.default_strategy || 'auto'

  const presets = state.sys.presets || []
  const presetSel = $('defaultPresetSelect')
  presetSel.innerHTML = '<option value="auto">自动</option>' +
    presets.map(p => `<option value="${escapeHtml(p.name)}">${escapeHtml(p.label || p.name)}</option>`).join('')
  presetSel.value = s.default_preset || 'auto'

  const synthSel = $('synthesisEffortSelect')
  synthSel.innerHTML = '<option value="none">不额外汇总 (省额度)</option>' +
    efforts.map(e => `<option value="${e}">${e}</option>`).join('')
  synthSel.value = s.synthesis_effort || 'none'

  const models = state.sys.models || [s.default_model]
  const defModelSel = $('defaultModelSelect')
  defModelSel.innerHTML = models.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('')
  defModelSel.value = models.includes(s.default_model) ? s.default_model : models[0]

  const maxSel = $('maxEffortSelect')
  maxSel.innerHTML = '<option value="none">不限制</option>' +
    efforts.map(e => `<option value="${e}">${e}</option>`).join('')
  maxSel.value = s.max_effort || 'none'

  $('maxConcurrencyInput').value = String(s.max_concurrency)
  $('jobTimeoutInput').value = String(Math.round(s.job_timeout_ms / 1000))
  $('idleTimeoutInput').value = String(Math.round(s.idle_timeout_ms / 1000))
  $('structuredRepliesCheck').checked = Boolean(s.structured_subagent_replies)
  $('autoMatchSessionCheck').checked = Boolean(s.auto_match_session)
  if ($('antiDowngradeRetryCheck')) {
    $('antiDowngradeRetryCheck').checked = s.anti_downgrade_retry !== false
  }

  // Debug modal
  const taskEffort = $('taskEffort')
  taskEffort.innerHTML = `<option value="">默认 (${s.default_effort === 'auto' ? '自动' : s.default_effort})</option>` +
    efforts.map(e => `<option value="${e}">${e}</option>`).join('')
  const taskModel = $('taskModel')
  taskModel.innerHTML = models.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('')
  taskModel.value = s.default_model
  $('taskCount').value = String(s.default_count)
  $('taskMode').value = s.default_mode === 'auto' ? 'workspace_write' : s.default_mode
}

async function patchSettings(patch) {
  try {
    const res = await api('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) })
    state.settings = res.settings
    renderControls()
    renderHeader()
    showToast('已生效')
  } catch (err) {
    showToast(err.message)
  }
}

function renderJobList() {
  const container = $('jobList')
  const filtered = state.filter === 'all'
    ? state.jobs
    : state.jobs.filter(j => j.status === state.filter)

  if (filtered.length === 0) {
    container.innerHTML = '<li class="empty-sidebar">暂无任务</li>'
    return
  }

  container.innerHTML = filtered.map(j => {
    const active = state.selectedJobId === j.job_id ? ' active' : ''
    return `
      <li>
        <div role="button" tabindex="0" class="job-item${active}" data-id="${escapeHtml(j.job_id)}">
          <span class="status-dot sm ${escapeHtml(j.status)}"></span>
          <span class="job-item-title">${escapeHtml(j.task || '未命名任务')}</span>
        </div>
      </li>
    `
  }).join('')

  for (const el of container.querySelectorAll('.job-item')) {
    el.addEventListener('click', () => selectJob(el.dataset.id))
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectJob(el.dataset.id) }
    })
  }
}

function renderSubagentCards(job) {
  const grid = $('subagentsGrid')
  const agents = Array.isArray(job.agents) ? job.agents : []
  const replies = Array.isArray(job.result?.subagent_replies) ? job.result.subagent_replies : []

  const cards = []
  const usedAgentIds = new Set()

  for (const rep of replies) {
    if (rep.agent_id) usedAgentIds.add(rep.agent_id)
    cards.push({
      label: rep.path || `/root/${rep.role || 'subagent'}`,
      role: rep.role || '',
      model: rep.model || null,
      downgraded: Boolean(rep.downgraded),
      effort: rep.effort || job.effort,
      status: rep.status || 'completed',
      duration_ms: rep.duration_ms,
      content: rep.content,
    })
  }

  for (const a of agents) {
    if (a.id && usedAgentIds.has(a.id)) continue
    cards.push({
      label: a.path || `/root/${a.role || a.id || 'subagent'}`,
      role: a.role || '',
      model: a.model || null,
      downgraded: Boolean(a.downgraded),
      effort: a.effort || job.effort,
      status: a.status || 'started',
      duration_ms: a.duration_ms,
      content: null,
    })
  }

  if (cards.length === 0) {
    if (job.status === 'running') {
      grid.innerHTML = `<article class="elevated-card"><div class="placeholder-text">正在拉起子代理…</div></article>`
    } else {
      grid.innerHTML = ''
    }
    return
  }

  grid.innerHTML = cards.map((c, idx) => {
    const dur = c.duration_ms != null ? `${(c.duration_ms / 1000).toFixed(1)}s` : (c.status === 'started' ? '运行中…' : '')
    const body = c.content
      ? `<div class="markdown-body">${renderMarkdown(c.content)}</div>`
      : `<div class="placeholder-text">${job.status === 'running' ? '思考中…' : '见下方汇总'}</div>`
    return `
      <article class="elevated-card">
        <header class="agent-card-head">
          <div class="agent-card-left">
            <span class="status-dot ${escapeHtml(c.status)}"></span>
            <h2 class="agent-path-title">${escapeHtml(c.label)}</h2>
          </div>
          <div class="agent-card-right">
            ${c.downgraded && c.model ? `<span class="downgrade-pill">降级 ${escapeHtml(c.model)}</span>` : ''}
            ${c.effort ? `<span class="mono-pill">${escapeHtml(c.effort)}</span>` : ''}
            ${dur ? `<span class="mono-sm muted">${escapeHtml(dur)}</span>` : ''}
            ${c.content ? `<button class="tertiary-btn sm agent-copy-btn" data-idx="${idx}" type="button">复制</button>` : ''}
          </div>
        </header>
        ${body}
      </article>
    `
  }).join('')

  for (const btn of grid.querySelectorAll('.agent-copy-btn')) {
    btn.addEventListener('click', () => {
      const c = cards[Number(btn.dataset.idx)]
      if (c?.content) {
        navigator.clipboard?.writeText(c.content)
        showToast('已复制')
      }
    })
  }
}

function renderDiffs(job) {
  const diffs = Array.isArray(job.result?.diffs) ? job.result.diffs : []
  const card = $('diffsCard')
  if (diffs.length === 0) { card.hidden = true; return }
  card.hidden = false
  card.dataset.applyCmd = `node bin/dot-cli.js apply ${job.job_id} --dry-run`
  const applyBtn = $('applyJobBtn')
  if (applyBtn) {
    applyBtn.hidden = !job.can_apply
    applyBtn.textContent = job.applied ? '已落盘' : '落盘应用'
  }
  const revertBtn = $('revertJobBtn')
  if (revertBtn) {
    revertBtn.hidden = !job.can_revert
  }

  const container = $('diffsContainer')
  container.innerHTML = diffs.map((d, idx) => {
    const lines = (d.unified_diff || '').split('\n').map(line => {
      let cls = 'ctx'
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) cls = 'hunk'
      else if (line.startsWith('+')) cls = 'add'
      else if (line.startsWith('-')) cls = 'del'
      return `<span class="diff-line ${cls}">${escapeHtml(line)}</span>`
    }).join('')
    return `
      <div class="diff-block">
        <div class="diff-header">
          <div>
            <strong>${escapeHtml(d.name)}</strong>
            <span class="diff-add">+${d.added}</span>
            <span class="diff-del">-${d.removed}</span>
          </div>
          <button class="tertiary-btn sm copy-diff-btn" data-idx="${idx}" type="button">复制</button>
        </div>
        <pre class="diff-pre">${lines || '<span class="diff-line ctx">无差异</span>'}</pre>
      </div>
    `
  }).join('')

  for (const btn of container.querySelectorAll('.copy-diff-btn')) {
    btn.addEventListener('click', () => {
      const d = diffs[Number(btn.dataset.idx)]
      if (d) { navigator.clipboard?.writeText(d.unified_diff || ''); showToast('已复制') }
    })
  }
}

function renderInspector() {
  const job = state.selectedJob
  if (!job) {
    $('waitingView').hidden = false
    $('inspectorView').hidden = true
    return
  }

  $('waitingView').hidden = true
  $('inspectorView').hidden = false

  const promptEl = $('detailPrompt')
  const toggleBtn = $('togglePromptBtn')
  promptEl.textContent = job.prompt || job.task || ''
  promptEl.classList.toggle('clamped', !state.promptExpanded)
  toggleBtn.textContent = state.promptExpanded ? '收起' : '展开全文'
  requestAnimationFrame(() => {
    if (state.promptExpanded) {
      toggleBtn.hidden = false
    } else {
      toggleBtn.hidden = promptEl.scrollHeight <= promptEl.clientHeight + 2
    }
  })

  const stText = STATUS_LABEL[job.status] || job.status
  const stratLabel = job.strategy === 'parallel' ? '本地并行' : job.strategy === 'pipeline' ? '流水线' : null
  const parts = [
    `<span class="status-dot sm ${escapeHtml(job.status)}"></span><span>${escapeHtml(stText)}</span>`,
    `<span>${escapeHtml(job.effort || '-')}</span>`,
    `<span>${job.count || '-'} 代理</span>`,
    `<span id="detailElapsed">${job.elapsed_seconds}s</span>`,
  ]
  if (stratLabel) parts.push(`<span>${stratLabel}</span>`)
  if (job.preset) parts.push(`<span>预设 ${escapeHtml(job.preset)}</span>`)
  if (job.packing_report) {
    const pr = job.packing_report
    const totalFiles = (pr.editable_count || 0) + (pr.readonly_count || 0)
    const packLabel = pr.bundled_readonly_count > 0
      ? `${totalFiles} 文件(合并) · ${pr.total_kb} KB`
      : `${pr.sent_slots} 文件 · ${pr.total_kb} KB`
    parts.push(`<span>${escapeHtml(packLabel)}</span>`)
    if (pr.delta_saved_kb > 0) {
      parts.push(`<span>省重传 ${pr.delta_saved_kb} KB</span>`)
    }
    if (pr.media_probed && pr.media_probed.length > 0) {
      parts.push(pr.media_cache_hits > 0 ? '<span>音画秒读(缓存)</span>' : '<span>含音画指标</span>')
    }
  }
  if (job.applied) parts.push('<span>已落盘</span>')
  else if (job.reverted) parts.push('<span>已撤销落盘</span>')
  if (job.model_downgrade?.downgraded) {
    parts.push(`<span class="downgrade-pill">降级 ${escapeHtml(job.model_downgrade.to_model)} · 已熔断链</span>`)
  } else if (job.model_downgrade?.recovered) {
    parts.push(`<span>已换链恢复(${escapeHtml(job.model || '')})</span>`)
  }
  if (job.matched_session_reason || job.parent_followup) {
    if (job.matched_session_reason === 'recovered_local_recap' || job.matched_session_reason === 'quarantined_clean_recap') {
      parts.push('<span>干净摘要续接</span>')
    } else if (job.result?.reused_role_chains > 0) {
      parts.push(`<span>已续接(${job.result.reused_role_chains}/${job.count || job.result.reused_role_chains}原链)</span>`)
    } else {
      parts.push('<span>已续接</span>')
    }
  }
  $('detailMetaLine').innerHTML = parts.join('<span>·</span>')

  $('cancelJobBtn').hidden = job.status !== 'running'
  $('copyFollowupBtn').hidden = !job.followup

  const errEl = $('detailError')
  if (job.error) { errEl.hidden = false; errEl.textContent = job.error }
  else { errEl.hidden = true }

  const dgEl = $('detailDowngradeWarn')
  if (dgEl) {
    if (job.model_downgrade?.downgraded) {
      const dg = job.model_downgrade
      const effs = (dg.effective_models || [dg.to_model]).join(', ')
      dgEl.hidden = false
      dgEl.textContent = `上游已将模型从 ${dg.requested_model} 降级至 ${effs}${dg.retried ? '（已自动换新链重试 1 次仍被降级）' : ''}。已自动熔断并丢弃该污染会话链，后续追问不会继承降智状态；建议切换出口节点或在 14326 同步新号。`
    } else if (job.model_downgrade?.recovered) {
      dgEl.hidden = false
      dgEl.textContent = `上游首次请求曾降级至 ${job.model_downgrade.recovered_from}，Dot-Stack 已自动切断旧链并开启干净新线程恢复至 ${job.model || job.requested_model}。`
    } else {
      dgEl.hidden = true
    }
  }

  renderSubagentCards(job)

  const sumCard = $('summaryCard')
  const hasMultipleReplies = Array.isArray(job.result?.subagent_replies) && job.result.subagent_replies.length > 0
  const showSummary = job.result && (job.result.consolidated_summary || job.result.summary) &&
    (!hasMultipleReplies || job.result.consolidated_summary !== job.result.subagent_replies[0]?.content)

  if (showSummary) {
    sumCard.hidden = false
    const content = state.showRawSummary
      ? job.result.summary
      : (job.result.consolidated_summary || job.result.summary)
    $('toggleRawSummaryBtn').textContent = state.showRawSummary ? '汇总' : '原文'
    $('summaryBody').innerHTML = state.showRawSummary
      ? `<pre><code>${escapeHtml(content)}</code></pre>`
      : renderMarkdown(content)
  } else {
    sumCard.hidden = true
  }

  const prog = Array.isArray(job.progress) ? job.progress : []
  const progCard = $('progressCard')
  if (prog.length > 0 && job.status === 'running') {
    progCard.hidden = false
    $('progressList').innerHTML = prog.map(p => `<li>${escapeHtml(p.text)}</li>`).join('')
  } else {
    progCard.hidden = true
  }

  renderDiffs(job)
}

async function loadState() {
  state.sys = await api('/api/state')
  state.settings = state.sys.settings
  renderHeader()
  renderControls()
  populateGuideSnippets()
}

async function loadJobs() {
  const res = await api('/api/jobs?limit=50')
  state.jobs = res.jobs || []
  renderHeader()
  renderJobList()
}

async function selectJob(id) {
  state.selectedJobId = id
  state.showRawSummary = false
  state.promptExpanded = false
  closeMobileDrawer()
  try {
    const res = await api(`/api/jobs/${encodeURIComponent(id)}`)
    state.selectedJob = res.job
    renderJobList()
    renderInspector()
  } catch (err) {
    showToast(err.message)
  }
}

function closeMobileDrawer() {
  $('sidebar').classList.remove('open')
  $('drawerBackdrop').hidden = true
}

function addSubagentBuilderRow(defaults = {}) {
  const rows = $('subagentRows')
  if (rows.children.length >= 4) return showToast('最多 4 个子代理')
  const efforts = state.sys?.valid_efforts || ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  const idx = rows.children.length + 1
  const row = document.createElement('div')
  row.className = 'subagent-row'
  row.innerHTML = `
    <input class="field-input sa-role" placeholder="角色 ${idx}" value="${escapeHtml(defaults.role || `role_${idx}`)}" />
    <select class="field-input sa-effort">
      ${efforts.map(e => `<option value="${e}"${e === (defaults.effort || state.settings?.default_effort || 'high') ? ' selected' : ''}>${e}</option>`).join('')}
    </select>
    <input class="field-input sa-prompt" placeholder="该子代理负责的任务" value="${escapeHtml(defaults.prompt || '')}" />
    <button class="icon-btn sa-del" type="button" aria-label="删除">×</button>
  `
  row.querySelector('.sa-del').addEventListener('click', () => row.remove())
  rows.appendChild(row)
}

function renderFilePills() {
  $('fileStats').textContent = state.files.length > 0 ? `附件 (${state.files.length})` : '附件'
  const container = $('filePills')
  container.hidden = state.files.length === 0
  container.innerHTML = state.files.map((f, i) => `
    <span class="file-pill">
      <span>${escapeHtml(f.name)}</span>
      <button type="button" data-idx="${i}">×</button>
    </span>
  `).join('')
  for (const btn of container.querySelectorAll('button')) {
    btn.addEventListener('click', () => {
      state.files.splice(Number(btn.dataset.idx), 1)
      renderFilePills()
    })
  }
}

async function addLocalFiles(fileList) {
  for (const file of fileList) {
    if (state.files.length >= 20) break
    const content = await file.text()
    if (content.includes('\0')) continue
    const cleanName = file.name.replace(/[\\/]/g, '_')
    if (state.files.some(f => f.name === cleanName)) continue
    state.files.push({ name: cleanName, content })
  }
  renderFilePills()
}

function connectSse() {
  if (state.sse) state.sse.close()
  const es = new EventSource('/api/events')
  state.sse = es

  let refreshTimer = null
  let refreshInFlight = false
  let pendingRefresh = false
  let pendingSelectedRefresh = false
  let selectReqSeq = 0

  const runCoalescedRefresh = async () => {
    if (refreshInFlight) return
    refreshInFlight = true
    try {
      while (pendingRefresh) {
        const needDetail = pendingSelectedRefresh
        pendingRefresh = false
        pendingSelectedRefresh = false
        await loadJobs().catch(() => {})
        if (needDetail && state.selectedJobId) {
          const targetId = state.selectedJobId
          const seq = ++selectReqSeq
          const res = await api(`/api/jobs/${encodeURIComponent(targetId)}`).catch(() => null)
          if (res?.job && state.selectedJobId === targetId && seq === selectReqSeq) {
            state.selectedJob = res.job
            renderInspector()
          }
        }
      }
    } finally {
      refreshInFlight = false
    }
  }

  const scheduleRefresh = (jobId, { immediate = false } = {}) => {
    pendingRefresh = true
    if (!jobId || state.selectedJobId === jobId) {
      pendingSelectedRefresh = true
    }
    if (immediate) {
      if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null }
      runCoalescedRefresh()
      return
    }
    if (!refreshTimer) {
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        runCoalescedRefresh()
      }, 120)
    }
  }

  es.addEventListener('settings_updated', e => {
    try {
      state.settings = JSON.parse(e.data)
      renderControls()
      renderHeader()
    } catch {}
  })

  es.addEventListener('job_created', async e => {
    const data = JSON.parse(e.data)
    await loadJobs().catch(() => {})
    if (state.autoFollow || !state.selectedJobId) {
      await selectJob(data.job_id)
    }
  })

  for (const evtName of ['job_progress', 'job_agent']) {
    es.addEventListener(evtName, e => {
      const data = JSON.parse(e.data)
      scheduleRefresh(data.job_id, { immediate: false })
    })
  }

  for (const evtName of ['job_done', 'job_error', 'job_cancelled', 'job_applied', 'job_reverted']) {
    es.addEventListener(evtName, e => {
      const data = JSON.parse(e.data)
      scheduleRefresh(data.job_id, { immediate: true })
    })
  }
}

function bindEvents() {
  const isNarrow = () => window.matchMedia('(max-width: 900px)').matches

  $('collapseSidebarBtn').addEventListener('click', () => {
    if (isNarrow()) {
      closeMobileDrawer()
    } else {
      $('appShell').classList.add('sidebar-collapsed')
    }
  })

  $('expandSidebarBtn').addEventListener('click', () => {
    if (isNarrow()) {
      $('sidebar').classList.add('open')
      $('drawerBackdrop').hidden = false
    } else {
      $('appShell').classList.remove('sidebar-collapsed')
    }
  })

  $('drawerBackdrop').addEventListener('click', closeMobileDrawer)

  $('toggleSettingsBtn').addEventListener('click', () => {
    const p = $('settingsBar')
    p.hidden = !p.hidden
    $('toggleSettingsBtn').classList.toggle('active', !p.hidden)
  })

  $('defaultEffortSelect').addEventListener('change', e => { syncHeaderPillLabels(); patchSettings({ default_effort: e.target.value }) })
  $('defaultCountSelect').addEventListener('change', e => { syncHeaderPillLabels(); patchSettings({ default_count: e.target.value === 'auto' ? 'auto' : Number(e.target.value) }) })
  $('defaultModeSelect').addEventListener('change', e => { syncHeaderPillLabels(); patchSettings({ default_mode: e.target.value }) })

  const togglePromptExpand = () => {
    if ($('togglePromptBtn').hidden && !state.promptExpanded) return
    state.promptExpanded = !state.promptExpanded
    renderInspector()
  }
  $('togglePromptBtn').addEventListener('click', togglePromptExpand)
  $('detailPrompt').addEventListener('click', () => {
    if (!state.promptExpanded && !$('togglePromptBtn').hidden) togglePromptExpand()
  })
  $('defaultPresetSelect').addEventListener('change', e => patchSettings({ default_preset: e.target.value }))
  $('defaultStrategySelect').addEventListener('change', e => patchSettings({ default_strategy: e.target.value }))
  $('synthesisEffortSelect').addEventListener('change', e => patchSettings({ synthesis_effort: e.target.value }))
  $('defaultModelSelect').addEventListener('change', e => patchSettings({ default_model: e.target.value }))
  $('maxEffortSelect').addEventListener('change', e => patchSettings({ max_effort: e.target.value === 'none' ? null : e.target.value }))
  $('maxConcurrencyInput').addEventListener('change', e => patchSettings({ max_concurrency: Number(e.target.value) }))
  $('jobTimeoutInput').addEventListener('change', e => patchSettings({ job_timeout_ms: Number(e.target.value) * 1000 }))
  $('idleTimeoutInput').addEventListener('change', e => patchSettings({ idle_timeout_ms: Number(e.target.value) * 1000 }))
  $('structuredRepliesCheck').addEventListener('change', e => patchSettings({ structured_subagent_replies: e.target.checked }))
  $('autoMatchSessionCheck').addEventListener('change', e => patchSettings({ auto_match_session: e.target.checked }))
  if ($('antiDowngradeRetryCheck')) {
    $('antiDowngradeRetryCheck').addEventListener('change', e => patchSettings({ anti_downgrade_retry: e.target.checked }))
  }
  $('autoFollowCheck').addEventListener('change', e => { state.autoFollow = e.target.checked })
  $('resetSettingsBtn').addEventListener('click', () => patchSettings({ reset: true }))

  $('statusFilter').addEventListener('change', e => {
    state.filter = e.target.value
    renderJobList()
  })

  // Guide Modal
  const openGuide = () => { closeMobileDrawer(); populateGuideSnippets(); $('guideModal').hidden = false }
  const closeGuide = () => { $('guideModal').hidden = true }
  $('openGuideBtn').addEventListener('click', openGuide)
  $('waitingGuideBtn').addEventListener('click', openGuide)
  $('closeGuideBtn').addEventListener('click', closeGuide)
  $('guideModal').addEventListener('click', e => { if (e.target === $('guideModal')) closeGuide() })

  for (const btn of $('guideTabs').querySelectorAll('.tab')) {
    btn.addEventListener('click', () => {
      for (const b of $('guideTabs').querySelectorAll('.tab')) b.classList.remove('active')
      btn.classList.add('active')
      for (const p of $('guideModal').querySelectorAll('.tab-panel')) p.hidden = true
      $(`tab-${btn.dataset.tab}`).hidden = false
    })
  }
  for (const btn of $('guideModal').querySelectorAll('[data-copy-target]')) {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.copyTarget)
      if (target) { navigator.clipboard?.writeText(target.textContent); showToast('已复制') }
    })
  }

  // Debug Modal
  const openDebug = () => { closeMobileDrawer(); $('debugModal').hidden = false; $('taskPrompt').focus() }
  const closeDebug = () => { $('debugModal').hidden = true }
  $('openDebugBtn').addEventListener('click', openDebug)
  $('waitingDebugBtn').addEventListener('click', openDebug)
  $('closeDebugBtn').addEventListener('click', closeDebug)
  $('debugModal').addEventListener('click', e => { if (e.target === $('debugModal')) closeDebug() })
  $('addSubagentRowBtn').addEventListener('click', () => addSubagentBuilderRow())

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeGuide(); closeDebug(); closeMobileDrawer() }
  })

  const form = $('submitForm')
  $('fileInput').addEventListener('change', e => { if (e.target.files?.length) addLocalFiles(e.target.files); e.target.value = '' })
  form.addEventListener('dragover', e => e.preventDefault())
  form.addEventListener('drop', e => { e.preventDefault(); if (e.dataTransfer?.files?.length) addLocalFiles(e.dataTransfer.files) })
  $('taskPrompt').addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); form.requestSubmit() }
  })

  form.addEventListener('submit', async e => {
    e.preventDefault()
    const prompt = $('taskPrompt').value.trim()
    if (!prompt) return showToast('请输入任务描述')

    const subagents = []
    for (const row of $('subagentRows').querySelectorAll('.subagent-row')) {
      const p = row.querySelector('.sa-prompt').value.trim()
      if (!p) continue
      subagents.push({
        role: row.querySelector('.sa-role').value.trim() || undefined,
        effort: row.querySelector('.sa-effort').value,
        prompt: p,
      })
    }

    const payload = {
      prompt,
      mode: $('taskMode').value,
      model: $('taskModel').value,
      strategy: $('taskStrategy').value,
      files: state.files,
    }
    const cVal = $('taskCount').value
    if (cVal !== 'auto') payload.count = Number(cVal)
    if ($('taskEffort').value) payload.effort = $('taskEffort').value
    if (subagents.length > 0) payload.subagents = subagents

    const btn = $('submitBtn')
    btn.disabled = true
    try {
      const res = await api('/api/jobs', { method: 'POST', body: JSON.stringify(payload) })
      $('taskPrompt').value = ''
      $('subagentRows').innerHTML = ''
      state.files = []
      renderFilePills()
      closeDebug()
      await loadJobs()
      await selectJob(res.job.job_id)
      showToast('已发送')
    } catch (err) {
      showToast(err.message)
    } finally {
      btn.disabled = false
    }
  })

  $('cancelJobBtn').addEventListener('click', async () => {
    if (!state.selectedJobId) return
    try {
      await api(`/api/jobs/${encodeURIComponent(state.selectedJobId)}/cancel`, { method: 'POST' })
      showToast('已取消')
    } catch (err) { showToast(err.message) }
  })

  $('copyFollowupBtn').addEventListener('click', () => {
    if (!state.selectedJob?.followup) return
    navigator.clipboard?.writeText(state.selectedJob.followup)
    const label = $('copyFollowupLabel')
    label.textContent = '已复制续接'
    setTimeout(() => { label.textContent = '复制续接' }, 1500)
  })

  $('toggleRawSummaryBtn').addEventListener('click', () => {
    state.showRawSummary = !state.showRawSummary
    renderInspector()
  })

  $('copySummaryBtn').addEventListener('click', () => {
    const txt = state.selectedJob?.result?.consolidated_summary || state.selectedJob?.result?.summary || ''
    if (txt) { navigator.clipboard?.writeText(txt); showToast('已复制') }
  })

  $('copyApplyCmdBtn').addEventListener('click', () => {
    const cmd = $('diffsCard').dataset.applyCmd
    if (cmd) { navigator.clipboard?.writeText(cmd); showToast('已复制') }
  })

  if ($('revertJobBtn')) {
    $('revertJobBtn').addEventListener('click', async () => {
      if (!state.selectedJobId) return
      const btn = $('revertJobBtn')
      btn.disabled = true
      try {
        const res = await api(`/api/jobs/${encodeURIComponent(state.selectedJobId)}/revert`, { method: 'POST', body: '{}' })
        showToast(`已撤销 ${res.reverted.length} 个文件的落盘`)
        await selectJob(state.selectedJobId)
      } catch (err) {
        showToast(err.message)
      } finally {
        btn.disabled = false
      }
    })
  }

  $('applyJobBtn').addEventListener('click', async () => {
    if (!state.selectedJobId) return
    const btn = $('applyJobBtn')
    btn.disabled = true
    try {
      const res = await api(`/api/jobs/${encodeURIComponent(state.selectedJobId)}/apply`, { method: 'POST', body: '{}' })
      showToast(`已落盘 ${res.applied.length} 个文件`)
      await selectJob(state.selectedJobId)
    } catch (err) {
      showToast(err.message)
    } finally {
      btn.disabled = false
    }
  })

  setInterval(() => {
    if (state.selectedJob?.status === 'running') {
      state.selectedJob.elapsed_seconds += 1
      const el = $('detailElapsed')
      if (el) el.textContent = `${state.selectedJob.elapsed_seconds}s`
    }
  }, 1000)

  setInterval(() => { loadState().catch(() => {}) }, 30000)
}

async function init() {
  bindEvents()
  await loadState()
  await loadJobs()
  renderFilePills()
  connectSse()
  if (state.jobs.length > 0) {
    await selectJob(state.jobs[0].job_id)
  } else {
    renderInspector()
  }
}

init().catch(err => showToast(err.message))
