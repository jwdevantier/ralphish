# Snapshot chain revamp — event commits + planned `/ralphish revert`

Status: design agreed 2026-09-03; **implemented** (same day) — checklist below
is complete. `/ralphish revert` remains future work.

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

## Planned: `/ralphish revert` (NOT in this change)

A picker **exactly like `/ralphish resume`**: `ctx.ui.select`, most recent
first, populated from `git log refs/ralphish/<id>` of the current session
(plus, ideally, chained predecessor sessions).

- label: event type → icon/color (`task/done` ✓ green, `task/fail` ✗ red,
  `task/skip` ⤴, `compact` ⟳, `loop` ▶, `revert` ↩, unknown · neutral);
  description: `<sha8> · <date> · <first line of note>`
- **pre-revert snapshot first**: `revert: to <sha8> — <reason>` — the revert
  itself becomes a timeline entry and is undoable
- restore is a **full-tree restore**: alt-index `read-tree` + worktree diff —
  must also **delete files added after** the target commit (`git restore
  --source` alone won't)
- snapshots exclude `.ralphish/`, so a revert restores **code only**; task
  markers are untouched. Redoing a task = revert code + re-arm the marker
  (rename `taskNN.done.md` → `taskNN.md`) — exact flow TBD
- guards TBD: what to do about changes in the worktree since the chain head
  (they are captured by the pre-revert snapshot, so nothing is lost), and
  whether revert is allowed mid-run or only when idle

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
- NOT in scope: `/ralphish revert` itself
