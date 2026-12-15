'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const ts = require('../../dist/modules/index.js')
const jsDiff = require('../../src/diff.js')
const jsParser = require('../../src/subagent-parser.js')
const jsStore = require('../../src/job-store.js')

describe('modules/diff parity with src/diff.js', () => {
  const cases = [
    ['identical', 'a.js', 'const x = 1\nconst y = 2\n', 'const x = 1\nconst y = 2\n'],
    ['edited middle', 'demo.js', 'l1\nl2\nl3\nl4\nl5\n', 'l1\nl2\nl3-edited\nl4\nl5\nl6\n'],
    ['new file', 'new.txt', '', 'hello\nworld\n'],
    ['deleted body', 'gone.txt', 'a\nb\n', ''],
    ['crlf normalised', 'win.txt', 'a\r\nb\r\n', 'a\rb\r\nc\r\n'],
    ['no trailing newline', 'n.txt', 'x\ny', 'x\nz'],
    ['empty both', 'e.txt', '', ''],
  ]
  for (const [label, name, oldText, newText] of cases) {
    it(`createUnifiedDiff matches JS: ${label}`, () => {
      assert.deepEqual(
        ts.createUnifiedDiff(name, oldText, newText),
        jsDiff.createUnifiedDiff(name, oldText, newText),
      )
    })
  }

  it('createUnifiedDiff honours custom context', () => {
    const oldText = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n') + '\n'
    const newText = ['1', '2', '3', '4', '5', 'X', '7', '8', '9'].join('\n') + '\n'
    assert.deepEqual(
      ts.createUnifiedDiff('c.js', oldText, newText, { context: 0 }),
      jsDiff.createUnifiedDiff('c.js', oldText, newText, { context: 0 }),
    )
  })

  it('buildDiffsForChanges matches JS including missing snapshot', () => {
    const files = [{ name: 'app.js', content: 'const a = 1\n' }, { name: 'meta-only' }]
    const changes = [
      { name: 'app.js', content: 'const a = 2\n' },
      { name: 'brand-new.js', content: 'x\n' },
      { name: 'meta-only', content: 'y\n' },
    ]
    assert.deepEqual(ts.buildDiffsForChanges(files, changes), jsDiff.buildDiffsForChanges(files, changes))
  })

  it('buildDiffsForChanges returns [] for empty changes', () => {
    assert.deepEqual(ts.buildDiffsForChanges([], []), [])
    assert.deepEqual(ts.buildDiffsForChanges(undefined, undefined), [])
  })
})

describe('modules/subagent-parser parity with src/subagent-parser.js', () => {
  it('STRUCTURED_PROMPT_HINT is identical', () => {
    assert.equal(ts.STRUCTURED_PROMPT_HINT, jsParser.STRUCTURED_PROMPT_HINT)
  })

  it('decoratePromptForSubagentReplies matches JS on all branches', () => {
    const base = 'Review this module'
    for (const opts of [{ enabled: true, count: 2 }, { enabled: false, count: 2 }, { enabled: true, count: 0 }]) {
      assert.equal(
        ts.decoratePromptForSubagentReplies(base, opts),
        jsParser.decoratePromptForSubagentReplies(base, opts),
      )
    }
    const already = jsParser.decoratePromptForSubagentReplies(base, { enabled: true, count: 2 })
    assert.equal(
      ts.decoratePromptForSubagentReplies(already, { enabled: true, count: 2 }),
      jsParser.decoratePromptForSubagentReplies(already, { enabled: true, count: 2 }),
    )
  })

  const agents = [
    { id: 'a1', path: '/root/engineering', status: 'completed', model: 'm', effort: 'high', duration_ms: 4200 },
    { id: 'a2', path: '/root/risk', status: 'completed' },
  ]
  const fixtures = {
    structured: ['### [Subagent: engineering]', 'race in save()', '', '### [Subagent: risk]', 'OOM risk', '', '### [Summary]', 'fix both'].join('\n'),
    chineseHeadings: ['### 子代理 1（服务端）', 'REST 好缓存', '### 子代理 2（客户端）', 'GraphQL 灵活', '### 汇总', '先 REST'].join('\n'),
    bullets: ['- **子代理 1（服务端视角）**：REST 适合缓存。', '- **子代理 2（客户端视角）**：GraphQL 适合聚合。', '', '**汇总**：简单优先 REST。'].join('\n'),
    plain: 'just a paragraph with no structure',
    empty: '   ',
    singleTagNoSummary: '### [Subagent: engineering]\nonly one',
  }

  for (const [label, text] of Object.entries(fixtures)) {
    it(`parseSubagentReplies matches JS: ${label}`, () => {
      assert.deepEqual(ts.parseSubagentReplies(text, agents), jsParser.parseSubagentReplies(text, agents))
      assert.deepEqual(ts.parseSubagentReplies(text), jsParser.parseSubagentReplies(text))
    })
  }
})

describe('modules/tool-args parity with src/job-store.js stripLargeFileContents', () => {
  const cases = {
    nonObject: [null, undefined, 42, 'str'],
    noFiles: [{ query: 'x' }, { files: [] }],
    files: [
      { query: 'q', files: [{ name: 'a.js', content: 'hello' }, { name: '中文.txt', content: '你好，世界' }, { name: 'no-content' }] },
      { files: [{ name: 'emoji.txt', content: '🙂🙂' }] },
    ],
  }
  for (const [label, list] of Object.entries(cases)) {
    it(`stripLargeFileContents matches JS: ${label}`, () => {
      for (const arg of list) {
        assert.deepEqual(ts.stripLargeFileContents(arg), jsStore.stripLargeFileContents(arg))
      }
    })
  }

  it('bytes are UTF-8 lengths, not UTF-16 code units', () => {
    const res = ts.stripLargeFileContents({ files: [{ name: 'x', content: '中文' }] })
    assert.equal(res.filesMeta[0].bytes, 6)
  })
})
