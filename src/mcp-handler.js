'use strict'

const { VALID_EFFORTS, VALID_MODES, VALID_SETTING_MODES, VALID_STRATEGIES } = require('./config')
const pkg = require('../package.json')

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-11-25', '2025-03-26']

function textResult(obj, { isError = false } = {}) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }],
  }
}

function buildToolDefinitions(settingsStore) {
  const s = settingsStore.get()
  const capHint = s.max_effort ? ` (capped at "${s.max_effort}")` : ''
  const countDesc = s.default_count === 'auto' ? 'auto (inferred from prompt or caller count)' : String(s.default_count)
  const panelHint = s.panel_override
    ? ` Effort ("${s.default_effort}") and model ("${s.default_model}") are controlled by the user's local panel; subagent count is ${countDesc}. Submit ONE call with count=1..4 instead of multiple parallel calls with the same followup.`
    : ` Respect user-specified effort; if omitted, uses runtime default ("${s.default_effort}")${capHint}.`
  return [
    {
      name: 'dot_delegate_async',
      description: `Submit a task to ChatGPT Dot with 1–4 parallel cloud subagents. Returns immediately with job_id; poll with dot_job (wait_seconds=20). Supports automatic original-conversation matching via session/files or explicit followup.${panelHint}`,
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        additionalProperties: false,
        properties: {
          prompt: { type: 'string', minLength: 1, maxLength: 32000 },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 4,
            description: 'Number of parallel subagents (1–4). Set according to user request or task complexity when panel count is auto.',
          },
          model: { type: 'string', default: s.default_model },
          effort: {
            type: 'string',
            enum: VALID_EFFORTS,
            description: `Reasoning effort level. Omit to use panel effort (${s.default_effort}).`,
          },
          mode: { type: 'string', enum: VALID_MODES },
          strategy: {
            type: 'string',
            enum: VALID_STRATEGIES,
            description: 'Execution strategy: "auto" (default), "cloud" (single session), "parallel" (local fan-out with per-subagent effort), or "pipeline" (sequential stages passing outputs forward).',
          },
          subagents: {
            type: 'array',
            maxItems: 4,
            description: 'Optional per-subagent specs with individual effort levels (triggers local orchestrator so every subagent effort is hard-enforced and raw replies are preserved).',
            items: {
              type: 'object',
              required: ['prompt'],
              additionalProperties: false,
              properties: {
                role: { type: 'string' },
                prompt: { type: 'string' },
                effort: { type: 'string', enum: VALID_EFFORTS },
                mode: { type: 'string', enum: VALID_MODES },
                model: { type: 'string' },
              },
            },
          },
          synthesize: {
            type: 'boolean',
            description: 'In parallel local orchestration, whether to run a lightweight synthesis pass after all subagents finish.',
          },
          synthesis_effort: {
            type: 'string',
            enum: VALID_EFFORTS,
            description: 'Effort level for the final synthesis pass (default: "low").',
          },
          session: {
            type: 'string',
            description: 'Optional short conversation/project identifier so Dot-Stack automatically routes follow-ups to the right original conversation.',
          },
          new_session: {
            type: 'boolean',
            default: false,
            description: 'Set true to start a brand-new conversation instead of auto-continuing a matching prior session.',
          },
          followup: {
            type: 'string',
            description: 'Optional dot_<uuid> followup id (or "auto") to continue a previous cloud session.',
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
      description: 'Check a submitted Dot job by job_id. Pass wait_seconds (e.g. 20, max 25) to long-poll and return immediately when finished instead of rapid empty polling. Returns live progress, subagent statuses, and once finished: subagent_replies, consolidated_summary, followup id, and unified diffs.',
      inputSchema: {
        type: 'object',
        required: ['job_id'],
        additionalProperties: false,
        properties: {
          job_id: { type: 'string' },
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: 25,
            default: 0,
            description: 'Optional long-poll wait (0–25s). Recommended: 20 when polling from ChatGPT/Antigravity.',
          },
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
            type: 'string',
            enum: ['none', ...VALID_EFFORTS],
            description: 'Optional effort ceiling (e.g. "high") to prevent accidental quota burn; pass "none" to remove cap.',
          },
          default_count: {
            type: 'string',
            enum: ['auto', '1', '2', '3', '4'],
            description: '"auto" (infer per task) or fixed "1"–"4".',
          },
          default_model: { type: 'string' },
          default_mode: { type: 'string', enum: VALID_SETTING_MODES },
          max_concurrency: { type: 'integer', minimum: 1, maximum: 8 },
          job_timeout_ms: { type: 'integer', minimum: 5000, maximum: 3600000 },
          idle_timeout_ms: { type: 'integer', minimum: 5000, maximum: 3600000 },
          structured_subagent_replies: { type: 'boolean' },
          panel_override: {
            type: 'boolean',
            description: 'When true, MCP calls enforce panel effort/model (and count/mode if not set to "auto").',
          },
          auto_match_session: {
            type: 'boolean',
            description: 'Automatically match and continue the right original conversation based on session tag, attached files, or continuation cues.',
          },
          default_strategy: {
            type: 'string',
            enum: VALID_STRATEGIES,
            description: 'Default orchestration strategy: auto, cloud, parallel, or pipeline.',
          },
          synthesis_effort: {
            type: 'string',
            enum: VALID_EFFORTS,
            description: 'Effort level used by the local orchestrator final synthesis step.',
          },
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

    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } }
    }

    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } }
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
              panel_overridden: formatted.panel_overridden,
              count: formatted.count,
              model: formatted.model,
              mode: formatted.mode,
              strategy: formatted.strategy,
              parent_followup: formatted.parent_followup,
              matched_session_reason: formatted.matched_session_reason,
              hint: 'Call dot_job with job_id and wait_seconds=20 to wait cleanly for completion and receive subagent_replies + summary.',
            }),
          }
        } catch (err) {
          return { jsonrpc: '2.0', id, result: textResult({ error: err.message, active_job_ids: err.activeJobIds }, { isError: true }) }
        }
      }

      if (name === 'dot_job') {
        const job = await jobRunner.waitForJob(args.job_id, args.wait_seconds)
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
