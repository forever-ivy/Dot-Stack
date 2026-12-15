/**
 * Typed port of src/diff.js. Behaviour is byte-for-byte identical to the JS
 * implementation; the JS module stays the runtime source of truth and
 * test/modules/index.test.cjs asserts parity between the two.
 */

export interface DiffOptions {
  /** Lines of unchanged context kept around each hunk. Defaults to 3. */
  context?: number
}

export interface DiffResult {
  name: string
  added: number
  removed: number
  changed: boolean
  /** Full unified diff text, or '' when content is unchanged. */
  unified_diff: string
}

export interface FileSnapshot {
  name?: string | null
  content?: string | null
}

export interface FileChange {
  name: string
  content?: string | null
}

type EditOpType = 'equal' | 'add' | 'del'

interface EditOp {
  type: EditOpType
  line: string
}

type Hunk = [number, number]

/** Split text into lines, normalising CRLF and dropping a single trailing blank. */
function splitLines(text: string | null | undefined): string[] {
  if (!text) return []
  const normalized = String(text).replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

/**
 * Compute a line-level edit script via LCS DP.
 * Large divergent middles (> 2,000,000 cells) degrade to delete-all/add-all
 * so memory stays bounded.
 */
function buildEditOps(oldLines: string[], newLines: string[]): EditOp[] {
  const n = oldLines.length
  const m = newLines.length

  let prefix = 0
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }
  let suffix = 0
  while (suffix < n - prefix && suffix < m - prefix && oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]) {
    suffix++
  }

  const ops: EditOp[] = []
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
    for (const line of midOld) ops.push({ type: 'del', line })
    for (const line of midNew) ops.push({ type: 'add', line })
  } else {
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

/**
 * Build a unified diff for one file.
 * Returns changed:false and unified_diff:'' when the two texts are equal.
 */
export function createUnifiedDiff(
  name: string,
  oldText: string | null | undefined,
  newText: string | null | undefined,
  { context = 3 }: DiffOptions = {},
): DiffResult {
  const oldLines = splitLines(oldText)
  const newLines = splitLines(newText)
  const ops = buildEditOps(oldLines, newLines)

  let added = 0
  let removed = 0
  const changeIndices: number[] = []
  for (let i = 0; i < ops.length; i++) {
    const t = ops[i].type
    if (t === 'add') {
      added++
      changeIndices.push(i)
    } else if (t === 'del') {
      removed++
      changeIndices.push(i)
    }
  }

  if (changeIndices.length === 0) {
    return { name, added: 0, removed: 0, changed: false, unified_diff: '' }
  }

  const hunks: Hunk[] = []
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

  const oldLineBefore: number[] = new Array(ops.length + 1)
  const newLineBefore: number[] = new Array(ops.length + 1)
  let oLine = 1
  let nLine = 1
  for (let i = 0; i < ops.length; i++) {
    oldLineBefore[i] = oLine
    newLineBefore[i] = nLine
    const t = ops[i].type
    if (t === 'equal') {
      oLine++
      nLine++
    } else if (t === 'del') {
      oLine++
    } else if (t === 'add') {
      nLine++
    }
  }
  oldLineBefore[ops.length] = oLine
  newLineBefore[ops.length] = nLine

  const out: string[] = [`--- a/${name}`, `+++ b/${name}`]
  for (const range of hunks) {
    const start = range[0]
    const end = range[1]
    let oldCount = 0
    let newCount = 0
    const body: string[] = []
    for (let i = start; i <= end; i++) {
      const op = ops[i]
      if (op.type === 'equal') {
        oldCount++
        newCount++
        body.push(` ${op.line}`)
      } else if (op.type === 'del') {
        oldCount++
        body.push(`-${op.line}`)
      } else if (op.type === 'add') {
        newCount++
        body.push(`+${op.line}`)
      }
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

/** Map a set of proposed changes onto the input snapshot to produce diffs. */
export function buildDiffsForChanges(
  inputFiles: FileSnapshot[] | null | undefined,
  changes: FileChange[] | null | undefined,
): DiffResult[] {
  if (!Array.isArray(changes) || changes.length === 0) return []
  const oldMap = new Map<string, string>()
  if (Array.isArray(inputFiles)) {
    for (const f of inputFiles) {
      if (f && typeof f.name === 'string') {
        oldMap.set(f.name, typeof f.content === 'string' ? f.content : '')
      }
    }
  }
  return changes.map((ch) => createUnifiedDiff(ch.name, oldMap.get(ch.name) ?? '', ch.content ?? ''))
}
