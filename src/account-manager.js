'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')

const CALPICO_BASE_URL = 'https://chatgpt.com/backend-api'

function defaultCodexAuthPath() {
  if (process.env.CODEX_AUTH_PATH && process.env.CODEX_AUTH_PATH.trim()) {
    return path.resolve(process.env.CODEX_AUTH_PATH.trim())
  }
  const codexHome = (process.env.CODEX_HOME && process.env.CODEX_HOME.trim()) || path.join(os.homedir(), '.codex')
  return path.join(codexHome, 'auth.json')
}

function decodeJwtPayload(jwt) {
  if (!jwt || typeof jwt !== 'string') return null
  const parts = jwt.split('.')
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'))
  } catch {
    return null
  }
}

function sanitizeAccountId(raw) {
  const v = String(raw || '').trim()
  if (!v || v.includes('@') || /\s/.test(v)) return ''
  if (v === 'codex-local' || v === 'codex-imported') return ''
  return v
}

function maskToken(tok) {
  const s = String(tok || '').trim()
  if (!s) return ''
  if (s.length <= 12) return `${s.slice(0, 3)}...`
  return `${s.slice(0, 6)}...${s.slice(-4)}`
}

function extractTokenMeta(accessToken, idToken = '', explicitAccountId = '') {
  const accessPayload = decodeJwtPayload(accessToken) || {}
  const idPayload = decodeJwtPayload(idToken) || {}
  const authClaim =
    accessPayload['https://api.openai.com/auth'] ||
    idPayload['https://api.openai.com/auth'] ||
    {}
  const profileClaim =
    accessPayload['https://api.openai.com/profile'] ||
    idPayload['https://api.openai.com/profile'] ||
    {}

  const jwtAccountId = sanitizeAccountId(
    authClaim.chatgpt_account_id ||
      accessPayload.account_id ||
      idPayload.account_id ||
      ''
  )
  const accountId = jwtAccountId || sanitizeAccountId(explicitAccountId)
  const email = String(
    profileClaim.email ||
      idPayload.email ||
      accessPayload.email ||
      ''
  ).trim()
  const name = String(
    profileClaim.name ||
      idPayload.name ||
      accessPayload.name ||
      ''
  ).trim()
  const plan = String(
    authClaim.chatgpt_plan_type ||
      authClaim.plan_type ||
      ''
  ).trim()
  const expSec = Number(accessPayload.exp)
  const expires = Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : 0
  const userId = String(
    authClaim.chatgpt_user_id ||
      authClaim.user_id ||
      idPayload.sub ||
      accessPayload.sub ||
      ''
  ).trim()

  return { accountId, email, name, plan, expires, userId }
}

function deriveStableId(meta, accessToken) {
  if (meta.accountId && meta.userId) return `${meta.accountId}::${meta.userId}`
  if (meta.accountId) return meta.accountId
  if (meta.userId) return meta.userId
  if (meta.email) return `email:${meta.email.toLowerCase()}`
  return `tok:${crypto.createHash('sha256').update(String(accessToken || ''), 'utf8').digest('hex').slice(0, 16)}`
}

function parseAuthInput(rawInput, sourceLabel = 'manual') {
  const text = String(rawInput || '').trim()
  if (!text) throw new Error('凭据内容不能为空')

  if (text.startsWith('{')) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('JSON 格式无效，请粘贴完整的 auth.json 或 JWT access_token')
    }
    const tokens = parsed?.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : parsed
    const accessToken = String(tokens?.access_token || tokens?.accessToken || tokens?.access || '').trim()
    if (!accessToken) {
      throw new Error('JSON 中未找到 access_token 字段')
    }
    const refreshToken = String(tokens?.refresh_token || tokens?.refreshToken || '').trim()
    const idToken = String(tokens?.id_token || tokens?.idToken || '').trim()
    const explicitAccountId = String(tokens?.account_id || tokens?.accountId || parsed?.account_id || '').trim()
    const meta = extractTokenMeta(accessToken, idToken, explicitAccountId)
    return {
      id: deriveStableId(meta, accessToken),
      accessToken,
      refreshToken,
      idToken,
      accountId: meta.accountId || explicitAccountId,
      userId: meta.userId || String(tokens?.userId || '').trim(),
      email: meta.email || String(tokens?.email || '').trim(),
      name: meta.name || String(tokens?.name || '').trim(),
      plan: meta.plan || String(tokens?.plan || '').trim(),
      expires: meta.expires || Number(tokens?.expires || 0) || 0,
      source: sourceLabel,
    }
  }

  // Raw JWT or Bearer token
  const cleanTok = text.replace(/^Bearer\s+/i, '').trim()
  if (cleanTok.length < 16 || /\s/.test(cleanTok)) {
    throw new Error('无效的 access_token 格式')
  }
  const meta = extractTokenMeta(cleanTok)
  return {
    id: deriveStableId(meta, cleanTok),
    accessToken: cleanTok,
    refreshToken: '',
    idToken: '',
    accountId: meta.accountId,
    userId: meta.userId,
    email: meta.email,
    name: meta.name,
    plan: meta.plan,
    expires: meta.expires,
    source: sourceLabel,
  }
}

function writePrivateJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  const body = JSON.stringify(data, null, 2) + '\n'
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(tmp, 0o600)
  } catch {}
  fs.renameSync(tmp, filePath)
}

function normalizeQuotaResponse(raw) {
  if (!raw || typeof raw !== 'object') return null
  const rl = raw.rate_limit || raw.rateLimits || null
  const pw = rl?.primary_window || rl?.primary || null
  const sw = rl?.secondary_window || rl?.secondary || null
  const toNum = v => (v === undefined || v === null || v === '' ? null : Number(v))
  const primaryUsed = toNum(pw?.used_percent ?? pw?.usedPercent)
  const secondaryUsed = toNum(sw?.used_percent ?? sw?.usedPercent)
  const primaryResetAt = toNum(pw?.reset_at ?? pw?.resetsAt)
  const secondaryResetAt = toNum(sw?.reset_at ?? sw?.resetsAt)
  const modelUsage = raw.model_usage || {}
  const astraInfo = modelUsage['gpt-6.3-astra'] || modelUsage['gpt-6-astra'] || null

  return {
    plan_type: String(raw.plan_type || rl?.planType || '').toLowerCase().replace(/^plan_type_/, '') || null,
    allowed: rl?.allowed !== false && rl?.limit_reached !== true,
    limit_reached: Boolean(rl?.limit_reached),
    primary: primaryUsed !== null ? {
      used_percent: primaryUsed,
      window_seconds: toNum(pw?.limit_window_seconds) || (toNum(pw?.windowDurationMins) ? toNum(pw.windowDurationMins) * 60 : 18000),
      reset_at: primaryResetAt ? new Date(primaryResetAt * 1000).toISOString() : null,
      reset_at_unix: primaryResetAt,
    } : null,
    secondary: secondaryUsed !== null ? {
      used_percent: secondaryUsed,
      window_seconds: toNum(sw?.limit_window_seconds) || (toNum(sw?.windowDurationMins) ? toNum(sw.windowDurationMins) * 60 : 604800),
      reset_at: secondaryResetAt ? new Date(secondaryResetAt * 1000).toISOString() : null,
      reset_at_unix: secondaryResetAt,
    } : null,
    astra_available: astraInfo ? Boolean(astraInfo.available) : true,
    fetched_at: new Date().toISOString(),
  }
}

class AccountManager extends EventEmitter {
  constructor({
    accountsFile,
    codexAuthFile = defaultCodexAuthPath(),
    legacyMagpieFile = null,
    baseUrl = CALPICO_BASE_URL,
    fetchImpl = globalThis.fetch,
    watchIntervalMs = 4000,
  } = {}) {
    super()
    this.accountsFile = accountsFile
    this.codexAuthFile = codexAuthFile
    this.legacyMagpieFile = legacyMagpieFile
    this.baseUrl = String(baseUrl || CALPICO_BASE_URL).replace(/\/+$/, '')
    this.fetchImpl = fetchImpl
    this.lastCodexMtimeMs = -1
    this.localCodexAccountId = null
    this.watchTimer = null
    this.state = {
      version: 1,
      selectionMode: 'auto', // 'auto' | 'pinned'
      pinnedAccountId: null,
      activeAccountId: null,
      legacyImported: false,
      accounts: {},
    }
    this._load()
    this.syncLocalAuth({ silent: true })
    this._importLegacyMagpieOnce()
    if (watchIntervalMs > 0 && this.codexAuthFile) {
      this.watchTimer = setInterval(() => {
        try {
          this.syncLocalAuth()
        } catch {}
      }, watchIntervalMs)
      this.watchTimer.unref?.()
    }
  }

  stop() {
    if (this.watchTimer) {
      clearInterval(this.watchTimer)
      this.watchTimer = null
    }
  }

  _load() {
    if (!this.accountsFile || !fs.existsSync(this.accountsFile)) return
    try {
      const parsed = JSON.parse(fs.readFileSync(this.accountsFile, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.state.selectionMode = parsed.selectionMode === 'pinned' ? 'pinned' : 'auto'
        this.state.pinnedAccountId = parsed.pinnedAccountId || null
        this.state.activeAccountId = parsed.activeAccountId || null
        this.state.legacyImported = Boolean(parsed.legacyImported)
        if (parsed.accounts && typeof parsed.accounts === 'object') {
          this.state.accounts = { ...parsed.accounts }
        }
      }
    } catch {}
  }

  _save() {
    if (!this.accountsFile) return
    try {
      writePrivateJson(this.accountsFile, this.state)
    } catch {}
  }

  _importLegacyMagpieOnce() {
    if (this.state.legacyImported) return
    if (!this.legacyMagpieFile || !fs.existsSync(this.legacyMagpieFile)) return
    try {
      const parsed = JSON.parse(fs.readFileSync(this.legacyMagpieFile, 'utf8'))
      const up = parsed?.upstreamAuth
      if (!up || !up.accessToken) return
      const cred = parseAuthInput(JSON.stringify({
        access_token: up.accessToken,
        id_token: up.idToken || '',
        account_id: up.accountId || '',
        email: up.email || '',
        plan: up.plan || '',
        userId: up.userId || '',
        expires: up.expires || 0,
      }), 'magpie-import')
      this.state.legacyImported = true
      if (!this.state.accounts[cred.id]) {
        const now = new Date().toISOString()
        this.state.accounts[cred.id] = {
          ...cred,
          label: cred.email || '历史导入账号',
          roomId: null,
          quota: null,
          addedAt: now,
          updatedAt: now,
        }
        this._recomputeActive()
      }
      this._save()
    } catch {}
  }

  _upsertCredential(cred, { label = '', fromLocalCodex = false } = {}) {
    const existing = this.state.accounts[cred.id]
    const now = new Date().toISOString()
    const tokenChanged = !existing || existing.accessToken !== cred.accessToken
    const merged = {
      id: cred.id,
      accessToken: cred.accessToken,
      refreshToken: cred.refreshToken || existing?.refreshToken || '',
      idToken: cred.idToken || existing?.idToken || '',
      accountId: cred.accountId || existing?.accountId || '',
      userId: cred.userId || existing?.userId || '',
      email: cred.email || existing?.email || '',
      name: cred.name || existing?.name || '',
      plan: cred.plan || existing?.plan || '',
      expires: cred.expires || existing?.expires || 0,
      source: fromLocalCodex ? 'codex-cli' : (cred.source || existing?.source || 'manual'),
      label: label || existing?.label || cred.email || cred.accountId || '账号',
      roomId: existing?.roomId || null,
      gatewayReady: Boolean(existing?.gatewayReady),
      quota: existing?.quota || null,
      addedAt: existing?.addedAt || now,
      updatedAt: tokenChanged ? now : (existing?.updatedAt || now),
    }
    this.state.accounts[cred.id] = merged
    return { account: merged, changed: tokenChanged || !existing }
  }

  _recomputeActive() {
    const prevActive = this.state.activeAccountId
    const ids = Object.keys(this.state.accounts)
    if (ids.length === 0) {
      this.state.activeAccountId = null
      return prevActive !== null
    }
    if (this.state.selectionMode === 'pinned' && this.state.pinnedAccountId && this.state.accounts[this.state.pinnedAccountId]) {
      this.state.activeAccountId = this.state.pinnedAccountId
    } else {
      if (this.state.selectionMode === 'pinned' && (!this.state.pinnedAccountId || !this.state.accounts[this.state.pinnedAccountId])) {
        this.state.selectionMode = 'auto'
        this.state.pinnedAccountId = null
      }
      if (this.localCodexAccountId && this.state.accounts[this.localCodexAccountId]) {
        this.state.activeAccountId = this.localCodexAccountId
      } else if (!this.state.activeAccountId || !this.state.accounts[this.state.activeAccountId]) {
        this.state.activeAccountId = ids[0]
      }
    }
    return prevActive !== this.state.activeAccountId
  }

  syncLocalAuth({ force = false, silent = false } = {}) {
    if (!this.codexAuthFile) return { synced: false, changed: false }
    let stat
    try {
      stat = fs.statSync(this.codexAuthFile)
    } catch {
      return { synced: false, changed: false }
    }
    if (!force && stat.mtimeMs === this.lastCodexMtimeMs && this.localCodexAccountId) {
      return { synced: true, changed: false, accountId: this.localCodexAccountId }
    }
    this.lastCodexMtimeMs = stat.mtimeMs
    let cred
    try {
      const raw = fs.readFileSync(this.codexAuthFile, 'utf8')
      cred = parseAuthInput(raw, 'codex-cli')
    } catch {
      return { synced: false, changed: false }
    }

    const prevLocal = this.localCodexAccountId
    this.localCodexAccountId = cred.id
    const { changed: credChanged } = this._upsertCredential(cred, { fromLocalCodex: true })
    const activeChanged = this._recomputeActive()
    const anyChanged = credChanged || activeChanged || prevLocal !== cred.id
    if (anyChanged) {
      this._save()
      if (!silent) this.emit('updated', this.getPublicState())
    }
    return { synced: true, changed: anyChanged, accountId: cred.id }
  }

  getActiveAccount() {
    this.syncLocalAuth()
    const id = this.state.activeAccountId
    if (!id || !this.state.accounts[id]) return null
    return { ...this.state.accounts[id] }
  }

  getAccountById(id) {
    this.syncLocalAuth()
    return this.state.accounts[id] ? { ...this.state.accounts[id] } : null
  }

  selectAccount({ mode, accountId = null } = {}) {
    this.syncLocalAuth({ silent: true })
    if (mode === 'auto') {
      this.state.selectionMode = 'auto'
      this.state.pinnedAccountId = null
    } else if (mode === 'pinned' || accountId) {
      if (!accountId || !this.state.accounts[accountId]) {
        throw new Error(`未找到账号: ${accountId}`)
      }
      this.state.selectionMode = 'pinned'
      this.state.pinnedAccountId = accountId
    } else {
      throw new Error('mode 必须为 "auto" 或 "pinned"')
    }
    this._recomputeActive()
    this._save()
    const pub = this.getPublicState()
    this.emit('updated', pub)
    return pub
  }

  addManualAccount({ input, label = '', pin = false } = {}) {
    const cred = parseAuthInput(input, 'manual')
    this._upsertCredential(cred, { label, fromLocalCodex: false })
    if (pin || Object.keys(this.state.accounts).length === 1) {
      if (pin) {
        this.state.selectionMode = 'pinned'
        this.state.pinnedAccountId = cred.id
      }
    }
    this._recomputeActive()
    this._save()
    const pub = this.getPublicState()
    this.emit('updated', pub)
    return { added_id: cred.id, state: pub }
  }

  removeAccount(accountId) {
    if (!this.state.accounts[accountId]) {
      throw new Error(`账号不存在: ${accountId}`)
    }
    if (accountId === this.localCodexAccountId) {
      // Allow removing if user wants, though next syncLocalAuth will re-discover if file still exists;
      // prevent surprise by refusing to delete the live ~/.codex/auth.json account while it's active on disk
      if (this.codexAuthFile && fs.existsSync(this.codexAuthFile)) {
        throw new Error('该账号是本机 ~/.codex/auth.json 当前实时登录号，无法直接删除（可在 Codex 中切换/退出登录）')
      }
    }
    delete this.state.accounts[accountId]
    this._recomputeActive()
    this._save()
    const pub = this.getPublicState()
    this.emit('updated', pub)
    return pub
  }

  updateAccountMeta(accountId, patch = {}) {
    const acc = this.state.accounts[accountId]
    if (!acc) return null
    let dirty = false
    for (const key of ['roomId', 'userId', 'email', 'name', 'plan', 'label', 'gatewayReady']) {
      if (patch[key] !== undefined && patch[key] !== acc[key]) {
        acc[key] = patch[key]
        dirty = true
      }
    }
    if (patch.quota !== undefined) {
      acc.quota = patch.quota
      dirty = true
    }
    if (dirty) {
      acc.updatedAt = new Date().toISOString()
      this._save()
      this.emit('updated', this.getPublicState())
    }
    return { ...acc }
  }

  isAccountQuotaExhausted(acc) {
    if (!acc || !acc.quota) return false
    const resetUnix = Number(acc.quota.primary?.reset_at_unix || 0)
    if (resetUnix > 0 && resetUnix * 1000 <= Date.now()) {
      // Window already reset!
      return false
    }
    if (acc.quota.limit_reached === true || acc.quota.allowed === false) return true
    const pct = Number(acc.quota.primary?.used_percent ?? 0)
    return pct >= 100
  }

  findAccountByRoomId(roomId) {
    if (!roomId) return null
    this.syncLocalAuth({ silent: true })
    const hit = Object.values(this.state.accounts).find(a => a && a.roomId === roomId)
    return hit ? { ...hit } : null
  }

  pickDispatchAccount({
    preferredRoomId = null,
    isBusyFn = null,
    newSession = false,
    allowFailover = true,
    allowShard = true,
    excludeAccountIds = new Set(),
  } = {}) {
    this.syncLocalAuth()
    const now = Date.now()
    const isUsable = acc => {
      if (!acc || excludeAccountIds.has(acc.id)) return false
      if (acc.expires && Number(acc.expires) > 0 && Number(acc.expires) <= now) return false
      return true
    }

    // 1) Sticky thread continuation: if continuing an existing room thread, prefer the account owning that room!
    if (!newSession && preferredRoomId) {
      const owner = Object.values(this.state.accounts).find(a => a && a.roomId === preferredRoomId)
      if (isUsable(owner) && (!allowFailover || !this.isAccountQuotaExhausted(owner))) {
        return { account: { ...owner }, reason: 'sticky_room' }
      }
    }

    const active = this.state.activeAccountId ? this.state.accounts[this.state.activeAccountId] : null
    const allCandidates = Object.values(this.state.accounts).filter(isUsable)

    // 2) If active account is exhausted and failover is enabled, switch to a non-exhausted standby account (preferring gatewayReady)
    if (active && isUsable(active) && allowFailover && this.isAccountQuotaExhausted(active)) {
      const standbys = allCandidates
        .filter(a => a.id !== active.id && !this.isAccountQuotaExhausted(a))
        .sort((a, b) => Number(Boolean(b.gatewayReady)) - Number(Boolean(a.gatewayReady)))
      if (standbys.length > 0) {
        return { account: { ...standbys[0] }, reason: 'quota_failover', fromEmail: active.email }
      }
    }

    // 3) Multi-window concurrent room sharding: when active account's room is currently busy AND this is a brand-new session
    //    AND selectionMode is 'auto', overflow to an idle `gatewayReady` standby account for true zero-queue parallel execution!
    if (
      active &&
      isUsable(active) &&
      allowShard &&
      newSession &&
      this.state.selectionMode === 'auto' &&
      typeof isBusyFn === 'function' &&
      isBusyFn(active.id)
    ) {
      const idleReady = allCandidates.find(
        a =>
          a.id !== active.id &&
          Boolean(a.gatewayReady) &&
          !this.isAccountQuotaExhausted(a) &&
          !isBusyFn(a.id)
      )
      if (idleReady) {
        return { account: { ...idleReady }, reason: 'concurrent_shard', fromEmail: active.email }
      }
    }

    if (active && isUsable(active)) {
      return { account: { ...active }, reason: 'active' }
    }
    if (allCandidates.length > 0) {
      return { account: { ...allCandidates[0] }, reason: 'fallback_first' }
    }
    return { account: null, reason: 'none' }
  }

  async refreshQuota(accountId = null, { signal } = {}) {
    this.syncLocalAuth({ silent: true })
    const targetId = accountId || this.state.activeAccountId
    if (!targetId || !this.state.accounts[targetId]) {
      throw new Error('当前无可用登录账号')
    }
    const acc = this.state.accounts[targetId]
    if (!this.fetchImpl) return null
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${acc.accessToken}`,
      'User-Agent': 'Dot-Stack/2.0',
    }
    if (acc.accountId) headers['chatgpt-account-id'] = acc.accountId

    const res = await this.fetchImpl(`${this.baseUrl}/wham/usage`, {
      method: 'GET',
      headers,
      signal: signal || AbortSignal.timeout(10000),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const err = new Error(`查询额度失败 (HTTP ${res.status}): ${text.slice(0, 140)}`)
      err.statusCode = res.status
      throw err
    }
    const raw = await res.json()
    const quota = normalizeQuotaResponse(raw)
    const metaPatch = { quota }
    if (raw?.email && !acc.email) metaPatch.email = raw.email
    if (raw?.user_id && !acc.userId) metaPatch.userId = raw.user_id
    if (quota?.plan_type && !acc.plan) metaPatch.plan = quota.plan_type
    this.updateAccountMeta(targetId, metaPatch)
    return quota
  }

  async refreshAllQuotas() {
    this.syncLocalAuth({ silent: true })
    const ids = Object.keys(this.state.accounts)
    const results = {}
    await Promise.allSettled(ids.map(async id => {
      results[id] = await this.refreshQuota(id)
    }))
    return this.getPublicState()
  }

  toPublicAccount(acc) {
    if (!acc) return null
    const now = Date.now()
    const expiresMs = Number(acc.expires || 0)
    const expired = expiresMs > 0 ? expiresMs <= now : false
    const daysLeft = expiresMs > 0 ? Math.round(((expiresMs - now) / (86400 * 1000)) * 10) / 10 : null
    return {
      id: acc.id,
      email: acc.email || acc.label || acc.accountId || '未命名账号',
      name: acc.name || '',
      label: acc.label || acc.email || '账号',
      plan: (acc.plan || acc.quota?.plan_type || 'plus').toLowerCase(),
      account_id: acc.accountId || '',
      user_id: acc.userId || '',
      source: acc.source || 'manual',
      is_local_codex: acc.id === this.localCodexAccountId,
      is_active: acc.id === this.state.activeAccountId,
      is_pinned: this.state.selectionMode === 'pinned' && acc.id === this.state.pinnedAccountId,
      masked_token: maskToken(acc.accessToken),
      room_id: acc.roomId || null,
      gateway_ready: Boolean(acc.gatewayReady),
      expires_at: expiresMs > 0 ? new Date(expiresMs).toISOString() : null,
      expired,
      days_left: daysLeft,
      quota: acc.quota || null,
      updated_at: acc.updatedAt || acc.addedAt || null,
    }
  }

  getCredentialStatus() {
    const active = this.getActiveAccount()
    if (!active) return { available: false }
    const pub = this.toPublicAccount(active)
    return {
      available: !pub.expired,
      email: pub.email,
      plan: pub.plan,
      source: pub.source,
      is_local_codex: pub.is_local_codex,
      selection_mode: this.state.selectionMode,
      room_id: pub.room_id,
      expires_at: pub.expires_at,
      expired: pub.expired,
      days_left: pub.days_left,
      has_refresh_token: Boolean(active.refreshToken),
      quota: pub.quota,
    }
  }

  getPublicState() {
    this.syncLocalAuth({ silent: true })
    const list = Object.values(this.state.accounts)
      .map(a => this.toPublicAccount(a))
      .sort((a, b) => {
        if (a.is_active !== b.is_active) return a.is_active ? -1 : 1
        if (a.is_local_codex !== b.is_local_codex) return a.is_local_codex ? -1 : 1
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
      })
    const active = list.find(a => a.is_active) || null
    return {
      selection_mode: this.state.selectionMode,
      active_account_id: this.state.activeAccountId,
      pinned_account_id: this.state.pinnedAccountId,
      local_codex_account_id: this.localCodexAccountId,
      codex_auth_file_exists: Boolean(this.codexAuthFile && fs.existsSync(this.codexAuthFile)),
      active_account: active,
      accounts: list,
    }
  }
}

module.exports = {
  CALPICO_BASE_URL,
  defaultCodexAuthPath,
  decodeJwtPayload,
  extractTokenMeta,
  parseAuthInput,
  normalizeQuotaResponse,
  AccountManager,
}
