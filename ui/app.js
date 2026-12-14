'use strict'

const state = {
  sys: null,
  settings: null,
  jobs: [],
  selectedJobId: null,
  selectedJob: null,
  showRawSummary: false,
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
  showToast._t = setTimeout(() => { el.hidden = true }, 2000)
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
  const closeUl = () => { if (inUl) { out.push('</ul>'); inUl = false } }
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

function populateGuideSnippets() {
  const mcpPort = state.sys?.mcp_port || 14327
  $('relayPromptCode').textContent = [
    '你是一个纯粹的「中转传话助手」，严禁自己直接回答用户的编码、架构、审查或分析问题。',
    '',
    '收到用户的任何正式任务后，严格按以下流程执行：',
    '1. 只调用 **1 次** `dot_delegate_async`（切勿对同一问题并发调用多次或复用同一个 `followup`）：将用户的完整原始需求原样放入 `prompt`，按用户要求或任务维度设置 `count`（1–4），并给当前对话传一个简短稳定的 `session` 名称（如项目名/主题名）以便自动续接原对话；如有相关文本文件，一并放入 `files`。',
    '2. 不要自行覆盖 `effort` 与 `model`（由用户的 Dot-Stack 本地控制面板接管）。',
    '3. 拿到 `job_id` 后，调用 `dot_job(job_id, wait_seconds: 20)` 等待完成；若仍为 `running`，继续调用直到 `done` / `error` / `cancelled`。',
    '4. 完成后忠实呈现 `result.subagent_replies`（各子代理独立结论）、`result.consolidated_summary`（汇总）与 `diffs`（如有代码改动），并在末尾附上 `followup` ID。',
    '5. 仅当用户明确说“取消任务”或“修改配置”时，才调用 `dot_cancel` 或 `dot_config`。',
  ].join('\n')

  $('agMcpCode').textContent = JSON.stringify({
    mcpServers: {
      'dot-stack': {
        serverUrl: `http://127.0.0.1:${mcpPort}/mcp`,
      },
    },
  }, null, 2)

  $('chatgptSetupCode').textContent = [
    '1. 运行公网隧道（仅暴露 MCP 端口）：',
    '   bash scripts/start-funnel.sh',
    '',
    '2. ChatGPT App → 设置 → 连接器 → 新增自定义连接器：',
    '   URL：https://<你的-tailscale-域名>.ts.net/mcp',
    '   认证：No authentication',
    '',
    '3. 在自定义指令 / Project 中贴入「传话提示词」即可。',
  ].join('\n')
}

function renderHeader() {
  if (!state.sys) return
  const ok = Boolean(state.sys.bridge?.ok)
  const dotCls = ok ? 'dot ok' : 'dot offline'
  $('bridgeDot').className = dotCls
  $('paneBridgeDot').className = dotCls
  $('bridgeBadge').textContent = ok ? '在线' : 'Bridge 离线'

  const running = state.jobs.filter(j => j.status === 'running').length
  const maxC = state.settings?.max_concurrency ?? 2
  const concText = `${running}/${maxC}`
  $('concurrencyBadge').textContent = concText
  $('paneConc').textContent = concText

  const cred = state.sys.credentials
  const tips = [`Bridge :${state.sys.bridge_port}`, `MCP :${state.sys.mcp_port}`]
  if (cred?.available) tips.push(cred.expired ? 'Token 已过期' : `Token 剩 ${cred.days_left} 天`)
  const tipStr = tips.join(' · ')
  $('sidebarHealth').title = tipStr
  $('paneBridgeDot').title = (ok ? '在线 · ' : '离线 · ') + tipStr
}

function renderControls() {
  if (!state.sys || !state.settings) return
  const efforts = state.sys.valid_efforts || []
  const s = state.settings

  const effSel = $('defaultEffortSelect')
  effSel.innerHTML = efforts.map(e => `<option value="${e}">Effort · ${e}</option>`).join('')
  effSel.value = s.default_effort

  $('defaultCountSelect').value = String(s.default_count)
  $('defaultModeSelect').value = s.default_mode

  const ovBtn = $('panelOverrideBtn')
  ovBtn.classList.toggle('on', Boolean(s.panel_override))
  ovBtn.setAttribute('aria-pressed', String(Boolean(s.panel_override)))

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

  // Debug modal
  const taskEffort = $('taskEffort')
  taskEffort.innerHTML = `<option value="">默认 (${s.default_effort})</option>` +
    efforts.map(e => `<option value="${e}">${e}</option>`).join('')
  const taskModel = $('taskModel')
  taskModel.innerHTML = models.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('')
  taskModel.value = s.default_model
  $('taskCount').value = s.default_count === 'auto' ? '2' : String(s.default_count)
  $('taskMode').value = s.default_mode === 'auto' ? 'readonly' : s.default_mode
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
    container.innerHTML = '<div class="empty-sidebar">暂无任务</div>'
    return
  }

  container.innerHTML = filtered.map(j => {
    const active = state.selectedJobId === j.job_id ? ' active' : ''
    return `
      <div class="job-item${active}" data-id="${escapeHtml(j.job_id)}">
        <div class="job-item-row">
          <span class="dot ${escapeHtml(j.status)}"></span>
          <span class="job-item-title">${escapeHtml(j.task || '未命名任务')}</span>
        </div>
        <div class="job-item-sub">${escapeHtml(j.effort || '-')} · ${j.elapsed_seconds}s</div>
      </div>
    `
  }).join('')

  for (const el of container.querySelectorAll('.job-item')) {
    el.addEventListener('click', () => selectJob(el.dataset.id))
  }
}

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
      role: rep.role || (rep.path || 'Subagent').replace(/^\/root\//, ''),
      status: rep.status || 'completed',
      duration_ms: rep.duration_ms,
      content: rep.content,
    })
  }

  for (const a of agents) {
    if (a.id && usedAgentIds.has(a.id)) continue
    cards.push({
      role: (a.path || a.id || 'Subagent').replace(/^\/root\//, ''),
      status: a.status || 'started',
      duration_ms: a.duration_ms,
      content: null,
    })
  }

  if (cards.length === 0) {
    grid.innerHTML = job.status === 'running'
      ? '<div class="placeholder-text">正在拉起子代理…</div>'
      : '<div class="placeholder-text">本次未拆分独立子代理回复，请看下方汇总。</div>'
    return
  }

  grid.innerHTML = cards.map((c, idx) => {
    const dur = c.duration_ms != null ? `${(c.duration_ms / 1000).toFixed(1)}s` : (c.status === 'started' ? '思考中…' : '')
    const body = c.content
      ? `<div class="agent-body markdown-body">${renderMarkdown(c.content)}</div>`
      : `<div class="placeholder-text">${job.status === 'running' ? '执行中…' : '见下方汇总'}</div>`
    return `
      <div class="agent-card">
        <div class="agent-head">
          <div class="agent-title-wrap">
            <span class="dot ${escapeHtml(c.status)}"></span>
            <span class="agent-role">${escapeHtml(c.role)}</span>
            ${dur ? `<span class="agent-sub">${escapeHtml(dur)}</span>` : ''}
          </div>
          ${c.content ? `<button class="text-btn agent-copy" data-idx="${idx}" type="button">复制</button>` : ''}
        </div>
        ${body}
      </div>
    `
  }).join('')

  for (const btn of grid.querySelectorAll('.agent-copy')) {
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
  if (diffs.length === 0) {
    card.hidden = true
    return
  }
  card.hidden = false
  card.dataset.applyCmd = `node bin/dot-cli.js apply ${job.job_id} --dry-run`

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
          <button class="text-btn copy-diff-btn" data-idx="${idx}" type="button">复制</button>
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

  $('detailPrompt').textContent = job.prompt || job.task || ''

  const statusText = STATUS_LABEL[job.status] || job.status
  const parts = [
    `<span class="dot ${escapeHtml(job.status)}"></span><span>${escapeHtml(statusText)}</span>`,
    `<span>${escapeHtml(job.effort || '-')}</span>`,
    `<span>${job.count || '-'} 代理</span>`,
    `<span>${job.mode === 'workspace_write' ? 'Diff' : '只读'}</span>`,
    `<span id="detailElapsed">${job.elapsed_seconds}s</span>`,
  ]
  if (job.matched_session_reason || job.parent_followup) {
    parts.push('<span>已续接原对话</span>')
  }
  if (job.status === 'running' && job.last_event_seconds_ago > 5) {
    parts.push(`<span id="detailIdle">静默 ${job.last_event_seconds_ago}s</span>`)
  }
  $('detailMetaLine').innerHTML = parts.join('<span>·</span>')
  $('detailMetaLine').title = `${job.model || ''} · ${job.job_id}`

  $('cancelJobBtn').hidden = job.status !== 'running'
  $('copyFollowupBtn').hidden = !job.followup

  const errEl = $('detailError')
  if (job.error) { errEl.hidden = false; errEl.textContent = job.error }
  else { errEl.hidden = true }

  renderSubagentCards(job)

  const sumCard = $('summaryCard')
  if (job.result && (job.result.consolidated_summary || job.result.summary)) {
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
  if (prog.length > 0) {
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
  $('sidebar').classList.remove('open')
  $('drawerBackdrop').hidden = true
  try {
    const res = await api(`/api/jobs/${encodeURIComponent(id)}`)
    state.selectedJob = res.job
    renderJobList()
    renderInspector()
  } catch (err) {
    showToast(err.message)
  }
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

  es.addEventListener('settings_updated', e => {
    try {
      state.settings = JSON.parse(e.data)
      renderControls()
      renderHeader()
    } catch {}
  })

  es.addEventListener('job_created', async e => {
    const data = JSON.parse(e.data)
    await loadJobs()
    if (state.autoFollow || !state.selectedJobId) {
      await selectJob(data.job_id)
    }
  })

  for (const evtName of ['job_progress', 'job_agent', 'job_done', 'job_error', 'job_cancelled']) {
    es.addEventListener(evtName, e => {
      const data = JSON.parse(e.data)
      refreshIfSelected(data.job_id)
    })
  }
}

function bindEvents() {
  const openDrawer = () => {
    $('sidebar').classList.add('open')
    $('drawerBackdrop').hidden = false
  }
  const closeDrawer = () => {
    $('sidebar').classList.remove('open')
    $('drawerBackdrop').hidden = true
  }
  $('openDrawerBtn').addEventListener('click', openDrawer)
  $('closeDrawerBtn').addEventListener('click', closeDrawer)
  $('drawerBackdrop').addEventListener('click', closeDrawer)

  const toggleSettings = () => {
    const p = $('settingsBar')
    p.hidden = !p.hidden
    $('toggleSettingsBtn').classList.toggle('active', !p.hidden)
    $('paneSettingsBtn').classList.toggle('active', !p.hidden)
  }
  $('toggleSettingsBtn').addEventListener('click', toggleSettings)
  $('paneSettingsBtn').addEventListener('click', toggleSettings)

  $('defaultEffortSelect').addEventListener('change', e => patchSettings({ default_effort: e.target.value }))
  $('defaultCountSelect').addEventListener('change', e => patchSettings({ default_count: e.target.value === 'auto' ? 'auto' : Number(e.target.value) }))
  $('defaultModeSelect').addEventListener('change', e => patchSettings({ default_mode: e.target.value }))
  $('panelOverrideBtn').addEventListener('click', () => {
    patchSettings({ panel_override: !state.settings?.panel_override })
  })

  $('defaultModelSelect').addEventListener('change', e => patchSettings({ default_model: e.target.value }))
  $('maxEffortSelect').addEventListener('change', e => patchSettings({ max_effort: e.target.value === 'none' ? null : e.target.value }))
  $('maxConcurrencyInput').addEventListener('change', e => patchSettings({ max_concurrency: Number(e.target.value) }))
  $('jobTimeoutInput').addEventListener('change', e => patchSettings({ job_timeout_ms: Number(e.target.value) * 1000 }))
  $('idleTimeoutInput').addEventListener('change', e => patchSettings({ idle_timeout_ms: Number(e.target.value) * 1000 }))
  $('structuredRepliesCheck').addEventListener('change', e => patchSettings({ structured_subagent_replies: e.target.checked }))
  $('autoMatchSessionCheck').addEventListener('change', e => patchSettings({ auto_match_session: e.target.checked }))
  $('autoFollowCheck').addEventListener('change', e => { state.autoFollow = e.target.checked })
  $('resetSettingsBtn').addEventListener('click', () => patchSettings({ reset: true }))

  $('statusFilter').addEventListener('change', e => {
    state.filter = e.target.value
    renderJobList()
  })

  // Guide Modal
  const openGuide = () => { closeDrawer(); populateGuideSnippets(); $('guideModal').hidden = false }
  const closeGuide = () => { $('guideModal').hidden = true }
  $('openGuideBtn').addEventListener('click', openGuide)
  $('paneGuideBtn').addEventListener('click', openGuide)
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
  const openDebug = () => { closeDrawer(); $('debugModal').hidden = false; $('taskPrompt').focus() }
  const closeDebug = () => { $('debugModal').hidden = true }
  $('openDebugBtn').addEventListener('click', openDebug)
  $('paneDebugBtn').addEventListener('click', openDebug)
  $('waitingDebugBtn').addEventListener('click', openDebug)
  $('closeDebugBtn').addEventListener('click', closeDebug)
  $('debugModal').addEventListener('click', e => { if (e.target === $('debugModal')) closeDebug() })

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeGuide(); closeDebug(); closeDrawer() }
  })

  const form = $('submitForm')
  $('fileInput').addEventListener('change', e => { if (e.target.files?.length) addLocalFiles(e.target.files); e.target.value = '' })
  form.addEventListener('dragover', e => { e.preventDefault(); form.classList.add('dragover') })
  form.addEventListener('dragleave', () => form.classList.remove('dragover'))
  form.addEventListener('drop', e => { e.preventDefault(); form.classList.remove('dragover'); if (e.dataTransfer?.files?.length) addLocalFiles(e.dataTransfer.files) })

  $('taskPrompt').addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); form.requestSubmit() }
  })

  form.addEventListener('submit', async e => {
    e.preventDefault()
    const prompt = $('taskPrompt').value.trim()
    if (!prompt) return showToast('请输入内容')
    const payload = {
      prompt,
      count: Number($('taskCount').value),
      mode: $('taskMode').value,
      model: $('taskModel').value,
      files: state.files,
    }
    if ($('taskEffort').value) payload.effort = $('taskEffort').value

    const btn = $('submitBtn')
    btn.disabled = true
    try {
      const res = await api('/api/jobs', { method: 'POST', body: JSON.stringify(payload) })
      $('taskPrompt').value = ''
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
    } catch (err) {
      showToast(err.message)
    }
  })

  $('copyFollowupBtn').addEventListener('click', () => {
    if (state.selectedJob?.followup) {
      navigator.clipboard?.writeText(state.selectedJob.followup)
      showToast('已复制续接 ID')
    }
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

  setInterval(() => {
    if (state.selectedJob?.status === 'running') {
      state.selectedJob.elapsed_seconds += 1
      state.selectedJob.last_event_seconds_ago += 1
      const el = $('detailElapsed')
      if (el) el.textContent = `${state.selectedJob.elapsed_seconds}s`
      const idle = $('detailIdle')
      if (idle) idle.textContent = `静默 ${state.selectedJob.last_event_seconds_ago}s`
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
