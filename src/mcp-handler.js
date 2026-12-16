'use strict'

const { VALID_EFFORTS, VALID_SETTING_EFFORTS, VALID_SYNTHESIS_EFFORTS, VALID_MODES, VALID_SETTING_MODES, VALID_STRATEGIES } = require('./config')
const { listPresetSummaries } = require('./presets')
const { readCredentialStatus } = require('./ui-server')
const { unknownSnapshot } = require('./capabilities')
const pkg = require('../package.json')

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-11-25', '2025-03-26']

function textResult(obj, { isError = false } = {}) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }],
  }
}

function buildToolDefinitions(settingsStore, presetsFile) {
  const s = settingsStore.get()
  const presets = listPresetSummaries(presetsFile)
  const presetNames = ['auto', ...presets.map(p => p.name)]
  const capHint = s.max_effort ? ` (capped at "${s.max_effort}")` : ''
  const countDesc = s.default_count === 'auto' ? 'auto (inferred from prompt or caller count)' : String(s.default_count)
  const panelHint = s.panel_override
    ? ` Effort ("${s.default_effort}") and model ("${s.default_model}") are controlled by the user's local panel; subagent count is ${countDesc}. Prefer passing local workspace_root + editable_paths/readonly_paths/media_paths instead of pasting large file bodies.`
    : ` Respect user-specified effort; if omitted, uses runtime default ("${s.default_effort}")${capHint}.`
  return [
    {
      name: 'dot_delegate_async',
      description: `Submit a coding or analysis task to ChatGPT Dot (1–6 GPT-6.3 Astra subagents). Pass wait_seconds=40 to safely return results or job_id well before MCP client 60s RPC timeouts; if status is "running", keep polling dot_job(job_id, wait_seconds=50) before answering. IMPORTANT: If you asked the user a clarifying question (including request_user_input_async), WAIT for the user's reply before calling dot_delegate_async — or if the user's reply changes your earlier assumption, call dot_delegate_async(count=1) again with the clarified requirement.${panelHint}`,
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        additionalProperties: false,
        properties: {
          prompt: { type: 'string', minLength: 1, maxLength: 32000 },
          workspace_root: {
            type: 'string',
            description: 'Local absolute path to the project root. Enables direct file reading (editable_paths / readonly_paths / media_paths / git diff / repo map), workspace skills discovery, and dot_apply.',
          },
          skills: {
            type: 'array',
            maxItems: 4,
            items: { type: 'string' },
            description: 'Local skill names (e.g. ["paper-storybook"]) to pack from <workspace_root>/skills/, ~/.codex/skills/, or ~/.agents/skills/ (full SKILL.md + library API index + key references) so Dot strictly follows the skill specification.',
          },
          editable_paths: {
            type: 'array',
            maxItems: 18,
            items: { type: 'string' },
            description: 'Relative or absolute file paths (or trailing-slash directory prefixes) inside workspace_root that Dot is authorized to modify or create.',
          },
          editable_dirs: {
            type: 'array',
            maxItems: 8,
            items: { type: 'string' },
            description: 'Directories inside workspace_root where Dot is freely authorized to invent and create brand-new files (and modify existing text files) for dot_apply.',
          },
          editable_from_git: {
            type: 'boolean',
            default: false,
            description: 'Automatically include modified/untracked text files from git status inside workspace_root as editable_paths.',
          },
          readonly_paths: {
            type: 'array',
            maxItems: 100,
            items: { type: 'string' },
            description: 'Read-only reference files or directories inside workspace_root. Excess files beyond 20 slots are automatically bundled into context_bundle.txt.',
          },
          readonly_globs: {
            type: 'array',
            maxItems: 20,
            items: { type: 'string' },
            description: 'Glob patterns inside workspace_root to attach as read-only context (e.g. ["src/**/*.js", "docs/*.md"]).',
          },
          include_git_diff: {
            type: 'boolean',
            default: false,
            description: 'Attach current git status and git diff HEAD from workspace_root.',
          },
          include_repo_map: {
            type: 'boolean',
            default: false,
            description: 'Attach a compact directory tree and top-level symbol index of workspace_root.',
          },
          media_paths: {
            type: 'array',
            maxItems: 4,
            items: { type: 'string' },
            description: 'Local video/audio files inside workspace_root to probe via ffmpeg/ffprobe into objective media_metrics.txt telemetry.',
          },
          image_paths: {
            type: 'array',
            maxItems: 8,
            items: { type: 'string' },
            description: 'Local image files (.png, .jpg, .jpeg, .webp, .gif) inside workspace_root uploaded directly to the Dot room so GPT-6.3 Astra visually inspects screenshots, keyframes, or UI designs.',
          },
          command_outputs: {
            type: 'array',
            maxItems: 6,
            description: 'Recent local test/build command outputs to attach as high-signal logs.',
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
          preset: {
            type: 'string',
            enum: presetNames,
            description: `Role preset (${presetNames.join(', ')}). Helper subagents auto-scale 1 effort tier below the panel main Effort.`,
          },
          count: {
            type: 'integer',
            minimum: 0,
            maximum: 6,
            description: 'Dot routing mode: 1 = Mode A (![n]<effort>: 1 Astra main + 1 Low companion, continues active main unless new_session=true); 2–6 = Mode B (!2–!6: N parallel independent Astra mains); 0 = direct outer Dot chat without !.',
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
            description: 'Execution strategy: "auto", "cloud", "parallel" (per-subagent effort fan-out), or "pipeline" (sequential stages).',
          },
          subagents: {
            type: 'array',
            maxItems: 4,
            description: 'Optional custom per-subagent specs with individual effort levels.',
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
            description: 'In parallel local orchestration, whether to run a low-effort synthesis pass.',
          },
          synthesis_effort: {
            type: 'string',
            enum: VALID_SYNTHESIS_EFFORTS,
            description: 'Effort level for final synthesis pass, or "none" (default, saves 1 extra cloud delegate call by letting the local host merge replies).',
          },
          session: {
            type: 'string',
            description: 'Short conversation/project identifier so Dot-Stack automatically routes follow-ups to the right original conversation.',
          },
          request_id: {
            type: 'string',
            description: 'Optional caller idempotency key. Re-submitting the same request_id returns the existing job without spawning a duplicate upstream turn.',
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
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: 45,
            default: 0,
            description: 'Optional inline wait (0–45s, capped safely under 60s MCP client RPC timeouts so job_id is never lost). Recommended: 40; if still running, poll dot_job(job_id, wait_seconds=50) until status is "done".',
          },
          include_full_content: {
            type: 'boolean',
            description: 'Whether dot_job includes full replacement contents in changes[]. Defaults to false when workspace_root/editable_paths is used (saving host context; use dot_apply to write back).',
          },
          structured_subagent_replies: {
            type: 'boolean',
            description: 'Whether to preserve separate per-subagent reply sections.',
          },
          files: {
            type: 'array',
            maxItems: 20,
            description: 'Optional inline plain-text snapshots (prefer editable_paths/readonly_paths when workspace_root is local).',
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
      description: 'Check a submitted Dot job by job_id. Pass wait_seconds=20 to long-poll cleanly. Returns subagent_replies, consolidated_summary, unified diffs, packing_report, and followup id (omits bulky full file contents by default when dot_apply is available).',
      inputSchema: {
        type: 'object',
        required: ['job_id'],
        additionalProperties: false,
        properties: {
          job_id: { type: 'string' },
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: 55,
            default: 0,
            description: 'Optional long-poll wait (0–55s, safely under 60s MCP client RPC timeouts). Recommended: 50. Keep calling dot_job until status !== "running" — never answer the user while Dot is still running.',
          },
          include_full_content: {
            type: 'boolean',
            description: 'Set true to include full replacement file texts in changes[].',
          },
        },
      },
    },
    {
      name: 'dot_apply',
      description: 'Atomically write changes proposed by a completed Dot job back to the authorized editable_paths inside workspace_root. Validates workspace containment and sha256 against local modifications.',
      inputSchema: {
        type: 'object',
        required: ['job_id'],
        additionalProperties: false,
        properties: {
          job_id: { type: 'string' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional subset of changed filenames/relative paths to apply; omit to apply all proposed changes.',
          },
          dry_run: {
            type: 'boolean',
            default: false,
            description: 'Preview target paths and verify sha256 without writing to disk.',
          },
          force: {
            type: 'boolean',
            default: false,
            description: 'Overwrite even if a local file changed since the job was submitted.',
          },
        },
      },
    },
    {
      name: 'dot_revert',
      description: 'Atomically roll back file changes previously written by dot_apply(job_id) back to their exact pre-apply state (restoring overwritten files and removing newly created files), even without a git commit.',
      inputSchema: {
        type: 'object',
        required: ['job_id'],
        additionalProperties: false,
        properties: {
          job_id: { type: 'string' },
          dry_run: {
            type: 'boolean',
            default: false,
            description: 'Preview files that would be restored/removed without touching disk.',
          },
          force: {
            type: 'boolean',
            default: false,
            description: 'Revert even if local files were manually edited after dot_apply.',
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
      description: 'Cancel a running Dot job locally by job_id. Note: once upstream generation has started, cancelling closes the local wait loop without refunding upstream quota — do not cancel and immediately resend purely to hurry a running turn.',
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
      description: 'View or update live runtime settings, list available presets, and inspect upstream health / credential expiry / quota & model-downgrade diagnostics.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          default_effort: { type: 'string', enum: VALID_SETTING_EFFORTS },
          max_effort: {
            type: 'string',
            enum: ['none', ...VALID_EFFORTS],
            description: 'Optional effort ceiling; pass "none" to remove cap.',
          },
          default_count: {
            type: 'string',
            enum: ['auto', '0', '1', '2', '3', '4', '5', '6'],
          },
          default_model: { type: 'string' },
          default_mode: { type: 'string', enum: VALID_SETTING_MODES },
          default_preset: { type: 'string', enum: presetNames },
          max_concurrency: { type: 'integer', minimum: 1, maximum: 8 },
          job_timeout_ms: { type: 'integer', minimum: 5000, maximum: 3600000 },
          idle_timeout_ms: { type: 'integer', minimum: 5000, maximum: 3600000 },
          structured_subagent_replies: { type: 'boolean' },
          panel_override: { type: 'boolean' },
          auto_match_session: { type: 'boolean' },
          default_strategy: { type: 'string', enum: VALID_STRATEGIES },
          synthesis_effort: { type: 'string', enum: VALID_SYNTHESIS_EFFORTS },
          anti_downgrade_retry: { type: 'boolean' },
          auto_failover_account: {
            type: 'boolean',
            description: 'Automatically switch to a healthy standby account in the pool when the active account hits its 5h quota limit (100% / HTTP 429).',
          },
          auto_shard_rooms: {
            type: 'boolean',
            description: 'When in auto account mode and the primary room is busy, automatically dispatch concurrent brand-new sessions to an idle gateway-ready standby account room.',
          },
          allowed_roots: {
            type: 'array',
            items: { type: 'string' },
            description: 'Authorized workspace roots for dot_apply and dot_revert. Pass an empty array to clear; the next write re-adopts the workspace root of its own job.',
          },
          reset: { type: 'boolean' },
        },
      },
    },
    {
      name: 'dot_capabilities',
      description: 'Read the runtime capability snapshot for cloud / local / gui, each with status and evidence. Query only: never requests OS permissions, mutates settings, starts a job, or calls a model.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          refresh: { type: 'boolean', description: 'Bypass the cached snapshot and probe again.' },
        },
      },
    },
  ]
}

function collectRecentAlerts(jobStore) {
  const recent = jobStore.list(10)
  const twoHoursMs = 2 * 3600 * 1000
  const now = Date.now()
  let quotaAlert = null
  let downgradeAlert = null

  for (const j of recent) {
    const ts = Date.parse(j.finishedAt || j.createdAt || '') || 0
    if (!ts || (now - ts) > twoHoursMs) continue
    if (!quotaAlert && j.status === 'error' && /usage limit|quota|rate limit/i.test(j.error || '')) {
      quotaAlert = {
        job_id: j.id,
        at: j.finishedAt || j.createdAt,
        error: j.error,
      }
    }
    if (!downgradeAlert && j.result?.model_downgrade?.downgraded) {
      downgradeAlert = {
        job_id: j.id,
        at: j.finishedAt || j.createdAt,
        ...j.result.model_downgrade,
      }
    }
  }
  return {
    quota_exhausted: quotaAlert,
    model_downgrade: downgradeAlert,
  }
}

function createMcpHandler({
  jobRunner,
  jobStore,
  settingsStore,
  presetsFile,
  bridgeClient = null,
  magpieStateFile = null,
  capabilityService = null,
  accountManager = null,
  computerUseInspector = null,
}) {
  async function buildDiagnostics() {
    const settings = settingsStore.get()
    const bridge = bridgeClient ? await bridgeClient.checkHealth() : null
    const credentials = accountManager
      ? accountManager.getCredentialStatus()
      : (magpieStateFile ? readCredentialStatus(magpieStateFile) : { available: false })
    const computerUse = typeof computerUseInspector === 'function' ? computerUseInspector() : null
    return {
      bridge,
      credentials,
      ...(computerUse ? { computer_use: computerUse } : {}),
      queue: {
        running: jobStore.countRunning(),
        max_concurrency: settings.max_concurrency,
        running_job_ids: jobStore.getRunningIds(),
      },
      recent_alerts: collectRecentAlerts(jobStore),
    }
  }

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
      return { jsonrpc: '2.0', id, result: { tools: buildToolDefinitions(settingsStore, presetsFile) } }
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
          let job = await jobRunner.submit(args, { source: 'mcp' })
          const waitSec = Math.min(45, Math.max(0, Number(args.wait_seconds) || 0))
          if (waitSec > 0) {
            job = await jobRunner.waitForJob(job.id, waitSec)
          }
          const formatted = jobRunner.formatJob(job, { includeFullContent: args.include_full_content })
          if (waitSec > 0 && formatted.status !== 'running') {
            return {
              jsonrpc: '2.0',
              id,
              result: textResult(formatted),
            }
          }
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
              preset: formatted.preset,
              count: formatted.count,
              model: formatted.model,
              mode: formatted.mode,
              strategy: formatted.strategy,
              parent_followup: formatted.parent_followup,
              matched_session_reason: formatted.matched_session_reason,
              packing_report: formatted.packing_report,
              ...(waitSec > 0 ? { progress: formatted.progress, agents: formatted.agents } : {}),
              must_wait: true,
              hint: 'Dot subagents are STILL RUNNING. DO NOT answer the user yet — call dot_job(job_id, wait_seconds=50) repeatedly until status is "done".',
            }),
          }
        } catch (err) {
          return { jsonrpc: '2.0', id, result: textResult({
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.retryable === false ? { retryable: false } : {}),
            active_job_ids: err.activeJobIds,
          }, { isError: true }) }
        }
      }

      if (name === 'dot_apply') {
        try {
          const res = jobRunner.applyJob(args.job_id, {
            files: args.files,
            dryRun: Boolean(args.dry_run),
            force: Boolean(args.force),
          })
          return { jsonrpc: '2.0', id, result: textResult(res) }
        } catch (err) {
          return { jsonrpc: '2.0', id, result: textResult({ error: err.message, conflicts: err.conflicts }, { isError: true }) }
        }
      }

      if (name === 'dot_revert') {
        try {
          const res = jobRunner.revertJob(args.job_id, {
            dryRun: Boolean(args.dry_run),
            force: Boolean(args.force),
          })
          return { jsonrpc: '2.0', id, result: textResult(res) }
        } catch (err) {
          return { jsonrpc: '2.0', id, result: textResult({ error: err.message, conflicts: err.conflicts }, { isError: true }) }
        }
      }

      if (name === 'dot_job') {
        const clampedJobWait = Math.min(55, Math.max(0, Number(args.wait_seconds) || 0))
        const job = await jobRunner.waitForJob(args.job_id, clampedJobWait)
        if (!job) {
          return { jsonrpc: '2.0', id, result: textResult({ status: 'unknown', job_id: args.job_id }) }
        }
        const formatted = jobRunner.formatJob(job, { includeFullContent: args.include_full_content })
        if (formatted && formatted.status === 'running') {
          formatted.must_wait = true
          formatted.hint = 'Dot subagents are STILL RUNNING. DO NOT answer the user yet — call dot_job(job_id, wait_seconds=50) again until status is "done".'
        }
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
          const presets = listPresetSummaries(presetsFile)
          const diagnostics = await buildDiagnostics()
          if (args.reset === true) {
            const next = settingsStore.reset()
            jobRunner._emit('settings_updated', next)
            return { jsonrpc: '2.0', id, result: textResult({ updated: true, reset: true, settings: next, presets, diagnostics }) }
          }
          const keys = Object.keys(args).filter(k => k !== 'reset')
          if (keys.length === 0) {
            return { jsonrpc: '2.0', id, result: textResult({ updated: false, settings: settingsStore.get(), presets, diagnostics }) }
          }
          const next = settingsStore.update(args)
          jobRunner._emit('settings_updated', next)
          return { jsonrpc: '2.0', id, result: textResult({ updated: true, settings: next, presets, diagnostics }) }
        } catch (err) {
          return { jsonrpc: '2.0', id, result: textResult({ error: err.message }, { isError: true }) }
        }
      }

      if (name === 'dot_capabilities') {
        try {
          const snapshot = capabilityService
            ? await capabilityService.getSnapshot({ refresh: Boolean(args.refresh) })
            : unknownSnapshot()
          return { jsonrpc: '2.0', id, result: textResult(snapshot) }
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
