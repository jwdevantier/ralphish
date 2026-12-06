/**
 * ralphish — a goal-driven "Ralph loop" with a human-sign-off workshop
 * and a built-in, loop-scoped auto-continue.
 *
 * The loop is a *context invariant*, not a state machine: once the plan exists,
 * every turn injects the goal card and every goal transition resets the
 * context. So Ctrl-C → ask a question → "continue" just works.
 *
 * THE FILESYSTEM IS THE STATE. The plan is a directory of files under
 * ./.ralphish/<loop-name>/PLAN/:
 *
 *   goal.md           over-arching goal (prose; frozen at approve)
 *   context.md        project summary / non-functional requirements (prose)
 *   taskNN.md         a pending task (free-form markdown body)
 *   taskNN.done.md    …after goal_update(done)   (renamed from taskNN.md)
 *   taskNN.fail.md    …after goal_update(fail)
 *   taskNN.skip.md    …after goal_update(skip)
 *   log.md            append-only audit trail (extension-maintained)
 *
 * The loop name *is* the dir name (docker-style like "hungry-einstein",
 * claimed at /ralphish plan — the mkdir is the uniqueness check). Sibling of
 * PLAN/ in the loop dir: `session-id` (the pi session that is / last was
 * running the loop; rewritten when it is resumed elsewhere). There is no
 * `name` file and no `ARCHIVED` marker: one dir per loop, for its whole life.
 *
 * There is NO plan parser and NO goal.md serializer. Task status is a filename
 * suffix; the current task is the lowest-numbered file matching `task\d+\.md`
 * with no `.{done,fail,skip}` suffix — derivable by anyone with `ls`, surviving
 * compaction/crash with nothing to get out of sync. goal_update transitions are
 * atomic `fs.rename`s.
 *
 * Surface:
 *   /ralphish plan [topic]   workshop: prefill the kickoff prompt (the human
 *                             presses Enter to open it), discuss, draft PLAN/
 *   /ralphish approve        freeze the plan; start the loop (boundary reset)
 *   /ralphish reject         cancel planning; back to normal chat
 *   /ralphish resume [name]  continue an earlier loop (picker, most recent
 *                             first) — this session takes over its dir
 *   /ralphish revert [sha]    one-way revert to an event snapshot (picker):
 *                             restore the code tree, re-arm tasks transitioned
 *                             after it, drop the later chain commits, re-enter
 *                             the loop (or stay idle if nothing is pending)
 *   /ralphish abort          abort a running loop ("error out permanently")
 *   footer status            "⟳ hungry-einstein · 3/7 · Fix the linker" while
 *                            a loop runs (ctx.ui.setStatus); "✓ …" when done
 *   goal_update(status, note[, task])   mark a task done/fail/skip → reset
 *
 * OFF-LIMITS: in running mode the WHOLE ./.ralphish/<loop>/ is off-limits to
 * the LLM's mutating tools (write, edit, bash referencing the dir). read/ls/
 * grep/find stay allowed so the agent can inspect the plan after a reset.
 * During planning the dir is fully writable. goal_update is an extension-
 * internal rename, not a tool-guarded op, so it is unaffected.
 *
 * Ground truth (the whole ./.ralphish/<loop>/) is NEVER directly writable by
 * the LLM in running mode — only goal_update (and approve) change it. The
 * snapshot chain (refs/ralphish/<loop-name> — one continuous chain per loop,
 * adopted across resumes) records one commit per major
 * event (task transitions, compactions, loop lifecycle) without touching the
 * user's index, HEAD, or branch (see "The private snapshot chain" in README).
 *
 * STANDALONE AUTO-CONTINUE: this extension brings its own post-compaction
 * continuation, active ONLY while a loop is running (state.mode === "running"):
 *
 *   running + Ralph reset (boundary/emergency) → goal-card continuation
 *   running + ordinary manual/threshold compaction → short "keep going" nudge
 *   not running + any compaction              → nothing
 *
 * If a global auto-continue extension is also installed, it will double-fire
 * during a loop; either uninstall it or add the guard from the README
 * (`if (event.fromExtension && details?.ralph) return;`) to its handler.
 *
 * EMERGENCY RESET (tier 2): after MAX_AUTO_COMPACTIONS ordinary
 * threshold compactions without a goal transition, the next threshold
 * compaction runs an LLM evaluation over the conversation + the snapshot diff
 * since the last reset, reconciles the plan from that evidence by *renaming*
 * task files, and resets with the reconciled card. Any evaluator failure
 * falls back to a deterministic goal-card reset.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, isToolCallEventType, serializeConversation } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import type { Model, ProviderHeaders, UserMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import * as fs from "node:fs/promises";
import * as path from "node:path";

type Mode = "idle" | "planning" | "running";
type GoalStatus = "done" | "fail" | "skip";

interface TaskInfo {
	num: number;
	status: GoalStatus | "pending";
	file: string; // basename
	path: string; // absolute
}

interface State {
	mode: Mode;
	goal: string; // cached goal.md body, for fallback strings
	name: string; // loop name = .ralphish/ dir name ("hungry-einstein"); claimed at plan, "" while this session has no loop
	pendingReset: boolean; // fire a boundary reset on the next agent_settled
	autoCompactions: number; // threshold compactions since last ralph reset
	prevCommit: string | null; // head of the snapshot chain
	lastResetCommit: string | null; // snapshot at loop start / last ralph reset
}

const STATE_ENTRY = "ralphish-state";
const RESET_INSTRUCTIONS = "ralph-reset";
const MAX_AUTO_COMPACTIONS = 3; // ordinary threshold compactions permitted per task
const MAX_EVAL_DIFF_BYTES = 12_000; // cap the diff fed to the evaluator

// Task filename grammar. Status IS the suffix; sort numerically.
const PENDING_RE = /^task(\d+)\.md$/;
const SUFFIX_RE = /^task(\d+)\.(done|fail|skip)\.md$/;
const STATUS_OF: Record<string, GoalStatus> = { done: "done", fail: "fail", skip: "skip" };

// Continuation prompts (only sent while running).
const RALPH_RESET_CONTINUE =
	"Ralph reset complete — review the goal card and continue with the current task.";
const RALPH_EMERGENCY_CONTINUE =
	"Ralph emergency reset — the goal card was reconciled from session evidence. Review it and continue with the current task.";
const RALPH_MIDTASK_CONTINUE =
	"Context was just compacted mid-task. The ralphish goal card is still in effect — review it and continue with the current task.";

// ---------------------------------------------------------------------------
// Module state. Survives compaction (extensions are not rebound), but not a
// process restart; session_start reconstructs it from the latest custom entry.
// ---------------------------------------------------------------------------

let state: State = {
	mode: "idle",
	goal: "",
	name: "",
	pendingReset: false,
	autoCompactions: 0,
	prevCommit: null,
	lastResetCommit: null,
};
let sessionDir = ""; // .ralphish/<loop name>, derived from state.name ("" while this session has no loop)
let repoCwd = ""; // ctx.cwd, resolved alongside sessionDir (git for completions)
// Kickoff prompt armed by /ralphish plan (TUI prefill). Transient UI state —
// used by /ralphish reject to clear the editor if it still holds, unedited,
// the armed kickoff. Not part of the persisted State.
let armedPlanPrompt: string | null = null;

/**
 * Resolve this session's loop dir: .ralphish/<state.name>. Empty while the
 * session has no loop of its own (fresh session, or none claimed yet).
 * Call again after changing state.name (plan, resume, reject).
 */
function setSessionDir(ctx: ExtensionContext): void {
	repoCwd = ctx.cwd;
	sessionDir = state.name ? path.join(ctx.cwd, ".ralphish", state.name) : "";
}

// Best-effort: make the repo ignore ralphish state dirs so neither the
// user's working tree nor our own snapshot chain (git add -A, alt index)
// ever pick them up. .git/info/exclude is repo-local and touches no tracked
// file, no .gitignore, no HEAD/index/branch. No-op if ctx.cwd is not a git repo.
async function ensureGitIgnore(ctx: ExtensionContext): Promise<void> {
	const gitDir = path.join(ctx.cwd, ".git");
	const infoDir = path.join(gitDir, "info");
	const exclude = path.join(infoDir, "exclude");
	try {
		await fs.mkdir(infoDir, { recursive: true });
		let cur = "";
		try { cur = await fs.readFile(exclude, "utf8"); } catch { /* none yet */ }
		const want = [".ralphish/", "ralphish/"]; // new state dir + legacy dir
		let appended = "";
		for (const w of want) {
			if (!cur.split("\n").includes(w)) appended += w + "\n";
		}
		if (appended) await fs.writeFile(exclude, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + appended, "utf8");
	} catch {
		/* not a git repo, or .git/info not writable — snapshots will still work; user repo may show dir as untracked */
	}
}

function planDir(): string {
	return path.join(sessionDir, "PLAN");
}
function goalFile(): string {
	return path.join(planDir(), "goal.md");
}
function contextFile(): string {
	return path.join(planDir(), "context.md");
}
function logFile(): string {
	return path.join(planDir(), "log.md");
}
function indexPath(): string {
	return path.join(sessionDir, "index");
}

/**
 * Put GIT_INDEX_FILE back after a snapshot or revert used the alternate
 * index. An unset variable must end up unset: Node turns an assigned
 * `undefined` into the literal string "undefined", so restoring by
 * assignment left GIT_INDEX_FILE="undefined" in this process for the rest
 * of the session. Every child inherited it, so the agent's shell, and the
 * git commits it made itself, wrote a stray `./undefined` index instead of
 * the repository's own; that index then lagged behind the commits, and the
 * next plain commit made from it dropped their work. The leaked literal is
 * treated as unset as well, so one snapshot cleans up after an older load.
 */
function restoreGitIndex(prev: string | undefined): void {
	if (prev === undefined || prev === "undefined") delete process.env.GIT_INDEX_FILE;
	else process.env.GIT_INDEX_FILE = prev;
}

// ---------------------------------------------------------------------------
// Persistence (custom entries, excluded from LLM context)
// ---------------------------------------------------------------------------

function persist(pi: ExtensionAPI): void {
	pi.appendEntry(STATE_ENTRY, { ...state });
}

function restoreFromEntries(ctx: ExtensionContext): void {
	const entries = ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as { type: string; customType?: string; data?: Partial<State> };
		if (e.type === "custom" && e.customType === STATE_ENTRY) {
			const s = e.data ?? {};
			state = {
				mode: s.mode ?? "idle",
				goal: s.goal ?? "",
				name: s.name ?? "",
				pendingReset: s.pendingReset ?? false,
				autoCompactions: s.autoCompactions ?? 0,
				prevCommit: s.prevCommit ?? null,
				lastResetCommit: s.lastResetCommit ?? null,
			};
			return;
		}
	}
	state = {
		mode: "idle",
		goal: "",
		name: "",
		pendingReset: false,
		autoCompactions: 0,
		prevCommit: null,
		lastResetCommit: null,
	};
}

// ---------------------------------------------------------------------------
// The plan = a directory. List tasks; derive current task; read bodies.
// ---------------------------------------------------------------------------

/** List all task files, sorted numerically. Returns [] if the plan dir is absent. */
async function listTasks(): Promise<TaskInfo[]> {
	const files = await fs.readdir(planDir()).catch(() => []);
	const tasks: TaskInfo[] = [];
	for (const f of files) {
		let m = f.match(PENDING_RE);
		if (m) {
			tasks.push({ num: Number(m[1]), status: "pending", file: f, path: path.join(planDir(), f) });
			continue;
		}
		m = f.match(SUFFIX_RE);
		if (m) {
			tasks.push({ num: Number(m[1]), status: STATUS_OF[m[2] as GoalStatus], file: f, path: path.join(planDir(), f) });
		}
	}
	tasks.sort((a, b) => a.num - b.num);
	return tasks;
}

/** The lowest-numbered pending task, or null when the loop is complete. */
function currentTaskOf(tasks: TaskInfo[]): TaskInfo | undefined {
	return tasks.find((t) => t.status === "pending");
}

/** First line of a task file, stripped of a leading `#` — used for log lines. */
async function taskTitle(p: string): Promise<string> {
	const body = await fs.readFile(p, "utf8").catch(() => "");
	const line = body.split("\n")[0] ?? "";
	return line.replace(/^#+\s*/, "").trim();
}

async function appendLog(line: string): Promise<void> {
	await fs.appendFile(logFile(), line + "\n", "utf8").catch(() => {});
}

// ---------------------------------------------------------------------------
// Loop identity: docker-style names + footer status (ctx.ui.setStatus)
// ---------------------------------------------------------------------------

// Cosmetic identity for the human ("hungry-einstein"): loops become
// recognizable in the resume picker, the footer, and conversation.
const LOOP_ADJECTIVES = [
	"admiring", "bold", "brave", "busy", "calm", "charming", "clever", "cosmic",
	"cozy", "crisp", "curious", "dazzling", "dreamy", "eager", "elated",
	"elegant", "fierce", "focused", "gallant", "gentle", "gleeful", "happy",
	"hungry", "jolly", "keen", "lively", "lucid", "mellow", "merry", "modest",
	"nostalgic", "patient", "pensive", "plucky", "quirky", "relaxed", "rugged",
	"serene", "sharp", "sleepy", "steadfast", "stoic", "sunny", "tender",
	"thoughtful", "tireless", "tranquil", "vigilant", "wily", "zany", "zealous",
	"zen",
];
const LOOP_PERSONS = [
	"archimedes", "babbage", "bardeen", "bartik", "bohr", "carson", "curie",
	"darwin", "davinci", "dijkstra", "edison", "einstein", "elion", "euler",
	"faraday", "fermi", "feynman", "franklin", "galileo", "galois", "gauss",
	"goldwasser", "hamilton", "hawking", "heisenberg", "hopper", "hypatia",
	"kepler", "kilby", "knuth", "liskov", "lovelace", "mccarthy",
	"mcclintock", "meitner", "minsky", "newton", "noether", "noyce", "pascal",
	"perlman", "ramanujan", "rosalind", "shockley", "tesla", "turing",
	"wozniak", "yalow",
];

function generateLoopName(): string {
	const pick = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];
	return `${pick(LOOP_ADJECTIVES)}-${pick(LOOP_PERSONS)}`;
}

/**
 * The session-id file records the pi session that is / last was running the
 * loop. "Last" is deliberate: resume re-points, it does not lock.
 */
async function readSessionId(dir: string): Promise<string> {
	const body = await fs.readFile(path.join(dir, "session-id"), "utf8").catch(() => "");
	return body.split("\n")[0]?.trim() ?? "";
}

async function writeSessionId(dir: string, sessionId: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true }).catch(() => {});
	await fs.writeFile(path.join(dir, "session-id"), sessionId + "\n", "utf8").catch(() => {});
}

/**
 * Claim a unique loop name by *creating* its dir: generate a docker-style
 * name, mkdir .ralphish/<name>; on EEXIST (a collision) generate and retry.
 * The mkdir is the collision check — no check-then-act race even with two pi
 * processes in the same repo. Returns the claimed name; .ralphish/<name> is
 * left in place (empty — the caller adds PLAN/ and the session-id file).
 */
async function claimLoopName(ralphishRoot: string): Promise<string> {
	await fs.mkdir(ralphishRoot, { recursive: true });
	for (let i = 0; i < 40; i++) {
		const candidate = generateLoopName();
		try {
			await fs.mkdir(path.join(ralphishRoot, candidate));
			return candidate;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
	}
	// Every candidate collided (astronomically unlikely). Timestamped
	// fallback; if even that loses the race, fail loudly.
	const fallback = `${generateLoopName()}-${Date.now().toString(36)}`;
	await fs.mkdir(path.join(ralphishRoot, fallback)); // throws on EEXIST
	return fallback;
}

/**
 * Footer status while a loop runs: "⟳ hungry-einstein · 3/7 · Fix the linker".
 * No-op unless mode === "running"; safe to call speculatively.
 */
async function refreshLoopStatus(ctx: ExtensionContext): Promise<void> {
	if (state.mode !== "running") return;
	const name = state.name || "(unnamed)";
	const tasks = await listTasks();
	const current = currentTaskOf(tasks);
	if (!current) {
		ctx.ui.setStatus("ralphish", `⟳ ${name}`);
		return;
	}
	const title = await taskTitle(current.path);
	const short = title.length > 40 ? title.slice(0, 39) + "…" : title;
	ctx.ui.setStatus("ralphish", `⟳ ${name} · ${current.num}/${tasks.length}${short ? ` · ${short}` : ""}`);
}

/** Compact goal card derived from the plan dir (per-turn injection + reset summary). */
async function buildGoalCard(): Promise<string> {
	const [goal, context, tasks, log] = await Promise.all([
		fs.readFile(goalFile(), "utf8").catch(() => state.goal || "(no goal recorded)"),
		fs.readFile(contextFile(), "utf8").catch(() => ""),
		listTasks(),
		fs.readFile(logFile(), "utf8").catch(() => ""),
	]);

	const current = currentTaskOf(tasks);
	const currentBlock = current
		? (await fs.readFile(current.path, "utf8").catch(() => `(task ${current.num})`)).trim()
		: "All tasks complete.";
	const lastTransition = log.split("\n").filter((l) => l.trim()).slice(-1)[0] ?? "— none —";
	const remaining = tasks.map((t) => `- ${t.file}`).join("\n");

	return [
		"## Loop",
		`${state.name || "(unnamed)"} · ${current ? `task ${current.num}/${tasks.length}` : `task ${tasks.length}/${tasks.length} — all complete`}`,
		"",
		"## Goal",
		goal.trim() || "(no goal recorded)",
		"",
		"## Context",
		context.trim() || "(none)",
		"",
		"## Last transition",
		lastTransition,
		"",
		"## Current task",
		currentBlock,
		"",
		"## Remaining",
		remaining || "(none)",
		"",
		"## Tools",
		"Mark the current task done/fail/skip with goal_update(status, note[, task]).",
		"The note is the git commit message for the snapshot.",
	].join("\n");
}

// ---------------------------------------------------------------------------
// Resume: enumerate earlier plans, install one into this session
// ---------------------------------------------------------------------------

interface ResumablePlan {
	loopName: string; // dir name under ./.ralphish/ — the loop name itself
	planPath: string; // absolute path to .../<loop-name>/PLAN
	sessionId: string; // from the session-id file; "" if absent (last session that ran it)
	goalTitle: string; // first non-empty line of goal.md, leading '#' stripped
	pending: number; // count of taskNN.md
	total: number; // pending + transitioned task files
	lastActivity: number; // ms — max mtime across plan files and the PLAN dir
}

/**
 * All plans under <ralphishRoot> that still have at least one pending task,
 * most recent activity first. Renames preserve file mtimes but bump the PLAN
 * dir mtime, so the dir itself is included in the activity scan.
 */
async function listResumablePlans(ralphishRoot: string): Promise<ResumablePlan[]> {
	const dirs = await fs.readdir(ralphishRoot, { withFileTypes: true }).catch(() => []);
	const out: ResumablePlan[] = [];
	for (const d of dirs) {
		if (!d.isDirectory()) continue;
		const sessPath = path.join(ralphishRoot, d.name);
		// Legacy archives from the pre-loop-name layout stay hidden.
		const archived = await fs.stat(path.join(sessPath, "ARCHIVED")).then(
			() => true,
			() => false,
		);
		if (archived) continue;
		const planPath = path.join(sessPath, "PLAN");
		const files = await fs.readdir(planPath).catch(() => [] as string[]);
		if (files.length === 0) continue;
		let pending = 0;
		let total = 0;
		let lastActivity = 0;
		let goalTitle = "";
		const sessionId = await readSessionId(sessPath);
		const dirStat = await fs.stat(planPath).catch(() => null);
		if (dirStat) lastActivity = Math.max(lastActivity, dirStat.mtimeMs);
		for (const f of files) {
			const st = await fs.stat(path.join(planPath, f)).catch(() => null);
			if (st) lastActivity = Math.max(lastActivity, st.mtimeMs);
			if (PENDING_RE.test(f)) {
				pending++;
				total++;
			} else if (SUFFIX_RE.test(f)) {
				total++;
			} else if (f === "goal.md") {
				const body = await fs.readFile(path.join(planPath, f), "utf8").catch(() => "");
				goalTitle = (body.split("\n").find((l) => l.trim()) ?? "").replace(/^#+\s*/, "").trim();
			}
		}
		if (total === 0) continue; // no task files — not a loop
		if (pending === 0) continue; // loop already complete — nothing to resume
		out.push({
			loopName: d.name,
			planPath,
			sessionId,
			goalTitle: goalTitle || "(no goal.md)",
			pending,
			total,
			lastActivity,
		});
	}
	out.sort((a, b) => b.lastActivity - a.lastActivity);
	return out;
}

/** Picker label for a plan. Unique per plan (the loop name leads). */
function resumeLabel(plan: ResumablePlan, currentSessionId: string): string {
	const when = new Date(plan.lastActivity).toISOString().replace("T", " ").slice(0, 16);
	const title = plan.goalTitle.length > 60 ? plan.goalTitle.slice(0, 57) + "…" : plan.goalTitle;
	const bits = [plan.loopName, `${plan.pending}/${plan.total} pending`, when, title];
	if (plan.sessionId === currentSessionId) bits.push("(this session)");
	else if (Date.now() - plan.lastActivity < 5 * 60_000) bits.push("(active elsewhere?)");
	return bits.join(" · ");
}

/**
 * Transition a task: rename taskNN.md → taskNN.<status>.md, append log.
 * Returns the next pending task number, or null when the loop is complete.
 * Throws on a missing/already-transitioned target (caller coalesces duplicates).
 */
async function transitionTask(status: GoalStatus, note: string, taskNum?: number): Promise<number | null> {
	const tasks = await listTasks();
	let target: TaskInfo | undefined;
	if (taskNum !== undefined) {
		target = tasks.find((t) => t.num === taskNum && t.status === "pending");
		if (!target) {
			const existing = tasks.find((t) => t.num === taskNum);
			if (existing && existing.status !== "pending") {
				throw new Error(`task ${taskNum} is already ${existing.status}`);
			}
			throw new Error(`no pending task ${taskNum}`);
		}
	} else {
		target = currentTaskOf(tasks);
		if (!target) throw new Error("no current task (loop may already be complete)");
	}

	const title = await taskTitle(target.path);
	const stem = target.file.replace(/\.md$/, ""); // preserve the LLM's stem (task01.md → task01.done.md)
	const dest = path.join(planDir(), `${stem}.${status}.md`);
	await fs.rename(target.path, dest);
	await appendLog(`- ${new Date().toISOString()} ${stem}${title ? ` (${title})` : ""} → ${status} — ${note}`);

	const after = await listTasks();
	const next = currentTaskOf(after);
	return next ? next.num : null;
}

/** Mark pending tasks done/fail from evaluator evidence, by renaming. */
async function evaluatorMarks(markDone: number[], markFail: number[], reason: string): Promise<void> {
	const tasks = await listTasks();
	const lines: string[] = [];
	for (const t of tasks) {
		if (t.status !== "pending") continue;
		let st: GoalStatus | null = null;
		if (markDone.includes(t.num)) st = "done";
		else if (markFail.includes(t.num)) st = "fail";
		if (!st) continue;
		const title = await taskTitle(t.path);
		const stem = t.file.replace(/\.md$/, ""); // preserve the LLM's stem (task01.md → task01.done.md)
		await fs.rename(t.path, path.join(planDir(), `${stem}.${st}.md`));
		lines.push(`- ${new Date().toISOString()} ${stem}${title ? ` (${title})` : ""} → ${st} — (evaluator) ${reason}`);
	}
	if (lines.length) await appendLog(lines.join("\n"));
}

// ---------------------------------------------------------------------------
// Git snapshot chain — one commit per major event on
// refs/ralphish/<loop-name>: one continuous chain per loop, adopted across
// resumes. Event table and rationale: README ("The private snapshot chain").
// ---------------------------------------------------------------------------

async function gitExecCwd(pi: ExtensionAPI, cwd: string, args: string[]): Promise<string> {
	const result = await pi.exec("git", args, { cwd, timeout: 30_000 });
	if (result.code !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
	}
	return result.stdout;
}

async function gitExec(pi: ExtensionAPI, ctx: ExtensionContext, args: string[]): Promise<string> {
	return gitExecCwd(pi, ctx.cwd, args);
}

async function snapshot(pi: ExtensionAPI, ctx: ExtensionContext, message: string): Promise<void> {
	if (!sessionDir) return;
	const ref = `refs/ralphish/${path.basename(sessionDir)}`;
	const prevIndex = process.env.GIT_INDEX_FILE;
	process.env.GIT_INDEX_FILE = indexPath();
	try {
		await gitExec(pi, ctx, ["add", "-A"]); // index the MAIN tree into the alternate index
		const tree = (await gitExec(pi, ctx, ["write-tree"])).trim();
		const parent = state.prevCommit ? ["-p", state.prevCommit] : [];
		const commit = (await gitExec(pi, ctx, ["commit-tree", tree, ...parent, "-m", message])).trim();
		await gitExec(pi, ctx, ["update-ref", ref, commit]);
		state.prevCommit = commit;
	} finally {
		restoreGitIndex(prevIndex);
	}
}

/** The head commit of the loop's snapshot chain, or null if it has none yet. */
async function chainHead(pi: ExtensionAPI, ctx: ExtensionContext, loopName: string): Promise<string | null> {
	const out = await gitExec(pi, ctx, ["rev-parse", `refs/ralphish/${loopName}`]).catch(() => "");
	const sha = out.trim();
	return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

// ---------------------------------------------------------------------------
// /ralphish revert — one-way rewind of the loop to an event snapshot.
// Design: README ("/ralphish revert — one-way rewind").
// ---------------------------------------------------------------------------

interface ChainCommit {
	sha: string;
	sha8: string;
	date: string; // committer date, ISO 8601 (second precision, %cI)
	message: string;
}

// log.md transition lines (goal_update and evaluator alike):
//   - <ISO> task01 (Title) → done — note
//   - <ISO> task1 (task01.md) → fail — (evaluator) reason   (legacy shapes ok)
const TRANSITION_LOG_RE = /^- (\d{4}-\d{2}-\d{2}T[0-9:.]+Z) (task\S+).*→ (done|fail|skip)\b/;

/** Picker icon per event type; neutral dot for legacy/unknown messages. */
function eventIcon(message: string): string {
	if (message.startsWith("task/done:")) return "✓";
	if (message.startsWith("task/fail:")) return "✗";
	if (message.startsWith("task/skip:")) return "⤴";
	if (message.startsWith("compact:")) return "⟳";
	if (message.startsWith("loop:")) return "▶";
	if (message.startsWith("revert:")) return "↩";
	return "·";
}

/** Picker label for a chain commit; sha8 makes it unique. */
function revertLabel(c: ChainCommit): string {
	const when = c.date.replace("T", " ").slice(0, 16);
	const msg = c.message.length > 60 ? c.message.slice(0, 57) + "…" : c.message;
	return `${eventIcon(c.message)} ${msg} (${c.sha8}) · ${when}`;
}

/**
 * The loop's snapshot history, most recent first. One ref per loop
 * (refs/ralphish/<loop-name>), continuous across resumes — no lineage walk.
 * Legacy/unknown messages are included (neutral icon). Read-only — safe for
 * completions.
 */
async function listChainCommits(pi: ExtensionAPI, cwd: string, loopName: string): Promise<ChainCommit[]> {
	let log: string;
	try {
		log = await gitExecCwd(pi, cwd, ["log", "--format=%H%x1f%cI%x1f%s", "--max-count=1000", `refs/ralphish/${loopName}`]);
	} catch {
		return []; // no chain for this loop
	}
	const out: ChainCommit[] = [];
	for (const line of log.split("\n")) {
		if (!line.trim()) continue;
		const [sha, date, ...rest] = line.split("\x1f");
		if (!sha || !date) continue;
		out.push({ sha, sha8: sha.slice(0, 8), date, message: rest.join("\x1f") });
	}
	return out;
}

/** task stem → ISO timestamp of its LATEST transition in log.md. */
async function latestTransitions(): Promise<Map<string, string>> {
	const log = await fs.readFile(logFile(), "utf8").catch(() => "");
	const ts = new Map<string, string>();
	for (const line of log.split("\n")) {
		const m = line.match(TRANSITION_LOG_RE);
		if (m && m[1] && m[2]) ts.set(m[2], m[1]); // later lines win
	}
	return ts;
}

/**
 * Perform the one-way revert to `target` (a commit from `commits`, the same
 * list the picker showed — index gives the dropped count):
 *
 * 1. restore the code tree to the target's tree (files added after it are
 *    deleted; untracked-never-committed files are left alone)
 * 2. re-arm tasks transitioned after the target (rename taskNN.<st>.md →
 *    taskNN.md), dated via log.md timestamps vs the commit date
 * 3. rewind the chain: the ref moves to the target and a `revert:` marker
 *    commit lands on top — commits after the target become unreachable
 * 4. re-enter the loop at the first pending task (or stay idle if none)
 */
async function performRevert(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	target: ChainCommit,
	commits: ChainCommit[],
	triggerReset: (ctx: ExtensionContext) => void,
): Promise<void> {
	const dropped = commits.findIndex((c) => c.sha === target.sha);

	// --- 1. restore the main tree (code only; .ralphish/ is excluded) ---
	let restored = 0;
	let deleted = 0;
	const prevIndex = process.env.GIT_INDEX_FILE;
	process.env.GIT_INDEX_FILE = indexPath();
	try {
		// The alt index currently matches the chain head (the last add -A), so
		// `git diff <target>` = target → worktree over the tracked set:
		//   A = added since the target (delete), M/D/T = restore from the target.
		// Untracked files are invisible to the diff and stay untouched.
		const raw = await gitExec(pi, ctx, ["diff", "--name-status", "-z", target.sha]);
		const parts = raw.split("\0");
		const restorePaths: string[] = [];
		for (let i = 0; i + 1 < parts.length; i += 2) {
			const st = parts[i] ?? "";
			const p = parts[i + 1] ?? "";
			if (!p) continue;
			if (st === "A") {
				await fs.rm(path.resolve(ctx.cwd, p), { force: true, recursive: true });
				deleted++;
			} else if (st === "M" || st === "D" || st === "T") {
				restorePaths.push(p);
			}
		}
		if (restorePaths.length > 0) {
			await gitExec(pi, ctx, ["read-tree", target.sha]);
			for (let i = 0; i < restorePaths.length; i += 100) {
				await gitExec(pi, ctx, ["checkout-index", "-f", "--", ...restorePaths.slice(i, i + 100)]);
			}
			restored = restorePaths.length;
		}
	} finally {
		restoreGitIndex(prevIndex);
	}

	// --- 2. re-arm tasks transitioned after the target ---
	// Commit dates are second-precision; log lines are ms — compare floored
	// seconds so a task whose own commit IS the target stays transitioned.
	const cutoffSec = Math.floor(Date.parse(target.date) / 1000);
	const transitions = await latestTransitions();
	const rearmed: string[] = [];
	for (const f of await fs.readdir(planDir()).catch(() => [] as string[])) {
		const m = f.match(/^(task\S+)\.(done|fail|skip)\.md$/);
		if (!m) continue;
		const stem = m[1] ?? "";
		const at = transitions.get(stem);
		if (!at || !Number.isFinite(cutoffSec)) continue;
		if (Math.floor(Date.parse(at) / 1000) > cutoffSec) {
			await fs.rename(path.join(planDir(), f), path.join(planDir(), `${stem}.md`));
			rearmed.push(stem);
		}
	}

	// --- 3. rewind the chain (one-way) + marker commit ---
	await appendLog(
		`- ${new Date().toISOString()} revert: to ${target.sha8} — dropped ${dropped} commit(s), re-armed ${rearmed.length} task(s)`,
	);
	state.prevCommit = target.sha; // snapshot's update-ref rewinds the ref and lands the marker in one step
	await snapshot(pi, ctx, `revert: to ${target.sha8} — dropped ${dropped}, re-armed ${rearmed.length}`);

	// --- 4. re-enter the loop if there is work left ---
	const tasks = await listTasks();
	const pending = currentTaskOf(tasks);
	const summary = `Reverted to ${target.sha8} "${target.message}": dropped ${dropped} commit(s), restored ${restored}, deleted ${deleted} file(s), re-armed ${rearmed.length} task(s).`;
	if (pending) {
		const goalBody = await fs.readFile(goalFile(), "utf8").catch(() => "");
		state.mode = "running";
		state.goal = goalBody.trim() || state.goal;
		state.pendingReset = false;
		state.autoCompactions = 0;
		state.lastResetCommit = state.prevCommit;
		persist(pi);
		await refreshLoopStatus(ctx);
		ctx.ui.notify(`${summary} Loop re-entered at task ${pending.num}/${tasks.length}.`, "info");
		triggerReset(ctx);
	} else {
		persist(pi);
		ctx.ui.notify(`${summary} No pending tasks — loop stays idle.`, "info");
	}
}

/** A stat summary of what changed on the main tree between two snapshots. */
async function snapshotDiffSummary(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	fromCommit: string | null,
	toCommit: string | null,
): Promise<string> {
	const head = toCommit ?? state.prevCommit;
	if (!head) return "(no snapshots yet)";
	const from = fromCommit ?? (await gitExec(pi, ctx, ["rev-list", "--max-parents=0", head]).catch(() => "")).trim();
	const base = from || `${head}^`;
	try {
		const log = await gitExec(pi, ctx, ["log", "--oneline", `${base}..${head}`]);
		const stat = await gitExec(pi, ctx, ["diff", "--stat", base, head]);
		const out = `=== commits ===\n${log.trim()}\n\n=== diffstat ===\n${stat.trim()}`;
		return out.length > MAX_EVAL_DIFF_BYTES ? out.slice(0, MAX_EVAL_DIFF_BYTES) + "\n…(truncated)" : out;
	} catch {
		return "(diff unavailable)";
	}
}

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// ---------------------------------------------------------------------------
	// Fire a Ralph reset. ctx.compact() does not await completion and routes
	// failures through onError, so this is deliberately fire-and-forget.
	// ---------------------------------------------------------------------------
	const triggerReset = (ctx: ExtensionContext): void => {
		ctx.compact({
			customInstructions: RESET_INSTRUCTIONS,
			// pi fires `session_compact` while the manual compaction is still in
			// progress: its AbortController is set until just after the event, and
			// prompt() rejects new prompts during compaction. So the manual reset
			// owns its continuation here, in onComplete, where compaction is fully
			// done. (The automatic emergency reset has no onComplete hook and still
			// continues from session_compact.)
			onComplete: (result) => {
				if (state.mode !== "running") return;
				const details = result.details as { ralph?: boolean; emergency?: boolean } | undefined;
				state.autoCompactions = 0;
				state.lastResetCommit = state.prevCommit;
				sendContinuation(details?.emergency ? RALPH_EMERGENCY_CONTINUE : RALPH_RESET_CONTINUE);
				persist(pi);
			},
			onError: async (error) => {
				if (error.message.toLowerCase().includes("nothing to compact")) {
					// Session too small to reset — hand the goal card over as a
					// normal message instead, and nudge the agent to continue.
					const card = await buildGoalCard().catch(() => state.goal);
					try {
						await pi.sendUserMessage(`${card}\n\n${RALPH_RESET_CONTINUE}`, { deliverAs: "followUp" });
					} catch {
						/* ignore */
					}
				} else if (ctx.hasUI) {
					ctx.ui.notify(`Ralph reset failed: ${error.message}`, "error");
				}
			},
		});
	};

	/** Send a continuation; only meaningful while running. Swallows delivery errors. */
	const sendContinuation = (text: string): void => {
		try {
			pi.sendUserMessage(text, { deliverAs: "followUp" });
		} catch {
			/* no model / validation error — leave the user at the prompt */
		}
	};

	// --- lifecycle: reconstruct durable state ---------------------------------

	pi.on("session_start", (_event, ctx) => {
		// state.name must be restored before the loop dir is derived from it.
		restoreFromEntries(ctx);
		setSessionDir(ctx);
		void ensureGitIgnore(ctx);
		void refreshLoopStatus(ctx); // restore the footer after a process restart
	});

	pi.on("session_shutdown", () => {
		persist(pi);
	});

	// --- every-turn injections: goal card (running), workshop reminder (planning) --

	pi.on("before_agent_start", async (event) => {
		if (state.mode === "running") {
			try {
				const card = await buildGoalCard();
				return { systemPrompt: event.systemPrompt + "\n\n" + card };
			} catch {
				return; // plan dir missing/malformed — don't crash the turn
			}
		}
		if (state.mode === "planning") {
			// Same invariant trick as the goal card, but for the workshop: keep
			// the agent on target every turn, not just in the kickoff message.
			return {
				systemPrompt:
					event.systemPrompt +
					"\n\n## ralphish planning workshop\n" +
					"Converse with the human: ask focused questions and wait for answers before doing anything. " +
					"Do not read files unless the human points you at them; never survey the codebase " +
					"(no code-style, comment-style, or API-usage studies — ask the human instead). " +
					"Do not implement. Everything except the plan files in " +
					planDir() +
					" is discarded when the plan is approved, so distill what matters into " +
					"goal.md, context.md, and the taskNN.md files.",
			};
		}
	});

	// --- off-limits guard: the whole ./.ralphish/<loop>/ is ground truth -----

	pi.on("tool_call", (event, ctx) => {
		if (state.mode !== "running") return; // planning: the dir is writable
		if (!sessionDir) return; // no loop in this session yet

		const root = path.resolve(ctx.cwd, sessionDir);
		const rel = path.relative(ctx.cwd, sessionDir); // e.g. ".ralphish/<loop-name>"
		const under = (p: string): boolean => {
			if (!p) return false;
			const r = path.resolve(ctx.cwd, p);
			return r === root || r.startsWith(root + path.sep);
		};

		const reason = "./.ralphish/<loop>/ is off-limits while a ralph loop is running; use goal_update";
		if (isToolCallEventType("write", event) && under(event.input.path)) {
			return { block: true, reason };
		}
		if (isToolCallEventType("edit", event) && under(event.input.path)) {
			return { block: true, reason };
		}
		if (isToolCallEventType("bash", event)) {
			const cmd = event.input.command ?? "";
			// Block bash that references the loop dir (mutating or not — the
			// agent can inspect the plan with the read/ls/grep/find tools).
			if (cmd.includes(sessionDir) || cmd.includes(rel)) {
				return { block: true, reason };
			}
		}
	});

	// --- the Ralph reset: custom compaction -------------------------------------

	pi.on("session_before_compact", async (event, ctx) => {
		if (event.customInstructions === RESET_INSTRUCTIONS) {
			const card = await buildGoalCard().catch(
				() => `## Goal\n${state.goal || "(unknown)"}\n\n## Current task\n(see the ralphish plan dir)`,
			);
			return {
				compaction: {
					summary: card,
					firstKeptEntryId: latestUserEntryId(ctx) || event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: { ralph: true },
				},
			};
		}

		// Event-based snapshots: mid-task
		// compactions are chapter marks — revert points, fresh evidence for the
		// evaluator below, explicit flail markers. Our own ralph resets carry
		// customInstructions and never reach this branch (the preceding
		// goal_update event just committed).
		if (state.mode === "running" && !event.customInstructions) {
			if (event.reason === "threshold") {
				const armed = state.autoCompactions >= MAX_AUTO_COMPACTIONS ? " — evaluator armed" : "";
				await snapshot(pi, ctx, `compact: auto #${state.autoCompactions + 1}${armed}`).catch(() => {});
				persist(pi);
			} else if (event.reason === "manual") {
				await snapshot(pi, ctx, "compact: manual").catch(() => {});
				persist(pi);
			}
		}

		// Emergency tier: N automatic compactions without a goal
		// transition is the "prove you're not stuck" signal. Only automatic
		// (threshold) compactions count; manual /compact is never hijacked.
		if (
			state.mode === "running" &&
			event.reason === "threshold" &&
			state.autoCompactions >= MAX_AUTO_COMPACTIONS
		) {
			const card = await reconcileForEmergencyReset(pi, ctx, event).catch(async () => buildGoalCard());
			const resolved = typeof card === "string" ? card : await card;
			return {
				compaction: {
					summary: resolved,
					firstKeptEntryId: latestUserEntryId(ctx) || event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: { ralph: true, emergency: true },
				},
			};
		}
	});

	pi.on("session_compact", (event) => {
		// Overflow recovery auto-retries; never interfere.
		if (event.willRetry) return;

		const details = event.compactionEntry?.details as { ralph?: boolean; emergency?: boolean } | undefined;

		if (state.mode === "running" && event.fromExtension && details?.ralph) {
			// A Ralph reset just completed. Reset the compaction counter for every
			// reset, but only an automatic (threshold) emergency reset continues
			// from here: manual resets (approve / finished task → triggerReset) are
			// continued by ctx.compact()'s onComplete, because this event fires too
			// early — pi still rejects prompts while the manual compaction is live.
			state.autoCompactions = 0;
			state.lastResetCommit = state.prevCommit;
			if (event.reason !== "manual") {
				sendContinuation(details.emergency ? RALPH_EMERGENCY_CONTINUE : RALPH_RESET_CONTINUE);
			}
		} else if (state.mode === "running" && (event.reason === "manual" || event.reason === "threshold")) {
			// Ordinary compaction mid-loop: integrated auto-continue nudge.
			if (event.reason === "threshold") {
				state.autoCompactions += 1;
				sendContinuation(RALPH_MIDTASK_CONTINUE);
			} else {
				// A user-invoked /compact has no onComplete hook. This event fires
				// while the manual compaction AbortController is still set, so
				// prompt() would reject the nudge; wait one macrotask for pi to
				// clear it, then nudge.
				setTimeout(() => sendContinuation(RALPH_MIDTASK_CONTINUE), 0);
			}
		}
		// Not running: completely inert — no continuation, no counter changes.

		persist(pi);
	});

	// --- fire a pending boundary reset once the agent has settled --------------

	pi.on("agent_settled", (_event, ctx) => {
		if (!state.pendingReset) return;
		state.pendingReset = false;
		persist(pi);
		triggerReset(ctx);
	});

	// --- the one tool ------------------------------------------------------------

	const goalUpdateParams = Type.Object({
		status: StringEnum(["done", "fail", "skip"] as const),
		note: Type.String({ description: "One line; becomes the task snapshot's commit message" }),
		task: Type.Optional(
			Type.Number({ description: "Task number to transition. Defaults to the current (lowest pending) task." }),
		),
	});

	pi.registerTool({
		name: "goal_update",
		label: "Update Goal",
		description:
			"Mark a ralphish task done/fail/skip with a one-line note. Triggers a context reset to the next task. " +
			"Only active while a ralphish loop is running. Defaults to the current task.",
		promptGuidelines: [
			"Use goal_update when you have finished (or given up on) the current task of the active ralphish loop.",
		],
		parameters: goalUpdateParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (state.mode !== "running") {
				return { content: [{ type: "text", text: "No active ralphish loop." }], details: {} };
			}
			try {
				const next = await transitionTask(params.status, params.note, params.task);
				await snapshot(pi, ctx, `task/${params.status}: ${params.note}`); // milestone commit, event-tagged

				if (next !== null) {
					// More work: reset to the next task. pendingReset is guarded so a
					// re-entered duplicate goal_update doesn't double-arm the reset.
					if (!state.pendingReset) state.pendingReset = true;
					persist(pi);
					await refreshLoopStatus(ctx);
					return {
						content: [
							{ type: "text", text: `Task marked ${params.status}. Context will reset to task ${next}.` },
						],
						details: {},
						terminate: true,
					};
				}

				// Loop complete: end it. No reset, no further auto-continue.
				state.mode = "idle";
				persist(pi);
				await snapshot(pi, ctx, "loop: complete").catch(() => {});
				const card = await buildGoalCard().catch(() => state.goal);
				try {
					await pi.sendUserMessage(`Ralph loop complete — all tasks finished.\n\n${card}`, { deliverAs: "followUp" });
				} catch {
					/* ignore */
				}
				if (ctx.hasUI) ctx.ui.notify("ralphish: loop complete", "info");
				const doneCount = (await listTasks()).length;
				ctx.ui.setStatus("ralphish", `✓ ${state.name || "(unnamed)"} · ${doneCount}/${doneCount} complete`);
				return {
					content: [
						{ type: "text", text: `Task marked ${params.status}. All tasks complete — ralphish loop ended.` },
					],
					details: {},
					terminate: true,
				};
			} catch (err) {
				const msg = (err as Error).message;
				if (msg.includes("already")) {
					// Coalesce a re-entered duplicate call: don't re-arm, don't throw.
					return {
						content: [{ type: "text", text: `Task ${params.task ?? "(current)"} was already transitioned; nothing to do.` }],
						details: {},
					};
				}
				return { content: [{ type: "text", text: `goal_update failed: ${msg}` }], details: {} };
			}
		},
	});

	// --- commands (human-only by construction: the LLM can't invoke slash cmds) --

	pi.registerCommand("ralphish", {
		description: "Goal-driven Ralph loop with a planning workshop",
		getArgumentCompletions: async (argumentPrefix: string) => {
			const parts = argumentPrefix.split(/\s+/);
			if (parts.length === 1) {
				// subcommand completion
				const subs = ["plan", "approve", "reject", "resume", "revert", "abort"].filter((s) =>
					s.startsWith(parts[0] ?? ""),
				);
				return subs.length > 0 ? subs.map((s) => ({ value: s, label: s })) : null;
			}
			if (parts[0] === "resume" && repoCwd) {
				// loop-name completion, most recent first. repoCwd (not
				// sessionDir) so a fresh session with no loop still completes.
				const candidates = await listResumablePlans(path.join(repoCwd, ".ralphish"));
				const items = candidates
					.filter((c) => c.loopName.startsWith(parts[1] ?? ""))
					.map((c) => ({
						// `value` replaces the whole argument string, not just the
						// last word — keep the subcommand so Enter/Esc+Enter yields a
						// runnable `/ralphish resume <name>`.
						value: `resume ${c.loopName}`,
						label: c.loopName,
						description: `${c.pending}/${c.total} pending · ${c.goalTitle.slice(0, 50)}`,
					}));
				return items.length > 0 ? items : null;
			}
			if (parts[0] === "revert" && sessionDir && repoCwd) {
				// chain-commit completion, most recent first
				const candidates = await listChainCommits(pi, repoCwd, path.basename(sessionDir)).catch(() => []);
				const items = candidates
					.filter((c) => c.sha.startsWith((parts[1] ?? "").toLowerCase()))
					.map((c) => ({
						value: `revert ${c.sha}`,
						label: `${eventIcon(c.message)} ${c.message.slice(0, 60)} (${c.sha8})`,
						description: c.date.replace("T", " ").slice(0, 16),
					}));
				return items.length > 0 ? items : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const space = trimmed.indexOf(" ");
			const sub = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
			const rest = space === -1 ? "" : trimmed.slice(space + 1).trim();
			setSessionDir(ctx);

			if (sub === "plan") {
				if (state.mode === "running") {
					ctx.ui.notify("A loop is already running in this session.", "warning");
					return;
				}
				if (state.mode === "planning") {
					ctx.ui.notify("A planning workshop is already active — /ralphish approve or /ralphish reject first.", "warning");
					return;
				}
				// Claim the loop's home: the generated name *is* the dir id, so
				// two loops can never share a directory — and a fresh claim is
				// by definition clean, so there is no stale state to clear.
				const ralphishRoot = path.join(ctx.cwd, ".ralphish");
				const loopName = await claimLoopName(ralphishRoot);
				sessionDir = path.join(ralphishRoot, loopName);
				await fs.mkdir(planDir(), { recursive: true });
				await writeSessionId(sessionDir, ctx.sessionManager.getSessionId());
				state.name = loopName;
				state.mode = "planning";
				state.goal = "";
				persist(pi);
				const topic = rest ? ` The human's opening topic: "${rest}".` : "";
				const kickoff = [
					`Planning session for a ralphish loop.${topic}`,
					``,
					`This is a workshop with the human, not an exploration session. Stay on target:`,
					``,
					`- Talk first. Ask the human what they're trying to achieve, what constraints apply, and what the scope is — help them find the real requirements. Ask focused questions, then stop and wait for answers; no file reads before the human has replied.`,
					`- Do not survey the codebase. Reading files "to get oriented", to learn code or comment style, or to study API usage is wasted effort here — the human knows the repo and will tell you what matters. If you genuinely need to see something specific to draft a task, say what and why; read only what the human points you at, and only the relevant parts.`,
					`- Context is precious. The moment the plan is approved, this conversation is wiped: the loop starts with a fresh agent that sees only the plan files. Anything you read now is lost unless it lands in the plan. Distill, don't hoard.`,
					`- Do not implement anything yet.`,
					``,
					`As the conversation converges, draft the plan in ${planDir()}:`,
					`  goal.md     — the over-arching goal`,
					`  context.md  — project summary / non-functional requirements. This is the only project context that survives the reset, so write down the key paths, commands, and conventions the executing agents will need.`,
					`  taskNN.md   — one file per task, zero-padded (task01.md, task02.md, task03.md, ...), free-form markdown. Each task is executed by a cold agent that sees only the goal card, so make each task self-contained: name the exact files and commands, and include a '## verify' shell check.`,
					``,
					`When the plan looks right, say so and stop. The human will /ralphish approve or /ralphish reject.`,
				].join("\n");

				if (ctx.mode === "tui") {
					// Prefill the editor and hand control straight back to the human: no
					// agent turn is started by the command. The workshop opens when they
					// press Enter — ideally after adding their own context to the kickoff.
					armedPlanPrompt = kickoff;
					ctx.ui.setEditorText(kickoff);
					ctx.ui.notify(
						"ralphish: planning armed — edit the kickoff if you like, then press Enter to open the workshop.",
						"info",
					);
				} else {
					// No interactive editor (rpc/json/print): send the kickoff directly,
					// as before.
					await pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
				}
				return;
			}

			if (sub === "approve") {
				if (state.mode !== "planning") {
					ctx.ui.notify("Nothing to approve — run /ralphish plan first.", "warning");
					return;
				}
				let files: string[];
				try {
					files = await fs.readdir(planDir());
				} catch {
					ctx.ui.notify(`${planDir()} not found. Start with /ralphish plan.`, "error");
					return;
				}
				const goalBody = await fs.readFile(goalFile(), "utf8").catch(() => "");
				if (!goalBody.trim()) {
					ctx.ui.notify("Plan has no goal.md (or it's empty) — fill it in first.", "error");
					return;
				}
				if (!files.some((f) => PENDING_RE.test(f))) {
					ctx.ui.notify("Plan has no pending tasks. Create taskNN.md files under # Tasks.", "error");
					return;
				}
				if (!state.name) {
					// Planning state restored from before loop-name storage: the
					// loop dir can't be resolved by name — start over.
					ctx.ui.notify("Planning state predates loop-name storage — start over with /ralphish plan.", "error");
					return;
				}
				state.mode = "running";
				state.goal = goalBody.trim();
				armedPlanPrompt = null; // kickoff has been sent (or discarded) by now
				// The loop name is the dir id, claimed at /ralphish plan; keep
				// the session-id file current (in practice a no-op).
				await writeSessionId(sessionDir, ctx.sessionManager.getSessionId());
				// Capture the tree at loop start as the snapshot baseline.
				await snapshot(pi, ctx, "loop: commenced").catch(() => {});
				state.lastResetCommit = state.prevCommit;
				persist(pi);
				await refreshLoopStatus(ctx);
				const pendingCount = files.filter((f) => PENDING_RE.test(f)).length;
				ctx.ui.notify(`Loop commenced: ${state.name} (${pendingCount} task${pendingCount === 1 ? "" : "s"}).`, "info");
				triggerReset(ctx);
				return;
			}

			if (sub === "reject") {
				if (state.mode !== "planning") {
					ctx.ui.notify("Nothing to reject — run /ralphish plan first.", "warning");
					return;
				}
				// A workshop that never drafted anything leaves only an empty
				// named dir — remove it so plan/reject churn doesn't accumulate.
				// Drafted plans stay in place, resumable as before.
				let cleaned = false;
				if (sessionDir) {
					try {
						if ((await fs.readdir(planDir())).length === 0) {
							await fs.rm(sessionDir, { recursive: true, force: true });
							cleaned = true;
						}
					} catch {
						/* dir already gone */
					}
				}
				state.mode = "idle";
				if (cleaned) {
					state.name = ""; // the loop dir no longer exists
					state.goal = "";
				}
				persist(pi);
				// If the armed kickoff is still sitting unedited in the editor, clear it.
				if (armedPlanPrompt !== null && ctx.mode === "tui") {
					try {
						if (ctx.ui.getEditorText() === armedPlanPrompt) ctx.ui.setEditorText("");
					} catch {
						/* editor unavailable — leave it */
					}
					armedPlanPrompt = null;
				}
				ctx.ui.notify(
					cleaned
						? "Planning cancelled — the empty loop dir was removed."
						: "Planning cancelled. Back to normal chat (plan files left in place).",
					"info",
				);
				return;
			}

			if (sub === "resume") {
				if (state.mode === "running") {
					ctx.ui.notify("A loop is already running in this session.", "warning");
					return;
				}
				if (state.mode === "planning") {
					ctx.ui.notify("A planning workshop is active — /ralphish approve or /ralphish reject first.", "warning");
					return;
				}
				const candidates = await listResumablePlans(path.join(ctx.cwd, ".ralphish"));
				if (candidates.length === 0) {
					ctx.ui.notify(
						"No resumable ralph loops under ./.ralphish/ (a plan needs goal.md and at least one pending task).",
						"warning",
					);
					return;
				}

				let target: ResumablePlan | undefined;
				if (rest) {
					// The user-facing id is the loop name: exact match first,
					// then a unique prefix.
					target = candidates.find((c) => c.loopName === rest);
					if (!target) {
						const prefix = candidates.filter((c) => c.loopName.startsWith(rest));
						if (prefix.length === 1) target = prefix[0];
					}
					if (!target) {
						ctx.ui.notify(
							`No resumable loop named "${rest}". Candidates (most recent first):\n` +
								candidates.map((c) => `  ${c.loopName}`).join("\n"),
							"error",
						);
						return;
					}
				} else if (ctx.hasUI) {
					const currentId = ctx.sessionManager.getSessionId();
					const labels = candidates.map((c) => resumeLabel(c, currentId));
					const choice = await ctx.ui.select("Resume which ralph loop?", labels);
					if (!choice) return; // cancelled
					target = candidates[labels.indexOf(choice)];
					if (!target) return;
				} else {
					ctx.ui.notify(
						"usage: /ralphish resume <loop-name> — candidates (most recent first):\n" +
							candidates.map((c) => `  ${c.loopName}`).join("\n"),
						"warning",
					);
					return;
				}

				try {
					// Validate the plan.
					const goalBody = await fs.readFile(path.join(target.planPath, "goal.md"), "utf8").catch(() => "");
					if (!goalBody.trim()) {
						ctx.ui.notify(`Plan in ${target.planPath} has no goal.md (or it's empty) — cannot resume.`, "error");
						return;
					}
					// Re-point this session at the loop's home dir: the plan is
					// not copied, and there is no source archive — the loop
					// keeps its one dir for its whole life.
					const loopDir = path.dirname(target.planPath);
					const prevSessionId = await readSessionId(loopDir);
					state.name = target.loopName;
					setSessionDir(ctx);
					await writeSessionId(loopDir, ctx.sessionManager.getSessionId());
					await appendLog(
						`- ${new Date().toISOString()} loop resumed in session ${ctx.sessionManager.getSessionId()}${prevSessionId ? ` (from ${prevSessionId})` : ""} — ${target.pending} of ${target.total} tasks pending`,
					);
					// Same loop-entry state as approve; the snapshot chain is the
					// loop's one chain (refs/ralphish/<loop-name>) — adopt its
					// head so this session appends after the last one.
					state.mode = "running";
					state.goal = goalBody.trim();
					state.pendingReset = false;
					state.autoCompactions = 0;
					state.prevCommit = await chainHead(pi, ctx, state.name);
					state.lastResetCommit = null;
					await snapshot(
						pi,
						ctx,
						prevSessionId ? `loop: resumed from ${prevSessionId.slice(0, 8)}` : "loop: resumed",
					).catch(() => {});
					state.lastResetCommit = state.prevCommit;
					persist(pi);
					await refreshLoopStatus(ctx);
					ctx.ui.notify(
						`Loop ${state.name} resumed from ${prevSessionId || "no earlier session"} — ${target.pending} task(s) pending.`,
						"info",
					);
					triggerReset(ctx);
				} catch (err) {
					ctx.ui.notify(`resume failed: ${(err as Error).message}`, "error");
				}
				return;
			}

			if (sub === "revert") {
				if (state.mode === "running") {
					ctx.ui.notify("A loop is running — /ralphish abort first (revert is one-way).", "warning");
					return;
				}
				if (state.mode === "planning") {
					ctx.ui.notify("A planning workshop is active — /ralphish approve or /ralphish reject first.", "warning");
					return;
				}
				if (!sessionDir) {
					ctx.ui.notify("No loop in this session — nothing to revert.", "warning");
					return;
				}
				const commits = await listChainCommits(pi, ctx.cwd, path.basename(sessionDir));
				if (commits.length === 0) {
					ctx.ui.notify("No snapshot chain for this loop — nothing to revert.", "warning");
					return;
				}

				let target: ChainCommit | undefined;
				if (rest) {
					target = commits.find((c) => c.sha.startsWith(rest.toLowerCase()));
					if (!target) {
						ctx.ui.notify(
							`No chain commit matching "${rest}". Recent commits (most recent first):\n` +
								commits.slice(0, 10).map((c) => `  ${c.sha8} ${c.message}`).join("\n"),
							"error",
						);
						return;
					}
				} else if (ctx.hasUI) {
					const labels = commits.map((c) => revertLabel(c));
					const choice = await ctx.ui.select("Revert to which point? (one-way: later commits are dropped)", labels);
					if (!choice) return; // cancelled
					target = commits[labels.indexOf(choice)];
					if (!target) return;
				} else {
					ctx.ui.notify(
						"usage: /ralphish revert <commit> — candidates (most recent first):\n" +
							commits.slice(0, 15).map((c) => `  ${c.sha8} ${c.message}`).join("\n"),
						"warning",
					);
					return;
				}

				try {
					await performRevert(pi, ctx, target, commits, triggerReset);
				} catch (err) {
					ctx.ui.notify(`revert failed: ${(err as Error).message}`, "error");
				}
				return;
			}

			if (sub === "abort") {
				// Manual escape hatch for a running loop ("error out permanently").
				if (state.mode !== "running") {
					ctx.ui.notify("No active ralphish loop to abort.", "warning");
					return;
				}
				state.mode = "idle";
				state.pendingReset = false;
				persist(pi);
				await snapshot(pi, ctx, "loop: aborted").catch(() => {});
				ctx.ui.setStatus("ralphish", undefined); // free the footer
				ctx.ui.notify("ralphish: loop aborted — auto-continue disabled.", "info");
				return;
			}

			ctx.ui.notify(
				"usage:\n" +
					"  /ralphish plan [topic]   arm a planning workshop (kickoff is prefilled; press Enter to start)\n" +
					"  /ralphish approve        sign off the plan and start the loop\n" +
					"  /ralphish reject         cancel planning, back to normal chat\n" +
					"  /ralphish resume [name]  resume an earlier loop (picker, most recent first)\n" +
					"  /ralphish revert [sha]   one-way revert to an event snapshot (picker; re-arms affected tasks)\n" +
					"  /ralphish abort          abort a running loop",
				"warning",
			);
		},
	});
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function latestUserEntryId(ctx: ExtensionContext): string {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i] as { type: string; id: string; message?: { role?: string } };
		if (e.type === "message" && e.message?.role === "user") {
			return e.id;
		}
	}
	return "";
}

// ---------------------------------------------------------------------------
// Emergency-reset reconciliation (tier 2)
// ---------------------------------------------------------------------------

/** Minimal, tolerant JSON extractor: first {...} block in `text`. */
function extractJson(text: string): unknown | null {
	const start = text.indexOf("{");
	if (start === -1) return null;
	let depth = 0;
	let inStr = false;
	let esc = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inStr) {
			if (esc) esc = false;
			else if (ch === "\\") esc = true;
			else if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"') inStr = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) {
				try {
					return JSON.parse(text.slice(start, i + 1));
				} catch {
					return null;
				}
			}
		}
	}
	return null;
}

interface EvaluatorVerdict {
	stuck?: boolean;
	markDone?: number[];
	markFail?: number[];
	assessment?: string;
}

/**
 * Run an LLM evaluation over the conversation + the snapshot diff since the
 * last reset, reconcile the plan from that evidence by renaming task files,
 * and return the reconciled goal card. Any failure falls back to the
 * deterministic current goal card.
 *
 * `event` is the triggering threshold compaction; we use its `preparation`
 * (the messages about to be compacted) and `signal`.
 */
type AgentMessageArray = Parameters<typeof convertToLlm>[0];

async function reconcileForEmergencyReset(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	event: {
		preparation: {
			messagesToSummarize: AgentMessageArray;
			turnPrefixMessages: AgentMessageArray;
			signal?: AbortSignal;
		};
	},
): Promise<string> {
	if (ctx.hasUI) ctx.ui.notify("ralphish: emergency reset (N automatic compactions reached)", "warning");

	const fallback = (): Promise<string> => buildGoalCard();

	// Need a model + auth. Prefer the session's current model; it is already
	// authenticated and avoids a second provider lookup.
	const model = ctx.model as Model<any> | undefined;
	if (!model) return fallback();
	let auth: { ok: boolean; apiKey?: string; headers?: ProviderHeaders; env?: Record<string, string>; error?: string };
	try {
		auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	} catch {
		return fallback();
	}
	if (!auth.ok || !auth.apiKey) return fallback();

	// Evidence: conversation transcript + snapshot diff + plan listing.
	const allMessages = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
	const transcript = serializeConversation(convertToLlm(allMessages));
	const diff = await snapshotDiffSummary(pi, ctx, state.lastResetCommit, state.prevCommit);
	const [goalCard, tasks] = await Promise.all([
		buildGoalCard().catch(() => `## Goal\n${state.goal || "(unknown)"}`),
		listTasks(),
	]);
	const taskList = tasks.map((t) => `- ${t.file}`).join("\n");

	const prompt = [
		"You are supervising a coding agent that may be stuck in a loop.",
		"Below is (a) the ralphish goal card, (b) the task file listing,",
		"(c) the recent conversation transcript, and (d) a git diff summary of",
		"what actually changed since the last reset.",
		"",
		"Decide, FROM EVIDENCE (the diff, not the agent's self-report), which tasks",
		"in the listing are actually complete, which are failed/blocked, and",
		"whether the agent is genuinely stuck making no forward progress.",
		"",
		"Respond with STRICT JSON only, no prose:",
		'{"stuck": boolean, "markDone": [taskNum,...], "markFail": [taskNum,...], "assessment": "one line"}',
		"taskNum values are the integers in the task filenames (e.g. the '1' in 'task01.md').",
		"Do not mark a task done unless the diff shows its '## verify' check would pass.",
		"",
		"=== GOAL CARD ===",
		goalCard,
		"",
		"=== TASK FILES ===",
		taskList || "(none)",
		"",
		"=== DIFF SINCE LAST RESET ===",
		diff,
		"",
		"=== RECENT TRANSCRIPT ===",
		transcript.slice(0, 24_000),
	].join("\n");

	const userMsg: UserMessage = {
		role: "user",
		content: [{ type: "text", text: prompt }],
		timestamp: Date.now(),
	};

	try {
		const response = await complete(
			model,
			{ messages: [userMsg] },
			{
				apiKey: auth.apiKey,
				headers: auth.headers,
				env: auth.env,
				maxTokens: 1024,
				signal: event.preparation.signal,
				cacheRetention: "none",
			},
		);
		const text = response.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join("\n");
		const parsed = extractJson(text) as EvaluatorVerdict | null;
		if (!parsed) return fallback();

		const done = Array.isArray(parsed.markDone) ? parsed.markDone.filter((n) => Number.isFinite(n)) : [];
		const failed = Array.isArray(parsed.markFail) ? parsed.markFail.filter((n) => Number.isFinite(n)) : [];
		const reason = parsed.assessment || "emergency evaluator";

		if (done.length || failed.length) {
			await evaluatorMarks(done, failed, reason).catch(() => {});
			await refreshLoopStatus(ctx);
		}

		// If the evaluator says we're stuck with no completions at all, end the
		// loop rather than reset-and-spin forever ("error out permanently").
		if (parsed.stuck && done.length === 0 && failed.length === 0) {
			state.mode = "idle";
			state.pendingReset = false;
			persist(pi);
			await snapshot(pi, ctx, "loop: aborted (stuck)").catch(() => {});
			ctx.ui.setStatus("ralphish", undefined);
			if (ctx.hasUI) ctx.ui.notify("ralphish: evaluator reports stuck — loop ended.", "warning");
		}

		return buildGoalCard();
	} catch {
		return fallback();
	}
}