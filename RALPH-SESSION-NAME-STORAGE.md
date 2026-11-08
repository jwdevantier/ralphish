# Loop-name storage — the loop name becomes the folder ID

Status: **implemented** — chain key = Option A (`refs/ralphish/<loop-name>`),
T8 included. Landed in `835566e` (core plumbing + tests) together with this
doc and the README/design-doc updates; all tasks below are complete.

## Context: what a ralph loop is

A ralph loop drives an agent over a plan/task list:

- given a plan/tasklist, run in a loop;
- each iteration, the agent takes the current task and works on it, marking it
  complete when finished (which ends the loop);
- on compaction (or a similar event), deliberately reset the state entirely —
  a way of fighting agents going down rabbit holes, *and* fighting context rot
  (models perform worse as context exceeds ~50% of the advertised window).

The loop is a *context invariant*, and **the filesystem is the state**: the
plan is a directory of files, task status is a filename suffix, and everything
a cold agent needs fits in a goal card read from that directory. The loop must
therefore be self-contained, resumable across crashes/sessions, and isolated
from everything else.

## Motivation for this change

Today a loop lives in `.ralphish/<pi-session-id>/` — keyed by the *session*,
not by the *loop*. The user asks that the generated loop name become the folder
ID: `.ralphish/<ralphish-loop-name>/`. Consequences:

1. **Two loops can never write to the same directory**, no matter which session
   runs them. The collision cleanup in `/ralphish plan` (git `3631c0f`,
   `clearPlanDir`) exists only because one session dir could hold the leftovers
   of an earlier loop — with one dir per loop, a fresh loop is by definition
   clean, and **that code can be removed**.
2. The identity files **invert**: today `.ralphish/<session-id>/name` records
   the loop's name; going forward `.ralphish/<loop-name>/session-id` records
   which pi session the loop is in. The `name` file disappears — the directory
   name *is* the name.
3. `/ralphish resume` stops *copying* a plan between session dirs (plus
   `ARCHIVED` bookkeeping). The loop's dir is its home for its whole life;
   resuming a loop is **re-pointing the session at it**.

## How it works today (baseline)

```
./.ralphish/<session-id>/
  PLAN/            the plan (goal.md, context.md, taskNN[.status].md, log.md)
  index            alternate git index for snapshot commits
  name             docker-style loop name ("hungry-einstein"), allocated at approve
  ARCHIVED         marker: this plan was resumed into another session
```

- `setSessionDir(ctx)` derives the dir from `ctx.sessionManager.getSessionId()`
  (at `session_start` and at the top of the command handler).
- The loop name is **allocated at `approve`** (`allocateLoopName` scans every
  dir's `name` file for uniqueness) and written to `<dir>/name`.
- `/ralphish plan` does `mkdir PLAN` → `clearPlanDir()` (remove leftover plan
  files from an earlier loop in the *same session*) → `mkdir PLAN` again.
- `/ralphish resume` copies `PLAN/` from the source session dir into the
  current session dir, writes the `name` file, marks the source `ARCHIVED`,
  and appends fork lines to both `log.md`s. It refuses if the current session
  already has a plan of its own.
- The snapshot chain is `refs/ralphish/<session-id>`; a resume starts a
  **fresh chain** in the new session, and `listChainCommits` walks back through
  predecessor sessions by matching the resume-root commit message
  (`loop: resumed from <id8>`, `RESUME_ROOT_RE`) against **dir names**
  (which today *are* session ids).

## Target layout

```
./.ralphish/<loop-name>/
  PLAN/            the plan (unchanged: goal.md, context.md, taskNN[.status].md, log.md)
  index            alternate git index for snapshot commits
  session-id       the pi session that is / last was running the loop
```

- **One dir per loop, for its whole life**, regardless of which session runs it.
- The directory name **is** the loop name; no `name` file.
- `session-id` is a one-line file (the pi session id + newline). Written at
  `plan`, rewritten at `resume`. It means "last session to run this loop", not
  an exclusive claim (a session that finishes/aborts loop A and resumes loop B
  re-points; A's `session-id` stays stale but harmless).
- **No `ARCHIVED` marker** — with one dir per loop there is no source copy to
  archive. The scanner keeps the existing `ARCHIVED` skip so legacy archives
  from the old layout stay hidden.

### Where the name is born

At **`/ralphish plan`** — the planning workshop needs a writable home before
the loop even starts, and the LLM drafts the plan files there. So the claim
happens when the workshop is armed, not at `approve`:

1. `generateLoopName()` → `adjective-person` (unchanged word lists).
2. **Atomic claim:** `fs.mkdir(.ralphish/<candidate>)` (non-recursive, under a
   pre-created `.ralphish/`). `EEXIST` → generate a new name and retry
   (≤ 40 tries); this is exactly the collision check the user described, done
   without a check-then-act race (two pi processes in one repo serialize on
   `mkdir`).
3. Fallback after 40 collisions: `<name>-<Date.now().toString(36)>`; if that
   also loses the race, fail with a clear error.
4. `mkdir PLAN/`, write `session-id`, set `state.name`, mode `planning`.

`/ralphish approve` no longer allocates anything; the name is already the dir.

### What dies

- `clearPlanDir()` and its call in `/ralphish plan` (explicit user ask).
- The `name` file: `readLoopName`/`writeLoopName` and all call sites
  (`refreshLoopStatus`, `buildGoalCard`, `listResumablePlans`, `approve`,
  `resume`). The name is `state.name` / `path.basename(sessionDir)`.
- In `resume`: the `fs.cp` plan copy, the "current session already contains a
  plan" refusal, the `ARCHIVED` marker write, the source `log.md` fork line,
  the `ownPlan` special case, and the `allocateLoopName` fallback for unnamed
  drafts.
- (With the ref-key flip, T5) the predecessor-chain walk: `RESUME_ROOT_RE`,
  the depth loop in `listChainCommits`.

### What changes shape

- **Session dir derivation:** `setSessionDir` becomes
  `sessionDir = state.name ? .ralphish/<state.name> : ""`. Consequence:
  `session_start` must **restore state first, then derive the dir** (today the
  order is reversed and only worked because the dir came from the session id).
  A fresh session with no loop has `sessionDir === ""` — every consumer
  already tolerates that, but the resume **tab-completion** must switch from
  `path.dirname(sessionDir)` to a `repoCwd`-based root or it would stop
  working in fresh sessions (regression watch).
- **`resume <session-id>` → `resume <loop-name>`** — the user-facing id is now
  the human-readable name (exact match, plus unique-prefix as a convenience;
  errors list the candidate names).
- **Picker label:** `name · x/y pending · when · title` + `(this session)` /
  `(active elsewhere?)` — the trailing session-id fragment goes; the two
  badges are decided from the `session-id` file vs the current session.
- **`state.name`** is set at plan time (comment on the `State` interface
  updates); it is already persisted in the custom entry, so nothing new needs
  persisting.
- **Off-limits guard, goal card, footer, compaction handlers:** structurally
  unchanged — they key off `sessionDir`, which now just points at the loop
  dir. The block-reason strings update (`./.ralphish/<session>/` →
  `./.ralphish/<loop>/`).

## The git snapshot chain key (decided: Option A)

The chain is `refs/ralphish/<id>`, where `id` is today the session id. Decision:
**key it by loop name — `refs/ralphish/<loop-name>` — one continuous chain per
loop.**

**Why** (the reviewer's question, resolved): the loop outlives sessions —
crash, `/new`, `resume`. Under session-keyed refs the loop's history is split
across one ref per session, and `listChainCommits` stitches them back together
by matching the resume-root commit's 8-hex session prefix against *directory
names* — which only works because today dirs are named by session id.
Name-keyed dirs break that stitching on arrival (and the stitching cannot be
dropped: revert must reach marks from *before* the resume, and the evaluator
diff can span it). Under A, the resumed session simply adopts the chain's head
(`git rev-parse`) and appends; the walk machinery is deleted and the ref's
lifecycle matches the loop's. Legacy session-keyed refs left in `.git` stay
readable forensically.
- `snapshot()` derives the ref from `path.basename(sessionDir)` — the revert
  completion call site already passes exactly that, so it upgrades for free.
- On resume, the session **adopts** the existing chain: `state.prevCommit =
  git rev-parse refs/ralphish/<name>` (catch → null for chains that don't
  exist yet, e.g. loops that were never approved), then the resume commit
  appends instead of rooting a fresh chain.
- The whole predecessor-walk machinery (`RESUME_ROOT_RE`, depth loop, dir-name
  prefix matching — which breaks under name-keyed dirs anyway) **goes away**;
  `listChainCommits` reads one ref. `/ralphish revert` on a resumed loop then
  reaches the loop's entire history without lineage walking.
- Resume commit message stays `loop: resumed from <prev-session-id8>`
  (informational; the session id is no longer load-bearing).
- Cost: flips the documented "one chain per session, resume = fresh chain"
  design in `RALPHISH-DESIGN-COMMIT-REVAMP.md` (that doc gets a compat note).

**B (rejected)** would keep `refs/ralphish/<session-id>`: cross-session revert
would then need a session *lineage file* in the loop dir (appended at each
resume) plus a reworked walk reading that file instead of matching dir names.
More moving parts for the same end result.

## Behavior changes to be aware of

- **Abandoned drafts stay on disk.** A loop that was planned but never
  approved (or rejected) keeps its named dir. With `clearPlanDir` gone, a
  second `/ralphish plan` in the same session no longer wipes the first draft —
  a deliberate data-loss fix. Cleanup is `rm -rf .ralphish/<name>`, or
  `/ralphish reject` removes the claimed dir automatically *if nothing was
  drafted into it* (T8 — included per reviewer).
- **Two loops in one session** is still impossible (one module state); a
  session may re-point from a finished/aborted loop to a different one.
- **Two live sessions resuming the same loop** is the same race as today
  (today: both copy; now: both re-point). The `(active elsewhere?)` label
  (recent activity + foreign session id) is the warning.
- **Pre-upgrade loops** (UUID dir + `name` file) are listed under their UUID
  and resume in place with the UUID as their name. Migration (renaming the dir
  to the recorded name) is **out of scope** — noted here so it can be a
  follow-up.
- **Pre-upgrade planning state** (restored with `name: ""`) cannot be
  approved: `approve` fails with a clear "start over with /ralphish plan"
  message.
- If the user deletes `.ralphish/<loop>/` out from under a running loop, the
  goal card falls back to the cached goal string (existing behavior for any
  missing plan dir) — no special handling.

## Task list (proposed order)

- [x] **T1. Flip the identity (core plumbing, `ralphish.ts`)**
  - `setSessionDir`: derive from `state.name` (empty → `""`); update comments.
  - `session_start`: reorder to `restoreFromEntries` → `setSessionDir` →
    `ensureGitIgnore` → `refreshLoopStatus`.
  - New `session-id` file: `sessionFile()` path helper, read
    (first line, trimmed, `""` on missing) and write helpers.
  - Delete `readLoopName` / `writeLoopName`; replace call sites with
    `state.name` / `path.basename(sessionDir)`.
  - `allocateLoopName(root)` → `claimLoopName(root)`: mkdir the root
    (recursive), then generate → atomic non-recursive `mkdir` of
    `.ralphish/<candidate>`; `EEXIST` → retry ≤ 40; fallback
    `<name>-<timestamp36>`; throw on final failure.
- [x] **T2. `/ralphish plan`: claim at arm; no stale cleanup**
  - Delete `clearPlanDir()` + call + its comment.
  - Handler: (idle guard as today) → `claimLoopName` → `mkdir PLAN` → write
    `session-id` → `state.name` → `setSessionDir` again → mode `planning` →
    `persist`. Kickoff text unchanged (it embeds `planDir()`).
- [x] **T3. `/ralphish approve`: stop allocating**
  - Remove `allocateLoopName`/`writeLoopName`; `state.name` is already set.
  - Defensive: `state.name === ""` (pre-upgrade planning state) → clear error.
  - Rewrite `session-id` (defensive no-op in practice).
- [x] **T4. `/ralphish resume`: re-point, don't copy**
  - `ResumablePlan`: `loopName` (dir name) + `sessionId` (from `session-id`
    file, `""` if absent); drop the `name` field and its read; keep the
    `ARCHIVED` skip for legacy dirs.
  - Argument: exact loop-name match → unique prefix → error listing names.
  - Delete: `fs.cp`, destination-empty check, `ARCHIVED` write, source-log
    fork line, `ownPlan` branch.
  - Add: read previous `session-id` → overwrite with current; log line
    `loop resumed in session <cur> (from <prev>)`; set `state.name` →
    `setSessionDir`; adopt chain head (T5); mode `running`; snapshot
    `loop: resumed from <prev8>` (or `loop: resumed`); `persist`;
    `refreshLoopStatus`; `triggerReset`.
  - `resumeLabel`: drop the UUID tail; `(this session)` / `(active elsewhere?)`
    from the `session-id` file.
  - Completions: value = loop name; filter on `loopName`; **switch the root
    from `path.dirname(sessionDir)` to `path.join(repoCwd, ".ralphish")`** so
    fresh sessions still get candidates.
- [x] **T5. Snapshot chain keyed by loop name (decided)**
  - `snapshot()`: ref = `refs/ralphish/<basename(sessionDir)>`.
  - `resume`: `state.prevCommit = git rev-parse <ref>` (catch → null) instead
    of resetting to null; `lastResetCommit` follows as today.
  - `listChainCommits`: single chain — delete `RESUME_ROOT_RE` + walk loop;
    rename the `sessionId` parameter to `loopName`; consider raising
    `--max-count` (chains now span resumes).
  - `RALPHISH-DESIGN-COMMIT-REVAMP.md`: compat note that the ref key flipped
    and resume appends to the loop's chain.
- [x] **T6. Guard + string cleanup**
  - Off-limits block reasons and the `session_before_compact` fallback card:
    `./.ralphish/<session>/` → `./.ralphish/<loop>/`; comments.
- [x] **T7. Tests**
  - `test/resume.test.ts`: fixtures under loop-name dirs (drop `name` files,
    add `session-id` files); resume by name; assert `session-id` rewritten,
    no `ARCHIVED` write, no copy semantics (the plan dir *is* the source);
    replacement for the old "refuse to clobber" test → re-pointing to a
    different loop is allowed; loop-name-keyed ref in `execCalls`; assert a
    `rev-parse` adoption call on resume; `(this session)` label.
  - **New:** plan → approve flow: name claimed, dir + `session-id` created,
    `state.name` persisted, `loop: commenced` commit, footer live; collision
    case by stubbing `Math.random` to a deterministic candidate whose dir
    pre-exists (expect a different name / the timestamped fallback).
  - `test/revert.test.ts`: fixture dir = loop name; ref =
    `refs/ralphish/<name>`; `resume <name>`; adjust the
    `loop: resumed from aaaaaaaa` message assertion (session id still recorded
   ); rest of the drill unchanged.
- [x] **T8. `/ralphish reject` cleanup** — if `PLAN/` is empty, remove the
  claimed dir (and say so); otherwise leave the draft in place.
- [x] **T9. Docs**
  - `ralphish.ts` header comment: layout, name/`session-id` inversion,
    `ARCHIVED` removed, claim-at-plan, ref key.
  - `README.md`: layout section, "Loop names & the status line" (allocated at
    plan, dir name *is* the name, stored in no file), the resume section
    (re-point, no archive, name arg), off-limits paths, the event table + ref
    key, goal-card example, "Resuming an earlier loop" rewrite.
  - Mark tasks done here.

## What does not change

- `goal_update` (transitions, rename semantics, completion flow), the goal
  card format, the two-tier reset, the emergency evaluator, the auto-continue
  table, `ensureGitIgnore`, the footer, the compaction handlers, and all of
  `/ralphish revert`'s mechanics (tree restore, task re-arm, one-way ref
  rewind) — only the ref key and the dir key they operate on change.

## Verification

```sh
npx tsc --noEmit
node --experimental-strip-types test/resume.test.ts
node --experimental-strip-types test/revert.test.ts
```

Manual E2E in a live pi session:

1. `/ralphish plan` → check `.ralphish/<name>/` + `session-id` exist, `PLAN/`
   writable; footer/`git status` clean (`.git/info/exclude` already in place).
2. draft → `/ralphish approve` → loop runs; goal card + footer show the name.
3. kill pi → `/new` → `/ralphish resume <name>` (picker + arg + tab) → loop
   continues in the same dir; `session-id` updated; `git log
   refs/ralphish/<name>` shows one continuous chain incl. the resume commit.
4. `/ralphish revert` reaches pre-resume history in one picker.
5. finish → `✓ <name> · N/N complete`; a second `/ralphish plan` in the same
   session claims a fresh dir (no clobber, no stale files).
