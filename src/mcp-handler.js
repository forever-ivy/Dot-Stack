'use strict'

const { VALID_EFFORTS, VALID_MODES } = require('./config')
const pkg = require('../package.json')

const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26']

function textResult(obj, { isError = false } = {}) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }],
  }
}

function buildToolDefinitions(settingsStore) {
  const s = settingsStore.get()
  const capHint = s.max_effort ? ` (currently capped at "${s.max_effort}")` : ''
  return [
    {
      name: 'dot_delegate_async',
      description: `Submit a coding or analysis task to ChatGPT Dot with 1–4 parallel cloud subagents. Returns immediately with job_id; poll with dot_job. Supports multi-turn continuation via followup. Respect user-specified effort; if omitted, uses runtime default ("${s.default_effort}")${capHint}.`,
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        additionalProperties: false,
        properties: {
          prompt: { type: 'string', minLength: 1, maxLength: 32000 },
          count: { type: 'integer', minimum: 1, maximum: 4, default: s.default_count },
          model: { type: 'string', default: s.default_model },
          effort: {
            type: 'string',
            enum: VALID_EFFORTS,
            description: `Reasoning effort level. Omit to use current runtime default (${s.default_effort}).`,
          },
          mode: { type: 'string', enum: VALID_MODES, default: s.default_mode },
          followup: {
            type: 'string',
            description: 'Optional dot_<uuid> followup id from a completed job to continue the same cloud session.',
          },
          include_full_content: {
            type: 'boolean',
            default: true,
            description: 'In workspace_write mode, whether dot_job includes full replacement file contents alongside unified diffs.',
          },
          structured_subagent_replies: {
            type: 'boolean',
            description: 'Whether to ask the coordinator to preserve separate per-subagent reply sections before summarizing.',
          },
          files: {
            type: 'array',
            maxItems: 20,
            description: 'Up to 20 plain-text files totaling <= 512 KB. Use unique basenames (no slashes).',
            items: {
              type: 'object',
              required: ['name', 'content'],
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                content: { type: 'string' },
              },
            },
          },
        },
      },
    },
    {
      name: 'dot_job',
      description: 'Check a submitted Dot job by job_id. Returns live progress, subagent statuses (started/completed), elapsed seconds, last_event_seconds_ago, and once finished: consolidated summary, parsed subagent_replies, followup id, and unified diffs (for workspace_write).',
      inputSchema: {
        type: 'object',
        required: ['job_id'],
        additionalProperties: false,
        properties: {
          job_id: { type: 'string' },
          include_full_content: {
            type: 'boolean',
            description: 'Override whether to include full replacement contents in changes[] (defaults to job setting).',
          },
        },
      },
    },
    {
      name: 'dot_jobs',
      description: 'List recent Dot jobs with job_id, status, effort, subagent progress, followup id, and task summary.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        },
      },
    },
    {
      name: 'dot_cancel',
      description: 'Cancel a currently running Dot job by job_id and abort its upstream cloud stream immediately.',
      inputSchema: {
        type: 'object',
        required: ['job_id'],
        additionalProperties: false,
        properties: {
          job_id: { type: 'string' },
        },
      },
    },
    {
      name: 'dot_config',
      description: 'View or update live runtime settings (default_effort, max_effort cap, default_count, default_model, default_mode, max_concurrency, job_timeout_ms, idle_timeout_ms, structured_subagent_replies). Changes persist and take effect immediately without restart.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          default_effort: { type: 'string', enum: VALID_EFFORTS },
          max_effort: {
            type: ['string', 'null'],
            description: 'Optional effort ceiling (e.g. "high") to prevent accidental quota burn; pass null or "none" to remove cap.',
          },
          default_count: { type: 'integer', minimum: 1, maximum: 4 },
          default_model: { type: 'string' },
          default_mode: { type: 'string', enum: VALID_MODES },
          max_concurrency: { type: 'integer', minimum: 1, maximum: 8 },
          job_timeout_ms: { type: 'integer', minimum: 5000, maximum: 3600000 },
          idle_timeout_ms: { type: 'integer', minimum: 5000, maximum: 3600000 },
          structured_subagent_replies: { type: 'boolean' },
          reset: { type: 'boolean', description: 'Set true to restore default settings.' },
        },
      },
    },
  ]
}

function createMcpHandler({ jobRunner, jobStore, settingsStore }) {
  async function handleSingle(msg) {
    const { id, method, params } = msg || {}
    if (msg?.jsonrpc !== '2.0' || typeof method !== 'string') {
      return { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request' } }
    }
    if (id === undefined) return null
    if (typeof id !== 'string' && !Number.isInteger(id)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request ID' } }
    }

    if (method === 'initialize') {
      const requested = params?.protocolVersion
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0]
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'dot-stack-mcp', version: pkg.version },
        },
      }
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: buildToolDefinitions(settingsStore) } }
    }

    if (method === 'tools/call') {
      const name = params?.name
      const args = params?.arguments || {}

      if (name === 'dot_delegate_async') {
        try {
          const job = jobRunner.submit(args, { source: 'mcp' })
          const formatted = jobRunner.formatJob(job)
          return {
            jsonrpc: '2.0',
            id,
            result: textResult({
              job_id: formatted.job_id,
              status: formatted.status,
              effort: formatted.effort,
              requested_effort: formatted.requested_effort,
              effort_clamped: formatted.effort_clamped,
              count: formatted.count,
              model: formatted.model,
              mode: formatted.mode,
              hint: 'Call dot_job with this job_id every 10–15s to view live subagent progress and final results.',
            }),
          }
        } catch (err) {
          return { jsonrpc: '2.0', id, result: textResult({ error: err.message, active_job_ids: err.activeJobIds }, { isError: true }) }
        }
      }

      if (name === 'dot_job') {
        const job = jobStore.get(args.job_id)
        if (!job) {
          return { jsonrpc: '2.0', id, result: textResult({ status: 'unknown', job_id: args.job_id }) }
        }
        const formatted = jobRunner.formatJob(job, { includeFullContent: args.include_full_content })
        return { jsonrpc: '2.0', id, result: textResult(formatted) }
      }

      if (name === 'dot_jobs') {
        const limit = Number.isInteger(args.limit) ? Math.min(50, Math.max(1, args.limit)) : 20
        const list = jobStore.list(limit).map(j => jobRunner.formatJobSummary(j))
        return {
          jsonrpc: '2.0',
          id,
          result: textResult({
            running: jobStore.countRunning(),
            max_concurrency: settingsStore.get().max_concurrency,
            jobs: list,
          }),
        }
      }

      if (name === 'dot_cancel') {
        const res = jobRunner.cancel(args.job_id)
        return { jsonrpc: '2.0', id, result: textResult(res, { isError: !res.ok }) }
      }

      if (name === 'dot_config') {
        try {
          if (args.reset === true) {
            const next = settingsStore.reset()
            jobRunner._emit('settings_updated', next)
            return { jsonrpc: '2.0', id, result: textResult({ updated: true, reset: true, settings: next }) }
          }
          const keys = Object.keys(args).filter(k => k !== 'reset')
          if (keys.length === 0) {
            return { jsonrpc: '2.0', id, result: textResult({ updated: false, settings: settingsStore.get() }) }
          }
          const next = settingsStore.update(args)
          jobRunner._emit('settings_updated', next)
          return { jsonrpc: '2.0', id, result: textResult({ updated: true, settings: next }) }
        } catch (err) {
          return { jsonrpc: '2.0', id, result: textResult({ error: err.message }, { isError: true }) }
        }
      }

      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool: ' + name } }
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
  }

  return async function handleMcpMessage(message) {
    if (Array.isArray(message)) {
      if (message.length === 0) {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
      }
      const replies = []
      for (const item of message) {
        const r = await handleSingle(item)
        if (r) replies.push(r)
      }
      return replies.length ? replies : null
    }
    return handleSingle(message)
  }
}

module.exports = { createMcpHandler, buildToolDefinitions, SUPPORTED_PROTOCOLS }
