/**
 * Typed port of stripLargeFileContents() from src/job-store.js.
 * Pure helper: it never touches the filesystem, it only reshapes an args object
 * so large inline file bodies are replaced by name+byte-size metadata.
 */

export interface FileMeta {
  name: string
  bytes: number
}

export interface StrippedToolArgs {
  filesMeta?: FileMeta[]
  [key: string]: unknown
}

export interface ToolArgsLike {
  files?: unknown
  [key: string]: unknown
}

const encoder = new TextEncoder()

/** UTF-8 byte length; equivalent to Buffer.byteLength(str) without node types. */
function utf8Bytes(value: string): number {
  return encoder.encode(value).length
}

/**
 * Drop inline `files[].content` and emit `filesMeta` instead.
 * Non-object input yields {}. Empty/absent files array leaves args otherwise intact.
 */
export function stripLargeFileContents(
  args: ToolArgsLike | null | undefined,
): StrippedToolArgs {
  if (!args || typeof args !== 'object') return {}
  const { files, ...rest } = args as ToolArgsLike
  const out: StrippedToolArgs = { ...rest }
  if (Array.isArray(files) && files.length > 0) {
    out.filesMeta = files.map((raw: unknown): FileMeta => {
      const f = (raw ?? {}) as { name?: unknown; content?: unknown }
      return {
        name: String(f.name || ''),
        bytes: typeof f.content === 'string' ? utf8Bytes(f.content) : 0,
      }
    })
  }
  return out
}
