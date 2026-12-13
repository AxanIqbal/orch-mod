# orchestration — lead/subagent Orchestration Mode

Global: every hook and command runs in any session root, on any project and platform (macOS, Linux, Windows). Home and temp directories (for example `/home/dev` and `/tmp`, or `C:\Users\dev` on Windows) come from the runtime environment (`HOME`, else `USERPROFILE`; `TMPDIR`, `TEMP`, `TMP`), never a hardcoded path.

## Install

Requires Claude Code 2.1.275 or later.

```
/plugin install orchestration --marketplace AxanIqbal/orch-mod
```

## Enforcement

`/orch off` lifts every refusal below (routing and the preamble stay on).

- Lead edit block: the lead's `Edit`, `Write` and `NotebookEdit` are refused outside `~/.claude/`, the OS temp dirs, `/tmp`, `.omo/`, `plans/` and Markdown docs, superpowers specs and plans included. Backslash paths are normalized before matching. `/lead-inline` unlocks the lead until the current main turn completes, for a trivial one-line fix.
- Commit after review: a lead `git commit` is refused with `N subagent result(s) not reviewed — run git diff first` while unreviewed results remain; a lead `git diff` or `git show` clears the count. Read-only agent types leave nothing to review.
- No nested delegation: `Agent` inside a subagent is refused.
- Dangerous shell commands: `pkill -f`, `killall` are refused for everyone; `git stash` for subagents.
- Code-hunt counter: the status line warns once the lead has read past 8 files in a turn.

Every subagent prompt gets a preamble that marks it a subagent, forbids nesting, `pkill -f`/`killall` and `git stash`, and says that when the repo has a `.codegraph/` directory it should locate code with `codegraph explore` first.

## Commands

- `/orch` — counters, routing table, and a `scope: global` line; `/orch on|off` toggles enforcement; `/orch stats` shows subagent run stats.
- `/lead-inline` — see above.

## Model and effort routing

An explicit model or effort on the Agent call wins, except that code review always runs on opus; fork and ocx-* spawns are left untouched. Workflow spawns are not rewritten.

When the working parent model is OCX or GPT, routing does not inject Anthropic model aliases: those aliases may be unsupported by the parent's account. Only default general-purpose or claude dispatches may switch to the corresponding OCX type observed as offered by the engine: automatic opus routes use ocx-gpt-6-astra, sonnet uses ocx-gpt-6-1-sol, and haiku uses ocx-gpt-6-luna. No unrelated OCX type substitutes for a missing mapped candidate; the original type inherits the working parent's model instead. Explicit specialized agent types stay the same and inherit the working parent's model, because the API cannot retrieve and wrap their full prompt/tools definition while substituting a pinned OCX agent. An explicit model override still wins even on an OCX/GPT parent.

Availability is observed through agent.offer, not running-agent listings or a hardcoded roster. The API exposes no model-entitlement check, so this is proactive provider-aware routing, not an automatic retry of a failed or already-started agent. Offered definitions are cleared on session start; a hidden definition is removed when observed. Mapped OCX fallback uses its agent's own model but preserves the original route's effort (haiku low → luna low, sonnet medium → sol medium, opus medium → astra medium), including review/security escalation and explicit effort overrides; inherited fallback leaves the parent's effort unchanged. The toast names any type substitution.

The model comes from the first rule that matches: review, then an explicit model, then agent type, then keywords in the description and then the head of the prompt, then the default.

- Review: any agent type whose name contains review or auditor, or a description saying review, reviewing, re-review or code review, goes to opus even over an explicit model; haiku search types are exempt, and only the description is read because implementer prompts mention review in passing.
- Types: Explore, the investigator, builder and claude-code-guide types go to haiku; Plan goes to opus.
- Keywords, checked in order: architecture, system design, final review, whole-branch, security audit, risky go to opus; implement, fix, refactor, migrate, integrate, debug go to sonnet; search, find, locate, map, summarize, rename, typo go to haiku.
- Default is sonnet.

Effort follows the routed model: haiku low, sonnet medium, opus medium. Review or audit wording no longer raises effort; only security audit or security review raises opus to xhigh. High is set explicitly on the Agent call for critical work.

Effort is applied on each model request of the subagent, and only where that request already carries an effort field, so a model without effort support gets none.

The agent list label is `[model·effort] description`.

`/orch stats` groups completed turns by model·effort and shows runs, median duration, average output tokens, total tokens and follow-up turns, plus the last 10 turns. Rows live in the plugin store under the agent-stats key, capped at 1000.

## Verification and release

Run `claude plugin validate <mod-folder>`, `claude plugin test <mod-folder>` and `tsc -p <mod-folder>`. A large regenerated MCP tool registry can trigger TypeScript error TS2589 at tool-call sites, including with unchanged source; report that as a failed typecheck, never suppress it or replace generated declarations to pass.

Choose a license before directory submission, and exclude OS metadata such as `.DS_Store` from release packages.
