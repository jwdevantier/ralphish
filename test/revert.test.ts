/**
 * Integration test for /ralphish revert — the one-way rewind.
 * Runs the real ralphish.ts factory against a mock ExtensionAPI with a REAL
 * git repository (real snapshot chain, real tree restore, real ref rewind).
 *
 *   node --experimental-strip-types test/revert.test.ts
 */
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import factory from "../ralphish.ts";

const execFile = promisify(execFileCb);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ralphish-revert-"));
	const ralphishRoot = path.join(cwd, ".ralphish");
	const sess = "aaaaaaaa-bbbb-4bbb-8bbb-cccccccccccc"; // the session this test runs as
	const loop = "wily-noether"; // loop name = dir name; its chain is loop-keyed
	const ref = `refs/ralphish/${loop}`;
	const plan = path.join(ralphishRoot, loop, "PLAN");

	// --- a REAL git repo, so the chain and the restore are real ---------------
	process.env.GIT_AUTHOR_NAME = process.env.GIT_AUTHOR_EMAIL = "ralphish-test";
	process.env.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_EMAIL = "ralphish-test";
	await execFile("git", ["init", "-q"], { cwd });
	await fs.writeFile(path.join(cwd, "seed.txt"), "seed\n", "utf8");

	// --- fixture plan: 3 tasks, resumable in its own session -------------------
	await fs.mkdir(plan, { recursive: true });
	const mk = async (name: string, body: string) => fs.writeFile(path.join(plan, name), body, "utf8");
	await mk("goal.md", "# Revert drill\n");
	await mk("context.md", "context\n");
	await mk("task01.md", "# First\n");
	await mk("task02.md", "# Second\n");
	await mk("task03.md", "# Third\n");
	await fs.writeFile(path.join(ralphishRoot, loop, "session-id"), sess + "\n", "utf8");

	// --- mock ExtensionAPI (exec is REAL git) -----------------------------------
	const execCalls: string[][] = [];
	const notifications: Array<{ message: string; type: string }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const sentMessages: string[] = [];
	const compacts: unknown[] = [];
	const entries: Array<{ type: string; data: unknown }> = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	let command:
		| {
				getArgumentCompletions?: (p: string) => Promise<unknown>;
				handler: (args: string, ctx: unknown) => Promise<void>;
		  }
		| undefined;
	let tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> } | undefined;

	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, handler);
		},
		registerTool: (def: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
			tool = def;
		},
		registerCommand: (
			_name: string,
			def: {
				getArgumentCompletions?: (p: string) => Promise<unknown>;
				handler: (args: string, ctx: unknown) => Promise<void>;
			},
		) => {
			command = def;
		},
		appendEntry: (type: string, data: unknown) => {
			entries.push({ type, data });
		},
		sendUserMessage: async (text: string) => {
			sentMessages.push(text);
		},
		exec: async (_cmd: string, args: string[], opts: { cwd: string }) => {
			execCalls.push(args.map(String));
			try {
				const { stdout } = await execFile("git", args.map(String), { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024 });
				return { code: 0, stdout, stderr: "", killed: false };
			} catch (err) {
				const e = err as { code?: number; stdout?: string; stderr?: string };
				return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "", killed: false };
			}
		},
	} as never;

	factory(pi);
	assert.ok(command, "ralphish command registered");

	const mkCtx = (over: Record<string, unknown> = {}) =>
		({
			cwd,
			mode: "print",
			hasUI: false,
			ui: {
				notify: (message: string, type = "info") => notifications.push({ message, type }),
				setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			},
			sessionManager: {
				getSessionId: () => sess,
				getEntries: () => entries.map((e) => ({ type: "custom", customType: e.type, data: e.data })),
				getBranch: () => [],
			},
			compact: (opts: unknown) => compacts.push(opts),
			...over,
		}) as never;
	const ctx = mkCtx();

	await handlers.get("session_start")!({}, ctx);

	// helper: real git in the test repo
	const git = async (...args: string[]) => (await execFile("git", args, { cwd })).stdout;
	const logSubjects = async () =>
		(await git("log", "--format=%s", ref)).trim().split("\n").filter((l) => l.trim());
	const stateEntry = () =>
		entries.filter((e) => e.type === "ralphish-state").at(-1)?.data as {
			mode: string;
			prevCommit: string | null;
			lastResetCommit: string | null;
		};

	// --- 1. build a loop and drive it to completion -----------------------------
	await command!.handler(`resume ${loop}`, ctx);
	assert.ok((await logSubjects()).includes("loop: resumed from aaaaaaaa"), "chain root committed");

	// task 1: a.txt appears
	await fs.writeFile(path.join(cwd, "a.txt"), "v1\n", "utf8");
	await tool!.execute("t1", { status: "done", note: "task one done" }, undefined, undefined, ctx);
	// task 2: a.txt changes, b.txt appears (own second — keeps re-arm dating exact)
	await sleep(1100);
	await fs.writeFile(path.join(cwd, "a.txt"), "v2\n", "utf8");
	await fs.writeFile(path.join(cwd, "b.txt"), "from task two\n", "utf8");
	await tool!.execute("t2", { status: "done", note: "task two done" }, undefined, undefined, ctx);
	// task 3: a.txt changes again, c.txt appears, and the task FAILS → loop completes
	await sleep(1100);
	await fs.writeFile(path.join(cwd, "a.txt"), "v3\n", "utf8");
	await fs.writeFile(path.join(cwd, "c.txt"), "from task three\n", "utf8");
	await tool!.execute("t3", { status: "fail", note: "task three failed" }, undefined, undefined, ctx);

	assert.deepEqual(
		await logSubjects(),
		["loop: complete", "task/fail: task three failed", "task/done: task two done", "task/done: task one done", "loop: resumed from aaaaaaaa"],
		"chain after the loop: one event commit per transition",
	);
	assert.equal(stateEntry().mode, "idle", "loop complete → idle");

	// a stray file, never committed by any event — revert must leave it alone
	await fs.writeFile(path.join(cwd, "junk.txt"), "never committed\n", "utf8");

	// --- 2. revert by sha (print mode): one-way rewind to "task one done" -------
	const fullLog = (await git("log", "--format=%H %s", ref)).trim().split("\n");
	const taskOneSha = fullLog.find((l) => l.endsWith("task one done"))!.split(" ")[0]!;
	const taskOneSha8 = taskOneSha.slice(0, 8);

	await command!.handler(`revert ${taskOneSha}`, ctx);

	// tree restored: a.txt back to v1, b/c deleted, seed + junk untouched
	assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "v1\n", "modified file restored to target");
	await assert.rejects(fs.stat(path.join(cwd, "b.txt")), { code: "ENOENT" }, "file added after target deleted");
	await assert.rejects(fs.stat(path.join(cwd, "c.txt")), { code: "ENOENT" }, "file added after target deleted");
	assert.equal(await fs.readFile(path.join(cwd, "seed.txt"), "utf8"), "seed\n", "pre-loop file untouched");
	assert.equal(await fs.readFile(path.join(cwd, "junk.txt"), "utf8"), "never committed\n", "untracked file left alone");

	// plan re-armed: task02/task03 pending again, task01 stays done
	const files = await fs.readdir(plan);
	assert.ok(files.includes("task01.done.md"), "task01 (before target) stays done");
	assert.ok(files.includes("task02.md"), "task02 re-armed to pending");
	assert.ok(files.includes("task03.md"), "task03 re-armed to pending");
	assert.ok(!files.includes("task02.done.md") && !files.includes("task03.fail.md"), "suffixed markers gone");

	// chain rewound: later commits dropped, marker on top of the target
	const after1 = await logSubjects();
	assert.deepEqual(
		after1,
		[`revert: to ${taskOneSha8} — dropped 3, re-armed 2`, "task/done: task one done", "loop: resumed from aaaaaaaa"],
		"one-way: commits after the target are dropped from the chain",
	);

	// loop re-entered at task 2; footer + state + reset
	assert.equal(stateEntry().mode, "running", "loop re-entered after revert");
	assert.equal(stateEntry().prevCommit, (await git("rev-parse", ref)).trim(), "prevCommit = marker (ref head)");
	assert.equal(stateEntry().lastResetCommit, stateEntry().prevCommit, "eval baseline at the revert point");
	const live = statuses.filter((s) => s.text !== undefined).at(-1);
	assert.match(live!.text!, /^⟳ wily-noether · 2\/3 · Second$/, "footer re-entered at task 2");
	assert.equal(compacts.length, 2, "revert triggers a boundary reset (resume's + revert's)");
	const logBody = await fs.readFile(path.join(plan, "log.md"), "utf8");
	assert.match(logBody, new RegExp(`revert: to ${taskOneSha8} — dropped 3 commit\\(s\\), re-armed 2 task\\(s\\)`), "log.md records the revert");

	// --- 3. guards ---------------------------------------------------------------
	const nots = () => notifications.map((n) => n.message);
	await command!.handler(`revert ${taskOneSha}`, ctx); // running now
	assert.ok(nots().some((m) => m.includes("abort first")), "revert refused while running");

	await command!.handler("abort", ctx); // idle again; commits "loop: aborted"
	await command!.handler("revert deadbeef", ctx);
	assert.ok(nots().some((m) => m.includes('No chain commit matching "deadbeef"')), "unknown sha refused with candidate list");

	notifications.length = 0;
	await command!.handler("revert", ctx); // print mode, no arg
	assert.ok(nots().some((m) => m.includes("usage: /ralphish revert")), "print mode without sha shows usage");

	// --- 4. picker path (hasUI) — revert AGAIN to the same point ----------------
	notifications.length = 0;
	const ctx2 = mkCtx({
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (message: string, type = "info") => notifications.push({ message, type }),
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			select: async (title: string, options: string[]) => {
				assert.match(title, /one-way/, "picker title warns it is one-way");
				assert.ok(options.length >= 3, "picker lists the loop's chain");
				assert.match(options[0]!, /↩|⟳|▶|✓|·/, "labels carry event icons");
				const pick = options.find((o) => o.includes("task one done"));
				assert.ok(pick, "task-one commit listed");
				return pick;
			},
		},
	});
	await command!.handler("revert", ctx2);

	const after2 = await logSubjects();
	assert.deepEqual(
		after2,
		[`revert: to ${taskOneSha8} — dropped 2, re-armed 0`, "task/done: task one done", "loop: resumed from aaaaaaaa"],
		"picker revert drops everything after the target again (marker + aborted this time)",
	);
	assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "v1\n", "tree still at the target");
	// junk.txt was committed by the first marker (add -A), so the second
	// one-way revert past it deletes it — full rollback means full rollback.
	await assert.rejects(fs.stat(path.join(cwd, "junk.txt")), { code: "ENOENT" }, "committed-after-target file is deleted on re-revert");
	assert.equal(stateEntry().mode, "running", "loop re-entered again (task02/03 pending)");
	const lastN = notifications.at(-1)!.message;
	assert.match(lastN, /re-armed 0/, "nothing left to re-arm the second time");
	assert.match(lastN, /Loop re-entered at task 2\/3/);

	// --- 5. completions ------------------------------------------------------------
	const subs = (await command!.getArgumentCompletions?.("re")) as Array<{ value: string }>;
	assert.deepEqual(subs.map((s) => s.value), ["reject", "resume", "revert"], "revert in subcommand completion");

	const shaCands = (await command!.getArgumentCompletions?.("revert ")) as Array<{
		value: string;
		label: string;
		description: string;
	}>;
	assert.ok(Array.isArray(shaCands) && shaCands.length >= 3, "sha completions from the real chain");
	assert.match(shaCands[0]!.value, /^[0-9a-f]{40}$/, "most recent commit first (full sha)");
	assert.match(shaCands[0]!.label, /revert: to/, "head is the revert marker");
	const filtered = (await command!.getArgumentCompletions?.(`revert ${taskOneSha.slice(0, 6)}`)) as Array<{ value: string }>;
	assert.equal(filtered?.length, 1, "sha-prefix filter narrows to the target");

	// --- 6. no loop in a fresh session ------------------------------------------------
	// A brand-new session: session_start restores no state → no loop → revert
	// has nothing to do.
	const ctxFresh = mkCtx({
		sessionManager: {
			getSessionId: () => "99999999-9999-4999-8999-999999999999",
			getEntries: () => [],
			getBranch: () => [],
		},
	});
	await handlers.get("session_start")!({}, ctxFresh);
	await command!.handler("revert", ctxFresh);
	assert.ok(nots().some((m) => m.includes("No loop in this session")), "no loop → nothing to revert");

	console.log("ALL REVERT TESTS PASSED");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
