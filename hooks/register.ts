import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { OrchestrationState } from '../types'
import {
  AGENTS_KEPT,
  INITIAL_STATE,
  READ_ONLY_TYPES,
  STATS_KEY,
  appendStat,
  getHome,
  judgeToolCall,
  modelLabel,
  report,
  routeEffort,
  routeModel,
  providerFallback,
  setHome,
  setTempDirs,
  statsReport,
  parseStats,
  statusText,
  withModelLabel,
  withPreamble,
} from './policy'

// The Agent tool's `effort` is not on the agent.spawn input, so the main loop's tool.call is the only place to see it.
// Entries are keyed by tool_use_id (what the spawn carries) and by description+prompt (a fallback); a spawn takes and deletes its entry.
const PENDING_EFFORT_MAX = 64
const pendingEffort = new Map<string, string>()
const pendingKeys = (id: unknown, description: unknown, prompt: unknown): string[] => [
  ...(typeof id === 'string' && id !== '' ? [`id:${id}`] : []),
  `d:${String(description)}\u0000${String(prompt)}`,
]

function rememberEffort(args: Record<string, unknown>): void {
  const effort = args.effort
  if (typeof effort !== 'string' || effort === '') return
  for (const key of pendingKeys(args.tool_use_id, args.description, args.prompt)) {
    pendingEffort.delete(key)
    pendingEffort.set(key, effort)
  }
  while (pendingEffort.size > PENDING_EFFORT_MAX) pendingEffort.delete(pendingEffort.keys().next().value as string)
}

function takeEffort(id: string, description: string, prompt: string, own: unknown): string | undefined {
  const keys = pendingKeys(id, description, prompt)
  let found = typeof own === 'string' && own !== '' ? own : undefined
  for (const key of keys) {
    found ??= pendingEffort.get(key)
    pendingEffort.delete(key)
  }
  return found
}

// Stat rows are read-modify-write on one store key; chaining keeps two completions from overwriting each other.
let statsQueue: Promise<unknown> = Promise.resolve()

const orch = atom({ plugin: 'orchestration', key: 'state' } as const, INITIAL_STATE)

type Dollar = EngineInterface

const current = async ($: Dollar): Promise<OrchestrationState> => ({ ...INITIAL_STATE, ...(await read($, orch)) })

async function change($: Dollar, fn: (s: OrchestrationState) => OrchestrationState): Promise<void> {
  try {
    const next = await update($, orch, s => fn({ ...INITIAL_STATE, ...s }))
    $.ui.status(statusText(next))
  } catch {
    // Counters are advisory; a failed write must never block the call that triggered it.
  }
}

async function showStatus($: Dollar): Promise<void> {
  try {
    $.ui.status(statusText(await current($)))
  } catch {
    // Same as above: the status line is cosmetic.
  }
}

// The policy reads home and temp dirs synchronously, so they are resolved from the runtime once before any hook decides.
// Read on every hook rather than cached: env.get is a cheap engine call and a /cd or env change is then picked up at once.
async function ready($: Dollar): Promise<void> {
  try {
    const [home, profile, tmpdir, temp, tmp] = await Promise.all([
      $.env.get('HOME'),
      $.env.get('USERPROFILE'),
      $.env.get('TMPDIR'),
      $.env.get('TEMP'),
      $.env.get('TMP'),
    ])
    setHome(home ?? profile)
    setTempDirs([tmpdir, temp, tmp])
  } catch {
    if (getHome() === '') setHome(undefined)
  }
}

export const register: Register = on => {
  const offeredAgents = new Set<string>()
  on('agent.offer', async ($, e, next) => {
    const result = await next(e)
    if (result.isOffered) offeredAgents.add(e.agent)
    else offeredAgents.delete(e.agent)
    return result
  })

  on('session.start', async ($, e, next) => {
    await ready($)
    offeredAgents.clear()
    try {
      await $.command.register({
        name: 'lead-inline',
        description: 'Orchestration: unlock lead Edit/Write until the current main turn completes (trivial one-line fixes only).',
        immediate: true,
      })
      await $.command.register({
        name: 'orch',
        description: 'Orchestration: show counters and the model/effort routing table; /orch off|on toggles enforcement; /orch stats shows subagent run stats.',
        argumentHint: '[on|off|stats]',
        immediate: true,
      })
      await showStatus($)
    } catch {
      // A failed registration leaves enforcement running without its commands.
    }
    return next(e)
  })

  on('command.run', { command: 'lead-inline' }, async $ => {
    try {
      await change($, s => ({ ...s, inline: true }))
      return { text: 'orch: lead edits unlocked until the current main turn completes. Keep it to a trivial one-line fix.' }
    } catch {
      return { text: 'orch: could not unlock lead edits.' }
    }
  })

  on('command.run', { command: 'orch' }, async ($, e) => {
    try {
      const arg = String(e.args ?? '').trim().toLowerCase()
      if (arg === 'off') await change($, s => ({ ...s, off: true }))
      else if (arg === 'on') await change($, s => ({ ...s, off: false }))
      else if (arg === 'stats') return { text: statsReport(parseStats(await $.store.get(STATS_KEY))) }
      else if (arg !== '') return { text: `orch: unknown argument "${arg}". Usage: /orch [on|off|stats]` }
      return { text: report(await current($)) }
    } catch {
      return { text: 'orch: could not read orchestration state.' }
    }
  })

  on('agent.spawn', async ($, e, next) => {
    await ready($)
    let input = e
    let route: ReturnType<typeof routeModel>
    let effort: ReturnType<typeof routeEffort>
    let label: string | undefined
    try {
      // A workflow agent's content is not rewritable: the engine ignores a change and logs a failure.
      if (e.workflow === undefined) {
        const facts = {
          subagentType: e.subagentType,
          description: e.description,
          prompt: e.prompt,
          model: e.model,
          fork: e.fork,
        }
        const originalRoute = routeModel(facts)
        const given = takeEffort(e.tool_use_id, e.description, e.prompt, (e as { effort?: unknown }).effort)
        effort = routeEffort({ ...facts, ...(given === undefined ? {} : { effort: given }) }, originalRoute)
        const fallback = providerFallback({ ...facts, parentModel: e.parentModel }, offeredAgents)
        const routedFacts = fallback === undefined ? facts : { ...facts, ...fallback }
        route = fallback?.model === 'inherit' ? { model: 'inherit', source: 'provider fallback' } : routeModel(routedFacts)
        if (fallback?.model === 'inherit') effort = undefined
        label = modelLabel(routedFacts, route, effort?.effort)
        input = { ...e, ...fallback, prompt: withPreamble(e.prompt), description: withModelLabel(e.description, label) }
        if (route?.model !== undefined) input = { ...input, model: route.model }
        if (fallback !== undefined) {
          $.ui.toast(`orch: "${e.description}" → ${label} (${e.subagentType} → ${input.subagentType}; provider fallback)`)
        } else if (route?.model !== undefined) {
          $.ui.toast(`orch: "${e.description}" → ${label ?? route.model} (${route.source})`)
        }
      }
    } catch {
      input = e
      effort = undefined
    }
    const spawned = await next(input)
    try {
      const agentId = spawned.deny === undefined ? spawned.agentId : undefined
      if (agentId !== undefined && e.parentAgentId === undefined) {
        const counts = !READ_ONLY_TYPES.has(input.subagentType)
        const startedAt = await $.clock.now().catch(() => undefined)
        await change($, s => {
          const kept = Object.entries(s.agents).slice(-(AGENTS_KEPT - 1))
          const agent = {
            counts,
            type: e.subagentType,
            description: e.description,
            ...(label === undefined ? {} : { model: label.split('·')[0]! }),
            ...(effort === undefined ? {} : { effort: effort.effort, explicit: effort.explicit }),
            ...(startedAt === undefined ? {} : { startedAt }),
            turns: 0,
          }
          return {
            ...s,
            agents: { ...Object.fromEntries(kept), [agentId]: agent },
            running: s.running.includes(agentId) ? s.running : [...s.running, agentId],
          }
        })
      }
    } catch {
      // Tracking is advisory; the spawn already happened.
    }
    return spawned
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: /^(Agent|Edit|Write|NotebookEdit|Bash|Read|Grep|Glob)$/ }, async ($, e, next) => {
    await ready($)
    let verdict: ReturnType<typeof judgeToolCall> = {}
    try {
      const args = e as unknown as Record<string, unknown>
      const tool = String(e.tool)
      if (tool === 'Agent' && e.agentId === undefined) rememberEffort(args)
      const state = await current($)
      verdict = judgeToolCall({ tool, args, agentId: e.agentId }, state)
    } catch {
      verdict = {}
    }
    if (verdict.deny !== undefined) return { deny: verdict.deny }
    if (verdict.hunts === true) await change($, s => ({ ...s, reads: s.reads + 1 }))
    const ran = await next(e)
    if (verdict.reviews === true && ran.deny === undefined && ran.isError !== true)
      await change($, s => ({ ...s, unreviewed: 0 }))
    return ran
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    let input = e
    try {
      const agentId = e.agentId
      const agent = agentId === undefined ? undefined : (await current($)).agents[agentId]
      if (agentId !== undefined && agent !== undefined) {
        // A model without effort support reports none; sending one would be ignored or refused, so it is left out.
        const routed = e.effort !== undefined && agent.effort !== undefined && agent.explicit !== true
        if (routed) input = { ...e, effort: agent.effort as NonNullable<typeof e.effort> }
        if (agent.applied === undefined) {
          const applied = e.effort === undefined ? 'n/a' : String(input.effort)
          await change($, s => {
            const known = s.agents[agentId]
            return known === undefined ? s : { ...s, agents: { ...s.agents, [agentId]: { ...known, applied } } }
          })
        }
      }
    } catch {
      input = e
    }
    return yield* next(input)
  })

  on('turn.complete', async ($, e, next) => {
    try {
      const agentId = e.agentId
      if (agentId === undefined) {
        await change($, s => ({ ...s, reads: 0, inline: false }))
      } else {
        const s = await current($)
        const agent = s.agents[agentId]
        if (agent !== undefined) {
          const turn = (agent.turns ?? 0) + 1
          await change($, t => {
            const known = t.agents[agentId]
            return {
              ...t,
              agents: known === undefined ? t.agents : { ...t.agents, [agentId]: { ...known, turns: turn } },
              running: t.running.filter(id => id !== agentId),
              unreviewed: t.unreviewed + (agent.counts ? 1 : 0),
            }
          })
          const at = await $.clock.now().catch(() => 0)
          const durationMs = Number.isFinite(e.durationMs) ? e.durationMs : Math.max(0, at - (agent.startedAt ?? at))
          const usage = e.usage
          const row = {
            at,
            type: agent.type ?? '',
            model: agent.model ?? '',
            ...(agent.effort === undefined ? {} : { effort: agent.effort }),
            ...(agent.applied === undefined ? {} : { applied: agent.applied }),
            durationMs,
            ...(usage === undefined
              ? {}
              : {
                  inputTokens: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
                  outputTokens: usage.output_tokens,
                }),
            description: agent.description ?? '',
            turn,
          }
          statsQueue = statsQueue
            .then(async () => $.store.set(STATS_KEY, appendStat(await $.store.get(STATS_KEY), row)))
            .catch(() => undefined)
          await statsQueue
        }
      }
    } catch {
      // Observation only.
    }
    return next(e)
  }).catch(($, e, next) => next(e))
}
