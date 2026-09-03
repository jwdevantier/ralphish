/**
 * ralphish — a goal-driven "Ralph loop" with a human-sign-off workshop
 * and a built-in, loop-scoped auto-continue.
 *
 * Design doc: ../dsv4p-session-mgmt.md §5  (original sketch: ../training-wheels.md)
 * Redesign notes: ../UPDATE-RALPHISH-PLAN.md
 *
 * The loop is a *context invariant*, not a state machine: once the plan exists,
 * every turn injects the goal card and every goal transition resets the
 * context. So Ctrl-C → ask a question → "continue" just works.
 *
 * THE FILESYSTEM IS THE STATE. The plan is a directory of files under
 * ./.ralphish/<session>/PLAN/:
 *
 *   goal.md           over-arching goal (prose; frozen at approve)
 *   context.md        project summary / non-functional requirements (prose)
 *   taskNN.md         a pending task (free-form markdown body)
 *   taskNN.done.md    …after goal_update(done)   (renamed from taskNN.md)
 *   taskNN.fail.md    …after goal_update(fail)
 *   taskNN.skip.md    …after goal_update(skip)
 *   log.md            append-only audit trail (extension-maintained)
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
 *   /ralphish abort          abort a running loop ("error out permanently")
 *   goal_update(status, note[, task])   mark a task done/fail/skip → reset
 *
 * OFF-LIMITS: in running mode the WHOLE ./.ralphish/<session>/ is off-limits to
 * the LLM's mutating tools (write, edit, bash referencing the dir). read/ls/
 * grep/find stay allowed so the agent can inspect the plan after a reset.
 * During planning the dir is fully writable. goal_update is an extension-
 * internal rename, not a tool-guarded op, so it is unaffected.
 *
 * Ground truth (the whole ./.ralphish/<session>/) is NEVER directly writable by
 * the LLM in running mode — only goal_update (and approve) change it. The
 * snapshot chain (refs/ralphish/<session>) records per-turn commits without
 * touching the user's index, HEAD, or branch (doc §3.4).
 *
 * STANDALONE AUTO-CONTINUE: this extension brings its own post-compaction
 * continuation, active ONLY while a loop is running (state.mode === "running"):
 *
 *   running + Ralph reset (boundary/emergency) → goal-card continuation
 *   running + ordinary manual/threshold compaction → short "keep going" nudge
 *   not running + any compaction              → nothing
 *
 * If a global auto-continue extension is also installed, it will double-fire
 * during a loop; either uninstall it or add the §5.8 guard
 * (`if (event.fromExtension && details?.ralph) return;`) to its handler.
 *
 * EMERGENCY RESET (doc §5.6 tier 2): after MAX_AUTO_COMPACTIONS ordinary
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
import type { Model, UserMessage } from "@earendil-works/pi-ai";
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
	pendingReset: boolean; // fire a boundary reset on the next agent_settled
	autoCompactions: number; // threshold compactions since last ralph reset
	prevCommit: string | null; // head of the snapshot chain
	lastResetCommit: string | null; // snapshot at loop start / last ralph reset
}

const STATE_ENTRY = "ralphish-state";
const RESET_INSTRUCTIONS = "ralph-reset";
const MAX_AUTO_COMPACTIONS = 3; // "permit N regular compactions" — doc §5.6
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
	pendingReset: false,
	autoCompactions: 0,
	prevCommit: null,
	lastResetCommit: null,
};
let sessionDir = ""; // resolved at session_start / first command use
// Kickoff prompt armed by /ralphish plan (TUI prefill). Transient UI state —
// used by /ralphish reject to clear the editor if it still holds, unedited,
// the armed kickoff. Not part of the persisted State.
let armedPlanPrompt: string | null = null;

function setSessionDir(ctx: ExtensionContext): void {
	sessionDir = path.join(ctx.cwd, ".ralphish", ctx.sessionManager.getSessionId());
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

// ---------------------------------------------------------------------------
// Persistence (custom entries, excluded from LLM context — doc §4.2)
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
	const dest = path.join(planDir(), `task${target.num}.${status}.md`);
	await fs.rename(target.path, dest);
	await appendLog(`- ${new Date().toISOString()} task${target.num}${title ? ` (${title})` : ""} → ${status} — ${note}`);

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
		await fs.rename(t.path, path.join(planDir(), `task${t.num}.${st}.md`));
		lines.push(`- ${new Date().toISOString()} task${t.num}${title ? ` (${title})` : ""} → ${st} — (evaluator) ${reason}`);
	}
	if (lines.length) await appendLog(lines.join("\n"));
}

// ---------------------------------------------------------------------------
// Git snapshot chain (doc §3.4) — per-turn commits on refs/ralphish/<id>
// ---------------------------------------------------------------------------

async function gitExec(pi: ExtensionAPI, ctx: ExtensionContext, args: string[]): Promise<string> {
	const result = await pi.exec("git", args, { cwd: ctx.cwd, timeout: 30_000 });
	if (result.code !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
	}
	return result.stdout;
}

async function snapshot(pi: ExtensionAPI, ctx: ExtensionContext, message: string): Promise<void> {
	if (!sessionDir) return;
	const ref = `refs/ralphish/${ctx.sessionManager.getSessionId()}`;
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
		process.env.GIT_INDEX_FILE = prevIndex;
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
		setSessionDir(ctx);
		void ensureGitIgnore(ctx);
		restoreFromEntries(ctx);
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

	// --- off-limits guard: the whole ./.ralphish/<session>/ is ground truth -----

	pi.on("tool_call", (event, ctx) => {
		if (state.mode !== "running") return; // planning: the dir is writable

		const root = path.resolve(ctx.cwd, sessionDir);
		const rel = path.relative(ctx.cwd, sessionDir); // e.g. ".ralphish/<id>"
		const under = (p: string): boolean => {
			if (!p) return false;
			const r = path.resolve(ctx.cwd, p);
			return r === root || r.startsWith(root + path.sep);
		};

		if (isToolCallEventType("write", event) && under(event.input.path)) {
			return { block: true, reason: "./.ralphish/<session>/ is off-limits while a ralph loop is running; use goal_update" };
		}
		if (isToolCallEventType("edit", event) && under(event.input.path)) {
			return { block: true, reason: "./.ralphish/<session>/ is off-limits while a ralph loop is running; use goal_update" };
		}
		if (isToolCallEventType("bash", event)) {
			const cmd = event.input.command ?? "";
			// Block bash that references the session dir (mutating or not — the
			// agent can inspect the plan with the read/ls/grep/find tools).
			if (cmd.includes(sessionDir) || cmd.includes(rel)) {
				return { block: true, reason: "./.ralphish/<session>/ is off-limits while a ralph loop is running; use goal_update" };
			}
		}
	});

	// --- snapshot chain per turn (doc §3.4) ------------------------------------

	pi.on("turn_end", async (event, ctx) => {
		if (state.mode !== "running") return;
		await snapshot(pi, ctx, `turn ${event.turnIndex}`).catch(() => {});
	});

	// --- the Ralph reset: custom compaction (doc §5.6) --------------------------

	pi.on("session_before_compact", async (event, ctx) => {
		if (event.customInstructions === RESET_INSTRUCTIONS) {
			const card = await buildGoalCard().catch(
				() => `## Goal\n${state.goal || "(unknown)"}\n\n## Current task\n(see ./.ralphish/<session>/PLAN)`,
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

		// Emergency tier (doc §5.6): N automatic compactions without a goal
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
			// A Ralph reset (boundary or emergency) just completed. Reset the
			// compaction counter and own the continuation.
			state.autoCompactions = 0;
			state.lastResetCommit = state.prevCommit;
			sendContinuation(details.emergency ? RALPH_EMERGENCY_CONTINUE : RALPH_RESET_CONTINUE);
		} else if (state.mode === "running" && (event.reason === "manual" || event.reason === "threshold")) {
			// Ordinary compaction mid-loop: integrated auto-continue nudge.
			if (event.reason === "threshold") state.autoCompactions += 1;
			sendContinuation(RALPH_MIDTASK_CONTINUE);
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

	// --- the one tool (doc §5.5) -------------------------------------------------

	const goalUpdateParams = Type.Object({
		status: StringEnum(["done", "fail", "skip"] as const),
		note: Type.String({ description: "One line; becomes the git snapshot commit message" }),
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
				await snapshot(pi, ctx, params.note); // milestone commit, message = note

				if (next !== null) {
					// More work: reset to the next task. pendingReset is guarded so a
					// re-entered duplicate goal_update doesn't double-arm the reset.
					if (!state.pendingReset) state.pendingReset = true;
					persist(pi);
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
				const card = await buildGoalCard().catch(() => state.goal);
				try {
					await pi.sendUserMessage(`Ralph loop complete — all tasks finished.\n\n${card}`, { deliverAs: "followUp" });
				} catch {
					/* ignore */
				}
				if (ctx.hasUI) ctx.ui.notify("ralphish: loop complete", "info");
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
				await fs.mkdir(planDir(), { recursive: true });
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
				state.mode = "running";
				state.goal = goalBody.trim();
				armedPlanPrompt = null; // kickoff has been sent (or discarded) by now
				// Capture the tree at loop start as the snapshot baseline.
				await snapshot(pi, ctx, "loop commenced").catch(() => {});
				state.lastResetCommit = state.prevCommit;
				persist(pi);
				ctx.ui.notify("Loop commenced.", "info");
				triggerReset(ctx);
				return;
			}

			if (sub === "reject") {
				if (state.mode !== "planning") {
					ctx.ui.notify("Nothing to reject — run /ralphish plan first.", "warning");
					return;
				}
				state.mode = "idle";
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
				ctx.ui.notify("Planning cancelled. Back to normal chat (plan files left in place).", "info");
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
				ctx.ui.notify("ralphish: loop aborted — auto-continue disabled.", "info");
				return;
			}

			ctx.ui.notify(
				"usage:\n" +
					"  /ralphish plan [topic]   arm a planning workshop (kickoff is prefilled; press Enter to start)\n" +
					"  /ralphish approve        sign off the plan and start the loop\n" +
					"  /ralphish reject         cancel planning, back to normal chat\n" +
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
// Emergency-reset reconciliation (doc §5.6 tier 2)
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
	let auth: { ok: boolean; apiKey?: string; headers?: Record<string, string>; env?: Record<string, string>; error?: string };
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
		}

		// If the evaluator says we're stuck with no completions at all, end the
		// loop rather than reset-and-spin forever ("error out permanently").
		if (parsed.stuck && done.length === 0 && failed.length === 0) {
			state.mode = "idle";
			state.pendingReset = false;
			persist(pi);
			if (ctx.hasUI) ctx.ui.notify("ralphish: evaluator reports stuck — loop ended.", "warning");
		}

		return buildGoalCard();
	} catch {
		return fallback();
	}
}