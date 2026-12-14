'use strict'

const state = {
  sys: null,
  settings: null,
  jobs: [],
  selectedJobId: null,
  selectedJob: null,
  showComposer: true,
  showRawSummary: false,
  followupId: null,
  files: [],
  filter: 'all',
  sse: null,
}

const $ = id => document.getElementById(id)

function showToast(msg) {
  const el = $('toast')
  el.textContent = msg
  el.hidden = false
  clearTimeout(showToast._t)
  showToast._t = setTimeout(() => { el.hidden = true }, 2200)
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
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

  const closeUl = () => {
    if (inUl) { out.push('</ul>'); inUl = false }
  }

  const inline = s => s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')

  for (const line of lines) {
    const trimmed = line.trim()
    if (/^\u0000CODEBLOCK_\d+\u0000$/.test(trimmed)) {
      closeUl()
      out.push(trimmed)
      continue
    }
    const h = line.match(/^(#{1,4})\s+(.+)$/)
    if (h) {
      closeUl()
      const level = Math.min(4, h[1].length)
      out.push(`<h${level}>${inline(h[2])}</h${level}>`)
      continue
    }
    const li = line.match(/^\s*[-*]\s+(.+)$/)
    if (li) {
      if (!inUl) { out.push('<ul>'); inUl = true }
      out.push(`<li>${inline(li[1])}</li>`)
      continue
    }
    closeUl()
    if (!trimmed) out.push('')
    else out.push(`<p>${inline(line)}</p>`)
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

/* ==================== Theme ==================== */
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme)
  localStorage.setItem('dot-stack-theme', theme)
  $('themeIconSun').hidden = theme === 'light'
  $('themeIconMoon').hidden = theme === 'dark'
}

function initTheme() {
  const saved = localStorage.getItem('dot-stack-theme')
  applyTheme(saved === 'dark' ? 'dark' : 'light')
}

/* ==================== Header & Status ==================== */
function renderHeader() {
  if (!state.sys) return
  $('versionBadge').textContent = `v${state.sys.version}`
  $('mcpBadge').textContent = `MCP :${state.sys.mcp_port}`

  const bridgeDot = $('bridgeDot')
  const bridgeEl = $('bridgeBadge')
  if (state.sys.bridge?.ok) {
    bridgeDot.className = 'status-dot ok'
    bridgeEl.textContent = `Bridge :${state.sys.bridge_port} 已连接`
  } else {
    bridgeDot.className = 'status-dot offline'
    bridgeEl.textContent = `Bridge :${state.sys.bridge_port} 离线`
  }

  const running = state.jobs.filter(j => j.status === 'running').length
  const maxC = state.settings?.max_concurrency ?? 2
  $('concurrencyBadge').textContent = `并发 ${running}/${maxC}`

  const cred = state.sys.credentials
  const credEl = $('credBadge')
  const credSep = $('credSep')
  if (cred && cred.available) {
    credEl.hidden = false
    credSep.hidden = false
    credEl.textContent = cred.expired ? 'Token 已过期' : `Token ${cred.days_left}d`
  } else {
    credEl.hidden = true
    credSep.hidden = true
  }
}

/* ==================== Settings ==================== */
function renderSettingsControls() {
  if (!state.sys || !state.settings) return
  const efforts = state.sys.valid_efforts || []
  const s = state.settings

  const seg = $('defaultEffortSeg')
  seg.innerHTML = ''
  for (const eff of efforts) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'seg-btn' + (s.default_effort === eff ? ' active' : '')
    btn.textContent = eff
    btn.addEventListener('click', () => patchSettings({ default_effort: eff }))
    seg.appendChild(btn)
  }

  const maxSel = $('maxEffortSelect')
  maxSel.innerHTML = '<option value="none">不限制</option>' +
    efforts.map(e => `<option value="${e}">${e}</option>`).join('')
  maxSel.value = s.max_effort || 'none'

  $('defaultCountSelect').value = String(s.default_count)
  $('defaultModeSelect').value = s.default_mode
  $('maxConcurrencyInput').value = String(s.max_concurrency)
  $('jobTimeoutInput').value = String(Math.round(s.job_timeout_ms / 1000))
  $('idleTimeoutInput').value = String(Math.round(s.idle_timeout_ms / 1000))
  $('structuredRepliesCheck').checked = Boolean(s.structured_subagent_replies)

  const taskEffort = $('taskEffort')
  const prevEffort = taskEffort.value
  taskEffort.innerHTML = `<option value="">Effort: 默认 (${s.default_effort})</option>` +
    efforts.map(e => `<option value="${e}">Effort: ${e}</option>`).join('')
  taskEffort.value = prevEffort

  const taskModel = $('taskModel')
  const models = state.sys.models || [s.default_model]
  const prevModel = taskModel.value
  taskModel.innerHTML = models.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('')
  taskModel.value = models.includes(prevModel) ? prevModel : s.default_model

  if (!$('taskPrompt').value.trim()) {
    $('taskCount').value = String(s.default_count)
    $('taskMode').value = s.default_mode
    $('taskStructured').checked = Boolean(s.structured_subagent_replies)
  }
}

async function patchSettings(patch) {
  try {
    const res = await api('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) })
    state.settings = res.settings
    renderSettingsControls()
    renderHeader()
    showToast('已更新并同步至 MCP / CLI')
  } catch (err) {
    showToast('保存失败：' + err.message)
  }
}

/* ==================== Sidebar Job List ==================== */
function renderJobList() {
  const container = $('jobList')
  const filtered = state.filter === 'all'
    ? state.jobs
    : state.jobs.filter(j => j.status === state.filter)

  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-sidebar">暂无匹配任务</div>'
    return
  }

  container.innerHTML = filtered.map(j => {
    const active = !state.showComposer && state.selectedJobId === j.job_id ? ' active' : ''
    return `
      <div class="job-item${active}" data-id="${escapeHtml(j.job_id)}">
        <div class="job-item-title-row">
          <span class="status-dot ${escapeHtml(j.status)}"></span>
          <span class="job-item-task">${escapeHtml(j.task || '(无描述)')}</span>
        </div>
        <div class="job-item-meta">
          <span>${escapeHtml(j.effort || '-')}</span>
          <span>·</span>
          <span>${escapeHtml(j.agents_summary || '0/0')}</span>
          <span>·</span>
          <span>${j.elapsed_seconds}s</span>
        </div>
      </div>
    `
  }).join('')

  for (const el of container.querySelectorAll('.job-item')) {
    el.addEventListener('click', () => selectJob(el.dataset.id))
  }
}

/* ==================== Subagents & Diffs ==================== */
function renderSubagentCards(job) {
  const grid = $('subagentsGrid')
  const agents = Array.isArray(job.agents) ? job.agents : []
  const replies = Array.isArray(job.result?.subagent_replies) ? job.result.subagent_replies : []

  $('subagentsCountHint').textContent = `${job.agents_completed || 0}/${job.agents_seen || job.count || 0}`

  const cards = []
  const usedAgentIds = new Set()

  for (const rep of replies) {
    if (rep.agent_id) usedAgentIds.add(rep.agent_id)
    cards.push({
      role: rep.role || rep.path || 'Subagent',
      path: rep.path,
      status: rep.status || 'completed',
      model: rep.model || job.model,
      effort: rep.effort || job.effort,
      duration_ms: rep.duration_ms,
      content: rep.content,
    })
  }

  for (const a of agents) {
    if (a.id && usedAgentIds.has(a.id)) continue
    cards.push({
      role: (a.path || a.id || 'Subagent').replace(/^\/root\//, ''),
      path: a.path,
      status: a.status || 'started',
      model: a.model || job.model,
      effort: a.effort || job.effort,
      duration_ms: a.duration_ms,
      content: null,
    })
  }

  if (cards.length === 0) {
    grid.innerHTML = job.status === 'running'
      ? '<div class="empty-inline">等待云端主线程拉起子代理…</div>'
      : '<div class="empty-inline">本次任务未返回独立子代理事件。</div>'
    return
  }

  grid.innerHTML = cards.map((c, idx) => {
    const dur = c.duration_ms != null ? `${(c.duration_ms / 1000).toFixed(1)}s` : (c.status === 'started' ? '运行中…' : '')
    const replyHtml = c.content
      ? `<div class="agent-reply markdown-body">${renderMarkdown(c.content)}</div>`
      : (job.status === 'running'
          ? '<div class="agent-reply empty-inline">正在执行中，完成后在此显示独立回复…</div>'
          : '<div class="agent-reply empty-inline">未分节输出，请查看下方综合汇总。</div>')
    return `
      <div class="agent-card">
        <div class="agent-card-head">
          <div class="agent-role-wrap">
            <span class="status-dot ${escapeHtml(c.status)}"></span>
            <span class="agent-role">${escapeHtml(c.role)}</span>
            ${c.path ? `<span class="agent-path">${escapeHtml(c.path)}</span>` : ''}
          </div>
          ${c.content ? `<button class="btn-text copy-agent-btn" data-idx="${idx}" type="button">复制</button>` : ''}
        </div>
        <div class="agent-meta">
          ${c.model ? `<span>${escapeHtml(c.model)}</span>` : ''}
          ${c.effort ? `<span>effort ${escapeHtml(c.effort)}</span>` : ''}
          ${dur ? `<span>${escapeHtml(dur)}</span>` : ''}
        </div>
        ${replyHtml}
      </div>
    `
  }).join('')

  for (const btn of grid.querySelectorAll('.copy-agent-btn')) {
    btn.addEventListener('click', () => {
      const c = cards[Number(btn.dataset.idx)]
      if (c?.content) {
        navigator.clipboard?.writeText(c.content)
        showToast(`已复制 ${c.role} 的回复`)
      }
    })
  }
}

function renderDiffs(job) {
  const diffs = Array.isArray(job.result?.diffs) ? job.result.diffs : []
  const card = $('diffsCard')
  if (diffs.length === 0) {
    card.hidden = true
    return
  }
  card.hidden = false
  $('cliApplyHint').textContent = `node bin/dot-cli.js apply ${job.job_id} --dry-run`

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
            <span class="diff-stats-add">+${d.added}</span>
            <span class="diff-stats-del">-${d.removed}</span>
          </div>
          <button class="btn-text copy-diff-btn" data-idx="${idx}" type="button">复制 Diff</button>
        </div>
        <pre class="diff-pre">${lines || '<span class="diff-line ctx">(无文本差异)</span>'}</pre>
      </div>
    `
  }).join('')

  for (const btn of container.querySelectorAll('.copy-diff-btn')) {
    btn.addEventListener('click', () => {
      const d = diffs[Number(btn.dataset.idx)]
      if (d) {
        navigator.clipboard?.writeText(d.unified_diff || '')
        showToast(`已复制 ${d.name} 的 Diff`)
      }
    })
  }
}

/* ==================== Inspector ==================== */
function renderInspector() {
  const job = state.selectedJob
  if (state.showComposer || !job) {
    $('composerView').hidden = false
    $('inspectorView').hidden = true
    $('closeComposerBtn').hidden = !job
    return
  }

  $('composerView').hidden = true
  $('inspectorView').hidden = false
  $('closeComposerBtn').hidden = true

  const stEl = $('detailStatus')
  stEl.className = `status-pill status-${job.status}`
  stEl.innerHTML = `<span class="status-dot ${escapeHtml(job.status)}"></span>${escapeHtml(job.status)}`

  $('detailSource').textContent = (job.source || 'mcp').toUpperCase()
  $('detailEffort').textContent = job.effort_clamped
    ? `effort ${job.effort} (由 ${job.requested_effort} 夹取)`
    : `effort ${job.effort || '-'}`
  $('detailModel').textContent = job.model || '-'
  $('detailMode').textContent = job.mode === 'workspace_write' ? 'workspace_write' : 'readonly'
  $('detailElapsed').textContent = `${job.elapsed_seconds}s`

  const idleEl = $('detailIdle')
  if (job.status === 'running') {
    idleEl.hidden = false
    idleEl.textContent = `静默 ${job.last_event_seconds_ago}s`
  } else {
    idleEl.hidden = true
  }

  $('cancelJobBtn').hidden = job.status !== 'running'
  $('followupJobBtn').hidden = !job.followup

  $('detailPrompt').textContent = job.prompt || job.task || ''

  const metaParts = [job.job_id]
  if (job.parent_followup) metaParts.push(`parent ${job.parent_followup}`)
  if (job.followup) metaParts.push(`followup ${job.followup}`)
  if (job.files && job.files.length) metaParts.push(`files: ${job.files.map(f => f.name).join(', ')}`)
  $('detailMeta').textContent = metaParts.join('  ·  ')

  const errEl = $('detailError')
  if (job.error) {
    errEl.hidden = false
    errEl.textContent = job.error
  } else {
    errEl.hidden = true
  }

  const prog = Array.isArray(job.progress) ? job.progress : []
  const progCard = $('progressCard')
  if (prog.length > 0) {
    progCard.hidden = false
    $('progressList').innerHTML = prog.map(p => {
      const t = p.ts ? new Date(p.ts).toLocaleTimeString() : ''
      return `<li><span class="progress-ts">${escapeHtml(t)}</span>${escapeHtml(p.text)}</li>`
    }).join('')
  } else {
    progCard.hidden = true
  }

  renderSubagentCards(job)

  const sumCard = $('summaryCard')
  if (job.result && (job.result.consolidated_summary || job.result.summary)) {
    sumCard.hidden = false
    const content = state.showRawSummary
      ? job.result.summary
      : (job.result.consolidated_summary || job.result.summary)
    $('toggleRawSummaryBtn').textContent = state.showRawSummary ? '汇总视图' : '查看原文'
    $('summaryBody').innerHTML = state.showRawSummary
      ? `<pre><code>${escapeHtml(content)}</code></pre>`
      : renderMarkdown(content)
  } else {
    sumCard.hidden = true
  }

  renderDiffs(job)
}

/* ==================== Data & Files ==================== */
async function loadState() {
  state.sys = await api('/api/state')
  state.settings = state.sys.settings
  renderHeader()
  renderSettingsControls()
}

async function loadJobs() {
  const res = await api('/api/jobs?limit=50')
  state.jobs = res.jobs || []
  renderHeader()
  renderJobList()
}

async function selectJob(id) {
  state.selectedJobId = id
  state.showComposer = false
  state.showRawSummary = false
  try {
    const res = await api(`/api/jobs/${encodeURIComponent(id)}`)
    state.selectedJob = res.job
    renderJobList()
    renderInspector()
  } catch (err) {
    showToast('加载任务失败：' + err.message)
  }
}

function renderFilePills() {
  const totalBytes = state.files.reduce((acc, f) => acc + new Blob([f.content]).size, 0)
  $('fileStats').textContent = state.files.length > 0
    ? `附件 ${state.files.length}/20 (${(totalBytes / 1024).toFixed(0)} KB)`
    : '附件'

  const container = $('filePills')
  container.hidden = state.files.length === 0
  container.innerHTML = state.files.map((f, i) => `
    <span class="file-pill">
      <span>${escapeHtml(f.name)}</span>
      <button type="button" data-idx="${i}" title="移除">×</button>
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
    if (state.files.length >= 20) {
      showToast('最多只能附带 20 个文件')
      break
    }
    const content = await file.text()
    if (content.includes('\0')) {
      showToast(`跳过二进制文件：${file.name}`)
      continue
    }
    const cleanName = file.name.replace(/[\\/]/g, '_')
    if (state.files.some(f => f.name === cleanName)) {
      showToast(`文件名重复，已跳过：${cleanName}`)
      continue
    }
    state.files.push({ name: cleanName, content })
  }
  renderFilePills()
}

function openComposer({ followupId = null } = {}) {
  state.showComposer = true
  state.followupId = followupId
  if (followupId) {
    $('composerTitle').textContent = '继续追问这一轮会话'
    $('followupBanner').hidden = false
    $('followupValue').textContent = followupId
  } else {
    $('composerTitle').textContent = '想让云端子代理协作完成什么？'
    $('followupBanner').hidden = true
  }
  renderJobList()
  renderInspector()
  $('taskPrompt').focus()
}

/* ==================== SSE ==================== */
function connectSse() {
  if (state.sse) state.sse.close()
  const es = new EventSource('/api/events')
  state.sse = es

  const refreshIfSelected = async jobId => {
    await loadJobs()
    if (state.selectedJobId && (!jobId || state.selectedJobId === jobId)) {
      const res = await api(`/api/jobs/${encodeURIComponent(state.selectedJobId)}`).catch(() => null)
      if (res?.job) {
        state.selectedJob = res.job
        renderInspector()
      }
    }
  }

  es.addEventListener('connected', () => {
    $('sseDot').className = 'status-dot ok'
    $('sseLabel').textContent = '实时'
  })
  es.onerror = () => {
    $('sseDot').className = 'status-dot offline'
    $('sseLabel').textContent = '重连中'
  }
  es.addEventListener('settings_updated', e => {
    try {
      state.settings = JSON.parse(e.data)
      renderSettingsControls()
      renderHeader()
    } catch {}
  })
  for (const evtName of ['job_created', 'job_progress', 'job_agent', 'job_done', 'job_error', 'job_cancelled']) {
    es.addEventListener(evtName, e => {
      const data = JSON.parse(e.data)
      refreshIfSelected(data.job_id)
    })
  }
}

/* ==================== Events ==================== */
function bindEvents() {
  $('themeToggleBtn').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'light'
    applyTheme(cur === 'light' ? 'dark' : 'light')
  })

  $('toggleSettingsBtn').addEventListener('click', () => {
    const drawer = $('settingsBar')
    drawer.hidden = !drawer.hidden
    $('toggleSettingsBtn').classList.toggle('active', !drawer.hidden)
  })

  $('newTaskBtn').addEventListener('click', () => openComposer({ followupId: null }))
  $('closeComposerBtn').addEventListener('click', () => {
    state.showComposer = false
    renderJobList()
    renderInspector()
  })
  $('clearFollowupBtn').addEventListener('click', () => openComposer({ followupId: null }))

  $('maxEffortSelect').addEventListener('change', e => {
    patchSettings({ max_effort: e.target.value === 'none' ? null : e.target.value })
  })
  $('defaultCountSelect').addEventListener('change', e => patchSettings({ default_count: Number(e.target.value) }))
  $('defaultModeSelect').addEventListener('change', e => patchSettings({ default_mode: e.target.value }))
  $('maxConcurrencyInput').addEventListener('change', e => patchSettings({ max_concurrency: Number(e.target.value) }))
  $('jobTimeoutInput').addEventListener('change', e => patchSettings({ job_timeout_ms: Number(e.target.value) * 1000 }))
  $('idleTimeoutInput').addEventListener('change', e => patchSettings({ idle_timeout_ms: Number(e.target.value) * 1000 }))
  $('structuredRepliesCheck').addEventListener('change', e => patchSettings({ structured_subagent_replies: e.target.checked }))
  $('resetSettingsBtn').addEventListener('click', () => patchSettings({ reset: true }))

  $('statusFilter').addEventListener('change', e => {
    state.filter = e.target.value
    renderJobList()
  })

  const dz = $('submitForm')
  $('fileInput').addEventListener('change', e => {
    if (e.target.files?.length) addLocalFiles(e.target.files)
    e.target.value = ''
  })
  dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('dragover') })
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'))
  dz.addEventListener('drop', e => {
    e.preventDefault()
    dz.classList.remove('dragover')
    if (e.dataTransfer?.files?.length) addLocalFiles(e.dataTransfer.files)
  })

  $('taskPrompt').addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      $('submitForm').requestSubmit()
    }
  })

  $('submitForm').addEventListener('submit', async e => {
    e.preventDefault()
    const prompt = $('taskPrompt').value.trim()
    if (!prompt) return showToast('请输入任务描述')

    const payload = {
      prompt,
      count: Number($('taskCount').value),
      mode: $('taskMode').value,
      model: $('taskModel').value,
      structured_subagent_replies: $('taskStructured').checked,
      files: state.files,
    }
    if ($('taskEffort').value) payload.effort = $('taskEffort').value
    if (state.followupId) payload.followup = state.followupId

    const btn = $('submitBtn')
    btn.disabled = true
    try {
      const res = await api('/api/jobs', { method: 'POST', body: JSON.stringify(payload) })
      $('taskPrompt').value = ''
      state.files = []
      state.followupId = null
      renderFilePills()
      await loadJobs()
      await selectJob(res.job.job_id)
      showToast('已派发')
    } catch (err) {
      showToast('提交失败：' + err.message)
    } finally {
      btn.disabled = false
    }
  })

  $('cancelJobBtn').addEventListener('click', async () => {
    if (!state.selectedJobId) return
    try {
      await api(`/api/jobs/${encodeURIComponent(state.selectedJobId)}/cancel`, { method: 'POST' })
      showToast('已取消任务')
    } catch (err) {
      showToast('取消失败：' + err.message)
    }
  })

  $('followupJobBtn').addEventListener('click', () => {
    if (state.selectedJob?.followup) openComposer({ followupId: state.selectedJob.followup })
  })

  $('toggleRawSummaryBtn').addEventListener('click', () => {
    state.showRawSummary = !state.showRawSummary
    renderInspector()
  })

  $('copySummaryBtn').addEventListener('click', () => {
    const txt = state.selectedJob?.result?.consolidated_summary || state.selectedJob?.result?.summary || ''
    if (txt) {
      navigator.clipboard?.writeText(txt)
      showToast('已复制综合汇总')
    }
  })

  $('copyApplyCmdBtn').addEventListener('click', () => {
    const cmd = $('cliApplyHint').textContent
    if (cmd) {
      navigator.clipboard?.writeText(cmd)
      showToast('已复制 apply 命令')
    }
  })

  setInterval(() => {
    if (state.selectedJob?.status === 'running' && !state.showComposer) {
      state.selectedJob.elapsed_seconds += 1
      state.selectedJob.last_event_seconds_ago += 1
      $('detailElapsed').textContent = `${state.selectedJob.elapsed_seconds}s`
      $('detailIdle').textContent = `静默 ${state.selectedJob.last_event_seconds_ago}s`
    }
  }, 1000)

  setInterval(() => { loadState().catch(() => {}) }, 30000)
}

async function init() {
  initTheme()
  bindEvents()
  await loadState()
  await loadJobs()
  renderFilePills()
  connectSse()
  if (state.jobs.length > 0) {
    await selectJob(state.jobs[0].job_id)
  } else {
    openComposer()
  }
}

init().catch(err => showToast('初始化失败：' + err.message))
