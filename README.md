# ralphish

![ralphish demo](demo/ralphish-plan.gif)

## Summary
A pi extension for goal-driven Ralph loops. It provides a planning workshop,
loop-scoped auto-continue, and an evaluator-backed emergency reset for long,
unsupervised coding sessions.

Once approved, the plan is injected into every turn as a goal card, and each
task transition resets the context. The loop does not depend on conversation
state: you can press Ctrl-C, ask a question, then say "continue" without a
separate status command.

## Usage

```text
/ralphish plan [topic]
```

In the TUI, this claims a loop directory and prefills the editor with the
workshop prompt. Review or edit it before pressing Enter; you can add context,
constraints, or references such as `@path/to/plan.md`. The workshop then asks
questions and drafts plan files in `.ralphish/<loop-name>/PLAN/`. You can also
edit these Markdown files directly.

When the plan is ready:

```text
/ralphish approve
```

This freezes the plan, creates a snapshot, and starts the first task with a
fresh context containing the goal card. Each `goal_update` marks the current
task and resets the context for the next one.

The footer shows progress while the loop runs:

```text
⟳ hungry-einstein · 3/7 · Fix the linker
```

After the last transition it shows `✓ hungry-einstein · 7/7 complete` and the
loop becomes idle. Use `/ralphish abort` to end a run, or `/ralphish reject`
to cancel planning and return to normal chat. Rejecting also removes the
claimed directory if no plan was drafted.

## State

The plan is a directory of Markdown files. Task status is stored in the
filename; the current task is the lowest-numbered `taskNN.md` without a
`.done`, `.fail`, or `.skip` suffix. There is no plan parser or serialized
runtime state to synchronize after compaction or a crash. `goal_update` uses
atomic `fs.rename` operations.

```text
./.ralphish/<loop-name>/
  PLAN/
    goal.md           over-arching goal (prose; frozen at approve)
    context.md        project summary / non-functional requirements (prose)
    taskNN.md         pending task (free-form markdown body)
    taskNN.done.md    after goal_update(done)
    taskNN.fail.md    after goal_update(fail)
    taskNN.skip.md    after goal_update(skip)
    log.md            append-only audit trail (extension-maintained)
  index               alternate git index for the snapshot chain
  session-id          pi session that is / last was running the loop
```

Inspect a loop directly:

```sh
ls .ralphish/*/PLAN/               # pending and done/fail/skip tasks
tail .ralphish/<loop>/PLAN/log.md  # timestamped transitions
```

The extension adds `.ralphish/` to `.git/info/exclude`, keeping it out of
`git status` and snapshots.

Example task:

```markdown
# Move files into ralphish.ext/

Move the shippable package files.

## verify
test -d ralphish.ext && for f in package.json tsconfig.json; do test -f ralphish.ext/$f || exit 1; done
```

Use sequential, zero-padded names (`task01`, `task02`, `task03`, …). Task order
is frozen at approval; renumber files to change it during planning. Any
`task\d+\.md` name is accepted and sorted numerically, so `task2.md` precedes
`task10.md`. Transitions preserve the original stem: `task1.md` becomes
`task1.done.md`.

## Commands

```text
/ralphish plan [topic]   claim a loop dir and open a planning workshop
                         (prefills the TUI editor; Enter starts the workshop)
/ralphish approve        freeze the plan and start the loop with a reset
/ralphish reject         cancel planning and return to normal chat
/ralphish resume [name]  resume an earlier loop (picker, most recent first)
/ralphish revert [sha]   revert to an event snapshot (picker); re-arm affected
                         tasks and drop later chain commits
/ralphish abort          abort a running loop

goal_update(status, note[, task])   mark a task done/fail/skip and reset

footer status            ⟳ hungry-einstein · 3/7 · Fix the linker
                         ✓ hungry-einstein · 7/7 complete
```

Slash commands are available only to the user. `goal_update` is available only
to the agent while a loop is running. It updates the current task by default;
`task` selects a task number, and `status` is `done`, `fail`, or `skip`.

## Loop names and status

Each loop has a Docker-style name such as `hungry-einstein`, which is also its
directory name. `/ralphish plan` claims the name with `mkdir`, retrying on
collisions so concurrent pi processes cannot share a directory. `approve`
uses that existing directory.

`session-id` records the session running the loop, or the last one that did,
and changes when the loop is resumed elsewhere. The footer shows the current
task number, total, and title; it updates after each transition and survives a
pi restart. Completion changes it to `✓ … complete`; abort clears it. Names
also appear in resume labels and arguments. They are cosmetic and are not used
by the agent.

## Resuming

`/ralphish resume [loop-name]` continues a loop after a crash, killed terminal,
or abort. It lists loops with pending tasks by most recent activity, attaches
the current session to the selected directory, and updates `session-id`. No
files are copied or archived. The loop starts with the same boundary reset as
`approve` and adopts its existing snapshot chain.

- Without an argument, TUI/RPC shows a picker:
  `hungry-einstein · 1/2 pending · 2025-11-04 09:12 · Fix the build`.
  An argument selects a name directly and is required in print/JSON mode.
  Unique prefixes and Tab completion are supported.
- Finished loops are omitted. A session runs one loop at a time; attaching to
  another leaves the previous loop resumable. Concurrent sessions resuming the
  same loop race, so recently active loops are labeled `(active elsewhere?)`.
- Drafts with pending tasks remain listed indefinitely; their directories are
  their state, so no separate cleanup is needed.

## Snapshot chain

Each loop has a private git history at:

```text
refs/ralphish/<loop-name>
```

Snapshots use `git add -A`, `write-tree`, `commit-tree`, and `update-ref` with
the alternate index `.ralphish/<loop-name>/index`. They do not modify `HEAD`,
the current branch, or the staging area. Because `.ralphish/` is excluded,
snapshots contain code but not the plan.

`GIT_INDEX_FILE` names that alternate index only while those git calls run
and is removed again afterwards, so nothing else in the session, including
the agent's shell and the commits it makes itself, inherits an alternate
index. A value that was set before is put back unchanged.

Commits record major events rather than turns:

| event                                   | commit message                              |
| --------------------------------------- | ------------------------------------------- |
| loop start (`/ralphish approve`)        | `loop: commenced`                           |
| task transition (`goal_update`)         | `task/done: <note>` / `task/fail:` / `task/skip:` |
| mid-task compaction (auto / manual)     | `compact: auto #k` / `compact: manual`      |
| loop resumed                            | `loop: resumed from <id8>`                  |
| loop complete (all tasks done)          | `loop: complete`                            |
| loop aborted / evaluator reports stuck  | `loop: aborted` / `loop: aborted (stuck)`   |
| `/ralphish revert`                      | `revert: to <sha8> — dropped N, re-armed M` |

Use ordinary git commands to inspect the chain:

```sh
git log refs/ralphish/<loop-name>
git show refs/ralphish/<loop-name>~1 --stat
```

The emergency evaluator uses the diffstat and commits since the last reset as
evidence, and `/ralphish revert` restores these snapshots. Resuming appends to
the existing chain, preserving the full history for later reverts.

## Reverting

`/ralphish revert` opens a picker of event snapshots, most recent first, with
an icon for each event type. `/ralphish revert <sha>` accepts a prefix; Tab
completes snapshot SHAs.

A revert:

- restores the code tree to the selected commit, deleting files added later
  but leaving untracked files that were never committed;
- re-arms tasks transitioned after that commit (`taskNN.done.md` →
  `taskNN.md`), using `log.md` and commit dates to identify them;
- moves the chain ref back, permanently dropping later commits, then adds a
  `revert:` marker commit;
- resets into the first pending task, or stays idle if none remain.

The loop must be idle and attached to the session, and must have a snapshot
chain. Run `/ralphish abort` first if necessary.

## Planning workshop

As described above, `/ralphish plan` only prefills the editor in the TUI. In
RPC/JSON/print mode it sends the workshop prompt directly. `/ralphish reject`
clears an unedited prefill.

The prompt and a system reminder injected on every planning turn instruct the
agent to:

- ask focused questions and wait for answers before reading files;
- avoid codebase surveys, style studies, and general orientation reads; read
  only files you identify;
- make no implementation changes;
- put information that must survive planning into the plan files.

Approval discards the planning conversation. The execution agent sees only the
plan files, so `context.md` should contain the project context needed to carry
out the tasks. This limits the context spent on planning before the loop
starts.

## Permissions

During planning, the agent can write throughout `./.ralphish/<loop-name>/` to
draft the plan. While running, its `write`, `edit`, and `bash` tools cannot
modify that directory. It can still inspect the plan with `read`, `ls`,
`grep`, and `find`; only `goal_update` changes task status.

## Auto-continue

The extension includes post-compaction continuation and does not require a
separate auto-continue extension. It acts only while `state.mode ===
"running"`:

| situation                                   | behavior                   |
| ------------------------------------------- | -------------------------- |
| running + Ralph reset                       | goal-card continuation     |
| running + manual/threshold compaction       | short "keep going" nudge   |
| not running + any compaction                | nothing                    |
| overflow recovery (`willRetry`)             | nothing; pi auto-retries   |

Completion or abort returns the mode to `idle`, so ordinary `/compact` use is
unaffected.

A separate global auto-continue extension will also fire during a loop.
Uninstall it or add this guard to its `session_compact` handler:

```ts
if (event.fromExtension && (event.compactionEntry?.details as any)?.ralph) return;
```

## Ralph resets

A Ralph reset is a custom compaction whose summary is the goal card and whose
cut point discards everything back to the latest user message. Module state
survives because compaction does not rebind extensions.

1. Boundary reset: `goal_update` → `agent_settled` →
   `ctx.compact({ customInstructions: "ralph-reset" })`.
2. Emergency reset: after `MAX_AUTO_COMPACTIONS` (3) ordinary threshold
   compactions without a goal transition, the next one invokes an LLM
   evaluator with the recent transcript and snapshot diff. It reconciles
   `goal.md` from that evidence and resets with the updated card. If the
   evaluator reports no completions and a stuck agent, the loop ends. If
   evaluation fails, ralphish performs a normal goal-card reset.

The goal card is assembled directly from the plan directory and is used for
both reset summaries and per-turn system-prompt injection:

```text
## Loop          hungry-einstein · task 3/7
## Goal           <contents of goal.md>
## Context        <contents of context.md>
## Last transition <last line of log.md>
## Current task   <contents of the current taskNN.md, read wholesale>
## Remaining      - task01.done.md   (raw ls of PLAN/; suffixes show status)
                 - task02.md        (first unsuffixed task is current)
                 - task03.md
## Tools          Mark the current task done/fail/skip with goal_update(status, note[, task]).
```

## Install, build, verify

Install from a local checkout:

```sh
pi install ./ralphish
```

`ralphish.ts` is the complete extension and needs no build step. Pi loads it
through the `pi.extensions` entry in `package.json`.

For development:

```sh
npm install
npx tsc --noEmit                                     # type-check
node --experimental-strip-types test/resume.test.ts  # resume/plan/status/chain (mock git)
node --experimental-strip-types test/revert.test.ts  # revert (real git repo)
node --experimental-strip-types test/index.test.ts   # GIT_INDEX_FILE around snapshots (real git repo)
```

Runtime peers are `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`,
and `typebox`. The emergency evaluator uses `complete` from
`@earendil-works/pi-ai/compat` with the session's model and credentials.

## Status

`ralphish.ts` passes `tsc --noEmit`. `test/resume.test.ts` covers loop-name
claims, resume attachment, footer status, `goal_update` completion, and event
snapshots using a mock ExtensionAPI. `test/revert.test.ts` covers the picker,
rewind, tree restoration, and task re-arming in a real git repository.
`test/index.test.ts` covers the alternate index: it is unset again after
every snapshot, and a commit the agent makes between snapshots lands in the
repository's own index. The extension has not yet been exercised end-to-end
in a live pi session.
