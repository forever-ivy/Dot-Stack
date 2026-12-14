import React from 'react'
import { Badge } from '@/components/ui/badge'

function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code
          key={idx}
          className="rounded bg-[var(--secondary)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--foreground)] border border-[var(--border)]"
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-[var(--foreground)]">
          {part.slice(2, -2)}
        </strong>
      )
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>
  })
}

function parseTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(c => c.trim())
}

function isTableSeparator(line: string): boolean {
  const t = line.trim()
  if (!t.includes('-')) return false
  return /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(t)
}

export function MarkdownView({ content }: { content: string }) {
  const raw = String(content || '').replace(/\r\n/g, '\n')
  if (!raw.trim()) return null

  const blocks: React.ReactNode[] = []
  const segments = raw.split(/(```[a-zA-Z0-9_-]*\n[\s\S]*?```)/g)

  segments.forEach((seg, segIdx) => {
    const codeMatch = seg.match(/^```([a-zA-Z0-9_-]*)\n([\s\S]*?)```$/)
    if (codeMatch) {
      blocks.push(
        <pre
          key={`code-${segIdx}`}
          className="overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--background)] p-3.5 font-mono text-[12.5px] leading-relaxed text-[var(--foreground)]"
        >
          <code>{codeMatch[2].replace(/\n$/, '')}</code>
        </pre>
      )
      return
    }

    const lines = seg.split('\n')
    let listItems: React.ReactNode[] = []
    const flushList = (keySuffix: string) => {
      if (listItems.length > 0) {
        blocks.push(
          <ul key={`ul-${segIdx}-${keySuffix}`} className="list-disc space-y-1.5 pl-5 text-[14px] text-[var(--muted-foreground)]">
            {listItems}
          </ul>
        )
        listItems = []
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const trimmed = line.trim()

      // GFM Table
      if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flushList(String(i))
        const headers = parseTableRow(line)
        i += 2
        const rows: string[][] = []
        while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('#')) {
          rows.push(parseTableRow(lines[i]))
          i++
        }
        i--

        blocks.push(
          <div
            key={`tbl-${segIdx}-${i}`}
            className="w-full overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--background)]"
          >
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] bg-[var(--secondary)]">
                  {headers.map((h, hIdx) => (
                    <th
                      key={hIdx}
                      className={`px-3.5 py-2.5 font-medium text-[var(--muted-foreground)] whitespace-nowrap ${
                        hIdx === headers.length - 1 ? 'text-right' : ''
                      }`}
                    >
                      {renderInline(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((cells, rIdx) => (
                  <tr
                    key={rIdx}
                    className="border-t border-[var(--border)] transition-colors hover:bg-[var(--secondary)]/50"
                  >
                    {cells.map((cell, cIdx) => {
                      const isLast = cIdx === cells.length - 1
                      const isShortBadge = isLast && cells.length >= 3 && cell.length <= 10 && !cell.includes('`')
                      return (
                        <td
                          key={cIdx}
                          className={`px-3.5 py-2.5 tabular-nums text-[var(--foreground)] ${isLast ? 'text-right' : ''}`}
                        >
                          {isShortBadge ? (
                            <Badge variant="secondary" className="font-mono text-[11.5px]">
                              {renderInline(cell)}
                            </Badge>
                          ) : (
                            renderInline(cell)
                          )}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
        continue
      }

      const heading = line.match(/^(#{1,4})\s+(.+)$/)
      if (heading) {
        flushList(String(i))
        const level = heading[1].length
        const cls =
          level <= 2
            ? 'mt-2 text-[16.5px] font-semibold tracking-tight text-[var(--foreground)]'
            : 'mt-1.5 text-[14.5px] font-semibold text-[var(--foreground)]'
        blocks.push(
          <div key={`h-${segIdx}-${i}`} className={cls}>
            {renderInline(heading[2])}
          </div>
        )
        continue
      }

      const quote = line.match(/^>\s*(.+)$/)
      if (quote) {
        flushList(String(i))
        blocks.push(
          <blockquote
            key={`q-${segIdx}-${i}`}
            className="border-l-2 border-[var(--border)] pl-3.5 text-[13.5px] text-[var(--muted-foreground)]"
          >
            {renderInline(quote[1])}
          </blockquote>
        )
        continue
      }

      const bullet = line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)$/)
      if (bullet) {
        listItems.push(<li key={`li-${i}`}>{renderInline(bullet[1])}</li>)
        continue
      }

      flushList(String(i))
      if (trimmed) {
        blocks.push(
          <p key={`p-${segIdx}-${i}`} className="text-[14px] leading-relaxed text-[var(--muted-foreground)]">
            {renderInline(line)}
          </p>
        )
      }
    }
    flushList('end')
  })

  return <div className="flex flex-col gap-3 break-words">{blocks}</div>
}
