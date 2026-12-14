'use strict'

function splitLines(text) {
  if (!text) return []
  const normalized = String(text).replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

function buildEditOps(oldLines, newLines) {
  const n = oldLines.length
  const m = newLines.length

  // Trim identical prefix & suffix to shrink DP matrix
  let prefix = 0
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }
  let suffix = 0
  while (suffix < (n - prefix) && suffix < (m - prefix) && oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]) {
    suffix++
  }

  const ops = []
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', line: oldLines[i] })
  }

  const midOld = oldLines.slice(prefix, n - suffix)
  const midNew = newLines.slice(prefix, m - suffix)
  const aLen = midOld.length
  const bLen = midNew.length

  if (aLen === 0 && bLen === 0) {
    // identical
  } else if (aLen === 0) {
    for (const line of midNew) ops.push({ type: 'add', line })
  } else if (bLen === 0) {
    for (const line of midOld) ops.push({ type: 'del', line })
  } else if (aLen * bLen > 2_000_000) {
    // Fallback for extremely large divergent middle sections
    for (const line of midOld) ops.push({ type: 'del', line })
    for (const line of midNew) ops.push({ type: 'add', line })
  } else {
    // Classic LCS DP table using Uint32Array for speed and low memory
    const cols = bLen + 1
    const dp = new Uint32Array((aLen + 1) * cols)
    for (let i = aLen - 1; i >= 0; i--) {
      const row = i * cols
      const nextRow = (i + 1) * cols
      for (let j = bLen - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1
        } else {
          const down = dp[nextRow + j]
          const right = dp[row + j + 1]
          dp[row + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < aLen && j < bLen) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'equal', line: midOld[i] })
        i++
        j++
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ type: 'del', line: midOld[i] })
        i++
      } else {
        ops.push({ type: 'add', line: midNew[j] })
        j++
      }
    }
    while (i < aLen) ops.push({ type: 'del', line: midOld[i++] })
    while (j < bLen) ops.push({ type: 'add', line: midNew[j++] })
  }

  for (let k = n - suffix; k < n; k++) {
    ops.push({ type: 'equal', line: oldLines[k] })
  }
  return ops
}

function createUnifiedDiff(name, oldText, newText, { context = 3 } = {}) {
  const oldLines = splitLines(oldText)
  const newLines = splitLines(newText)
  const ops = buildEditOps(oldLines, newLines)

  let added = 0
  let removed = 0
  const changeIndices = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type === 'add') { added++; changeIndices.push(i) }
    else if (ops[i].type === 'del') { removed++; changeIndices.push(i) }
  }

  if (changeIndices.length === 0) {
    return { name, added: 0, removed: 0, changed: false, unified_diff: '' }
  }

  // Group change indices into hunks separated by > 2*context unchanged lines
  const hunks = []
  let hunkStart = Math.max(0, changeIndices[0] - context)
  let hunkEnd = Math.min(ops.length - 1, changeIndices[0] + context)

  for (let c = 1; c < changeIndices.length; c++) {
    const idx = changeIndices[c]
    const nextStart = Math.max(0, idx - context)
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.min(ops.length - 1, idx + context)
    } else {
      hunks.push([hunkStart, hunkEnd])
      hunkStart = nextStart
      hunkEnd = Math.min(ops.length - 1, idx + context)
    }
  }
  hunks.push([hunkStart, hunkEnd])

  // Compute 1-based line numbers before each op
  const oldLineBefore = new Array(ops.length + 1)
  const newLineBefore = new Array(ops.length + 1)
  let oLine = 1
  let nLine = 1
  for (let i = 0; i < ops.length; i++) {
    oldLineBefore[i] = oLine
    newLineBefore[i] = nLine
    if (ops[i].type === 'equal') { oLine++; nLine++ }
    else if (ops[i].type === 'del') { oLine++ }
    else if (ops[i].type === 'add') { nLine++ }
  }
  oldLineBefore[ops.length] = oLine
  newLineBefore[ops.length] = nLine

  const out = [`--- a/${name}`, `+++ b/${name}`]
  for (const [start, end] of hunks) {
    let oldCount = 0
    let newCount = 0
    const body = []
    for (let i = start; i <= end; i++) {
      const op = ops[i]
      if (op.type === 'equal') { oldCount++; newCount++; body.push(` ${op.line}`) }
      else if (op.type === 'del') { oldCount++; body.push(`-${op.line}`) }
      else if (op.type === 'add') { newCount++; body.push(`+${op.line}`) }
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLineBefore[start] - 1) : oldLineBefore[start]
    const newStart = newCount === 0 ? Math.max(0, newLineBefore[start] - 1) : newLineBefore[start]
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    out.push(...body)
  }

  return {
    name,
    added,
    removed,
    changed: true,
    unified_diff: out.join('\n'),
  }
}

function buildDiffsForChanges(inputFiles, changes) {
  if (!Array.isArray(changes) || changes.length === 0) return []
  const oldMap = new Map()
  if (Array.isArray(inputFiles)) {
    for (const f of inputFiles) {
      if (f && typeof f.name === 'string') {
        oldMap.set(f.name, typeof f.content === 'string' ? f.content : '')
      }
    }
  }
  return changes.map(ch => createUnifiedDiff(ch.name, oldMap.get(ch.name) ?? '', ch.content ?? ''))
}

module.exports = { createUnifiedDiff, buildDiffsForChanges }
