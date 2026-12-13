import { describe, expect, test } from 'claude-code/testing'
import type { AgentSpawnInput, On, ToolCallResult } from 'claude-code'

import {
  BASH_REASONS,
  INITIAL_STATE,
  NESTED_AGENT_REASON,
  PREAMBLE_MARKER,
  analyzeBash,
  judgeToolCall,
  modelLabel,
  routeModel,
  withModelLabel,
  setHome,
  withPreamble,
} from '../hooks/policy'

const HOME_DIR = '/home/dev'
const REPO = `${HOME_DIR}/project`

setHome(HOME_DIR)

function world(on: On, home = HOME_DIR) {
  on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? home : undefined }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  const commands: string[] = []
  on('command.register', (_$, e) => {
    commands.push(e.name)
    return { value: { command: e.name } }
  })
  const statuses: (string | undefined)[] = []
  const toasts: string[] = []
  const spawns: { prompt: string; model?: string; description: string; subagentType: string }[] = []
  let ran = 0
  let nextAgent = 0
  on('ui.status', (_$, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('tool.call', () => {
    ran += 1
    return { result: 'ran' }
  })
  on('agent.spawn', (_$, e) => {
    spawns.push({ prompt: e.prompt, model: e.model, description: e.description, subagentType: e.subagentType })
    nextAgent += 1
    return { model: e.model ?? 'inherit', agentId: `agent-${nextAgent}` }
  })
  on('turn.complete', () => ({ text: '' }))
  return { commands, statuses, toasts, spawns, ran: () => ran }
}

const denial = (r: ToolCallResult): string | undefined =>
  r.deny ?? (r.isError === true ? (r.text ?? 'error') : undefined)

let spawnCount = 0
const spawn = (args: Pick<AgentSpawnInput, 'prompt' | 'description' | 'subagentType'> & { model?: string }): AgentSpawnInput => ({
  tool_use_id: `toolu_${++spawnCount}`,
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-opus-5-5',
  background: true,
  fork: args.subagentType === 'fork',
  ...args,
})

const run = (command: string, args = '') => ({
  command,
  args,
  origin: { kind: 'composer' } as const,
  presentation: { isFullscreen: false, columns: 120 },
})

const mainTurnDone = {
  answer: '',
  durationMs: 1,
  isAborted: false,
  turnId: 'main-turn',
  reason: 'answer',
} as const

describe('model routing', () => {
  test('keeps an explicit model', () => {
    expect(routeModel({ subagentType: 'general-purpose', description: 'search callers', prompt: '', model: 'opus' })).toEqual({
      model: 'opus',
      source: 'explicit',
    })
  })
  test('routes Explore to haiku by type', () => {
    expect(routeModel({ subagentType: 'Explore', description: 'design review', prompt: '' })?.model).toBe('haiku')
  })
  test('infers from description keywords, description first', () => {
    expect(routeModel({ subagentType: 'general-purpose', description: 'Locate auth middleware', prompt: 'implement it' })?.model).toBe('haiku')
    expect(routeModel({ subagentType: 'claude', description: 'Final review of branch', prompt: '' })?.model).toBe('opus')
    expect(routeModel({ subagentType: 'general-purpose', description: 'Checkout totals', prompt: 'Summarize how tax is computed' })?.model).toBe('haiku')
    expect(routeModel({ subagentType: 'general-purpose', description: 'Checkout totals', prompt: 'Add a column' })?.model).toBe('sonnet')
  })
  test('bare design is not an opus keyword', () => {
    expect(routeModel({ subagentType: 'general-purpose', description: 'frontend design tweak', prompt: '' })?.model).toBe('sonnet')
    expect(routeModel({ subagentType: 'general-purpose', description: 'system design for credits', prompt: '' })?.model).toBe('opus')
  })
  test('code review always routes to opus, even over an explicit model', () => {
    expect(routeModel({ subagentType: 'Code Reviewer', description: 'Review Money Task 5', prompt: '', model: 'sonnet' })).toEqual({
      model: 'opus',
      source: 'review: type Code Reviewer',
    })
    expect(routeModel({ subagentType: 'caveman:cavecrew-reviewer', description: 'x', prompt: '' })?.model).toBe('opus')
    expect(routeModel({ subagentType: 'general-purpose', description: 'Re-review fix diff', prompt: '', model: 'haiku' })?.model).toBe('opus')
    expect(routeModel({ subagentType: 'general-purpose', description: 'Review Task 3', prompt: '' })?.model).toBe('opus')
  })
  test('the review rule reads the description only and spares haiku search types', () => {
    expect(routeModel({ subagentType: 'general-purpose', description: 'Implement Task 1', prompt: 'the lead commits after review', model: 'sonnet' })).toEqual({
      model: 'sonnet',
      source: 'explicit',
    })
    expect(routeModel({ subagentType: 'Explore', description: 'review callers', prompt: '' })?.model).toBe('haiku')
    expect(routeModel({ subagentType: 'general-purpose', description: 'Preview builder fix', prompt: '' })?.model).toBe('sonnet')
  })
  test('skips ocx and fork agents', () => {
    expect(routeModel({ subagentType: 'ocx-gpt-6-luna', description: 'search', prompt: '' })).toBeUndefined()
    expect(routeModel({ subagentType: 'fork', description: 'search', prompt: '' })).toBeUndefined()
  })
  test('agent.spawn rewrites the model and toasts the decision', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'Find every caller of applyTax', description: 'Find tax callers', subagentType: 'general-purpose' }))
    expect(w.spawns[0]?.model).toBe('haiku')
    expect(w.toasts[0]).toBe('orch: "Find tax callers" → haiku·low (inferred: find)')
  })
  test('agent.spawn keeps an explicit model and leaves ocx alone', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'x', description: 'Find things', subagentType: 'general-purpose', model: 'opus' }))
    await $.agent.spawn(spawn({ prompt: 'x', description: 'Find things', subagentType: 'ocx-self' }))
    expect(w.spawns[0]?.model).toBe('opus')
    expect(w.spawns[1]?.model).toBeUndefined()
  })
})

describe('OCX parent routing', () => {
  const offer = (agent: string) => ({ agent, description: 'worker', source: 'settings', provider: { plugin: 'engine', tier: 'core' } as const })
  const input = (subagentType = 'general-purpose', model?: string) => ({ ...spawn({ prompt: 'Find callers', description: 'Find callers', subagentType, ...(model === undefined ? {} : { model }) }), parentModel: 'ocx-claude-native--gpt-6.1-sol' })

  test('maps haiku search routing to offered luna without an Anthropic override', async ($, on) => {
    const w = world(on)
    on('agent.offer', () => ({ isOffered: true }))
    await $.agent.offer(offer('ocx-gpt-6-astra'))
    await $.agent.offer(offer('ocx-gpt-6-luna'))
    await $.agent.spawn(input())
    expect(w.spawns[0]).toMatchObject({ subagentType: 'ocx-gpt-6-luna', description: '[gpt-6-luna·low] Find callers' })
    expect(w.spawns[0]?.model).toBeUndefined()
    expect(w.toasts[0]).toContain('general-purpose → ocx-gpt-6-luna')
  })
  test('maps sonnet to sol and opus to astra regardless of offer order', async ($, on) => {
    const w = world(on)
    on('agent.offer', () => ({ isOffered: true }))
    await $.agent.offer(offer('ocx-gpt-6-luna'))
    await $.agent.offer(offer('ocx-gpt-6-astra'))
    await $.agent.offer(offer('ocx-gpt-6-1-sol'))
    await $.agent.spawn({ ...input(), description: 'Implement checkout' })
    await $.agent.spawn({ ...input('claude'), description: 'Final review of branch' })
    expect(w.spawns.map(s => s.subagentType)).toEqual(['ocx-gpt-6-1-sol', 'ocx-gpt-6-astra'])
    expect(w.spawns.map(s => s.model)).toEqual([undefined, undefined])
  })
  test('hidden mapped candidates and unrelated OCX types are not selected', async ($, on) => {
    const w = world(on)
    on('agent.offer', (_$, e) => ({ isOffered: e.agent !== 'ocx-gpt-6-luna' }))
    await $.agent.offer(offer('ocx-gpt-6-luna'))
    await $.agent.offer(offer('ocx-gpt-6-astra'))
    await $.agent.offer(offer('ocx-self'))
    await $.agent.spawn(input())
    expect(w.spawns[0]?.subagentType).toBe('general-purpose')
    expect(w.spawns[0]?.model).toBe('inherit')
  })
  test('without an offered OCX type inherits the working parent', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(input())
    expect(w.spawns[0]?.subagentType).toBe('general-purpose')
    expect(w.spawns[0]?.model).toBe('inherit')
  })
  test('specialized types and explicit models are never replaced', async ($, on) => {
    const w = world(on)
    on('agent.offer', () => ({ isOffered: true }))
    await $.agent.offer(offer('ocx-gpt-6-1-sol'))
    await $.agent.spawn(input('Explore'))
    await $.agent.spawn(input('caveman:cavecrew-builder'))
    await $.agent.spawn(input('general-purpose', 'opus'))
    await $.agent.spawn(input('ocx-self'))
    await $.agent.spawn(input('fork'))
    expect(w.spawns.map(s => s.subagentType)).toEqual(['Explore', 'caveman:cavecrew-builder', 'general-purpose', 'ocx-self', 'fork'])
    expect(w.spawns.map(s => s.model)).toEqual(['inherit', 'inherit', 'opus', undefined, undefined])
  })
  test('a newly hidden definition is removed and direct GPT parents also inherit safely', async ($, on) => {
    const w = world(on)
    let visible = true
    on('agent.offer', () => ({ isOffered: visible }))
    await $.agent.offer(offer('ocx-gpt-6-luna'))
    visible = false
    await $.agent.offer(offer('ocx-gpt-6-luna'))
    await $.agent.spawn({ ...input(), parentModel: 'gpt-6.1-sol' })
    expect(w.spawns[0]?.subagentType).toBe('general-purpose')
    expect(w.spawns[0]?.model).toBe('inherit')
  })
  test('session start clears prior offered definitions', async ($, on) => {
    const w = world(on)
    on('agent.offer', () => ({ isOffered: true }))
    await $.agent.offer(offer('ocx-gpt-6-luna'))
    await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
    await $.agent.spawn(input())
    expect(w.spawns[0]?.subagentType).toBe('general-purpose')
    expect(w.spawns[0]?.model).toBe('inherit')
  })
  test('workflow spawns stay untouched', async ($, on) => {
    const w = world(on)
    on('agent.offer', () => ({ isOffered: true }))
    await $.agent.offer(offer('ocx-gpt-6-1-sol'))
    await $.agent.spawn({ ...input(), workflow: { runId: 'wf_test', agentIndex: 1 } })
    expect(w.spawns[0]).toEqual({ prompt: 'Find callers', description: 'Find callers', subagentType: 'general-purpose', model: undefined })
  })
  test('Anthropic parents keep the existing routing even with OCX available', async ($, on) => {
    const w = world(on)
    on('agent.offer', () => ({ isOffered: true }))
    await $.agent.offer(offer('ocx-gpt-6-1-sol'))
    await $.agent.spawn(spawn({ prompt: 'Find callers', description: 'Find callers', subagentType: 'general-purpose' }))
    expect(w.spawns[0]?.subagentType).toBe('general-purpose')
    expect(w.spawns[0]?.model).toBe('haiku')
  })
})

describe('subagent preamble', () => {
  test('is prepended once', () => {
    const once = withPreamble('Do the task.')
    expect(once.startsWith(PREAMBLE_MARKER)).toBe(true)
    expect(withPreamble(once)).toBe(once)
  })
  test('agent.spawn prepends it and does not double it', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'Do the task.', description: 'task', subagentType: 'general-purpose' }))
    await $.agent.spawn(spawn({ prompt: withPreamble('Again.'), description: 'task', subagentType: 'general-purpose' }))
    expect(w.spawns[0]?.prompt.startsWith(PREAMBLE_MARKER)).toBe(true)
    expect(w.spawns[1]?.prompt.split(PREAMBLE_MARKER).length).toBe(2)
  })
})

describe('agent list label', () => {
  test('a routed model prefixes the description; the toast keeps the original', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'Find every caller of applyTax', description: 'Find tax callers', subagentType: 'general-purpose' }))
    expect(w.spawns[0]?.description).toBe('[haiku·low] Find tax callers')
    expect(w.toasts[0]).toBe('orch: "Find tax callers" → haiku·low (inferred: find)')
  })
  test('an explicit full model id is shortened to its alias', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'x', description: 'Build tax', subagentType: 'general-purpose', model: 'claude-sonnet-5-5[1m]' }))
    expect(w.spawns[0]?.description).toBe('[sonnet·medium] Build tax')
  })
  test('a fork shows inherit and an ocx type shows its suffix', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'x', description: 'Fork it', subagentType: 'fork' }))
    await $.agent.spawn(spawn({ prompt: 'x', description: 'Ask luna', subagentType: 'ocx-gpt-6-luna' }))
    expect(w.spawns[0]?.description).toBe('[inherit] Fork it')
    expect(w.spawns[1]?.description).toBe('[gpt-6-luna] Ask luna')
  })
  test('an existing label is not prefixed again', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'x', description: '[haiku] Find tax callers', subagentType: 'general-purpose' }))
    expect(w.spawns[0]?.description).toBe('[haiku] Find tax callers')
    expect(withModelLabel('[haiku] Find', 'haiku')).toBe('[haiku] Find')
  })
  test('modelLabel shortens ids and strips the 1m suffix', () => {
    expect(modelLabel({ subagentType: 'general-purpose' }, { model: 'claude-haiku-5-5', source: 'type' })).toBe('haiku')
    expect(modelLabel({ subagentType: 'general-purpose' }, { model: 'claude-opus-5-5[1m]', source: 'explicit' })).toBe('opus')
    expect(modelLabel({ subagentType: 'general-purpose' }, undefined)).toBeUndefined()
  })
})

describe('lead does not implement', () => {
  test('denies a lead Edit in the repo and allows allowlisted paths', async ($, on) => {
    const w = world(on)
    const denied = await $.tool.call({ tool: 'Edit', file_path: `${REPO}/server/app.py`, old_string: 'a', new_string: 'b' })
    expect(denial(denied)).toContain('/lead-inline')
    const plan = await $.tool.call({ tool: 'Write', file_path: `${REPO}/docs/plans/x.md`, content: 'x' })
    expect(denial(plan)).toBeUndefined()
    const mine = await $.tool.call({ tool: 'Edit', file_path: `${HOME_DIR}/.claude/notes.md`, old_string: 'a', new_string: 'b' })
    expect(denial(mine)).toBeUndefined()
    const doc = await $.tool.call({ tool: 'Edit', file_path: `${REPO}/docs/REMAINING.md`, old_string: 'a', new_string: 'b' })
    expect(denial(doc)).toBeUndefined()
    const spec = await $.tool.call({ tool: 'Write', file_path: `${REPO}/web/docs/superpowers/specs/x.md`, content: 'x' })
    expect(denial(spec)).toBeUndefined()
    const tracker = await $.tool.call({ tool: 'Edit', file_path: `${REPO}/docs/superpowers/TRACKER.md`, old_string: 'a', new_string: 'b' })
    expect(denial(tracker)).toBeUndefined()
    const sneaky = await $.tool.call({ tool: 'Write', file_path: `/tmp/..${REPO}/x.ts`, content: 'x' })
    expect(denial(sneaky)).toBeDefined()
    expect(w.ran()).toBe(5)
  })
  test('/lead-inline unlocks until the main turn completes', async ($, on) => {
    world(on)
    const unlocked = await $.command.run(run('lead-inline'))
    expect(unlocked.text).toContain('unlocked')
    const edit = { tool: 'Edit', file_path: `${REPO}/server/app.py`, old_string: 'a', new_string: 'b' } as const
    expect(denial(await $.tool.call(edit))).toBeUndefined()
    await $.turn.complete(mainTurnDone)
    expect(denial(await $.tool.call(edit))).toContain('/lead-inline')
  })
  test('subagents may edit anywhere', () => {
    const v = judgeToolCall({ tool: 'Edit', args: { file_path: `${REPO}/x.ts` }, agentId: 'a1' }, INITIAL_STATE)
    expect(v.deny).toBeUndefined()
  })
})

describe('no nested delegation', () => {
  test('denies Agent inside a subagent, allows it on main', () => {
    expect(judgeToolCall({ tool: 'Agent', args: { prompt: 'x' }, agentId: 'a1' }, INITIAL_STATE).deny).toBe(NESTED_AGENT_REASON)
    expect(judgeToolCall({ tool: 'Agent', args: { prompt: 'x' } }, INITIAL_STATE).deny).toBeUndefined()
  })
  test('off disables the deny', () => {
    expect(judgeToolCall({ tool: 'Agent', args: {}, agentId: 'a1' }, { ...INITIAL_STATE, off: true }).deny).toBeUndefined()
  })
})

describe('commit after review', () => {
  test('denies a commit until git diff ran', async ($, on) => {
    const w = world(on)
    await $.agent.spawn(spawn({ prompt: 'Implement it', description: 'Implement tax', subagentType: 'general-purpose' }))
    await $.turn.complete({ ...mainTurnDone, turnId: 'sub', agentId: 'agent-1' })
    const blocked = await $.tool.call({ tool: 'Bash', command: `git -C "${REPO}/server" commit -m wip` })
    expect(denial(blocked)).toContain('1 subagent result(s) not reviewed')
    expect(w.statuses.at(-1)).toBe('orch · 0 running · 1 unreviewed')
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'git diff --stat' }))).toBeUndefined()
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'git commit -m done' }))).toBeUndefined()
  })
  test('a read-only agent leaves nothing to review', async ($, on) => {
    world(on)
    await $.agent.spawn(spawn({ prompt: 'look', description: 'look', subagentType: 'Explore' }))
    await $.turn.complete({ ...mainTurnDone, turnId: 'sub', agentId: 'agent-1' })
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'git commit -m done' }))).toBeUndefined()
  })
  test('/orch off lifts denies', async ($, on) => {
    world(on)
    await $.agent.spawn(spawn({ prompt: 'Implement it', description: 'Implement tax', subagentType: 'general-purpose' }))
    await $.turn.complete({ ...mainTurnDone, turnId: 'sub', agentId: 'agent-1' })
    const off = await $.command.run(run('orch', 'off'))
    expect(off.text).toContain('OFF')
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'git commit -m wip' }))).toBeUndefined()
  })
})

describe('dangerous commands', () => {
  test('denies pkill -f and allows grep pkill', async ($, on) => {
    world(on)
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'pkill -f "next dev"' }))).toContain('pkill -f')
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'grep -rn pkill docs' }))).toBeUndefined()
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'echo "pkill -f x; killall y"' }))).toBeUndefined()
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'echo "x>"&pkill -f foo' }))).toContain('pkill -f')
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'echo x 2>&1 | cat' }))).toBeUndefined()
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'ls && sudo killall node' }))).toContain('killall')
  })
  test('just and docker compose are never refused', async ($, on) => {
    world(on)
    for (const command of ['just tests apps/orders', 'just up', 'docker compose ps', 'docker compose logs -f web', 'docker-compose up -d'])
      expect(denial(await $.tool.call({ tool: 'Bash', command }))).toBeUndefined()
    expect(analyzeBash('cd server && docker compose up -d').denials).toEqual([])
    expect(analyzeBash('bash -lc "just up"').denials).toEqual([])
  })
  test('reads wrappers in the command text', () => {
    expect(analyzeBash('bash -lc "pkill -9f vite"').denials).toEqual([BASH_REASONS.pkill])
    expect(analyzeBash("cat <<'EOF' > notes.md\npkill -f x\nEOF\necho ok").denials).toEqual([])
  })
  test('git stash is refused inside a subagent only', () => {
    expect(judgeToolCall({ tool: 'Bash', args: { command: 'git stash' }, agentId: 'a1' }, INITIAL_STATE).deny).toBe(BASH_REASONS.stash)
    expect(judgeToolCall({ tool: 'Bash', args: { command: 'git stash list' }, agentId: 'a1' }, INITIAL_STATE).deny).toBeUndefined()
    expect(judgeToolCall({ tool: 'Bash', args: { command: 'git stash' } }, INITIAL_STATE).deny).toBeUndefined()
  })
})

describe('status line', () => {
  test('warns once the lead has read past the threshold, and resets on main turn end', async ($, on) => {
    const w = world(on)
    for (let i = 0; i < 9; i++) await $.tool.call({ tool: 'Read', file_path: `${REPO}/f${i}.ts` })
    expect(w.statuses.at(-1)).toContain('orch: lead read 9 files — delegate code hunt to a haiku subagent')
    await $.agent.spawn(spawn({ prompt: 'x', description: 'Implement', subagentType: 'general-purpose' }))
    expect(w.statuses.at(-1)).toContain('1 running')
    await $.turn.complete(mainTurnDone)
    expect(w.statuses.at(-1)).toBe('orch · 1 running · 0 unreviewed')
  })
})

describe('global scope', () => {
  const OTHER = '/home/dev/other-project'
  const WIN_HOME = 'C:\\Users\\dev'
  const WIN_ROOT = 'C:\\Users\\dev\\proj'

  test('any root: session.start registers the commands and the status line', async ($, on) => {
    const w = world(on, '/home/dev')
    await $.session.start({ cwd: OTHER, surface: null, isInteractive: false })
    expect(w.commands).toEqual(['lead-inline', 'orch'])
    expect(w.statuses.at(-1)).toBe('orch · 0 running · 0 unreviewed')
  })
  test('any root: spawn is routed and gets the preamble', async ($, on) => {
    const w = world(on, '/home/dev')
    await $.agent.spawn(spawn({ prompt: 'Find callers', description: 'Find callers', subagentType: 'general-purpose' }))
    expect(w.spawns[0]?.prompt.startsWith(PREAMBLE_MARKER)).toBe(true)
    expect(w.spawns[0]?.model).toBe('haiku')
  })
  test('any root: Edit outside writable paths is denied, home .claude and docs are allowed', async ($, on) => {
    world(on, '/home/dev')
    expect(denial(await $.tool.call({ tool: 'Edit', file_path: `${OTHER}/a.ts`, old_string: 'a', new_string: 'b' }))).toContain('/lead-inline')
    expect(denial(await $.tool.call({ tool: 'Edit', file_path: '/home/dev/.claude/notes.md', old_string: 'a', new_string: 'b' }))).toBeUndefined()
    expect(denial(await $.tool.call({ tool: 'Edit', file_path: `${OTHER}/README.md`, old_string: 'a', new_string: 'b' }))).toBeUndefined()
  })
  test('any root: commit with unreviewed results is denied, then allowed after git diff', async ($, on) => {
    world(on, '/home/dev')
    await $.agent.spawn(spawn({ prompt: 'Implement it', description: 'Implement tax', subagentType: 'general-purpose' }))
    await $.turn.complete({ ...mainTurnDone, turnId: 'sub', agentId: 'agent-1' })
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'git commit -m wip' }))).toContain('1 subagent result(s) not reviewed')
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'git diff' }))).toBeUndefined()
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'git commit -m done' }))).toBeUndefined()
  })
  test('any root: killall is refused', async ($, on) => {
    world(on, '/home/dev')
    expect(denial(await $.tool.call({ tool: 'Bash', command: 'killall node' }))).toBeDefined()
  })
  test('Windows paths: backslashes normalize for the writable check', async ($, on) => {
    const w = world(on, WIN_HOME)
    await $.session.start({ cwd: WIN_ROOT, surface: null, isInteractive: false })
    expect(w.commands).toContain('orch')
    expect(denial(await $.tool.call({ tool: 'Edit', file_path: `${WIN_ROOT}\\src\\a.ts`, old_string: 'a', new_string: 'b' }))).toContain('/lead-inline')
    expect(denial(await $.tool.call({ tool: 'Edit', file_path: `${WIN_HOME}\\.claude\\notes.md`, old_string: 'a', new_string: 'b' }))).toBeUndefined()
    expect(denial(await $.tool.call({ tool: 'Write', file_path: `${WIN_ROOT}\\docs\\x.md`, content: 'x' }))).toBeUndefined()
    expect(denial(await $.tool.call({ tool: 'Edit', file_path: `${WIN_HOME}\\.claude\\..\\proj\\a.ts`, old_string: 'a', new_string: 'b' }))).toContain('/lead-inline')
  })
  test('the preamble does not name a project', () => {
    expect(withPreamble('x')).not.toMatch(/worktree|docker|just/i)
    expect(withPreamble('x')).toContain('.codegraph/')
  })
  test('/orch reports global scope and no gate lines', async ($, on) => {
    world(on)
    const text = (await $.command.run(run('orch'))).text ?? ''
    expect(text).toContain('scope: global')
    expect(text.toLowerCase()).not.toContain('gate')
  })
})
