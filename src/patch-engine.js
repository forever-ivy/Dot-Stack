'use strict'

function stripOuterFence(code) {
  const trimmed = String(code || '').replace(/^\r?\n/, '').replace(/\r?\n$/, '')
  const fenceMatch = trimmed.match(/^```[^\n]*\r?\n([\s\S]*?)\r?\n```$/)
  if (fenceMatch) return fenceMatch[1]
  return trimmed
}

const LAZY_ELISION_RE = /(?:\/\/|#|\/\*+|\<!--)\s*(?:\.\.\.|…)?\s*(?:rest of (?:the )?(?:file|code|implementation|module)|existing (?:code|implementation|imports|functions)|remains? unchanged|keep existing|unchanged code|omitted for brevity|其余(?:代码|部分|内容|逻辑|实现)?(?:保持)?(?:不变|同上|省略)|省略(?:其余|未改|未变)|此处省略|代码保持不变)/i

/**
 * Guard against lazy full-file truncation where a model writes `// ... rest of file unchanged ...`
 * inside `<dot_edit>` and wipes out a large existing file.
 */
function detectElisionTruncation(originalContent, proposedContent) {
  const orig = String(originalContent || '')
  const prop = String(proposedContent || '')
  if (!orig) return { truncated: false, marker: null }

  const origLines = orig.split(/\r?\n/).length
  const propLines = prop.split(/\r?\n/).length
  if (origLines < 24) return { truncated: false, marker: null }

  const shrunkSubstantially = propLines < origLines * 0.65 || prop.length < orig.length * 0.65
  if (!shrunkSubstantially) return { truncated: false, marker: null }

  const m = prop.match(LAZY_ELISION_RE)
  if (!m) return { truncated: false, marker: null }
  // Only flag if that exact marker wasn't already part of the original file
  if (orig.includes(m[0])) return { truncated: false, marker: null }

  return {
    truncated: true,
    marker: m[0].trim(),
    origLines,
    propLines,
  }
}

/**
 * Apply one or more `<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE` blocks to `originalContent`.
 */
function applySearchReplaceBlocks(originalContent, patchBody, fileName = 'file') {
  const usesCrlf = /\r\n/.test(originalContent)
  let current = String(originalContent || '').replace(/\r\n/g, '\n')
  const normPatch = String(patchBody || '').replace(/\r\n/g, '\n')

  const blockRe = /<{5,9}[ \t]*SEARCH[ \t]*\n([\s\S]*?)\n={5,9}[ \t]*\n([\s\S]*?)\n>{5,9}[ \t]*REPLACE/g
  const blocks = [...normPatch.matchAll(blockRe)]
  if (blocks.length === 0) {
    throw new Error(`No valid <<<<<<< SEARCH / ======= / >>>>>>> REPLACE blocks found in <dot_patch name="${fileName}">`)
  }

  for (let i = 0; i < blocks.length; i++) {
    const searchStr = blocks[i][1]
    const replaceStr = blocks[i][2]

    const firstIdx = current.indexOf(searchStr)
    if (firstIdx !== -1) {
      const secondIdx = current.indexOf(searchStr, firstIdx + Math.max(1, searchStr.length))
      if (secondIdx !== -1) {
        throw new Error(`Ambiguous SEARCH block #${i + 1} in "${fileName}" matched multiple locations; include more surrounding lines`)
      }
      current = current.slice(0, firstIdx) + replaceStr + current.slice(firstIdx + searchStr.length)
      continue
    }

    // Fallback: line-by-line match ignoring trailing spaces on each line
    const curLines = current.split('\n')
    const searchLines = searchStr.split('\n')
    const trimEnd = s => s.replace(/[ \t]+$/, '')
    const matches = []
    for (let start = 0; start <= curLines.length - searchLines.length; start++) {
      let ok = true
      for (let k = 0; k < searchLines.length; k++) {
        if (trimEnd(curLines[start + k]) !== trimEnd(searchLines[k])) {
          ok = false
          break
        }
      }
      if (ok) matches.push(start)
    }

    if (matches.length === 1) {
      const at = matches[0]
      const nextLines = [
        ...curLines.slice(0, at),
        ...replaceStr.split('\n'),
        ...curLines.slice(at + searchLines.length),
      ]
      current = nextLines.join('\n')
      continue
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous SEARCH block #${i + 1} in "${fileName}" matched ${matches.length} locations`)
    }
    throw new Error(`SEARCH block #${i + 1} in "${fileName}" did not match existing file content`)
  }

  if (current && !current.endsWith('\n')) current += '\n'
  return usesCrlf ? current.replace(/\n/g, '\r\n') : current
}

module.exports = {
  stripOuterFence,
  detectElisionTruncation,
  applySearchReplaceBlocks,
}
