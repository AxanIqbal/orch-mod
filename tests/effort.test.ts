import { describe, expect, test } from 'claude-code/testing'
import type { AgentSpawnInput, On } from 'claude-code'

import { PREAMBLE, appendStat, modelLabel, parseStats, routeEffort, routeModel, statsReport } from '../hooks/policy'

const REPO = '/home/dev/project'

type Facts = Parameters<typeof routeModel>[0]
const effortOf = (facts: Facts & { effort?: string }) => routeEffort(facts, routeModel(facts))?.effort

function world(on: On) {
  const spawns: { description: string; model?: string; subagentType: string }[] = []
  const stepEfforts: (string | number | undefined)[] = []
  const store = new Map<string, unknown>()
  let nextAgent = 0
  let clock = 1_000
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('clock.now', () => ({ value: (clock += 500) }))
  on('store.get', (_$, e) => ({ value: store.get(e.key) }))
  on('store.set', (_$, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('tool.call', () => ({ result: 'ran' }))
  on('agent.spawn', (_$, e) => {
    spawns.push({ description: e.description, model: e.model, subagentType: e.subagentType })
    nextAgent += 1
    return { model: e.model ?? 'inherit', agentId: `agent-${nextAgent}` }
  })
  on('turn.step', async function* (_$, e) {
    stepEfforts.push(e.effort)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('turn.complete', () => ({ text: '' }))
  return { spawns, stepEfforts, store }
}

let n = 0
const spawn = (args: Pick<AgentSpawnInput, 'prompt' | 'description' | 'subagentType'> & { model?: string }): AgentSpawnInput => ({
  tool_use_id: `toolu_effort_${++n}`,
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-opus-5-5',
  background: true,
  fork: args.subagentType === 'fork',
  ...args,
})

const step = (agentId: string | undefined, effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined) =>
  ({ turnId: 't', index: 0, model: 'claude-sonnet-5-5', messageCount: 1, ...(effort === undefined ? {} : { effort }), ...(agentId === undefined ? {} : { agentId }) }) as const

const done = (agentId: string, usage?: { input_tokens: number; output_tokens: number }) =>
  ({
    answer: '',
    durationMs: 4000,
    isAborted: false,
    turnId: 'sub',
    reason: 'answer',
    agentId,
    ...(usage === undefined ? {} : { usage: { ...usage, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, model: 'claude-sonnet-5-5' } }),
  }) as const

async function drive(stream: AsyncGenerator<unknown, unknown>): Promise<void> {
  for await (const _ of stream) void _
}

const run = (args: string) => ({
  command: 'orch',
  args,
  origin: { kind: 'composer' } as const,
  presentation: { isFullscreen: false, columns: 120 },
})

describe('effort routing', () => {
  test('follows the model', () => {
    expect(effortOf({ subagentType: 'Explore', description: 'x', prompt: '' })).toBe('low')
    expect(effortOf({ subagentType: 'general-purpose', description: 'Add a column', prompt: '' })).toBe('medium')
    expect(effortOf({ subagentType: 'Plan', description: 'x', prompt: '' })).toBe('medium')
  })
  test('reviews stay at medium, by type or keyword', () => {
    expect(effortOf({ subagentType: 'caveman:cavecrew-reviewer', description: 'x', prompt: '' })).toBe('medium')
    expect(effortOf({ subagentType: 'general-purpose', description: 'Implement the fix', prompt: 'Verify findings against code' })).toBe('medium')
    expect(effortOf({ subagentType: 'general-purpose', description: 'Audit the diff', prompt: '', model: 'sonnet' })).toBe('medium')
    expect(effortOf({ subagentType: 'Explore', description: 'review callers', prompt: '' })).toBe('low')
  })
  test('the preamble does not trigger the review rule', () => {
    expect(PREAMBLE).not.toMatch(/review|audit/i)
    expect(effortOf({ subagentType: 'general-purpose', description: 'Add a column', prompt: `${PREAMBLE}\n\nAdd it` })).toBe('medium')
  })
  test('security review on opus is xhigh', () => {
    expect(effortOf({ subagentType: 'general-purpose', description: 'Security audit of auth', prompt: '', model: 'opus' })).toBe('xhigh')
    expect(effortOf({ subagentType: 'general-purpose', description: 'Whole-branch review', prompt: 'security review please' })).toBe('xhigh')
  })
  test('an explicit model without effort takes the model default', () => {
    expect(effortOf({ subagentType: 'general-purpose', description: 'x', prompt: '', model: 'claude-haiku-5-5' })).toBe('low')
    expect(effortOf({ subagentType: 'general-purpose', description: 'x', prompt: '', model: 'opus' })).toBe('medium')
  })
  test('an explicit effort always wins', () => {
    const facts = { subagentType: 'caveman:cavecrew-reviewer', description: 'x', prompt: '', effort: 'low' }
    expect(routeEffort(facts, routeModel(facts))).toEqual({ effort: 'low', source: 'explicit', explicit: true })
  })
  test('fork and ocx get no effort', () => {
    expect(effortOf({ subagentType: 'fork', description: 'x', prompt: '' })).toBeUndefined()
    expect(effortOf({ subagentType: 'ocx-gpt-6-luna', description: 'x', prompt: '' })).toBeUndefined()
  })
  test('label carries the effort, fork and ocx do not', () => {
    const route = { model: 'claude-sonnet-5-5[1m]', source: 'x' }
    expect(modelLabel({ subagentType: 'general-purpose' }, route, 'high')).toBe('sonnet·high')
    expect(modelLabel({ subagentType: 'fork' }, route, 'high')).toBe('inherit')
  })
})

describe('agent.spawn effort', () => {
  test('labels the description and is idempotent', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'Review the diff', description: 'Review tax change', subagentType: 'general-purpose' }))
    await $.agent.spawn(spawn({ prompt: 'x', description: '[opus·medium] Review tax change', subagentType: 'general-purpose' }))
    expect(w.spawns[0]?.description).toBe('[opus·medium] Review tax change')
    expect(w.spawns[1]?.description).toBe('[opus·medium] Review tax change')
  })
  test('an effort the lead set on the Agent call is not overridden', async ($, on) => {
    const w = world(on)
    await $.tool.call({ tool: 'Agent', description: 'Find callers', prompt: 'Find all callers', subagent_type: 'general-purpose', effort: 'max' })
    const input = spawn({ prompt: 'Find all callers', description: 'Find callers', subagentType: 'general-purpose' })
    const spawned = await $.agent.spawn(input)
    expect(w.spawns[0]?.description).toBe('[haiku·max] Find callers')
    await drive($.turn.step(step(spawned.agentId, 'high')))
    expect(w.stepEfforts.at(-1)).toBe('high')
  })
})

describe('turn.step effort rewrite', () => {
  test('rewrites a routed agent when the model takes effort', async ($, on) => {
    const w = world(on)
    const a = await $.agent.spawn(spawn({ prompt: 'Find callers', description: 'Find callers', subagentType: 'general-purpose' }))
    await drive($.turn.step(step(a.agentId, 'high')))
    expect(w.stepEfforts.at(-1)).toBe('low')
  })
  test('leaves a step with no effort alone and records n/a', async ($, on) => {
    const w = world(on)
    const a = await $.agent.spawn(spawn({ prompt: 'Find callers', description: 'Find callers', subagentType: 'general-purpose' }))
    await drive($.turn.step(step(a.agentId, undefined)))
    expect(w.stepEfforts.at(-1)).toBeUndefined()
    await $.turn.complete(done(a.agentId!))
    expect(parseStats(w.store.get('agent-stats'))[0]?.applied).toBe('n/a')
  })
  test('leaves the main loop and unknown agents untouched', async ($, on) => {
    const w = world(on)
    await drive($.turn.step(step(undefined, 'high')))
    await drive($.turn.step(step('agent-unknown', 'high')))
    expect(w.stepEfforts).toEqual(['high', 'high'])
  })
  test('provider fallback preserves explicit effort without rewriting it', async ($, on) => {
    const w = world(on)
    on('agent.offer', () => ({ isOffered: true }))
    await $.agent.offer({ agent: 'ocx-gpt-6-luna', description: 'worker', source: 'settings', provider: { plugin: 'engine', tier: 'core' } })
    await $.tool.call({ tool: 'Agent', description: 'Find callers', prompt: 'Find all callers', subagent_type: 'general-purpose', effort: 'max' })
    const a = await $.agent.spawn({ ...spawn({ prompt: 'Find all callers', description: 'Find callers', subagentType: 'general-purpose' }), parentModel: 'ocx-claude-native--gpt-6.1-sol' })
    const b = await $.agent.spawn({ ...spawn({ prompt: 'x', description: 'Find callers', subagentType: 'Explore' }), parentModel: 'gpt-6.1-sol' })
    await drive($.turn.step(step(a.agentId, 'max')))
    await drive($.turn.step(step(a.agentId, 'medium')))
    await drive($.turn.step(step(b.agentId, 'high')))
    expect(w.stepEfforts).toEqual(['max', 'medium', 'high'])
    expect(w.spawns[0]?.description).toBe('[gpt-6-luna·max] Find callers')
    await $.turn.complete(done(a.agentId!))
    expect(parseStats(w.store.get('agent-stats'))[0]).toMatchObject({ model: 'gpt-6-luna', effort: 'max', applied: 'max' })
    expect(w.spawns[1]?.model).toBe('inherit')
  })
  test('leaves a fork alone', async ($, on) => {
    const w = world(on)
    const a = await $.agent.spawn(spawn({ prompt: 'x', description: 'Fork it', subagentType: 'fork' }))
    await drive($.turn.step(step(a.agentId, 'high')))
    expect(w.stepEfforts.at(-1)).toBe('high')
  })
})

describe('mapped provider fallback effort', () => {
  for (const route of [
    { description: 'Find callers', prompt: 'Find callers', type: 'general-purpose', target: 'ocx-gpt-6-luna', model: 'gpt-6-luna', effort: 'low' },
    { description: 'Implement checkout', prompt: 'Add tax', type: 'claude', target: 'ocx-gpt-6-1-sol', model: 'gpt-6-1-sol', effort: 'medium' },
    { description: 'Final review of branch', prompt: 'Review changes', type: 'general-purpose', target: 'ocx-gpt-6-astra', model: 'gpt-6-astra', effort: 'medium' },
    { description: 'Implement the fix', prompt: 'Verify findings against code', type: 'general-purpose', target: 'ocx-gpt-6-1-sol', model: 'gpt-6-1-sol', effort: 'medium' },
    { description: 'Security audit of auth', prompt: 'Audit permissions', type: 'general-purpose', target: 'ocx-gpt-6-astra', model: 'gpt-6-astra', effort: 'xhigh' },
  ] as const) {
    test(`${route.model} keeps original ${route.effort} effort in requests, labels and stats`, async ($, on) => {
      const w = world(on)
      on('agent.offer', () => ({ isOffered: true }))
      await $.agent.offer({ agent: route.target, description: 'worker', source: 'settings', provider: { plugin: 'engine', tier: 'core' } })
      const a = await $.agent.spawn({ ...spawn({ description: route.description, prompt: route.prompt, subagentType: route.type }), parentModel: 'ocx-claude-native--gpt-6.1-sol' })
      await drive($.turn.step({ ...step(a.agentId, 'max'), model: route.model }))
      await drive($.turn.step({ ...step(a.agentId, 'medium'), model: route.model, index: 1 }))
      expect(w.stepEfforts).toEqual([route.effort, route.effort])
      expect(w.spawns[0]).toEqual({ description: `[${route.model}·${route.effort}] ${route.description}`, subagentType: route.target, model: undefined })
      await $.turn.complete(done(a.agentId!))
      expect(parseStats(w.store.get('agent-stats'))[0]).toMatchObject({ type: route.type, model: route.model, effort: route.effort, applied: route.effort })
      expect((await $.command.run(run('stats'))).text).toContain(`${route.model}·${route.effort}`)
    })
  }
  test('a mapped model without effort support still receives none', async ($, on) => {
    const w = world(on)
    on('agent.offer', () => ({ isOffered: true }))
    await $.agent.offer({ agent: 'ocx-gpt-6-luna', description: 'worker', source: 'settings', provider: { plugin: 'engine', tier: 'core' } })
    const a = await $.agent.spawn({ ...spawn({ description: 'Find callers', prompt: 'Find callers', subagentType: 'general-purpose' }), parentModel: 'gpt-6.1-sol' })
    await drive($.turn.step({ ...step(a.agentId, undefined), model: 'gpt-6-luna' }))
    expect(w.stepEfforts).toEqual([undefined])
    await $.turn.complete(done(a.agentId!))
    expect(parseStats(w.store.get('agent-stats'))[0]).toMatchObject({ effort: 'low', applied: 'n/a' })
  })
  test('direct OCX and workflow spawns keep engine-owned effort', async ($, on) => {
    const w = world(on)
    const a = await $.agent.spawn({ ...spawn({ description: 'Find callers', prompt: 'Find callers', subagentType: 'ocx-gpt-6-luna' }), parentModel: 'gpt-6.1-sol' })
    const b = await $.agent.spawn({ ...spawn({ description: 'Find callers', prompt: 'Find callers', subagentType: 'general-purpose' }), parentModel: 'gpt-6.1-sol', workflow: { runId: 'wf_effort', agentIndex: 1 } })
    await drive($.turn.step(step(a.agentId, 'max')))
    await drive($.turn.step(step(b.agentId, 'high')))
    expect(w.stepEfforts).toEqual(['max', 'high'])
    expect(w.spawns.map(s => s.description)).toEqual(['[gpt-6-luna] Find callers', 'Find callers'])
  })
})

describe('stats', () => {
  test('a subagent turn.complete writes a row, follow-ups get their own index', async ($, on) => {
    const w = world(on)
    const a = await $.agent.spawn(spawn({ prompt: 'Find callers', description: 'Find callers', subagentType: 'general-purpose' }))
    await drive($.turn.step(step(a.agentId, 'high')))
    await $.turn.complete(done(a.agentId!, { input_tokens: 50, output_tokens: 200 }))
    await $.turn.complete(done(a.agentId!, { input_tokens: 10, output_tokens: 20 }))
    const rows = parseStats(w.store.get('agent-stats'))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ type: 'general-purpose', model: 'haiku', effort: 'low', applied: 'low', durationMs: 4000, inputTokens: 160, outputTokens: 200, turn: 1, description: 'Find callers' })
    expect(rows[1]?.turn).toBe(2)
  })
  test('a main-loop turn writes none', async ($, on) => {
    const w = world(on)
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'm', reason: 'answer' })
    expect(w.store.get('agent-stats')).toBeUndefined()
  })
  test('parse drops malformed rows and the store is capped', () => {
    expect(parseStats([{ nope: 1 }, null, 'x'])).toEqual([])
    let raw: unknown = []
    for (let i = 0; i < 1005; i++) raw = appendStat(raw, { at: i, type: 't', model: 'm', durationMs: 1, description: 'd'.repeat(200), turn: 1 })
    const rows = parseStats(raw)
    expect(rows).toHaveLength(1000)
    expect(rows[0]?.at).toBe(5)
    expect(rows[0]?.description).toHaveLength(80)
  })
  test('/orch stats aggregates by model·effort', async ($, on) => {
    const w = world(on)
    const base = { type: 't', description: 'd', turn: 1, model: 'haiku', applied: 'low' }
    w.store.set('agent-stats', [
      { ...base, at: 1, durationMs: 1000, inputTokens: 10, outputTokens: 100 },
      { ...base, at: 2, durationMs: 3000, inputTokens: 10, outputTokens: 300, turn: 2 },
      { ...base, at: 3, durationMs: 5000, model: 'sonnet', applied: 'high', outputTokens: 50 },
    ])
    const text = (await $.command.run(run('stats'))).text ?? ''
    expect(text).toContain('haiku·low')
    expect(text).toMatch(/haiku·low\s+2\s+2\.0s\s+200\s+420\s+1/)
    expect(text).toMatch(/sonnet·high\s+1\s+5\.0s\s+50\s+50\s+0/)
    expect(text).toContain('last 10')
    expect(statsReport([])).toContain('no completed')
  })
  test('/orch lists the effort rules', async ($, on) => {
    world(on)
    const text = (await $.command.run(run(''))).text ?? ''
    expect(text).toContain('haiku → low')
    expect(text).toContain('opus → medium')
    expect(text).toContain('→ xhigh')
  })
})
