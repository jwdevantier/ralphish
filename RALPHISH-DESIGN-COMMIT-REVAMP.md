# Snapshot chain revamp — event commits + `/ralphish revert`

Status: design agreed 2026-09-03; **implemented** (same day; `/ralphish revert`
followed). Checklists below are complete.

> **Subsequent change — loop-keyed chains (2026-09-07).** The chain ref is now
> `refs/ralphish/<loop-name>` instead of `refs/ralphish/<session-id>`:
> the loop name is the `.ralphish/` dir id (claimed at `/ralphish plan`), so
> a loop has **one continuous chain across resumes** — resume adopts the
> existing chain head (`git rev-parse`) and appends to it, instead of starting
> a fresh chain and stitching the lineage through resume-root commits. The
> lineage-walk in `/ralphish revert` (parsing `loop resumed (from …)` roots)
> was removed along with it; everything else in this doc — the event table,
> the alternate-index plumbing, the revert mechanics, the evaluator
> evidence — is unchanged. Full rationale:
> [`RALPH-SESSION-NAME-STORAGE.md`](RALPH-SESSION-NAME-STORAGE.md).

## How the present system works

Ralphish keeps a private git chain per session, entirely with plumbing:

- ref: `refs/ralphish/<session-id>`, advanced via `git add -A` → `write-tree` →
  `commit-tree` → `update-ref`
- the user's `.git/index` is never touched — snapshots use an alternate index
  (`.ralphish/<session>/index` via `GIT_INDEX_FILE`)
- `.ralphish/` itself is in `.git/info/exclude`, so the chain contains **code
  only, never the plan**, and never shows in `git status`
- a resume starts a **fresh chain** (new session = new ref, root commit
  `loop resumed (from …)`); the loop's history spans all chained sessions

Commits today:

| event | commit today |
|---|---|
| every `turn_end` while running | `turn N` (per-turn snapshots) |
| `goal_update` task transition | `<agent's note>` (milestone) |
| `/ralphish approve` | `loop commenced` |
| `/ralphish resume` | `loop resumed (from <full session id>)` |

Consumers of the chain — exactly one is functional:

1. **Emergency evaluator evidence** (the only functional consumer):
   `snapshotDiffSummary(lastResetCommit, prevCommit)` — a commit-to-commit
   diffstat + commit list, capped at 12 KB — fed to the LLM evaluator when the
   emergency tier triggers (`MAX_AUTO_COMPACTIONS` reached without a task
   transition), so it can judge done/fail/stuck **from evidence, not
   self-report**.
2. Forensic audit (`git log refs/ralphish/<id>`).

Floundering **detection** is state-based and stays so: `state.autoCompactions`
counts threshold compactions since the last Ralph reset. No git involved.

### Empirical motivation (patient-yalow, `~/test/oqqmgr`)

- 4 chained sessions, **326 commits / 320 turn snapshots** in ~2h20m
- live chain: **40 of 51 commits have a tree identical to their parent** —
  ~80% of per-turn snapshots record nothing
- cost per turn: 4 git execs incl. a full-tree `add -A` rescan
- the evaluator's `=== commits ===` section is mostly `turn N` noise

## Proposal: event-tagged boundary commits

One commit per **major event**, message prefixed `type:` so a picker can parse
and annotate (color/icon) the event kind. `turn_end` handler is removed.

| event | commits today? | proposed message |
|---|---|---|
| loop start (`/ralphish approve`) | ✅ `loop commenced` | `loop: commenced` |
| task transition (`goal_update`) | ✅ note as message | `task/done: <note>` · `task/fail: …` · `task/skip: …` |
| loop resumed | ✅ chain root | `loop: resumed from <id8>` |
| **mid-task compaction** | ❌ | `compact: auto #k` (+ ` — evaluator armed` when the emergency tier fires) / `compact: manual` |
| loop complete (all tasks done) | ❌ | `loop: complete` |
| loop aborted (`/ralphish abort`) | ❌ | `loop: aborted` |
| evaluator declares stuck | ❌ | `loop: aborted (stuck)` |
| ~~per-turn~~ | 🗑 | — |

Expected volume: ~8–12 commits per loop (patient-yalow: 326 → ~12).

### Mechanics & ordering rules

1. **Threshold-compaction snapshots are mandatory, not cosmetic.** The
   evaluator diffs commit-to-commit; with per-turn gone, the current task's
   work lives only in the worktree. So the snapshot must happen in
   `session_before_compact` **before** the evaluator builds its evidence.
   "Snapshot on every threshold compaction" gives fresh evidence + the revert
   point in one line.
2. **Ralph resets never snapshot.** `session_before_compact` with our
   `customInstructions` must not commit (the preceding `goal_update` event just
   did). Its only job is the baseline move: `lastResetCommit = prevCommit`.
3. `#k` in `compact: auto #k` counts compactions **since the last Ralph
   reset** (`autoCompactions` is zeroed on reset) — i.e. flail count for the
   current task. The compact commits inside the eval window double as explicit
   floundering evidence for the evaluator.
4. **Empty boundary commits are kept deliberately.** A `task/skip` may change
   no code; the commit is still a chapter mark for the picker. At ~10/loop
   volume this is fine (dedup only mattered at 320/loop).
5. **Resume instead of exit.** No session-end hook: the resume root
   (`git add -A` over the main tree) lazily captures the previous session's
   final tree at the moment it matters, including any work after the last
   boundary. Crash-safe — a SIGKILLed session loses nothing because nothing
   needed writing at exit.
6. **Compatibility.** Message-format change only; chains are append-only.
   Future parsers (revert picker) must tolerate legacy entries: `turn N`,
   bare notes, unprefixed `loop commenced` → render with a neutral icon.

## `/ralphish revert` (implemented)

A picker **exactly like `/ralphish resume`**: `ctx.ui.select`, most recent
first, populated from `git log refs/ralphish/<id>` of the current session
**plus chained predecessor sessions** (the lineage is walked through resume
roots — `loop: resumed from <id8>` and the legacy `loop resumed (from …)` —
so a resumed loop can revert into its own earlier history).

- label: event type → icon (`task/done` ✓, `task/fail` ✗, `task/skip` ⤴,
  `compact` ⟳, `loop` ▶, `revert` ↩, unknown/legacy ·) + `<sha8>` (unique) +
  date; `/ralphish revert <sha>` works by prefix, TAB completes over the chain
- **one-way, confirmed**: the ref moves back to the target commit — later
  commits are dropped from the log for good (they become unreachable; no
  reflog is kept for `refs/ralphish/*`). A `revert: to <sha8> — dropped N,
  re-armed M` **marker commit** lands on top so the timeline records the
  revert. (This supersedes the earlier "pre-revert snapshot makes it undoable"
  idea — the user explicitly wants a full one-way revert.)
- restore is a **full-tree restore** via the alt index: `git diff
  --name-status -z <target>` (worktree vs target, tracked set from the
  chain-head index) → `A` entries are **deleted** (`git restore --source`
  alone wouldn't), `M`/`D`/`T` entries are restored with `read-tree` +
  `checkout-index -f`. Untracked files the chain never committed are left
  alone (and get committed by the marker if still present)
- **task re-arm**: tasks transitioned after the target are renamed back to
  pending (`taskNN.<status>.md` → `taskNN.md`). Dating: each `log.md`
  transition line carries an ms-precision ISO timestamp; commit dates are
  second-precision `%cI` — compare floored seconds so the task whose own
  commit IS the target stays transitioned. Tasks with no log line (manual
  renames) are left alone
- **re-entry**: if pending tasks remain, the loop re-enters at the first one
  (goal from `goal.md`, fresh `autoCompactions`, `lastResetCommit` = marker,
  boundary reset via `triggerReset`); otherwise it stays idle
- guards: **idle only** (`/ralphish abort` first — no mid-run reverts),
  planning workshop must be closed, and the session needs a chain (arg
  required in print mode, with a candidate list in the usage message)

## Implementation checklist (this change)

- [x] remove the `turn_end` per-turn handler
- [x] `session_before_compact`: snapshot `compact: auto #k` / `compact: manual`
      for non-ralph compactions while running (before evaluator evidence);
      persist after snapshot
- [x] `goal_update` transition: `task/<status>: <note>`; complete branch:
      `loop: complete`
- [x] approve: `loop: commenced`; resume: `loop: resumed from <id8>`
- [x] abort: `loop: aborted`; evaluator-stuck: `loop: aborted (stuck)`
- [x] header comments + README (snapshot section, event table, revert pointer)
- [x] tests: compaction snapshots incl. "evaluator armed" ordering, no
      snapshot for ralph resets, `turn_end` gone, event message formats
- [x] `/ralphish revert`: picker + sha-prefix arg + completions, full-tree
      restore (delete-after-target incl.), task re-arm via log timestamps,
      one-way ref rewind with marker commit, loop re-entry, guards — covered
      by `test/revert.test.ts` against a real git repo
