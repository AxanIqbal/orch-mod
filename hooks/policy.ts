import type { OrchestrationState, OrchestrationStatRow } from '../types'

// Resolved from the runtime ($.env) at first use; '/'-separated so Windows paths compare like POSIX ones.
let home = ''
let tempDirs: readonly string[] = []

const slashes = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')

export function setHome(value: string | undefined): void {
  home = typeof value === 'string' ? slashes(value) : ''
}
export const getHome = (): string => home

export function setTempDirs(values: readonly (string | undefined)[]): void {
  tempDirs = values.filter((v): v is string => typeof v === 'string' && v !== '').map(slashes)
}

export const PREAMBLE_MARKER = '[orch-subagent]'
export const PREAMBLE =
  '[orch-subagent] You are a SUBAGENT dispatched by a lead. Execute directly; never spawn nested subagents or delegate. ' +
  'If the repo has a `.codegraph/` directory, locate code with `codegraph explore "<symbols or question>"` before grep/read. ' +
  'Kill only exact PIDs you started — never `pkill -f`/`killall`. Never `git stash`. ' +
  'Do not commit unless the brief says so. ' +
  'Report what you could not verify.'

export type ModelAlias = 'haiku' | 'sonnet' | 'opus'

// Subagent types whose model is pinned elsewhere: routing leaves them alone.
export const ROUTING_SKIP_TYPES: readonly RegExp[] = [/^fork$/, /^ocx-/]

export const ROUTING_BY_TYPE: Readonly<Record<string, ModelAlias>> = {
  Explore: 'haiku',
  'caveman:cavecrew-investigator': 'haiku',
  'caveman:cavecrew-builder': 'haiku',
  'claude-code-guide': 'haiku',
  'caveman:cavecrew-reviewer': 'opus',
  Plan: 'opus',
}

// Code review always runs on opus, overriding an explicit model; haiku search types stay exempt so "review callers" remains a lookup.
export const REVIEW_MODEL: ModelAlias = 'opus'
export const REVIEW_TYPE_PATTERN = /review|auditor/i
export const REVIEW_DESCRIPTION_PATTERN = /\b(?:re-?review|review(?:s|ing)?|code review)\b/i

// Checked in this order against the description, then the head of the prompt; first hit wins.
export const ROUTING_KEYWORDS: readonly { model: ModelAlias; pattern: RegExp }[] = [
  { model: 'opus', pattern: /\b(architecture|architect|system design|design doc|design spec|final review|whole[- ]branch|security audit|risky)\b/i },
  { model: 'sonnet', pattern: /\b(implement|fix|refactor|migrate|integrate|debug)\b/i },
  {
    model: 'haiku',
    pattern: /\b(search|find|locate|where is|map|summari[sz]e|rename|transcribe|verbatim|typo|config tweak)\b/i,
  },
]
export const ROUTING_DEFAULT: ModelAlias = 'sonnet'

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

// Effort follows the original model route before provider substitution; only a security review raises it, so high is spent by explicit request on critical work.
export const EFFORT_BY_MODEL: Readonly<Record<ModelAlias, Effort>> = { haiku: 'low', sonnet: 'medium', opus: 'medium' }
export const EFFORT_REVIEW_TYPES: ReadonlySet<string> = new Set(['caveman:cavecrew-reviewer'])
export const EFFORT_REVIEW_PATTERN = /\b(review|audit|verify findings)\b/i
export const EFFORT_REVIEW: Effort = 'medium'
export const EFFORT_SECURITY_PATTERN = /\bsecurity (audit|review)\b/i
export const EFFORT_SECURITY: Effort = 'xhigh'
export const EFFORT_LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
// A long brief mentions every kind of verb; only its opening says what the task is.
export const PROMPT_HEAD_CHARS = 600

// Agent types that cannot write files, so their completion leaves nothing for the lead to diff.
export const READ_ONLY_TYPES: ReadonlySet<string> = new Set([
  'Explore',
  'Plan',
  'claude-code-guide',
  'caveman:cavecrew-investigator',
  'caveman:cavecrew-reviewer',
])

export const LEAD_EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'NotebookEdit'])
export const LEAD_WRITABLE: readonly ((path: string) => boolean)[] = [
  p => home !== '' && p.startsWith(`${home}/.claude/`),
  p => p.includes('/.omo/'),
  p => p.includes('/plans/'),
  // Docs are lead work, specs and plans included.
  p => p.endsWith('.md'),
  p => p.startsWith('/tmp/'),
  p => p.startsWith('/private/tmp/'),
  p => tempDirs.some(t => p.startsWith(`${t}/`)),
]

export const HUNT_TOOLS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob'])
// Native builds register no Grep/Glob tool, so a lead's shell search is the same code hunt.
export const HUNT_COMMANDS: ReadonlySet<string> = new Set(['rg', 'grep', 'egrep', 'fgrep', 'find', 'fd', 'cat', 'head', 'tail', 'sed', 'awk'])
export const HUNT_THRESHOLD = 8

export const INITIAL_STATE: OrchestrationState = {
  running: [],
  agents: {},
  unreviewed: 0,
  inline: false,
  reads: 0,
  off: false,
}
export const AGENTS_KEPT = 200

export type Route = { model?: string; source: string } | undefined

export type SpawnFacts = {
  subagentType: string
  description: string
  prompt: string
  model?: string
  fork?: boolean
}

// Only the description is read: implementer briefs often say "the lead commits after review" in their prompt.
function reviewHit(spawn: SpawnFacts): string | undefined {
  const type = spawn.subagentType ?? ''
  if (REVIEW_TYPE_PATTERN.test(type)) return `type ${type}`
  if (ROUTING_BY_TYPE[type] === 'haiku') return undefined
  const hit = REVIEW_DESCRIPTION_PATTERN.exec(spawn.description ?? '')
  return hit ? hit[0].toLowerCase() : undefined
}

/** Picks a model for a spawn; undefined means leave the spawn as it is. */
export function routeModel(spawn: SpawnFacts): Route {
  const type = spawn.subagentType ?? ''
  if (spawn.fork === true || ROUTING_SKIP_TYPES.some(re => re.test(type))) return undefined
  const review = reviewHit(spawn)
  if (review !== undefined) return { model: REVIEW_MODEL, source: `review: ${review}` }
  if (spawn.model !== undefined && spawn.model !== '') return { model: spawn.model, source: 'explicit' }
  const byType = ROUTING_BY_TYPE[type]
  if (byType !== undefined) return { model: byType, source: 'type' }
  for (const text of [spawn.description ?? '', (spawn.prompt ?? '').replace(PREAMBLE, '').slice(0, PROMPT_HEAD_CHARS)]) {
    for (const rule of ROUTING_KEYWORDS) {
      const hit = rule.pattern.exec(text)
      if (hit) return { model: rule.model, source: `inferred: ${hit[0].toLowerCase()}` }
    }
  }
  return { model: ROUTING_DEFAULT, source: 'default' }
}

export const PROVIDER_FALLBACK_TYPES: Readonly<Record<ModelAlias, string>> = {
  opus: 'ocx-gpt-6-astra',
  sonnet: 'ocx-gpt-6-1-sol',
  haiku: 'ocx-gpt-6-luna',
}

// A working GPT parent is evidence for its provider, not for the Anthropic aliases on that account.
export function providerFallback(spawn: SpawnFacts & { parentModel: string }, offered: ReadonlySet<string>): { subagentType: string; model?: string } | undefined {
  const route = routeModel(spawn)
  if (!/^(?:ocx-|gpt-)/i.test(spawn.parentModel) || route?.source === 'explicit' || route === undefined) return undefined
  if (spawn.subagentType === 'general-purpose' || spawn.subagentType === 'claude') {
    const subagentType = PROVIDER_FALLBACK_TYPES[shortModel(route.model ?? '') as ModelAlias]
    if (subagentType !== undefined && offered.has(subagentType)) return { subagentType }
  }
  return { subagentType: spawn.subagentType, model: 'inherit' }
}

export type EffortRoute = { effort: string; source: string; explicit: boolean } | undefined

const headOf = (spawn: SpawnFacts) => [spawn.description ?? '', (spawn.prompt ?? '').replace(PREAMBLE, '').slice(0, PROMPT_HEAD_CHARS)]

/** Picks a reasoning effort for a spawn whose model is already routed; undefined means leave effort alone. */
export function routeEffort(spawn: SpawnFacts & { effort?: string }, route: Route): EffortRoute {
  if (route === undefined) return undefined
  if (spawn.effort !== undefined && EFFORT_LEVELS.has(spawn.effort)) return { effort: spawn.effort, source: 'explicit', explicit: true }
  const model = shortModel(route.model ?? '') as ModelAlias
  const base = EFFORT_BY_MODEL[model]
  if (base === undefined) return undefined
  const texts = headOf(spawn)
  if (model === 'opus' && texts.some(t => EFFORT_SECURITY_PATTERN.test(t))) return { effort: EFFORT_SECURITY, source: 'security', explicit: false }
  if (model === 'sonnet') {
    if (EFFORT_REVIEW_TYPES.has(spawn.subagentType ?? '')) return { effort: EFFORT_REVIEW, source: 'review type', explicit: false }
    const hit = texts.map(t => EFFORT_REVIEW_PATTERN.exec(t)).find(h => h !== null)
    if (hit) return { effort: EFFORT_REVIEW, source: `review: ${hit[0].toLowerCase()}`, explicit: false }
  }
  return { effort: base, source: 'model', explicit: false }
}

export function withPreamble(prompt: string): string {
  if (typeof prompt !== 'string') return prompt
  return prompt.includes(PREAMBLE_MARKER) ? prompt : `${PREAMBLE}\n\n${prompt}`
}

const FULL_MODEL_ID = /^claude-(haiku|sonnet|opus)(-|$)/

/** Shortens a full model id to its alias for display: `claude-sonnet-5-5[1m]` → `sonnet`. */
export function shortModel(model: string): string {
  const bare = model.replace(/\[1m\]$/, '')
  const full = FULL_MODEL_ID.exec(bare)
  return full ? full[1]! : bare
}

/** The model tag shown in the agent list: the routed or explicit model, `inherit` for a fork, the suffix of an ocx-* type. */
export function modelLabel(spawn: { subagentType: string; fork?: boolean }, route: Route, effort?: string): string | undefined {
  const type = spawn.subagentType ?? ''
  if (spawn.fork === true || type === 'fork') return 'inherit'
  if (type.startsWith('ocx-')) return `${type.slice('ocx-'.length)}${effort === undefined ? '' : `·${effort}`}`
  if (route?.model !== undefined) return effort === undefined ? shortModel(route.model) : `${shortModel(route.model)}·${effort}`
  return undefined
}

/** Prefixes `[label] ` once; a description already carrying a `[tag] ` prefix is returned unchanged. */
export function withModelLabel(description: string, label: string | undefined): string {
  if (typeof description !== 'string' || label === undefined || label === '') return description
  return /^\[[^\]]+\] /.test(description) ? description : `[${label}] ${description}`
}

export function normalizePath(path: string): string {
  const drive = /^[A-Za-z]:\//.exec(path)?.[0] ?? ''
  const isAbsolute = drive !== '' || path.startsWith('/')
  const out: string[] = []
  for (const part of path.slice(drive.length).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!isAbsolute) out.push('..')
      continue
    }
    out.push(part)
  }
  return (drive !== '' ? drive : isAbsolute ? '/' : '') + out.join('/')
}

export function isLeadWritablePath(path: unknown): boolean {
  if (typeof path !== 'string') return false
  const flat = path.replace(/\\/g, '/')
  if (!/^([A-Za-z]:)?\//.test(flat)) return false
  const p = normalizePath(flat) + (flat.endsWith('/') ? '/' : '')
  return LEAD_WRITABLE.some(allow => allow(p))
}

/** Splits a shell command into simple-command word lists, honouring quotes, escapes, comments and heredoc bodies. */
export function splitSegments(cmd: string): string[][] {
  return splitCommands(cmd).map(c => c.words)
}

/** A simple command and the operators (`|`, `||`, `&`, `&&`, `;`, newline, `(`, `)`, `` ` ``, `$(`) read after it, up to the next one. */
export type ShellCommand = { words: string[]; ops: string[]; lead?: number }

/** splitSegments with the operators kept; `2>&1`, `>&2` and `&>file` stay words, since they redirect rather than background. */
export function splitCommands(cmd: string): ShellCommand[] {
  const segs: ShellCommand[] = []
  let seg: string[] = []
  let word = ''
  let hasWord = false
  let quote = ''
  let gt = false
  let lead = 0
  const heredocs: string[] = []
  const endWord = () => {
    if (hasWord) seg.push(word)
    word = ''
    hasWord = false
    gt = false
  }
  const endSeg = (op?: string) => {
    endWord()
    if (seg.length > 0) segs.push({ words: seg, ops: op === undefined ? [] : [op] })
    else if (op !== undefined && segs.length > 0) segs[segs.length - 1]!.ops.push(op)
    else if (op === '(' || op === '$(') lead++
    seg = []
  }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!
    if (quote === "'") {
      if (c === "'") quote = ''
      else word += c
      gt = false
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = ''
      else if (c === '\\' && i + 1 < cmd.length && '"\\$`'.includes(cmd[i + 1]!)) word += cmd[++i]
      else word += c
      gt = false
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      hasWord = true
      continue
    }
    if (c === '\\') {
      if (i + 1 < cmd.length) {
        const n = cmd[++i]!
        if (n !== '\n') {
          word += n
          hasWord = true
          gt = false
        }
      }
      continue
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      endWord()
      let j = i + 2
      if (cmd[j] === '-') j++
      while (cmd[j] === ' ' || cmd[j] === '\t') j++
      let delim = ''
      while (j < cmd.length && !' \t\n;&|()<>'.includes(cmd[j]!)) {
        if (cmd[j] !== "'" && cmd[j] !== '"' && cmd[j] !== '\\') delim += cmd[j]
        j++
      }
      if (delim !== '') heredocs.push(delim)
      i = j - 1
      continue
    }
    if (c === '\n') {
      endSeg('\n')
      while (heredocs.length > 0) {
        const delim = heredocs.shift()!
        let j = i + 1
        for (;;) {
          const end = cmd.indexOf('\n', j)
          const line = cmd.slice(j, end === -1 ? cmd.length : end)
          if (line.trim() === delim || end === -1) {
            i = end === -1 ? cmd.length : end
            break
          }
          j = end + 1
        }
      }
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord()
      continue
    }
    if (c === '#' && !hasWord) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++
      continue
    }
    if (c === '&' && (cmd[i + 1] === '>' || (hasWord && gt && word.endsWith('>')))) {
      word += c
      hasWord = true
      continue
    }
    if (';&|()`'.includes(c)) {
      let op = c
      if ((c === '&' || c === '|') && cmd[i + 1] === c) {
        op = c + c
        i++
      } else if (c === '|' && cmd[i + 1] === '&') {
        i++
      }
      endSeg(op)
      continue
    }
    if (c === '$' && cmd[i + 1] === '(') {
      endSeg('$(')
      i++
      continue
    }
    word += c
    hasWord = true
    gt = c === '>'
  }
  endSeg()
  if (lead > 0 && segs[0] !== undefined) segs[0].lead = lead
  return segs
}

const PREFIX_WORDS = new Set(['!', '{', '}', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', 'nohup', 'command', 'builtin', 'exec'])
const OPTION_PREFIX_WORDS = new Set(['sudo', 'env', 'nice', 'doas'])
const XARGS_VALUE_OPTIONS = new Set(['-I', '-n', '-P', '-L', '-d', '-s', '-E', '-a'])

const basename = (word: string) => word.slice(word.lastIndexOf('/') + 1)

export function commandOf(words: readonly string[]): { name: string; args: string[] } | undefined {
  let i = 0
  while (i < words.length) {
    const w = words[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || PREFIX_WORDS.has(w)) {
      i++
      continue
    }
    if (OPTION_PREFIX_WORDS.has(w)) {
      i++
      while (i < words.length && words[i]!.startsWith('-')) i++
      continue
    }
    if (w === 'timeout') {
      i++
      while (i < words.length && words[i]!.startsWith('-')) i++
      i++
      continue
    }
    break
  }
  if (i >= words.length) return undefined
  return { name: basename(words[i]!), args: words.slice(i + 1) }
}

export const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'])

export function gitSubcommand(args: readonly string[]): { sub: string; rest: string[] } | undefined {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) i += GIT_VALUE_OPTIONS.has(args[i]!) ? 2 : 1
  if (i >= args.length) return undefined
  return { sub: args[i]!, rest: args.slice(i + 1) }
}

export type BashFacts = {
  /** Refusals that hold in every loop. */
  denials: string[]
  /** A mutating `git stash`, refused inside a subagent. */
  stashes: boolean
  commits: boolean
  reviews: boolean
  hunts: boolean
}

export const BASH_REASONS = {
  pkill: 'orch: `pkill -f` matches every process whose command line contains the pattern (a broad pattern can kill unrelated processes). Kill only the exact PIDs you started.',
  killall: 'orch: `killall` kills every process of that name, not only yours. Kill only the exact PIDs you started.',
  stash: 'orch: subagents never `git stash` — it moves another session\'s uncommitted work out of the shared tree. Leave the tree as it is and report.',
}

/** Reads what a Bash command would do. */
export function analyzeBash(command: string, depth = 0): BashFacts {
  const facts: BashFacts = { denials: [], stashes: false, commits: false, reviews: false, hunts: false }
  if (typeof command !== 'string' || depth > 4) return facts
  const segments = splitSegments(command)
  segments.forEach((words, index) => {
    const cmd = commandOf(words)
    if (cmd === undefined) return
    const { name, args } = cmd
    if (index === 0 && depth === 0 && HUNT_COMMANDS.has(name)) facts.hunts = true
    const merge = (inner: BashFacts) => {
      facts.denials.push(...inner.denials)
      facts.stashes ||= inner.stashes
      facts.commits ||= inner.commits
      facts.reviews ||= inner.reviews
    }
    switch (name) {
      case 'bash':
      case 'sh':
      case 'zsh': {
        const flag = args.findIndex(a => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))
        const script = flag === -1 ? undefined : args[flag + 1]
        if (script !== undefined) merge(analyzeBash(script, depth + 1))
        return
      }
      case 'eval':
        merge(analyzeBash(args.join(' '), depth + 1))
        return
      case 'xargs': {
        let i = 0
        while (i < args.length && args[i]!.startsWith('-')) i += XARGS_VALUE_OPTIONS.has(args[i]!) ? 2 : 1
        if (i < args.length) merge(analyzeBash(args.slice(i).map(quoteWord).join(' '), depth + 1))
        return
      }
      case 'find': {
        const exec = args.findIndex(a => a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir')
        if (exec !== -1) {
          const end = args.findIndex((a, k) => k > exec && (a === ';' || a === '+'))
          const inner = args.slice(exec + 1, end === -1 ? undefined : end)
          merge(analyzeBash(inner.map(quoteWord).join(' '), depth + 1))
        }
        return
      }
      case 'pkill':
        if (args.some(a => a === '--full' || /^-[A-Za-z0-9]*f[A-Za-z0-9]*$/.test(a))) facts.denials.push(BASH_REASONS.pkill)
        return
      case 'killall':
        facts.denials.push(BASH_REASONS.killall)
        return
      case 'git': {
        const git = gitSubcommand(args)
        if (git === undefined) return
        if (git.sub === 'stash' && !['list', 'show'].includes(git.rest[0] ?? '')) facts.stashes = true
        if (git.sub === 'commit') facts.commits = true
        if (git.sub === 'diff' || git.sub === 'show') facts.reviews = true
        return
      }
    }
  })
  return facts
}

function quoteWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`
}

export type ToolFacts = {
  tool: string
  args: Readonly<Record<string, unknown>>
  agentId?: string
}

export type Verdict = {
  deny?: string
  /** Main-loop `git diff`/`git show` that will clear the unreviewed count once it runs. */
  reviews?: boolean
  /** Main-loop code-hunt call to count. */
  hunts?: boolean
}

export const LEAD_EDIT_REASON = (path: string) =>
  `orch: the lead does not implement — ${path || 'this file'} is outside the lead's writable paths. ` +
  'Delegate the change to a subagent (Agent tool, explicit model), or ask the user to run /lead-inline for a trivial one-line fix.'
export const NESTED_AGENT_REASON =
  'orch: subagents never spawn nested subagents or delegate. Do the work yourself, or stop and report back to the lead that the task is too large.'
export const COMMIT_REASON = (n: number) =>
  `orch: ${n} subagent result(s) not reviewed — run git diff first (read the diff, not the summary), then commit.`

/** Decides one tool call against the session's orchestration state. */
export function judgeToolCall(call: ToolFacts, state: OrchestrationState): Verdict {
  const isSubagent = typeof call.agentId === 'string' && call.agentId !== ''
  const enforce = !state.off
  const tool = String(call.tool)
  if (tool === 'Agent') {
    return enforce && isSubagent ? { deny: NESTED_AGENT_REASON } : {}
  }
  if (LEAD_EDIT_TOOLS.has(tool)) {
    if (!enforce || isSubagent || state.inline) return {}
    const path = call.args.file_path ?? call.args.notebook_path
    return isLeadWritablePath(path) ? {} : { deny: LEAD_EDIT_REASON(typeof path === 'string' ? path : '') }
  }
  if (HUNT_TOOLS.has(tool)) return isSubagent ? {} : { hunts: true }
  if (tool !== 'Bash') return {}
  const command = call.args.command
  if (typeof command !== 'string') return {}
  const facts = analyzeBash(command)
  if (enforce) {
    if (facts.denials.length > 0) return { deny: facts.denials[0] }
    if (isSubagent && facts.stashes) return { deny: BASH_REASONS.stash }
    if (!isSubagent && facts.commits && state.unreviewed > 0) return { deny: COMMIT_REASON(state.unreviewed) }
  }
  if (isSubagent) return {}
  return { reviews: facts.reviews, hunts: facts.hunts }
}

export function statusText(state: OrchestrationState): string {
  const parts = [`${state.running.length} running`, `${state.unreviewed} unreviewed`]
  if (state.inline) parts.push('inline')
  if (state.off) parts.push('OFF')
  const counters = parts.join(' · ')
  if (state.reads > HUNT_THRESHOLD)
    return `orch: lead read ${state.reads} files — delegate code hunt to a haiku subagent · ${counters}`
  return `orch · ${counters}`
}

export function report(state: OrchestrationState): string {
  const lines = [
    'scope: global',
    `orchestration enforcement: ${state.off ? 'OFF (denies disabled; routing and preamble stay on)' : 'on'}`,
    `running subagents: ${state.running.length}${state.running.length > 0 ? ` (${state.running.join(', ')})` : ''}`,
    `unreviewed results: ${state.unreviewed}`,
    `lead inline edits: ${state.inline ? 'unlocked until this main turn completes' : 'locked'}`,
    `lead code-hunt calls this turn: ${state.reads} (warns past ${HUNT_THRESHOLD})`,
    '',
    'routing (an explicit model wins except for reviews; fork and ocx-* are left alone):',
    `  review (type ${REVIEW_TYPE_PATTERN.source} or description ${REVIEW_DESCRIPTION_PATTERN.source}, not haiku search types) → ${REVIEW_MODEL}, even over an explicit model`,
    ...Object.entries(ROUTING_BY_TYPE).map(([type, model]) => `  ${type} → ${model}`),
    ...ROUTING_KEYWORDS.map(rule => `  keywords ${rule.pattern.source} → ${rule.model}`),
    `  otherwise → ${ROUTING_DEFAULT}`,
    '',
    'effort (an explicit effort on the Agent call always wins; fork and ocx-* are left alone):',
    ...Object.entries(EFFORT_BY_MODEL).map(([model, effort]) => `  ${model} → ${effort}`),
    `  sonnet + review (type ${[...EFFORT_REVIEW_TYPES].join(', ')} or ${EFFORT_REVIEW_PATTERN.source}) → ${EFFORT_REVIEW}`,
    `  opus + ${EFFORT_SECURITY_PATTERN.source} → ${EFFORT_SECURITY}`,
    '',
    'usage: /orch [on|off|stats]',
  ]
  return lines.join('\n')
}

export const STATS_KEY = 'agent-stats'
export const STATS_CAP = 1000
export const STATS_DESCRIPTION_CHARS = 80

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** Keeps only well-formed rows of whatever the store held; a hand-edited or older value never breaks the report. */
export function parseStats(raw: unknown): OrchestrationStatRow[] {
  if (!Array.isArray(raw)) return []
  const rows: OrchestrationStatRow[] = []
  for (const r of raw) {
    if (r === null || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    if (!finite(o.at) || !finite(o.durationMs) || typeof o.model !== 'string' || typeof o.type !== 'string') continue
    rows.push({
      at: o.at,
      type: o.type,
      model: o.model,
      ...(typeof o.effort === 'string' ? { effort: o.effort } : {}),
      ...(typeof o.applied === 'string' ? { applied: o.applied } : {}),
      durationMs: o.durationMs,
      ...(finite(o.inputTokens) ? { inputTokens: o.inputTokens } : {}),
      ...(finite(o.outputTokens) ? { outputTokens: o.outputTokens } : {}),
      description: typeof o.description === 'string' ? o.description.slice(0, STATS_DESCRIPTION_CHARS) : '',
      turn: finite(o.turn) ? o.turn : 1,
    })
  }
  return rows.slice(-STATS_CAP)
}

export function appendStat(raw: unknown, row: OrchestrationStatRow): OrchestrationStatRow[] {
  return [...parseStats(raw), { ...row, description: row.description.slice(0, STATS_DESCRIPTION_CHARS) }].slice(-STATS_CAP)
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length === 0 ? 0 : s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const pad = (text: string, width: number) => text.padEnd(width)

export function statsKey(row: OrchestrationStatRow): string {
  return `${row.model}·${row.applied ?? row.effort ?? '-'}`
}

export function statsReport(rows: OrchestrationStatRow[]): string {
  if (rows.length === 0) return 'orch stats: no completed subagent turns recorded yet.'
  const groups = new Map<string, OrchestrationStatRow[]>()
  for (const row of rows) groups.set(statsKey(row), [...(groups.get(statsKey(row)) ?? []), row])
  const head = ['model·effort', 'runs', 'median', 'avg out', 'total tok', 'follow-ups']
  const body = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, rs]) => {
      const withTokens = rs.filter(r => r.outputTokens !== undefined)
      const avgOut = withTokens.length === 0 ? '-' : String(Math.round(withTokens.reduce((n, r) => n + (r.outputTokens ?? 0), 0) / withTokens.length))
      const total = rs.reduce((n, r) => n + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0)
      return [key, String(rs.length), seconds(median(rs.map(r => r.durationMs))), avgOut, rs.some(r => r.inputTokens !== undefined || r.outputTokens !== undefined) ? String(total) : '-', String(rs.filter(r => r.turn > 1).length)]
    })
  const widths = head.map((h, i) => Math.max(h.length, ...body.map(r => r[i]!.length)))
  const line = (cells: string[]) => cells.map((c, i) => pad(c, widths[i]!)).join('  ').trimEnd()
  const recent = rows.slice(-10).reverse().map(r => {
    const tok = r.outputTokens === undefined ? '' : ` out=${r.outputTokens}`
    return `  ${new Date(r.at).toISOString().slice(0, 19)}Z  ${statsKey(r)}  ${seconds(r.durationMs)}${tok}  t${r.turn}  ${r.description}`
  })
  return [
    `orch stats: ${rows.length} completed subagent turn(s) (tokens: input incl. cache + output)`,
    line(head),
    ...body.map(line),
    '',
    'last 10 (newest first):',
    ...recent,
  ].join('\n')
}
