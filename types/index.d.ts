export type OrchestrationAgent = {
  counts: boolean
  type?: string
  description?: string
  /** The model label shown for the agent: the routed alias, `inherit` for a fork, an ocx suffix. */
  model?: string
  /** The effort routing chose (or the lead set); absent when none applies. */
  effort?: string
  /** True when the lead set the effort on the Agent call: the turn.step rewrite leaves it alone. */
  explicit?: boolean
  /** The effort the first model request carried, or `n/a` when the model takes none. */
  applied?: string
  startedAt?: number
  /** Completed turns so far; a SendMessage follow-up is another turn of the same agent. */
  turns?: number
}

/** One completed subagent turn, as kept under the `agent-stats` store key. */
export type OrchestrationStatRow = {
  at: number
  type: string
  model: string
  effort?: string
  applied?: string
  durationMs: number
  inputTokens?: number
  outputTokens?: number
  description: string
  turn: number
}

export type OrchestrationState = {
  running: string[]
  agents: Record<string, OrchestrationAgent>
  unreviewed: number
  inline: boolean
  reads: number
  off: boolean
}

declare module 'claude-code' {
  interface PluginState {
    orchestration: { state: OrchestrationState }
  }
}
