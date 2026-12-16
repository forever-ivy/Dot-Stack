'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
const VALID_SETTING_EFFORTS = ['auto', ...VALID_EFFORTS]
const VALID_SYNTHESIS_EFFORTS = ['none', ...VALID_EFFORTS]
const VALID_MODES = ['readonly', 'workspace_write']
const VALID_SETTING_MODES = ['auto', 'readonly', 'workspace_write']
const VALID_STRATEGIES = ['auto', 'cloud', 'parallel', 'pipeline']
const EFFORT_RANK = Object.fromEntries(VALID_EFFORTS.map((e, i) => [e, i]))

function expandHome(p) {
  if (!p || typeof p !== 'string') return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function loadDotEnv(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const out = {}
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      const key = trimmed.slice(0, eq).trim()
      let val = trimmed.slice(eq + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      out[key] = val
    }
    return out
  } catch {
    return {}
  }
}

function parseIntOpt(val, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (val === undefined || val === null || val === '') return fallback
  const n = Number(val)
  if (!Number.isInteger(n) || n < min || n > max) return fallback
  return n
}

function parseBoolOpt(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback
  const s = String(val).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(s)) return true
  if (['0', 'false', 'no', 'off'].includes(s)) return false
  return fallback
}

function normalizeEffort(val, fallback) {
  if (typeof val === 'string' && VALID_EFFORTS.includes(val.trim())) return val.trim()
  return fallback
}

function normalizeSettingEffort(val, fallback = 'auto') {
  if (typeof val === 'string' && VALID_SETTING_EFFORTS.includes(val.trim())) return val.trim()
  return fallback
}

function normalizeSynthesisEffort(val, fallback = 'none') {
  if (typeof val === 'string' && VALID_SYNTHESIS_EFFORTS.includes(val.trim())) return val.trim()
  return fallback
}

function normalizeOptionalEffort(val) {
  if (val === undefined || val === null || val === '' || val === 'none' || val === 'null') return null
  if (typeof val === 'string' && VALID_EFFORTS.includes(val.trim())) return val.trim()
  return null
}

function clampEffortToCap(effort, maxEffort) {
  const eff = normalizeEffort(effort, 'high')
  if (!maxEffort || !VALID_EFFORTS.includes(maxEffort)) {
    return { applied: eff, clamped: false }
  }
  if (EFFORT_RANK[eff] > EFFORT_RANK[maxEffort]) {
    return { applied: maxEffort, clamped: true }
  }
  return { applied: eff, clamped: false }
}

function normalizeDefaultCount(val, fallback = 'auto') {
  if (val === undefined || val === null || val === '') return fallback
  if (String(val).trim().toLowerCase() === 'auto') return 'auto'
  const n = Number(val)
  if (Number.isInteger(n) && n >= 0 && n <= 6) return n
  return fallback
}

function normalizeDefaultMode(val, fallback = 'workspace_write') {
  if (val === undefined || val === null || val === '') return fallback
  const s = String(val).trim()
  if (VALID_SETTING_MODES.includes(s)) return s
  return fallback
}

function detectModelDowngrade(requestedModel, rawResult = {}) {
  const req = String(requestedModel || '').trim()
  if (!req) return { downgraded: false, isLuna: false, requestedModel: req, effectiveModels: [] }
  const reqLower = req.toLowerCase()
  const reqIsLuna = reqLower.includes('luna')

  const seen = new Set()
  if (typeof rawResult.model === 'string' && rawResult.model.trim()) {
    seen.add(rawResult.model.trim())
  }
  if (Array.isArray(rawResult.agents)) {
    for (const a of rawResult.agents) {
      if (typeof a?.model === 'string' && a.model.trim()) {
        seen.add(a.model.trim())
      }
    }
  }

  const mismatched = [...seen].filter(m => m.toLowerCase() !== reqLower)
  if (mismatched.length === 0) {
    return { downgraded: false, isLuna: false, requestedModel: req, effectiveModels: [...seen] }
  }

  const hasLuna = !reqIsLuna && mismatched.some(m => m.toLowerCase().includes('luna'))
  // Treat any unrequested luna route or lower-family reroute (e.g. gpt-6.3 -> gpt-5.6) as downgrade
  const reqMajor = Number((reqLower.match(/^gpt-(\d+(?:\.\d+)?)/) || [])[1] || 0)
  const lowerMajor = mismatched.some(m => {
    const effMajor = Number((m.toLowerCase().match(/^gpt-(\d+(?:\.\d+)?)/) || [])[1] || 0)
    return reqMajor > 0 && effMajor > 0 && effMajor < reqMajor
  })

  if (!hasLuna && !lowerMajor) {
    return { downgraded: false, isLuna: false, requestedModel: req, effectiveModels: [...seen] }
  }

  return {
    downgraded: true,
    isLuna: hasLuna,
    requestedModel: req,
    toModel: mismatched[0],
    effectiveModels: mismatched,
  }
}
function effectiveTimeoutsForEffort(effort, { jobTimeoutMs = 1200000, idleTimeoutMs = 900000 } = {}) {
  let jobMs = Number(jobTimeoutMs) || 1200000
  let idleMs = Number(idleTimeoutMs) || 900000
  // Preserve short synthetic timeouts used in unit tests (< 30s)
  if (idleMs < 30000 && jobMs < 30000) {
    return { jobTimeoutMs: jobMs, idleTimeoutMs: idleMs }
  }
  // Upstream chatgpt-dot-bridge buffers all reasoning_delta & text_delta tokens in memory without
  // writing to /api/ui/delegate until turn_completed, so long 100KB+ tasks stay silent for 6-12 min!
  const rank = EFFORT_RANK[effort] ?? 2
  if (rank >= EFFORT_RANK.max) {
    idleMs = Math.max(idleMs, 1500000) // 25 min silent-buffer floor for max/ultra/persistent
    jobMs = Math.max(jobMs, 1800000)   // 30 min hard floor
  } else if (rank >= EFFORT_RANK.high) {
    idleMs = Math.max(idleMs, 900000)  // 15 min silent-buffer floor for high/xhigh
    jobMs = Math.max(jobMs, 1200000)   // 20 min hard floor
  } else {
    idleMs = Math.max(idleMs, 600000)  // 10 min floor for low/medium
    jobMs = Math.max(jobMs, 900000)
  }
  return { jobTimeoutMs: jobMs, idleTimeoutMs: idleMs }
}

function loadConfig(overrides = {}) {
  const repoRoot = path.resolve(__dirname, '..')
  const dotEnv = overrides.skipDotEnv ? {} : loadDotEnv(path.join(repoRoot, '.env'))
  const env = { ...dotEnv, ...process.env, ...(overrides.env || {}) }

  const dataDir = path.resolve(expandHome(overrides.dataDir || env.DOT_DATA_DIR || '~/.dot-stack'))
  const isHermeticTestDir = Boolean(overrides.dataDir)
  const magpieStateFile = overrides.magpieStateFile !== undefined
    ? (overrides.magpieStateFile ? path.resolve(expandHome(overrides.magpieStateFile)) : null)
    : (isHermeticTestDir ? null : path.resolve(expandHome(env.MAGPIE_STATE_FILE || '~/.config/magpie/codex-aeon-state.json')))
  const codexAuthFile = overrides.codexAuthFile !== undefined
    ? (overrides.codexAuthFile ? path.resolve(expandHome(overrides.codexAuthFile)) : null)
    : (isHermeticTestDir ? null : path.resolve(expandHome(env.CODEX_AUTH_PATH || '~/.codex/auth.json')))

  const config = {
    repoRoot,
    mcpHost: overrides.mcpHost || env.DOT_MCP_HOST || '127.0.0.1',
    mcpPort: overrides.mcpPort ?? parseIntOpt(env.DOT_MCP_PORT, 14327, { min: 0, max: 65535 }),
    uiEnabled: overrides.uiEnabled ?? parseBoolOpt(env.DOT_UI_ENABLED, true),
    uiHost: overrides.uiHost || env.DOT_UI_HOST || '127.0.0.1',
    uiPort: overrides.uiPort ?? parseIntOpt(env.DOT_UI_PORT, 14328, { min: 0, max: 65535 }),
    bridgeHost: overrides.bridgeHost || env.DOT_BRIDGE_HOST || '127.0.0.1',
    bridgePort: overrides.bridgePort ?? parseIntOpt(env.DOT_BRIDGE_PORT, 14326, { min: 1, max: 65535 }),
    calpicoBaseUrl: overrides.calpicoBaseUrl || env.DOT_CALPICO_BASE_URL || 'https://chatgpt.com/backend-api',
    dataDir,
    jobsFile: overrides.jobsFile || path.join(dataDir, 'jobs.json'),
    settingsFile: overrides.settingsFile || path.join(dataDir, 'settings.json'),
    presetsFile: overrides.presetsFile || path.join(dataDir, 'presets.json'),
    cliMapsFile: overrides.cliMapsFile || path.join(dataDir, 'cli-maps.json'),
    accountsFile: overrides.accountsFile || path.join(dataDir, 'accounts.json'),
    skillSearchDirs: overrides.skillSearchDirs !== undefined
      ? overrides.skillSearchDirs
      : (isHermeticTestDir ? [] : null),
    codexAuthFile,
    magpieStateFile,
    maxBodyBytes: overrides.maxBodyBytes ?? parseIntOpt(env.DOT_MAX_BODY_BYTES, 2 * 1024 * 1024, { min: 1024, max: 64 * 1024 * 1024 }),
    maxJobs: overrides.maxJobs ?? parseIntOpt(env.DOT_MAX_JOBS, 50, { min: 5, max: 1000 }),
    jobTtlHours: overrides.jobTtlHours ?? parseIntOpt(env.DOT_JOB_TTL_HOURS, 72, { min: 1, max: 24 * 365 }),
    defaultSettings: {
      default_effort: normalizeSettingEffort(overrides.defaultEffort || env.DOT_DEFAULT_EFFORT, 'auto'),
      max_effort: normalizeOptionalEffort(overrides.maxEffort !== undefined ? overrides.maxEffort : env.DOT_MAX_EFFORT),
      default_count: normalizeDefaultCount(overrides.defaultCount !== undefined ? overrides.defaultCount : env.DOT_DEFAULT_COUNT, 'auto'),
      default_model: overrides.defaultModel || env.DOT_DEFAULT_MODEL || 'gpt-6.3-astra',
      default_mode: normalizeDefaultMode(overrides.defaultMode !== undefined ? overrides.defaultMode : env.DOT_DEFAULT_MODE, 'workspace_write'),
      max_concurrency: overrides.maxConcurrency ?? parseIntOpt(env.DOT_MAX_CONCURRENCY, 2, { min: 1, max: 8 }),
      job_timeout_ms: overrides.jobTimeoutMs ?? parseIntOpt(env.DOT_JOB_TIMEOUT_MS, 1200000, { min: 1000, max: 3600000 }),
      idle_timeout_ms: overrides.idleTimeoutMs ?? parseIntOpt(env.DOT_IDLE_TIMEOUT_MS, 900000, { min: 1000, max: 3600000 }),
      structured_subagent_replies: overrides.structuredSubagentReplies ?? parseBoolOpt(env.DOT_STRUCTURED_REPLIES, true),
      panel_override: overrides.panelOverride ?? parseBoolOpt(env.DOT_PANEL_OVERRIDE, true),
      auto_match_session: overrides.autoMatchSession ?? parseBoolOpt(env.DOT_AUTO_MATCH_SESSION, true),
      default_strategy: VALID_STRATEGIES.includes(overrides.defaultStrategy || env.DOT_DEFAULT_STRATEGY) ? (overrides.defaultStrategy || env.DOT_DEFAULT_STRATEGY) : 'auto',
      default_preset: String(overrides.defaultPreset || env.DOT_DEFAULT_PRESET || 'auto').trim() || 'auto',
      synthesis_effort: normalizeSynthesisEffort(overrides.synthesisEffort || env.DOT_SYNTHESIS_EFFORT, 'none'),
      anti_downgrade_retry: overrides.antiDowngradeRetry ?? parseBoolOpt(env.DOT_ANTI_DOWNGRADE_RETRY, false),
      auto_failover_account: overrides.autoFailoverAccount ?? parseBoolOpt(env.DOT_AUTO_FAILOVER_ACCOUNT, true),
      auto_shard_rooms: overrides.autoShardRooms ?? parseBoolOpt(env.DOT_AUTO_SHARD_ROOMS, true),
      allowed_roots: null,
    },
  }
  return config
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmpPath, filePath)
}

module.exports = {
  VALID_EFFORTS,
  VALID_SETTING_EFFORTS,
  VALID_SYNTHESIS_EFFORTS,
  VALID_MODES,
  VALID_SETTING_MODES,
  VALID_STRATEGIES,
  EFFORT_RANK,
  expandHome,
  clampEffortToCap,
  effectiveTimeoutsForEffort,
  detectModelDowngrade,
  loadConfig,
  atomicWriteJson,
}
