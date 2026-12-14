'use strict'

const fs = require('node:fs')
const { VALID_EFFORTS, EFFORT_RANK, clampEffortToCap } = require('./config')

const BUILTIN_PRESETS = {
  code_review: {
    name: 'code_review',
    label: '代码审查',
    strategy: 'parallel',
    synthesize: true,
    subagents: [
      {
        role: 'fact_edge_check',
        effortDelta: -1,
        mode: 'readonly',
        instruction: 'Audit correctness, edge cases, error handling, null/boundary paths, and potential regressions strictly based on the provided files and git diff. Cite exact filenames and concrete evidence for every finding.',
      },
      {
        role: 'arch_design_review',
        effortDelta: 0,
        mode: 'readonly',
        instruction: 'Evaluate architecture, state consistency, maintainability, and performance risks. Identify the Top 3 highest-impact issues and propose minimal, clean fixes.',
      },
    ],
  },
  bug_hunt: {
    name: 'bug_hunt',
    label: 'Bug 根因',
    strategy: 'parallel',
    synthesize: true,
    subagents: [
      {
        role: 'evidence_repro',
        effortDelta: -1,
        mode: 'readonly',
        instruction: 'Trace the failure step-by-step from logs, stack traces, and source code. Separate confirmed facts from hypotheses and rule out red herrings.',
      },
      {
        role: 'root_cause_fix',
        effortDelta: 0,
        mode: 'prefer_write',
        instruction: 'Pinpoint the exact root cause and produce the smallest, cleanest, verifiable fix (with complete replacement text for changed editable files if in workspace_write mode).',
      },
    ],
  },
  implement: {
    name: 'implement',
    label: '流水线实现',
    strategy: 'pipeline',
    synthesize: false,
    subagents: [
      {
        role: 'implementer',
        effortDelta: 0,
        mode: 'prefer_write',
        instruction: 'Implement the requested change cleanly and minimally according to the requirements and existing codebase conventions. Only modify authorized editable files.',
      },
      {
        role: 'independent_reviewer',
        effortDelta: -1,
        mode: 'readonly',
        instruction: 'Independently review Stage 1\'s implementation and diff for bugs, missed edge cases, security issues, and missing test coverage. List exact follow-up fixes if any.',
      },
    ],
  },
  media_qc: {
    name: 'media_qc',
    label: '音画审校',
    strategy: 'parallel',
    synthesize: true,
    subagents: [
      {
        role: 'tech_fact_qc',
        effortDelta: -1,
        mode: 'readonly',
        instruction: 'Inspect media_metrics.txt, logs, timeline, and subtitles for technical A/V defects (black frames, loudness/silence anomalies, shot durations), timing consistency, and factual/wording accuracy with exact timestamps.',
      },
      {
        role: 'editorial_experience',
        effortDelta: 0,
        mode: 'readonly',
        instruction: 'Objectively evaluate narrative pacing, music transitions, visual rhythm, emotional peaks, and viewer drop-off risks. Provide a scored breakdown and prioritized polish recommendations.',
      },
    ],
  },
}

function scaleEffort(mainEffort, delta = 0, maxEffort = null) {
  const baseIdx = EFFORT_RANK[mainEffort] ?? EFFORT_RANK.high
  const targetIdx = Math.min(VALID_EFFORTS.length - 1, Math.max(0, baseIdx + (Number(delta) || 0)))
  const scaled = VALID_EFFORTS[targetIdx]
  return clampEffortToCap(scaled, maxEffort).applied
}

function loadPresets(presetsFile) {
  const merged = { ...BUILTIN_PRESETS }
  if (!presetsFile) return merged
  try {
    const raw = fs.readFileSync(presetsFile, 'utf8')
    const custom = JSON.parse(raw)
    if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
      for (const [key, val] of Object.entries(custom)) {
        if (val && typeof val === 'object' && Array.isArray(val.subagents) && val.subagents.length >= 1 && val.subagents.length <= 4) {
          merged[key] = {
            name: key,
            label: val.label || key,
            strategy: val.strategy === 'pipeline' ? 'pipeline' : 'parallel',
            synthesize: val.synthesize !== undefined ? Boolean(val.synthesize) : (val.strategy !== 'pipeline'),
            subagents: val.subagents,
          }
        }
      }
    }
  } catch {
    // No custom presets file or invalid JSON: fall back to builtins
  }
  return merged
}

function listPresetSummaries(presetsFile) {
  const all = loadPresets(presetsFile)
  return Object.values(all).map(p => ({
    name: p.name,
    label: p.label || p.name,
    strategy: p.strategy,
    roles: p.subagents.map(s => ({
      role: s.role,
      effortDelta: s.effortDelta ?? 0,
      effort: s.effort || null,
    })),
  }))
}

function resolvePreset(presetName, {
  prompt,
  mainEffort,
  maxEffort,
  model,
  defaultMode,
  hasFiles,
  hasEditableFiles,
  hasMedia,
  presetsFile,
}) {
  const all = loadPresets(presetsFile)
  let selectedKey = presetName && presetName !== 'auto' ? String(presetName).trim() : null

  if (!selectedKey && presetName === 'auto' && hasMedia) {
    selectedKey = 'media_qc'
  }
  if (!selectedKey) return null

  const preset = all[selectedKey]
  if (!preset) {
    throw new Error(`Unknown preset "${selectedKey}". Available: ${Object.keys(all).join(', ')}`)
  }

  const subagents = preset.subagents.slice(0, 4).map(spec => {
    const effort = spec.effort && VALID_EFFORTS.includes(spec.effort)
      ? clampEffortToCap(spec.effort, maxEffort).applied
      : scaleEffort(mainEffort, spec.effortDelta ?? 0, maxEffort)

    let mode = 'readonly'
    if (spec.mode === 'workspace_write') {
      mode = hasFiles ? 'workspace_write' : 'readonly'
    } else if (spec.mode === 'prefer_write') {
      mode = (hasEditableFiles || (hasFiles && defaultMode === 'workspace_write')) ? 'workspace_write' : 'readonly'
    } else if (spec.mode === 'readonly') {
      mode = 'readonly'
    } else {
      mode = hasFiles && defaultMode === 'workspace_write' ? 'workspace_write' : 'readonly'
    }

    return {
      role: spec.role,
      prompt: `${spec.instruction}\n\nUser Task:\n${prompt}`,
      effort,
      mode,
      model,
    }
  })

  return {
    name: preset.name,
    label: preset.label || preset.name,
    strategy: preset.strategy,
    synthesize: preset.synthesize,
    subagents,
  }
}

module.exports = {
  BUILTIN_PRESETS,
  scaleEffort,
  loadPresets,
  listPresetSummaries,
  resolvePreset,
}
