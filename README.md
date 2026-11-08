# ralphish

A pi extension: a goal-driven **Ralph loop** with a human-sign-off planning
workshop, a built-in **loop-scoped auto-continue**, and an
**evaluator-backed emergency reset**. Designed to keep long, unsupervised
coding-agent sessions on-goal instead of drifting or flailing through repeated
compactions.

The loop is a **context invariant, not a state machine.** Once the plan exists,
every turn injects the goal card into the system prompt, and every goal
transition resets the context. So Ctrl-C → ask a question → "continue" just
works — there is no `/status` to babysit.

## How you use it

The normal flow is: plan with the agent, approve, walk away.

```text
/ralphish plan [topic]
```

This claims a loop directory and, in the TUI, **prefills the editor** with the
workshop kickoff. Nothing runs until you press Enter — edit the kickoff first
if you like: add your own context, constraints, or point the agent at an
existing plan/spec with `@path/to/plan.md`. Pressing Enter opens the workshop:
the agent asks focused questions instead of surveying the codebase, and as the
conversation converges it drafts the plan files under
`.ralphish/<loop-name>/PLAN/`.

You can also just discuss with the agent and refine the plan files yourself —
they are ordinary markdown. When the plan looks right:

```text
/ralphish approve
```

`approve` freezes the plan, takes a snapshot, and starts the loop with a
**boundary reset**: the planning conversation is discarded and the first task
starts with a fresh context that contains only the goal card. From then on the
agent works task by task; each `goal_update` marks the current task and resets
the context to the card for the next one.

While the loop runs, the footer shows live progress:

```text
⟳ hungry-einstein · 3/7 · Fix the linker
```

When the last task is transitioned, the footer becomes
`✓ hungry-einstein · 7/7 complete` and the loop returns to idle.
`/ralphish abort` ends a run early ("error out permanently").
`/ralphish reject` cancels planning and returns to normal chat (removing the
claimed directory if nothing was drafted).

## Where the state lives

There is **no plan parser** and **no goal.md serializer**. The plan is a
directory of files; task status is a **filename suffix**, and the current task
is the lowest-numbered `taskNN.md` with no `.{done,fail,skip}` suffix —
derivable by anyone with `ls`, surviving compaction/crash with nothing to get
out of sync. `goal_update` transitions are atomic `fs.rename`s.

```text
./.ralphish/<loop-name>/
  PLAN/
    goal.md           over-arching goal (prose; frozen at approve)
    context.md        project summary / non-functional requirements (prose)
    taskNN.md         a pending task (free-form markdown body)
    taskNN.done.md    …after goal_update(done)   (renamed from taskNN.md)
    taskNN.fail.md    …after goal_update(fail)
    taskNN.skip.md    …after goal_update(skip)
    log.md            append-only audit trail (extension-maintained)
  index               alternate git index for the snapshot chain (see below)
  session-id          the pi session that is / last was running the loop
```

To see how a loop is doing, just look at the directory:

```sh
ls .ralphish/*/PLAN/            # pending vs. done/fail/skip task files
tail .ralphish/<loop>/PLAN/log.md   # every transition, with timestamps
```

`.ralphish/` is kept out of git via `.git/info/exclude` (added by the
extension), so it never shows up in `git status` or in the snapshot chain.

A task file is free-form markdown the agent reads wholesale, e.g.:

```markdown
# Move files into ralphish.ext/

Move the shippable package files.

## verify
test -d ralphish.ext && for f in package.json tsconfig.json; do test -f ralphish.ext/$f || exit 1; done
```

Number tasks sequentially with zero-padding (`task01`, `task02`, `task03`,
…). Order is frozen at approve; to insert a step during planning, just renumber
the files (the plan dir is fully writable until approve). Any `task\d+\.md` is
accepted and sorted numerically (`task2.md` sorts before `task10.md`); the
LLM's stem is preserved on rename (`task1.md` → `task1.done.md`).

## Commands

```text
/ralphish plan [topic]   workshop: claim a loop dir, prefill the kickoff prompt
                         (TUI — you press Enter to open it), discuss, draft PLAN/
/ralphish approve        freeze the plan; start the loop (boundary reset)
/ralphish reject         cancel planning; back to normal chat
/ralphish resume [name]  resume an earlier loop (picker, most recent first)
/ralphish revert [sha]   one-way revert to an event snapshot (picker; re-arms
                         affected tasks, drops later chain commits)
/ralphish abort          abort a running loop ("error out permanently")

goal_update(status, note[, task])   mark a task done/fail/skip → reset to next

footer status             ⟳ hungry-einstein · 3/7 · Fix the linker  (live while
                          a loop runs; ✓ … once it completes)
```

Slash commands are human-only (the LLM cannot invoke them); `goal_update` is
the one tool the LLM uses, and it is only active while a loop is running. It
operates on the **current** task (lowest pending) by default; the optional
`task` selects a specific number. `status` is `done` | `fail` | `skip` — the
filename suffix verbatim.

## Loop names & the status line

Every loop gets a docker-style name — `hungry-einstein` — and the name *is*
the folder: `./.ralphish/<loop-name>/`. The name is claimed at `/ralphish
plan`: a candidate is generated and `mkdir`'d, so two loops can never share a
directory even if two pi processes plan at the same time (on a collision a new
name is generated and retried). `approve` allocates nothing — the loop simply
starts in the directory the workshop claimed. The `session-id` file records
which pi session is (or last was) running the loop, and is rewritten whenever
the loop is resumed elsewhere.

The footer line shows current task number / total tasks / current task title.
It updates on every `goal_update` transition and survives a pi restart. On
completion it becomes `✓ hungry-einstein · 7/7 complete`; `/ralphish abort`
frees the footer. The name also leads the resume-picker labels and the resume
argument, so loops are recognizable at a glance. Names are purely cosmetic —
agents never rely on them.

## Resuming an earlier loop

`/ralphish resume [loop-name]` continues a loop whose plan lives in
`./.ralphish/<loop-name>/PLAN/` — after a crash, a killed terminal, or an
abort. It lists every loop that still has pending tasks, most recent activity
first, and **re-points the current session at the loop's directory**: nothing
is copied, nothing is archived, and the `session-id` file is updated so the
loop's home always records its current runner. The loop then starts exactly
like `approve` (boundary reset to the goal card), and the snapshot chain is
*adopted*, not started fresh — see below.

- No argument in the TUI/RPC: a picker —
  `hungry-einstein · 1/2 pending · 2025-11-04 09:12 · Fix the build`.
  With an argument the loop name is used directly (the only form in
  print/JSON mode); a unique prefix is accepted. Tab-completion offers names
  with progress.
- Finished loops (zero pending tasks) are never listed. A session runs one
  loop at a time; re-pointing it from one loop to another is fine — the
  previous loop is left where it is and stays resumable. If two live sessions
  resume the same loop at once they race; the picker labels a recently-active
  loop `(active elsewhere?)` as a hint.
- Abandoned drafts (a loop with pending tasks that was never resumed) stay
  listed indefinitely — the directory *is* the loop, so there is nothing to
  clean up.

## The private snapshot chain

Each loop keeps its own **private git history** in a ref outside your branch:

```text
refs/ralphish/<loop-name>
```

It is written with plumbing (`git add -A` → `write-tree` → `commit-tree` →
`update-ref`) and an **alternate index** (`.ralphish/<loop-name>/index`), so
your `HEAD`, current branch, and staging area are never touched. `.ralphish/`
is excluded from git, so the chain records **code only, never the plan**.

One commit per **major event** — not per turn — so it is both a compact
timeline of the loop and cheap to write:

| event                                   | commit message                              |
| --------------------------------------- | ------------------------------------------- |
| loop start (`/ralphish approve`)        | `loop: commenced`                           |
| task transition (`goal_update`)         | `task/done: <note>` / `task/fail:` / `task/skip:` |
| mid-task compaction (auto / manual)     | `compact: auto #k` / `compact: manual`      |
| loop resumed                            | `loop: resumed from <id8>`                  |
| loop complete (all tasks done)          | `loop: complete`                            |
| loop aborted / evaluator reports stuck  | `loop: aborted` / `loop: aborted (stuck)`   |
| `/ralphish revert`                      | `revert: to <sha8> — dropped N, re-armed M` |

Inspect it with ordinary git:

```sh
git log refs/ralphish/<loop-name>
git show refs/ralphish/<loop-name>~1 --stat
```

The chain has two consumers. It is the **evidence** for the emergency
evaluator (a diffstat + commit list since the last reset, so the evaluator can
judge done/fail/stuck from what changed rather than from the agent's
self-report), and it is what `/ralphish revert` restores from. A loop keeps
**one continuous chain across resumes**: resuming adopts the existing chain
head and appends to it, so a resumed loop can be reverted through its entire
history.

## `/ralphish revert` — one-way rewind

`/ralphish revert` shows the loop's event snapshots (picker, most recent
first, icon per event type; or `/ralphish revert <sha>` by prefix — TAB
completes over the chain) and rewinds the loop to the chosen one.

It is a **full one-way revert**:

- the code tree is restored to that commit (files added after it are deleted;
  untracked files the chain never committed are left alone),
- tasks transitioned after it are **re-armed** (`taskNN.done.md` →
  `taskNN.md`, dated via `log.md` vs. the commit date),
- the chain ref itself moves back — later commits are dropped from the log
  for good (no undo). A `revert:` marker commit lands on top so the timeline
  records the revert,
- if pending tasks remain the loop re-enters immediately at the first one
  (boundary reset); otherwise it stays idle.

Guards: idle only (`/ralphish abort` first), and the session must be attached
to a loop that has a snapshot chain.

## Planning discipline (context is precious)

`/ralphish plan` does **not** start an agent turn. In the TUI it prefills the
editor with the workshop kickoff and returns control to you: review it, edit
it, add your own context (including `@path/to/spec.md` references), then press
Enter to open the workshop. (In rpc/json/print mode it sends the kickoff
directly. `/ralphish reject` clears the prefill if it is still sitting
unedited in the editor.)

The kickoff — plus a short reminder injected into the system prompt on *every*
turn while planning is active (the same context-invariant trick as the goal
card) — instructs the agent to:

- **talk first**: ask focused questions and wait for answers; no file reads
  before you have replied;
- **not survey the codebase**: no reading files "to get oriented", no
  code-style / comment-style / API-usage studies — you know the repo and will
  say what matters; the agent reads only files you point it at;
- **not implement** anything;
- **distill, not hoard**: at approve the whole planning conversation is wiped
  (boundary reset) and the loop starts with a fresh agent that sees only the
  plan files — anything the agent read during planning is *lost unless it
  landed in the plan*. That is why `context.md` exists: it is the only project
  context that survives.

This keeps planning context-cheap, which matters because planning is exactly
the kind of "big leap" that otherwise eats a context window — the one thing a
Ralph loop is supposed to protect you from.

## Off-limits while running

- **planning**: `./.ralphish/<loop-name>/` is fully writable (the LLM drafts
  the plan files).
- **running** (after approve): the **whole** `./.ralphish/<loop-name>/` is
  off-limits to the LLM's **mutating** tools — `write`, `edit`, and `bash`
  referencing the dir. `read`/`ls`/`grep`/`find` stay allowed so the agent can
  inspect the plan after a reset. Only `goal_update` (an extension-internal
  `fs.rename`) changes task status.

## Auto-continue (built-in, loop-scoped)

This extension brings its **own** post-compaction continuation, so it is
standalone — it does not require a separate `auto-continue` extension.

The continuation is active **only while a ralph loop is running**
(`state.mode === "running"`):

| situation                                          | behavior                       |
| -------------------------------------------------- | ------------------------------ |
| running + Ralph reset (boundary or emergency)      | goal-card continuation         |
| running + ordinary `manual`/`threshold` compaction | short "keep going" nudge       |
| **not** running + any compaction                   | **nothing** (completely inert) |
| overflow recovery (`willRetry`)                    | nothing (pi auto-retries)      |

When the goal is reached (last task transitioned) or the loop is aborted, the
mode returns to `idle` and auto-continue goes inert — so normal interactive
`/compact` outside a loop is never hijacked.

**Coexistence with a global auto-continue extension:** if you also run a
separate auto-continue extension, it will double-fire during a loop. Either
uninstall it, or add this guard to its `session_compact` handler so it defers
to Ralph resets:

```ts
if (event.fromExtension && (event.compactionEntry?.details as any)?.ralph) return;
```

## The Ralph reset (two tiers)

A Ralph reset is a custom compaction whose summary is the canonical **goal
card** and whose cut point discards everything back to the latest user
message. Module state survives (compaction does not rebind extensions).

1. **Boundary reset** — `goal_update` → `agent_settled` →
   `ctx.compact({ customInstructions: "ralph-reset" })`. Cheap, deterministic.
2. **Emergency reset** — after `MAX_AUTO_COMPACTIONS` (3) ordinary threshold
   compactions without a goal transition, the next threshold compaction runs
   an **LLM evaluation** over the recent transcript + the snapshot diff since
   the last reset, reconciles `goal.md` from that *evidence* (not the agent's
   self-report), and resets with the reconciled card. If the evaluator reports
   the agent is stuck with zero completions, the loop ends. Any evaluator
   failure falls back to a deterministic goal-card reset.

The canonical goal card (used verbatim as the reset summary and the per-turn
system-prompt injection) is assembled by reading the plan dir — no parsing:

```text
## Loop          hungry-einstein · task 3/7
## Goal           <contents of goal.md>
## Context         <contents of context.md>
## Last transition <last line of log.md>
## Current task   <contents of the current taskNN.md, read wholesale>
## Remaining      - task01.done.md   (the raw `ls` of PLAN/ — suffixes show status)
                 - task02.md        (the first unsuffixed one is current)
                 - task03.md
## Tools          Mark the current task done/fail/skip with goal_update(status, note[, task]).
```

## Install, build, verify

Install as a pi package from a local checkout:

```sh
pi install ./ralphish
```

`ralphish.ts` is the whole extension; there is no build step. pi loads it
directly via its `pi.extensions` entry in `package.json`.

To develop and run the tests:

```sh
npm install
npx tsc --noEmit                                     # type-check (no emit)
node --experimental-strip-types test/resume.test.ts  # resume/plan/status/chain (mock git)
node --experimental-strip-types test/revert.test.ts  # revert (real git repo)
```

Runtime peers: `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`,
`typebox`. The emergency evaluator uses `complete` from
`@earendil-works/pi-ai/compat` and the session's current model + credentials.

## Status

Compiles clean (`tsc --noEmit`); loop-name claim at plan, resume re-pointing,
footer status, `goal_update` completion, and the event-based snapshot chain
are covered by `test/resume.test.ts` (mock ExtensionAPI); `/ralphish revert` —
picker, one-way rewind, full-tree restore, task re-arm — is covered by
`test/revert.test.ts`, which runs against a **real git repository**. Not yet
exercised end-to-end inside a live pi session.
