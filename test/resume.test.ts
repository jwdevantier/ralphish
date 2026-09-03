/**
 * Integration test for /ralphish resume, loop naming, the footer status,
 * and the event-based snapshot chain (compaction chapter marks, emergency
 * ordering, event-tagged commit messages).
 * Runs the real ralphish.ts factory against a mock ExtensionAPI and a
 * fixture .ralphish/ tree in a temp dir.
 *
 *   node --experimental-strip-types test/resume.test.ts
 */
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import factory from "../ralphish.ts";

async function main() {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ralphish-resume-"));
	const ralphishRoot = path.join(cwd, ".ralphish");

	// --- fixtures -------------------------------------------------------------
	const mk = async (sess: string, files: Record<string, string>) => {
		const dir = path.join(ralphishRoot, sess, "PLAN");
		await fs.mkdir(dir, { recursive: true });
		for (const [name, body] of Object.entries(files)) {
			await fs.writeFile(path.join(dir, name), body, "utf8");
		}
	};

	// recent loop: 1 of 2 pending (this is the one we resume)
	await mk("11111111-aaaa-4aaa-8aaa-111111111111", {
		"goal.md": "# Fix the build\n\nMake CI green.\n",
		"task01.done.md": "# Fix typo\ndone stuff\n",
		"task02.md": "# Fix the linker\nmore stuff\n",
	});
	await fs.writeFile(path.join(ralphishRoot, "11111111-aaaa-4aaa-8aaa-111111111111", "name"), "hungry-einstein\n", "utf8");
	// older loop: 1 of 1 pending
	await mk("22222222-bbbb-4bbb-8bbb-222222222222", {
		"goal.md": "Write the docs\n",
		"task01.md": "# README\n",
	});
	await fs.writeFile(path.join(ralphishRoot, "22222222-bbbb-4bbb-8bbb-222222222222", "name"), "nostalgic-turing\n", "utf8");
	// complete loop: nothing pending — must not be listed
	await mk("33333333-cccc-4ccc-8ccc-333333333333", {
		"goal.md": "Done deal\n",
		"task01.done.md": "# All\n",
	});
	// junk dir: no PLAN
	await fs.mkdir(path.join(ralphishRoot, "44444444-dddd-4ddd-8ddd-444444444444"), { recursive: true });
	// archived loop: pending tasks, but resumed elsewhere — must not be listed
	await mk("77777777-gggg-4ggg-8ggg-777777777777", {
		"goal.md": "Stale\n",
		"task01.md": "# Stale task\n",
	});
	await fs.writeFile(path.join(ralphishRoot, "77777777-gggg-4ggg-8ggg-777777777777", "name"), "sleepy-tesla\n", "utf8");
	await fs.writeFile(path.join(ralphishRoot, "77777777-gggg-4ggg-8ggg-777777777777", "ARCHIVED"), "- archived\n", "utf8");
	// current session dir: empty (no PLAN yet)
	await fs.mkdir(path.join(ralphishRoot, "55555555-eeee-4eee-8eee-555555555555"), { recursive: true });

	// make the "docs" loop clearly older (files AND dir — dir mtime is the
	// rename signal, so the scan includes it)
	const old = new Date(Date.now() - 6 * 60 * 60 * 1000);
	const plan2222 = path.join(ralphishRoot, "22222222-bbbb-4bbb-8bbb-222222222222", "PLAN");
	await fs.utimes(path.join(plan2222, "goal.md"), old, old);
	await fs.utimes(path.join(plan2222, "task01.md"), old, old);
	await fs.utimes(plan2222, old, old);

	// --- mock ExtensionAPI ------------------------------------------------------
	const execCalls: string[][] = [];
	const notifications: Array<{ message: string; type: string }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const sentMessages: string[] = [];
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
		exec: async (_cmd: string, args: string[]) => {
			execCalls.push(args.map(String));
			return { code: 0, stdout: "deadbeef\n", stderr: "", killed: false };
		},
	} as never;

	factory(pi);
	assert.ok(command, "ralphish command registered");
	assert.ok(tool && tool.name === "goal_update", "goal_update tool registered");
	assert.ok(!handlers.has("turn_end"), "per-turn snapshot handler is gone (event-based chain)");

	// commit messages written to the snapshot chain so far, in order
	const commitMessages = () =>
		execCalls
			.filter((a) => a[0] === "commit-tree")
			.map((a) => String(a[a.indexOf("-m") + 1]));

	const ui = {
		notify: (message: string, type = "info") => notifications.push({ message, type }),
		setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
	};
	const ctx = {
		cwd,
		mode: "print",
		hasUI: false,
		ui,
		sessionManager: {
			getSessionId: () => "55555555-eeee-4eee-8eee-555555555555",
			getEntries: () => [],
			getBranch: () => [],
		},
		compact: () => {},
	} as never;

	// fire session_start so the module resolves sessionDir (pi always does this)
	await handlers.get("session_start")!({}, ctx);

	// --- 1. completions: ordering most-recent-first, archived/complete/junk out --
	const completions = (await command!.getArgumentCompletions?.("resume ")) as Array<{
		value: string;
		label: string;
		description: string;
	}>;
	assert.ok(Array.isArray(completions), "resume completions returned");
	assert.deepEqual(
		completions.map((c) => c.value),
		["11111111-aaaa-4aaa-8aaa-111111111111", "22222222-bbbb-4bbb-8bbb-222222222222"],
		"candidates: most recent first; complete, junk, and ARCHIVED excluded",
	);
	assert.match(completions[0]!.label, /hungry-einstein/, "label leads with the loop name");

	// subcommand completion
	const subs = (await command!.getArgumentCompletions?.("re")) as Array<{ value: string }>;
	assert.deepEqual(subs.map((s) => s.value), ["reject", "resume", "revert"], "subcommand completion");

	// --- 2. resume by session id (print mode: direct, no picker) ---------------
	await command!.handler("resume 11111111-aaaa-4aaa-8aaa-111111111111", ctx);

	const dstPlan = path.join(ralphishRoot, "55555555-eeee-4eee-8eee-555555555555", "PLAN");
	const copied = await fs.readdir(dstPlan);
	assert.ok(copied.includes("goal.md"), "goal.md copied");
	assert.ok(copied.includes("task02.md"), "pending task copied");
	assert.ok(copied.includes("task01.done.md"), "done task copied (audit trail)");
	const log = await fs.readFile(path.join(dstPlan, "log.md"), "utf8");
	assert.match(log, /loop resumed in session 55555555.*\(from 11111111-aaaa-4aaa-8aaa-111111111111\) — 1 of 2 tasks pending/);

	// loop name inherited, source archived
	const dstName = await fs.readFile(path.join(ralphishRoot, "55555555-eeee-4eee-8eee-555555555555", "name"), "utf8");
	assert.equal(dstName.trim(), "hungry-einstein", "loop keeps its name across resumes");
	await assert.rejects(
		fs.readFile(path.join(ralphishRoot, "77777777-gggg-4ggg-8ggg-777777777777", "ARCHIVED")),
		{ name: "ENOENT" },
	).catch(() => {}); // (7777 already archived by the fixture; just a sanity no-op)
	assert.ok(
		await fs.stat(path.join(ralphishRoot, "11111111-aaaa-4aaa-8aaa-111111111111", "ARCHIVED")).then(
			() => true,
			() => false,
		),
		"source session marked ARCHIVED",
	);
	const srcLog = await fs.readFile(
		path.join(ralphishRoot, "11111111-aaaa-4aaa-8aaa-111111111111", "PLAN", "log.md"),
		"utf8",
	);
	assert.match(srcLog, /this copy is archived/, "source log records the fork");
	const srcFiles = await fs.readdir(path.join(ralphishRoot, "11111111-aaaa-4aaa-8aaa-111111111111", "PLAN"));
	assert.ok(srcFiles.includes("task02.md"), "source plan files untouched");

	// state persisted as running with the resumed goal + name
	const stateEntry = entries.filter((e) => e.type === "ralphish-state").at(-1)?.data as {
		mode: string;
		goal: string;
		name: string;
	};
	assert.equal(stateEntry.mode, "running");
	assert.equal(stateEntry.goal, "# Fix the build\n\nMake CI green.");
	assert.equal(stateEntry.name, "hungry-einstein");

	// footer status: live task progress
	const live = statuses.filter((s) => s.text !== undefined).at(-1);
	assert.ok(live, "a status was set");
	assert.equal(live!.key, "ralphish");
	assert.match(live!.text!, /^⟳ hungry-einstein · 2\/2 · Fix the linker$/, "footer shows name + task/total + title");

	// notify mentions the name
	assert.ok(
		notifications.some((n) => n.message.includes("hungry-einstein") && n.message.includes("11111111-aaaa")),
		"resumed notification names the loop",
	);
	assert.ok(commitMessages().includes("loop: resumed from 11111111"), "resume root commit is event-tagged");

	// --- 3. guards --------------------------------------------------------------
	// now running: resume must refuse
	await command!.handler("resume 22222222-bbbb-4bbb-8bbb-222222222222", ctx);
	assert.ok(
		notifications.some((n) => n.message.includes("already running")),
		"resume refused while running",
	);

	// --- 4. unknown id ----------------------------------------------------------
	// reset module state to idle via abort; abort also frees the footer
	await command!.handler("abort", ctx);
	assert.ok(statuses.some((s) => s.text === undefined), "abort clears the footer status");
	assert.ok(commitMessages().includes("loop: aborted"), "abort commits a chapter mark");
	await command!.handler("resume deadbeef-0000", ctx);
	assert.ok(
		notifications.some((n) => n.message.includes('No resumable loop for session "deadbeef-0000"')),
		"unknown id error lists candidates",
	);
	// the archived source (1111) must no longer be offered; the forked copy in
	// this session (log.md written seconds ago) is now the most recent
	const afterArchive = (await command!.getArgumentCompletions?.("resume ")) as Array<{ value: string }>;
	assert.deepEqual(
		afterArchive.map((c) => c.value),
		["55555555-eeee-4eee-8eee-555555555555", "22222222-bbbb-4bbb-8bbb-222222222222"],
		"archived source hidden from completions; own plan listed first (most recent)",
	);

	// --- 5. refuse to clobber an existing local plan -----------------------------
	// current session HAS a plan (from step 2) with pending tasks and mode is idle.
	// Trying to resume a DIFFERENT loop must refuse — without archiving it.
	await command!.handler("resume 22222222-bbbb-4bbb-8bbb-222222222222", ctx);
	assert.ok(
		notifications.some((n) => n.message.includes("already contains a plan")),
		"refuses to clobber existing plan",
	);
	assert.ok(
		await fs.stat(path.join(ralphishRoot, "22222222-bbbb-4bbb-8bbb-222222222222", "ARCHIVED")).then(
			() => false,
			() => true,
		),
		"refused resume does not archive the target",
	);

	// --- 6. resume own session's plan (source == destination, no copy) -----------
	await command!.handler("resume 55555555-eeee-4eee-8eee-555555555555", ctx);
	assert.ok(
		notifications.some((n) => n.message.includes("hungry-einstein") && n.message.includes("55555555")),
		"resuming own session's plan works (no copy, name kept)",
	);
	const logAfter = await fs.readFile(path.join(dstPlan, "log.md"), "utf8");
	assert.match(logAfter, /loop resumed in session 55555555.*\(from 55555555-eeee-4eee-8eee-555555555555\)/);

	// --- 7. picker path (hasUI) --------------------------------------------------
	const ctx2 = {
		cwd,
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (message: string, type = "info") => notifications.push({ message, type }),
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			select: async (_title: string, options: string[]) => {
				assert.ok(options.length >= 2, "picker lists candidates");
				assert.match(options[0]!, /hungry-einstein/, "most recent (this session's fork) listed first");
				const pick = options.find((o) => o.includes("nostalgic-turing"));
				assert.ok(pick, "nostalgic-turing listed");
				return pick;
			},
		},
		sessionManager: {
			getSessionId: () => "66666666-ffff-4fff-8fff-666666666666",
			getEntries: () => [],
			getBranch: () => [],
		},
		compact: () => {},
	} as never;
	await command!.handler("abort", ctx2); // make sure idle
	await command!.handler("resume", ctx2);
	assert.ok(
		notifications.some((n) => n.message.includes("Loop nostalgic-turing resumed")),
		"picker resume works and names the loop",
	);
	const dst2 = path.join(ralphishRoot, "66666666-ffff-4fff-8fff-666666666666", "PLAN");
	assert.ok((await fs.readdir(dst2)).includes("task01.md"), "plan copied into new session");
	assert.equal(
		(await fs.readFile(path.join(ralphishRoot, "66666666-ffff-4fff-8fff-666666666666", "name"), "utf8")).trim(),
		"nostalgic-turing",
		"name copied to the new session",
	);
	assert.ok(
		await fs.stat(path.join(ralphishRoot, "22222222-bbbb-4bbb-8bbb-222222222222", "ARCHIVED")).then(
			() => true,
			() => false,
		),
		"picker resume archives the source",
	);
	const live2 = statuses.filter((s) => s.text !== undefined).at(-1);
	assert.match(live2!.text!, /^⟳ nostalgic-turing · 1\/1 · README$/, "footer updated for the resumed loop");
	assert.ok(commitMessages().includes("loop: resumed from 22222222"), "picker resume commits its root");

	// --- 8. goal_update completes the loop ----------------------------------------
	const result = (await tool!.execute("id1", { status: "done", note: "all done" }, undefined, undefined, ctx2)) as {
		content: Array<{ type: string; text: string }>;
		terminate?: boolean;
	};
	assert.match(result.content[0]!.text, /All tasks complete/, "goal_update reports completion");
	assert.equal(result.terminate, true, "completion terminates the run");
	assert.ok((await fs.readdir(dst2)).includes("task01.done.md"), "task renamed to .done.md");
	const stateAfter = entries.filter((e) => e.type === "ralphish-state").at(-1)?.data as { mode: string };
	assert.equal(stateAfter.mode, "idle", "mode back to idle after completion");
	assert.ok(sentMessages.some((m) => m.includes("Ralph loop complete")), "completion message sent");
	const tombstone = statuses.filter((s) => s.text !== undefined).at(-1);
	assert.match(tombstone!.text!, /^✓ nostalgic-turing · 1\/1 complete$/, "footer tombstone on completion");
	assert.ok(commitMessages().includes("loop: complete"), "completion commits a chapter mark");

	// --- 9. event-based snapshot chain -------------------------------------------
	// A loop with two pending tasks, resumed in its own session, then driven
	// through a task transition and the compaction ladder to the emergency
	// tier — verifying the event-tagged commits and the armed-snapshot ordering.
	await mk("88888888-hhhh-4hhh-8hhh-888888888888", {
		"goal.md": "# Two tasks\n",
		"task01.md": "# First\n",
		"task02.md": "# Second\n",
	});
	await fs.writeFile(path.join(ralphishRoot, "88888888-hhhh-4hhh-8hhh-888888888888", "name"), "eager-curie\n", "utf8");
	const ctx3 = {
		cwd,
		mode: "tui",
		hasUI: false,
		ui,
		// a bogus model + ok auth lets the emergency evaluator get far enough to
		// read the snapshot diff (the LLM call itself fails and falls back)
		model: { provider: "bogus", modelId: "x" },
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }) },
		sessionManager: {
			getSessionId: () => "88888888-hhhh-4hhh-8hhh-888888888888",
			getEntries: () => [],
			getBranch: () => [],
		},
		compact: () => {},
	} as never;
	await command!.handler("resume 88888888-hhhh-4hhh-8hhh-888888888888", ctx3);
	assert.ok(commitMessages().includes("loop: resumed from 88888888"), "own-session resume commits its root");

	// task transition: event-tagged milestone carrying the note
	const r9 = (await tool!.execute("id2", { status: "done", note: "first one done" }, undefined, undefined, ctx3)) as {
		content: Array<{ type: string; text: string }>;
		terminate?: boolean;
	};
	assert.match(r9.content[0]!.text, /Task marked done/, "transition reports the mark");
	assert.equal(r9.terminate, true, "transition terminates the run (reset follows)");
	assert.ok(commitMessages().includes("task/done: first one done"), "transition commit is event-tagged");
	const plan8888 = path.join(ralphishRoot, "88888888-hhhh-4hhh-8hhh-888888888888", "PLAN");
	const files8888 = await fs.readdir(plan8888);
	assert.ok(files8888.includes("task01.done.md"), "task01 renamed with stem preserved");
	assert.ok(files8888.includes("task02.md"), "task02 still pending");

	// compaction ladder: chapter marks, counter to the emergency tier, armed ordering
	const beforeCompact = handlers.get("session_before_compact")!;
	const afterCompact = handlers.get("session_compact")!;
	const prep = { messagesToSummarize: [], turnPrefixMessages: [] };
	const threshold = { reason: "threshold", preparation: prep };

	const r1 = await beforeCompact(threshold, ctx3);
	assert.equal(r1, undefined, "ordinary threshold compaction is not hijacked");
	assert.ok(commitMessages().includes("compact: auto #1"), "threshold compaction commits a chapter mark");
	await afterCompact({ reason: "threshold", willRetry: false, fromExtension: false }, ctx3);

	await beforeCompact(threshold, ctx3);
	await afterCompact({ reason: "threshold", willRetry: false, fromExtension: false }, ctx3);
	await beforeCompact(threshold, ctx3);
	await afterCompact({ reason: "threshold", willRetry: false, fromExtension: false }, ctx3);
	assert.ok(commitMessages().includes("compact: auto #3"), "counter climbs per threshold compaction");

	// #4 hits the emergency tier: the armed chapter mark must land BEFORE the
	// evaluator reads the diff (the ordering that keeps evidence fresh).
	const sentBefore = sentMessages.length;
	const rEm = (await beforeCompact(
		{ reason: "threshold", preparation: { ...prep, firstKeptEntryId: "e1", tokensBefore: 123 } },
		ctx3,
	)) as { compaction?: { details?: { emergency?: boolean } } };
	assert.ok(rEm?.compaction?.details?.emergency, "emergency tier hijacks the compaction");
	const armedIdx = execCalls.findIndex((a) => a.includes("compact: auto #4 — evaluator armed"));
	assert.ok(armedIdx >= 0, "armed chapter mark committed");
	const evalIdx = execCalls.findIndex((a) => a[0] === "log" && a.includes("--oneline"));
	assert.ok(evalIdx > armedIdx, "evaluator diff runs AFTER the armed snapshot");
	await afterCompact(
		{ reason: "threshold", willRetry: false, fromExtension: true, compactionEntry: { details: { ralph: true, emergency: true } } },
		ctx3,
	);
	assert.equal(sentMessages.length, sentBefore + 1, "emergency reset sends a continuation");
	const st9 = entries.filter((e) => e.type === "ralphish-state").at(-1)?.data as { autoCompactions: number };
	assert.equal(st9.autoCompactions, 0, "ralph reset zeroes the compaction counter");

	// manual /compact mid-loop is a chapter mark too
	const rMan = await beforeCompact({ reason: "manual", preparation: prep }, ctx3);
	assert.equal(rMan, undefined, "manual compaction is not hijacked");
	assert.ok(commitMessages().includes("compact: manual"), "manual compaction commits a chapter mark");
	await afterCompact({ reason: "manual", willRetry: false, fromExtension: false }, ctx3);

	// compactions carrying customInstructions (our ralph resets) never snapshot
	const marks = commitMessages().length;
	await beforeCompact({ customInstructions: "(reset)", reason: "threshold", preparation: prep }, ctx3);
	assert.equal(commitMessages().length, marks, "ralph reset adds no compact commit");

	// abort: the final chapter mark
	await command!.handler("abort", ctx3);
	assert.equal(commitMessages().at(-1), "loop: aborted", "abort commits the final chapter mark");

	console.log("ALL RESUME/NAMING/STATUS/SNAPSHOT-EVENT TESTS PASSED");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
