# ralphish

A pi extension: a goal-driven **Ralph loop** with a human-sign-off planning
workshop, a built-in **loop-scoped auto-continue**, and an
**evaluator-backed emergency reset**. Designed to keep long, unsupervised
coding-agent sessions on-goal instead of drifting or flailing through repeated
compactions.

The full design rationale lives in [`dsv4p-session-mgmt.md`](../dsv4p-session-mgmt.md) §5.
The original sketch is [`training-wheels.md`](../training-wheels.md).

## The idea

The loop is a **context invariant, not a state machine.** Once the plan
exists, every turn injects the goal card into the system prompt, and every
goal transition resets the context. So Ctrl-C → ask a question → "continue"
just works — there is no `/status` to babysit.

## The plan = a directory (filesystem is the state)

There is **no plan parser** and **no goal.md serializer**. The plan is a
directory of files; task status is a **filename suffix**, and the current task
is the lowest-numbered `taskNN.md` with no `.{done,fail,skip}` suffix —
derivable by anyone with `ls`, surviving compaction/crash with nothing to get
out of sync. `goal_update` transitions are atomic `fs.rename`s.

```
./.ralphish/<loop-name>/PLAN/
  goal.md           over-arching goal (prose; frozen at approve)
  context.md        project summary / non-functional requirements (prose)
  taskNN.md         a pending task (free-form markdown body)
  taskNN.done.md     …after goal_update(done)   (renamed from taskNN.md)
  taskNN.fail.md     …after goal_update(fail)
  taskNN.skip.md     …after goal_update(skip)
  log.md            append-only audit trail (extension-maintained)

./.ralphish/<loop-name>/
  session-id        the pi session that is / last was running the loop
```

`.ralphish/` is kept out of git via `.git/info/exclude` (added by the
extension) so it never appears in `git status` or in the snapshot chain.

A task file is just free-form markdown the agent reads wholesale, e.g.:

```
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

## Surface

```
/ralphish plan [topic]   workshop: prefill the kickoff prompt (TUI — you press
                         Enter to open it), discuss, then draft PLAN/
/ralphish approve        freeze the plan; start the loop (boundary reset)
/ralphish reject         cancel planning; back to normal chat
/ralphish resume [name]  resume an earlier loop (picker, most recent first)
/ralphish revert [sha]   one-way revert to an event snapshot (picker; re-arms
                         affected tasks, drops later chain commits)
/ralphish abort          abort a running loop ("error out permanently")

goal_update(status, note[, task])   mark a task done/fail/skip → reset to next

footer status            ⟳ hungry-einstein · 3/7 · Fix the linker  (live while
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
directory even if two pi processes plan at the same time (on a collision a
new name is generated and retried). `approve` no longer allocates anything —
the loop just starts in the dir the workshop claimed. The `session-id` file
in the dir records which pi session is (or last was) running the loop, and is
rewritten whenever it is resumed elsewhere. While a loop
runs, the pi footer shows live progress via `ctx.ui.setStatus`:

    ⟳ hungry-einstein · 3/7 · Fix the linker

(current task number / total tasks / current task title). The line updates on
every `goal_update` transition and survives a pi restart. On completion it
becomes `✓ hungry-einstein · 7/7 complete`; `/ralphish abort` frees the
footer. The name also leads the resume-picker labels and the resume
argument, so loops are recognizable at a glance instead of by session-id
fragments. Names are purely cosmetic — agents never rely on them.

## Planning discipline (context is precious)

`/ralphish plan` does **not** start an agent turn. In the TUI it prefills the
editor with the workshop kickoff and returns control to you: review it, edit
it, add your own context, then press Enter to open the workshop. (In rpc/json /
print mode it sends the kickoff directly, as before. `/ralphish reject` clears
the prefill if it is still sitting unedited in the editor.)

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

## Resuming an earlier loop

`/ralphish resume [loop-name]` continues a loop whose plan lives in
`./.ralphish/<loop-name>/PLAN/` — after a crash, a killed terminal, or an
abort. It lists every loop that still has pending tasks, most recent
activity first, and **re-points the current session at the loop's dir**:
nothing is copied, nothing is archived, and the `session-id` file is updated
so the loop's home always records its current runner. The loop then starts
exactly like `approve` (boundary reset to the goal card), and the snapshot
chain is *adopted*, not started fresh: the loop keeps its one continuous
`refs/ralphish/<loop-name>` history across resumes, and the new session
appends to the existing chain head.

- No argument in the TUI/RPC: a picker —
  `hungry-einstein · 1/2 pending · 2025-11-04 09:12 · Fix the build`.
  With an argument the loop name is used directly (the only form in
  print/JSON mode); a unique prefix is accepted. Tab-completion offers names
  with progress.
- Loops with zero pending tasks (finished loops) are never listed. Legacy
  `ARCHIVED` markers from the pre-loop-name layout are still honored
  (hidden).
- A session may run one loop at a time; re-pointing it from one loop to
  another is fine (the previous loop is simply left where it is, still
  resumable). If two live sessions resume the same loop at once they race —
  the picker labels a recently-active loop `(active elsewhere?)` as a hint.
- Abandoned drafts (a loop with pending tasks that was simply never
  resumed) stay listed indefinitely — the dir *is* the loop, so there is
  nothing to clean up. `/ralphish reject` removes the claimed dir if the
  workshop never drafted anything.

## Off-limits

- **planning**: `./.ralphish/<loop-name>/` is fully writable (the LLM drafts the
  plan files).
- **running** (after approve): the **whole** `./.ralphish/<loop-name>/` is
  off-limits to the LLM's **mutating** tools — `write`, `edit`, and `bash`
  referencing the dir. `read`/`ls`/`grep`/`find` stay allowed so the agent can
  inspect the plan after a reset. Only `goal_update` (an extension-internal
  `fs.rename`) changes task status.

## Layout (internal)

```
./.ralphish/<loop-name>/
  PLAN/            the plan (see above)
  index            alternate git index for snapshot commits
  session-id       the pi session that is / last was running the loop
```

One commit per **major event** is written to `refs/ralphish/<loop-name>`
using a separate git index, so the user's `HEAD`, branch, and staging area
are never touched. One chain per loop, continuous across resumes (a resume
adopts the existing chain head instead of starting a new one). The chain is
used to produce evidence diffs for the
emergency evaluator, and doubles as a human-readable timeline of the loop
(full design: [`RALPHISH-DESIGN-COMMIT-REVAMP.md`](RALPHISH-DESIGN-COMMIT-REVAMP.md)).

| event                                   | commit message                              |
| --------------------------------------- | ------------------------------------------- |
| loop start (`/ralphish approve`)        | `loop: commenced`                           |
| task transition (`goal_update`)         | `task/done: <note>` / `task/fail:` / `task/skip:` |
| mid-task compaction (auto / manual)     | `compact: auto #k` / `compact: manual`      |
| loop resumed                            | `loop: resumed from <id8>`                  |
| loop complete (all tasks done)          | `loop: complete`                            |
| loop aborted / evaluator reports stuck  | `loop: aborted` / `loop: aborted (stuck)`   |
| `/ralphish revert`                       | `revert: to <sha8> — dropped N, re-armed M` |

`/ralphish revert` rewinds the loop to any event snapshot (picker, most
recent first, icons per event; or `/ralphish revert <sha>` by prefix — TAB
completes over the chain). It is a **full one-way revert**: the code tree is
restored to the chosen commit (files added after it are deleted), tasks
transitioned after it are **re-armed** (`taskNN.done.md` → `taskNN.md`, dated
via `log.md` vs the commit date), and the chain ref itself moves back — later
commits are dropped from the log for good (no undo). A `revert:` marker
commit lands on top so the timeline records it. If pending tasks remain the
loop re-enters immediately at the first one (boundary reset); otherwise it
stays idle. Guards: idle only (`/ralphish abort` first), and the session
must be attached to a loop that has a snapshot chain. Because the chain is
one continuous per loop, a resumed loop can revert through its entire
history, across resumes. Untracked files that were
never committed are left alone; anything the chain committed after the
target is deleted.

## Auto-continue (built-in, loop-scoped)

This extension brings its **own** post-compaction continuation, so it is
standalone — it does not require a separate `auto-continue` extension.

The continuation is active **only while a ralph loop is running**
(`state.mode === "running"`):

| situation                                        | behavior                         |
| ------------------------------------------------ | -------------------------------- |
| running + Ralph reset (boundary or emergency)    | goal-card continuation           |
| running + ordinary `manual`/`threshold` compaction | short "keep going" nudge       |
| **not** running + any compaction                 | **nothing** (completely inert)   |
| overflow recovery (`willRetry`)                  | nothing (pi auto-retries)        |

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

```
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

## Build / verify

```sh
cd ralphish.ext
npm install
npx tsc --noEmit                             # type-check (no emit)
node --experimental-strip-types test/resume.test.ts   # integration tests (mock git)
node --experimental-strip-types test/revert.test.ts   # revert tests (real git repo)
```

ralphish.ts is the whole extension; there is no build step. pi loads it
directly via its `pi.extensions` entry in `package.json`.

## Dependencies

Runtime peers: `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`,
`typebox`. The emergency evaluator uses `complete` from
`@earendil-works/pi-ai/compat` and the session's current model + credentials.

## Status

Compiles clean (`tsc --noEmit`); the loop-name claim at plan, resume
re-pointing, footer status, goal_update completion, and the event-based
snapshot chain are covered by `test/resume.test.ts` (mock ExtensionAPI);
`/ralphish revert` — picker, one-way rewind, full-tree restore, task re-arm —
is covered by `test/revert.test.ts`, which runs against a **real git
repository**. Not yet exercised end-to-end inside a live pi session.
