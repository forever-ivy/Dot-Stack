'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { decoratePromptForSubagentReplies, parseSubagentReplies } = require('../src/subagent-parser')

test('decoratePromptForSubagentReplies appends once and respects disabled flag', () => {
  const p = 'Review this module'
  const decorated = decoratePromptForSubagentReplies(p, { enabled: true, count: 2 })
  assert.ok(decorated.includes('### [Subagent:'))
  assert.equal(decoratePromptForSubagentReplies(decorated, { enabled: true, count: 2 }), decorated)
  assert.equal(decoratePromptForSubagentReplies(p, { enabled: false, count: 2 }), p)
})

test('parseSubagentReplies parses structured headings and aligns upstream agents', () => {
  const summary = [
    '### [Subagent: engineering]',
    'Found a race condition in save().',
    '',
    '### [Subagent: risk]',
    'Unbounded payload size can OOM.',
    '',
    '### [Summary]',
    'Fix atomic writes and add body limit.',
  ].join('\n')

  const agents = [
    { id: 'a1', path: '/root/engineering', status: 'completed', model: 'gpt-6.3-astra', effort: 'high', duration_ms: 4200 },
    { id: 'a2', path: '/root/risk', status: 'completed', model: 'gpt-6.3-astra', effort: 'high', duration_ms: 5100 },
  ]

  const parsed = parseSubagentReplies(summary, agents)
  assert.equal(parsed.subagent_replies.length, 2)
  assert.equal(parsed.subagent_replies[0].role, 'engineering')
  assert.equal(parsed.subagent_replies[0].agent_id, 'a1')
  assert.equal(parsed.subagent_replies[0].duration_ms, 4200)
  assert.match(parsed.subagent_replies[0].content, /race condition/)
  assert.equal(parsed.subagent_replies[1].agent_id, 'a2')
  assert.equal(parsed.consolidated_summary, 'Fix atomic writes and add body limit.')
})

test('parseSubagentReplies handles natural Chinese bullet format', () => {
  const summary = [
    '- **子代理 1（服务端视角）**：REST 适合缓存。',
    '- **子代理 2（客户端视角）**：GraphQL 适合按需聚合。',
    '',
    '**汇总**：简单优先 REST，复杂优先 GraphQL。',
  ].join('\n')

  const parsed = parseSubagentReplies(summary, [
    { id: 's1', path: '/root/server', status: 'completed' },
    { id: 's2', path: '/root/client', status: 'completed' },
  ])
  assert.equal(parsed.subagent_replies.length, 2)
  assert.equal(parsed.subagent_replies[0].role, '服务端视角')
  assert.equal(parsed.subagent_replies[0].agent_id, 's1')
  assert.match(parsed.consolidated_summary, /简单优先 REST/)
})
