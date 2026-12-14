'use strict'

const fs = require('node:fs')
const { execFile } = require('node:child_process')
const path = require('node:path')
const { atomicWriteJson } = require('./config')

const memoryMediaCache = new Map()
const MAX_MEDIA_CACHE_ENTRIES = 64

function makeMediaCacheKey(absPath) {
  try {
    const real = fs.realpathSync(absPath)
    const st = fs.statSync(real)
    return `${real}::${st.size}::${Math.trunc(st.mtimeMs)}`
  } catch {
    return null
  }
}

function readDiskMediaCache(cacheFile) {
  if (!cacheFile) return {}
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {}
  } catch {
    return {}
  }
}

function lookupMediaCache(cacheKey, cacheFile) {
  if (!cacheKey) return null
  if (memoryMediaCache.has(cacheKey)) {
    return memoryMediaCache.get(cacheKey)
  }
  const disk = readDiskMediaCache(cacheFile)
  const hit = disk[cacheKey]
  if (hit && hit.ok && typeof hit.text === 'string') {
    memoryMediaCache.set(cacheKey, hit)
    return hit
  }
  return null
}

function storeMediaCache(cacheKey, value, cacheFile) {
  if (!cacheKey || !value?.ok) return
  const record = {
    name: value.name,
    ok: true,
    duration: value.duration ?? null,
    text: value.text,
    cachedAt: Date.now(),
  }
  memoryMediaCache.delete(cacheKey)
  memoryMediaCache.set(cacheKey, record)
  if (memoryMediaCache.size > MAX_MEDIA_CACHE_ENTRIES) {
    const oldest = memoryMediaCache.keys().next().value
    memoryMediaCache.delete(oldest)
  }
  if (!cacheFile) return
  try {
    const disk = readDiskMediaCache(cacheFile)
    disk[cacheKey] = record
    const keys = Object.keys(disk)
    if (keys.length > MAX_MEDIA_CACHE_ENTRIES) {
      keys
        .sort((a, b) => (disk[a]?.cachedAt || 0) - (disk[b]?.cachedAt || 0))
        .slice(0, keys.length - MAX_MEDIA_CACHE_ENTRIES)
        .forEach(k => delete disk[k])
    }
    atomicWriteJson(cacheFile, disk)
  } catch {}
}

function runExec(cmd, args, { timeoutMs = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 6 * 1024 * 1024,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout || ''
        err.stderr = stderr || ''
        return reject(err)
      }
      resolve({ stdout: stdout || '', stderr: stderr || '' })
    })
  })
}

function fmtSec(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const mins = Math.floor(s / 60)
  const rem = (s - mins * 60).toFixed(1).padStart(4, '0')
  return `${String(mins).padStart(2, '0')}:${rem}`
}

function parseFrameRate(rateStr) {
  if (!rateStr || typeof rateStr !== 'string') return null
  const [num, den] = rateStr.split('/').map(Number)
  if (!num || !den) return null
  return Math.round((num / den) * 100) / 100
}

async function probeMediaFile(absPath, { timeoutMs = 25000, cacheFile = null } = {}) {
  const name = path.basename(absPath)
  const cacheKey = makeMediaCacheKey(absPath)
  const cached = lookupMediaCache(cacheKey, cacheFile)
  if (cached) {
    return { ...cached, name, cached: true }
  }

  const lines = [`=== MEDIA PROBE: ${name} ===`]

  let probeJson
  try {
    const { stdout } = await runExec('ffprobe', [
      '-v', 'error',
      '-show_format',
      '-show_streams',
      '-of', 'json',
      absPath,
    ], { timeoutMs: Math.min(10000, timeoutMs) })
    probeJson = JSON.parse(stdout)
  } catch (err) {
    if (err.code === 'ENOENT') {
      lines.push('Status: ffprobe not installed on host; skipped media telemetry.')
      return { name, ok: false, reason: 'ffprobe_not_found', text: lines.join('\n') }
    }
    lines.push(`Status: ffprobe failed (${err.message})`)
    return { name, ok: false, reason: 'ffprobe_failed', text: lines.join('\n') }
  }

  const fmt = probeJson.format || {}
  const streams = Array.isArray(probeJson.streams) ? probeJson.streams : []
  const vStream = streams.find(s => s.codec_type === 'video')
  const aStream = streams.find(s => s.codec_type === 'audio')
  const duration = Number(fmt.duration || vStream?.duration || aStream?.duration || 0)

  lines.push(`Duration: ${fmtSec(duration)} (${duration.toFixed(2)}s) | Size: ${fmt.size ? (Number(fmt.size) / (1024 * 1024)).toFixed(2) + ' MB' : 'n/a'} | Bitrate: ${fmt.bit_rate ? Math.round(Number(fmt.bit_rate) / 1000) + ' kbps' : 'n/a'}`)
  if (vStream) {
    const fps = parseFrameRate(vStream.avg_frame_rate || vStream.r_frame_rate)
    lines.push(`Video: ${vStream.codec_name || '?'} ${vStream.width}x${vStream.height} @ ${fps || '?'} fps, pix_fmt=${vStream.pix_fmt || '?'}`)
  }
  if (aStream) {
    lines.push(`Audio: ${aStream.codec_name || '?'} ${aStream.sample_rate || '?'} Hz, channels=${aStream.channels || '?'}, bitrate=${aStream.bit_rate ? Math.round(Number(aStream.bit_rate) / 1000) + ' kbps' : 'n/a'}`)
  }

  // Audio telemetry: mean/max volume + silence detection (fast, audio-only)
  if (aStream) {
    try {
      const { stderr } = await runExec('ffmpeg', [
        '-hide_banner', '-nostats', '-v', 'info',
        '-i', absPath,
        '-vn',
        '-af', 'silencedetect=n=-40dB:d=1.5,volumedetect',
        '-f', 'null', '-',
      ], { timeoutMs })

      const meanVol = stderr.match(/mean_volume:\s*([-.\d]+)\s*dB/)
      const maxVol = stderr.match(/max_volume:\s*([-.\d]+)\s*dB/)
      if (meanVol || maxVol) {
        lines.push(`Audio Loudness: mean=${meanVol ? meanVol[1] + ' dB' : 'n/a'}, max_peak=${maxVol ? maxVol[1] + ' dB' : 'n/a'}`)
      }

      const silences = []
      const reSil = /silence_start:\s*([\d.]+)[\s\S]*?silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g
      for (const m of stderr.matchAll(reSil)) {
        silences.push(`${fmtSec(m[1])}–${fmtSec(m[2])} (${Number(m[3]).toFixed(1)}s)`)
      }
      if (silences.length > 0) {
        lines.push(`Audio Silences (>=1.5s @ -40dB, total ${silences.length}): ${silences.slice(0, 20).join(', ')}${silences.length > 20 ? ' ...' : ''}`)
      } else {
        lines.push('Audio Silences (>=1.5s @ -40dB): 0')
      }
    } catch (err) {
      lines.push(`Audio scan note: ${err.killed ? 'timed out' : err.message}`)
    }
  }

  // Video telemetry: blackdetect + scene cut pacing (bounded by timeout)
  if (vStream) {
    try {
      const { stderr } = await runExec('ffmpeg', [
        '-hide_banner', '-nostats', '-v', 'info',
        '-i', absPath,
        '-an',
        '-vf', "blackdetect=d=0.4:pix_th=0.10,select='gt(scene,0.35)',showinfo",
        '-f', 'null', '-',
      ], { timeoutMs })

      const blacks = []
      for (const m of stderr.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g)) {
        blacks.push(`${fmtSec(m[1])}–${fmtSec(m[2])} (${Number(m[3]).toFixed(2)}s)`)
      }
      lines.push(`Black Frames (>=0.4s, total ${blacks.length}): ${blacks.length ? blacks.slice(0, 15).join(', ') : '0'}`)

      const cuts = [0]
      for (const m of stderr.matchAll(/pts_time:([\d.]+)/g)) {
        const t = Number(m[1])
        if (Number.isFinite(t) && t > cuts[cuts.length - 1] + 0.1) cuts.push(t)
      }
      if (duration > 0 && cuts[cuts.length - 1] < duration) cuts.push(duration)

      if (cuts.length >= 2) {
        const shots = []
        for (let i = 1; i < cuts.length; i++) {
          shots.push({ start: cuts[i - 1], end: cuts[i], len: cuts[i] - cuts[i - 1] })
        }
        const avgShot = shots.reduce((acc, s) => acc + s.len, 0) / shots.length
        const longest = [...shots].sort((a, b) => b.len - a.len).slice(0, 5)
        lines.push(`Scene Cuts (threshold 0.35): ${cuts.length - 2} cuts | Avg shot: ${avgShot.toFixed(1)}s`)
        lines.push(`Longest Shots: ${longest.map(s => `${fmtSec(s.start)}–${fmtSec(s.end)} (${s.len.toFixed(1)}s)`).join(', ')}`)
      }
    } catch (err) {
      lines.push(`Video frame scan note: ${err.killed ? 'timed out (file too long for quick scan)' : err.message}`)
    }
  }

  const out = { name, ok: true, cached: false, duration, text: lines.join('\n') }
  storeMediaCache(cacheKey, out, cacheFile)
  return out
}

async function probeMediaFiles(absPaths, { timeoutMs = 25000, cacheFile = null } = {}) {
  if (!Array.isArray(absPaths) || absPaths.length === 0) return null
  const results = []
  for (const p of absPaths.slice(0, 4)) {
    results.push(await probeMediaFile(p, { timeoutMs, cacheFile }))
  }
  return {
    probed: results.map(r => ({ name: r.name, ok: r.ok, cached: Boolean(r.cached), duration: r.duration ?? null })),
    cacheHits: results.filter(r => r.cached).length,
    text: results.map(r => r.text).join('\n\n') + '\n',
  }
}

module.exports = { probeMediaFile, probeMediaFiles, memoryMediaCache }
