'use strict'

const http = require('node:http')

class BridgeClient {
  constructor({ host = '127.0.0.1', port = 14326 } = {}) {
    this.host = host
    this.port = port
    this.cachedUiToken = null
  }

  _requestRaw({ method = 'GET', path, headers = {}, body = null, timeoutMs = 10000 }) {
    return new Promise((resolve, reject) => {
      const reqHeaders = { ...headers }
      if (body !== null && reqHeaders['Content-Length'] === undefined) {
        reqHeaders['Content-Length'] = Buffer.byteLength(body)
      }
      const req = http.request({
        host: this.host,
        port: this.port,
        path,
        method,
        headers: reqHeaders,
      }, res => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { raw += chunk })
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, headers: res.headers, body: raw }))
      })
      const timer = setTimeout(() => {
        req.destroy(new Error(`Bridge request ${method} ${path} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      req.on('close', () => clearTimeout(timer))
      req.on('error', err => {
        clearTimeout(timer)
        reject(err)
      })
      if (body !== null) req.write(body)
      req.end()
    })
  }

  async fetchUiToken({ forceRefresh = false } = {}) {
    if (this.cachedUiToken && !forceRefresh) return this.cachedUiToken
    const res = await this._requestRaw({ method: 'GET', path: '/index.html', timeoutMs: 8000 })
    if (res.statusCode !== 200) {
      throw new Error(`Failed to fetch bridge UI token: HTTP ${res.statusCode}`)
    }
    const explicit = res.body.match(/const\s+UI_TOKEN\s*=\s*["']([0-9a-f]{32})["']/)
    const fallback = explicit || res.body.match(/\b([0-9a-f]{32})\b/)
    if (!fallback) {
      throw new Error('Could not extract UI_TOKEN from bridge /index.html')
    }
    this.cachedUiToken = fallback[1]
    return this.cachedUiToken
  }

  async checkHealth() {
    try {
      const res = await this._requestRaw({ method: 'GET', path: '/health', timeoutMs: 4000 })
      if (res.statusCode === 200) {
        try {
          return { ok: true, statusCode: 200, details: JSON.parse(res.body) }
        } catch {
          return { ok: true, statusCode: 200 }
        }
      }
      return { ok: false, statusCode: res.statusCode, error: res.body.slice(0, 200) }
    } catch (err) {
      return { ok: false, statusCode: 0, error: err.message }
    }
  }

  async getModels() {
    try {
      const res = await this._requestRaw({ method: 'GET', path: '/v1/models', timeoutMs: 5000 })
      if (res.statusCode !== 200) return []
      const parsed = JSON.parse(res.body)
      const list = Array.isArray(parsed?.data) ? parsed.data : []
      return list
        .map(m => m.id)
        .filter(id => typeof id === 'string' && /^gpt-\d[\w.-]*$/.test(id) && !/image/i.test(id))
    } catch {
      return []
    }
  }

  async delegateStream(payload, {
    signal,
    jobTimeoutMs = 480000,
    idleTimeoutMs = 180000,
    onEvent,
  } = {}) {
    let token = await this.fetchUiToken()
    try {
      return await this._delegateStreamOnce(payload, token, { signal, jobTimeoutMs, idleTimeoutMs, onEvent })
    } catch (err) {
      if (err && err.code === 'UI_TOKEN_INVALID') {
        token = await this.fetchUiToken({ forceRefresh: true })
        return await this._delegateStreamOnce(payload, token, { signal, jobTimeoutMs, idleTimeoutMs, onEvent })
      }
      throw err
    }
  }

  _delegateStreamOnce(payload, uiToken, { signal, jobTimeoutMs, idleTimeoutMs, onEvent }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('Job cancelled')
        err.code = 'ABORT_ERR'
        return reject(err)
      }

      const body = JSON.stringify(payload)
      let settled = false
      let hardTimer = null
      let idleTimer = null
      let req = null

      const cleanup = () => {
        if (hardTimer) clearTimeout(hardTimer)
        if (idleTimer) clearTimeout(idleTimer)
        hardTimer = null
        idleTimer = null
        if (signal) signal.removeEventListener('abort', onAbort)
      }

      const fail = err => {
        if (settled) return
        settled = true
        cleanup()
        if (req && !req.destroyed) req.destroy()
        reject(err)
      }

      const succeed = value => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer)
        if (!idleTimeoutMs || idleTimeoutMs <= 0) return
        idleTimer = setTimeout(() => {
          const secs = Math.round(idleTimeoutMs / 1000)
          const err = new Error(`Job stalled: no upstream events for ${secs}s (check upstream load or account throttling)`)
          err.code = 'IDLE_TIMEOUT'
          fail(err)
        }, idleTimeoutMs)
      }

      const onAbort = () => {
        const err = new Error('Job cancelled')
        err.code = 'ABORT_ERR'
        fail(err)
      }

      if (signal) signal.addEventListener('abort', onAbort, { once: true })

      if (jobTimeoutMs > 0) {
        hardTimer = setTimeout(() => {
          const secs = Math.round(jobTimeoutMs / 1000)
          const err = new Error(`Job exceeded hard timeout of ${secs}s`)
          err.code = 'HARD_TIMEOUT'
          fail(err)
        }, jobTimeoutMs)
      }

      resetIdleTimer()

      req = http.request({
        host: this.host,
        port: this.port,
        path: '/api/ui/delegate',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/x-ndjson, application/json',
          'X-UI-Token': uiToken,
          'Content-Length': Buffer.byteLength(body),
        },
      }, res => {
        const status = res.statusCode || 0
        if (status !== 200) {
          let errBody = ''
          res.setEncoding('utf8')
          res.on('data', c => { errBody += c })
          res.on('end', () => {
            if (status === 403) {
              const err = new Error('Invalid UI token')
              err.code = 'UI_TOKEN_INVALID'
              return fail(err)
            }
            let msg = `Bridge HTTP ${status}`
            try {
              const parsed = JSON.parse(errBody)
              if (parsed?.error) msg = parsed.error
            } catch {
              if (errBody.trim()) msg = `${msg}: ${errBody.trim().slice(0, 200)}`
            }
            fail(new Error(msg))
          })
          return
        }

        let lineBuf = ''
        let finalResult = null
        let streamError = null

        const processLine = rawLine => {
          const trimmed = rawLine.trim()
          if (!trimmed) return
          resetIdleTimer()
          let ev
          try {
            ev = JSON.parse(trimmed)
          } catch {
            return
          }
          if (ev.type === 'progress') {
            onEvent?.({ type: 'progress', text: String(ev.text || '') })
          } else if (ev.type === 'agent' && ev.agent) {
            onEvent?.({ type: 'agent', agent: ev.agent })
          } else if (ev.type === 'result') {
            const { type: _t, ...rest } = ev
            finalResult = rest
          } else if (ev.type === 'error') {
            streamError = ev.message || 'Upstream delegate error'
          }
        }

        res.setEncoding('utf8')
        res.on('data', chunk => {
          resetIdleTimer()
          lineBuf += chunk
          let nl = lineBuf.indexOf('\n')
          while (nl !== -1) {
            processLine(lineBuf.slice(0, nl))
            lineBuf = lineBuf.slice(nl + 1)
            nl = lineBuf.indexOf('\n')
          }
        })

        res.on('end', () => {
          if (lineBuf.trim()) processLine(lineBuf)
          if (settled) return
          if (streamError) return fail(new Error(streamError))
          if (finalResult) return succeed(finalResult)
          return fail(new Error('Upstream stream closed without a result event'))
        })

        res.on('error', err => fail(err))
      })

      req.on('error', err => fail(err))
      req.write(body)
      req.end()
    })
  }
}

module.exports = { BridgeClient }
