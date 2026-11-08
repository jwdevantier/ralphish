/**
 * Integration tests for loop-name storage: /ralphish plan claims a named dir
 * (the loop name IS the folder id), /ralphish approve runs it, /ralphish
 * resume re-points a session at the loop's dir (no copy, no archive), the
 * footer status tracks it, and the snapshot chain lives on
 * refs/ralphish/<loop-name> — one continuous chain per loop, adopted across
 * resumes. Runs the real ralphish.ts factory against a mock ExtensionAPI and
 * a fixture .ralphish/ tree in a temp dir.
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
	// Loop dirs are named by the loop name; session-id records the last session.
	const mk = async (loopName: string, files: Record<string, string>, sessionId = "") => {
		const dir = path.join(ralphishRoot, loopName, "PLAN");
		await fs.mkdir(dir, { recursive: true });
		for (const [name, body] of Object.entries(files)) {
			await fs.writeFile(path.join(dir, name), body, "utf8");
		}
		if (sessionId) {
			await fs.writeFile(path.join(ralphishRoot, loopName, "session-id"), sessionId + "\n", "utf8");
		}
	};

	// recent loop: 1 of 2 pending (this is the one we resume first)
	await mk(
		"hungry-einstein",
		{
			"goal.md": "# Fix the build\n\nMake CI green.\n",
			"task01.done.md": "# Fix typo\ndone stuff\n",
			"task02.md": "# Fix the linker\nmore stuff\n",
		},
		"11111111-aaaa-4aaa-8aaa-111111111111",
	);
	// older loop: 1 of 1 pending
	await mk(
		"nostalgic-turing",
		{
			"goal.md": "Write the docs\n",
			"task01.md": "# README\n",
		},
		"22222222-bbbb-4bbb-8bbb-222222222222",
	);
	// complete loop: nothing pending — must not be listed
	await mk("done-euler", {
		"goal.md": "Done deal\n",
		"task01.done.md": "# All\n",
	});
	// junk dir: no PLAN
	await fs.mkdir(path.join(ralphishRoot, "junk-dir"), { recursive: true });
	// legacy archived loop: pending tasks, but ARCHIVED (old-layout marker) — hidden
	await mk(
		"stale-tesla",
		{
			"goal.md": "Stale\n",
			"task01.md": "# Stale task\n",
		},
		"77777777-gggg-4ggg-8ggg-777777777777",
	);
	await fs.writeFile(path.join(ralphishRoot, "stale-tesla", "ARCHIVED"), "- archived\n", "utf8");

	// make the "docs" loop clearly older (files AND dir — dir mtime is the
	// rename signal, so the scan includes it)
	const old = new Date(Date.now() - 6 * 60 * 60 * 1000);
	const planNostalgic = path.join(ralphishRoot, "nostalgic-turing", "PLAN");
	await fs.utimes(path.join(planNostalgic, "goal.md"), old, old);
	await fs.utimes(path.join(planNostalgic, "task01.md"), old, old);
	await fs.utimes(planNostalgic, old, old); // PLAN dir mtime is part of the activity scan
	await fs.utimes(path.join(ralphishRoot, "nostalgic-turing"), old, old); // and the session-id sibling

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
		// everything returns "deadbeef\n": chainHead's 40-hex check rejects it,
		// so resume starts a fresh chain (no crash).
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
		execCalls.filter((a) => a[0] === "commit-tree").map((a) => String(a[a.indexOf("-m") + 1]));
	// refs the chain writes have touched
	const refsTouched = () => execCalls.filter((a) => a[0] === "update-ref").map((a) => String(a[1]));
	// last persisted ralphish-state
	const lastState = () => entries.filter((e) => e.type === "ralphish-state").at(-1)?.data as Record<string, unknown>;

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

	// fire session_start so the module restores state + resolves sessionDir
	// (pi always does this). Fresh session: no state entries → no loop.
	await handlers.get("session_start")!({}, ctx);

	// --- 1. completions: loop names, most-recent-first, junk/complete/ARCHIVED out --
	const completions = (await command!.getArgumentCompletions?.("resume ")) as Array<{
		value: string;
		label: string;
		description: string;
	}>;
	assert.ok(Array.isArray(completions), "resume completions returned (no loop in this session yet)");
	assert.deepEqual(
		completions.map((c) => c.value),
		["hungry-einstein", "nostalgic-turing"],
		"candidates by loop name, most recent first; complete, junk, and ARCHIVED excluded",
	);
	assert.equal(completions[0]!.label, "hungry-einstein", "completion value IS the loop name");

	// subcommand completion
	const subs = (await command!.getArgumentCompletions?.("re")) as Array<{ value: string }>;
	assert.deepEqual(subs.map((s) => s.value), ["reject", "resume", "revert"], "subcommand completion");

	// --- 2. resume by loop name (print mode: direct, no picker) ------------------
	await command!.handler("resume hungry-einstein", ctx);

	// re-point: the session now runs the loop's own dir — no copy, no archive
	const loopDir = path.join(ralphishRoot, "hungry-einstein");
	assert.equal(
		(await fs.readFile(path.join(loopDir, "session-id"), "utf8")).trim(),
		"55555555-eeee-4eee-8eee-555555555555",
		"session-id file now points at this session",
	);
	assert.ok(
		await fs.stat(path.join(loopDir, "ARCHIVED")).then(() => false, () => true),
		"no ARCHIVED marker is written anymore",
	);
	const log = await fs.readFile(path.join(loopDir, "PLAN", "log.md"), "utf8");
	assert.match(
		log,
		/loop resumed in session 55555555.*\(from 11111111-aaaa-4aaa-8aaa-111111111111\) — 1 of 2 tasks pending/,
	);

	// the chain is loop-keyed, and resume adopts its head via rev-parse
	assert.ok(
		refsTouched().includes("refs/ralphish/hungry-einstein"),
		"snapshot chain is keyed by loop name",
	);
	assert.ok(
		execCalls.some((a) => a[0] === "rev-parse" && a[1] === "refs/ralphish/hungry-einstein"),
		"resume adopts the chain head via rev-parse",
	);

	// state persisted as running with the resumed goal + name
	assert.equal(lastState().mode, "running");
	assert.equal(lastState().goal, "# Fix the build\n\nMake CI green.");
	assert.equal(lastState().name, "hungry-einstein");

	// footer status: live task progress
	const live = statuses.filter((s) => s.text !== undefined).at(-1);
	assert.ok(live, "a status was set");
	assert.equal(live!.key, "ralphish");
	assert.match(live!.text!, /^⟳ hungry-einstein · 2\/2 · Fix the linker$/, "footer shows name + task/total + title");

	// notify mentions the name and the previous session
	assert.ok(
		notifications.some((n) => n.message.includes("hungry-einstein") && n.message.includes("11111111-aaaa")),
		"resumed notification names the loop",
	);
	assert.ok(commitMessages().includes("loop: resumed from 11111111"), "resume commit is event-tagged");

	// --- 3. guards --------------------------------------------------------------
	await command!.handler("resume nostalgic-turing", ctx);
	assert.ok(notifications.some((n) => n.message.includes("already running")), "resume refused while running");

	// --- 4. abort, unknown name, unique-prefix match, re-point -------------------
	await command!.handler("abort", ctx);
	assert.ok(statuses.some((s) => s.text === undefined), "abort clears the footer status");
	assert.ok(commitMessages().includes("loop: aborted"), "abort commits a chapter mark");

	await command!.handler("resume deadbeef-0000", ctx);
	assert.ok(
		notifications.some((n) => n.message.includes('No resumable loop named "deadbeef-0000"')),
		"unknown name error lists candidates",
	);

	// unique prefix matches; this RE-POINTS the same session from hungry-einstein
	// to nostalgic-turing — allowed now (no clobber check)
	notifications.length = 0;
	await command!.handler("resume nostal", ctx);
	assert.ok(
		notifications.some((n) => n.message.includes("nostalgic-turing")),
		"unique prefix resumes the loop",
	);
	assert.equal(
		(await fs.readFile(path.join(ralphishRoot, "nostalgic-turing", "session-id"), "utf8")).trim(),
		"55555555-eeee-4eee-8eee-555555555555",
		"re-pointed session id written",
	);
	assert.ok(
		(await fs.readdir(path.join(ralphishRoot, "hungry-einstein", "PLAN"))).includes("task02.md"),
		"the previous loop is left intact (no archive, no copy)",
	);
	// the abandoned loop is still resumable
	const again = (await command!.getArgumentCompletions?.("resume ")) as Array<{ value: string }>;
	assert.ok(again.some((c) => c.value === "hungry-einstein"), "abandoned loop still listed");
	assert.equal(again.map((c) => c.value)[0], "nostalgic-turing", "re-pointed loop is most recent");

	// --- 5. resume the loop this session already ran ------------------------------
	await command!.handler("abort", ctx);
	notifications.length = 0;
	await command!.handler("resume nostalgic-turing", ctx);
	assert.ok(
		notifications.some((n) => n.message.includes("nostalgic-turing") && n.message.includes("55555555")),
		"resuming the loop this session already ran works (no copy)",
	);
	const logAfter = await fs.readFile(path.join(ralphishRoot, "nostalgic-turing", "PLAN", "log.md"), "utf8");
	assert.match(
		logAfter,
		/loop resumed in session 55555555.*\(from 55555555-eeee-4eee-8eee-555555555555\)/,
		"log records the previous session",
	);

	// --- 6. picker path (hasUI) ---------------------------------------------------
	const ctx2 = {
		cwd,
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (message: string, type = "info") => notifications.push({ message, type }),
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			select: async (_title: string, options: string[]) => {
				assert.ok(options.length >= 2, "picker lists candidates");
				assert.match(options[0]!, /nostalgic-turing/, "most recent listed first");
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
	await command!.handler("abort", ctx2); // make sure idle (module state is shared)
	notifications.length = 0;
	await command!.handler("resume", ctx2);
	assert.ok(
		notifications.some((n) => n.message.includes("Loop nostalgic-turing resumed")),
		"picker resume works and names the loop",
	);
	assert.equal(
		(await fs.readFile(path.join(ralphishRoot, "nostalgic-turing", "session-id"), "utf8")).trim(),
		"66666666-ffff-4fff-8fff-666666666666",
		"session-id now points at the resuming session",
	);
	await assert.rejects(
		fs.readFile(path.join(ralphishRoot, "nostalgic-turing", "name"), "utf8"),
		{ code: "ENOENT" },
		"no name file in the loop dir",
	);
	const live2 = statuses.filter((s) => s.text !== undefined).at(-1);
	assert.match(live2!.text!, /^⟳ nostalgic-turing · 1\/1 · README$/, "footer updated for the resumed loop");
	assert.ok(commitMessages().includes("loop: resumed from 55555555"), "resume commit records the previous session");

	// --- 7. goal_update completes the loop ----------------------------------------
	const result = (await tool!.execute("id1", { status: "done", note: "all done" }, undefined, undefined, ctx2)) as {
		content: Array<{ type: string; text: string }>;
		terminate?: boolean;
	};
	assert.match(result.content[0]!.text, /All tasks complete/, "goal_update reports completion");
	assert.equal(result.terminate, true, "completion terminates the run");
	assert.ok(
		(await fs.readdir(path.join(ralphishRoot, "nostalgic-turing", "PLAN"))).includes("task01.done.md"),
		"task renamed to .done.md in the loop's own dir",
	);
	assert.equal(lastState().mode, "idle", "mode back to idle after completion");
	assert.ok(sentMessages.some((m) => m.includes("Ralph loop complete")), "completion message sent");
	const tombstone = statuses.filter((s) => s.text !== undefined).at(-1);
	assert.match(tombstone!.text!, /^✓ nostalgic-turing · 1\/1 complete$/, "footer tombstone on completion");
	assert.ok(commitMessages().includes("loop: complete"), "completion commits a chapter mark");

	// --- 8. event-based snapshot chain ---------------------------------------------
	// A loop with two pending tasks, resumed in a session, then driven through a
	// task transition and the compaction ladder to the emergency tier — verifying
	// the event-tagged commits and the armed-snapshot ordering on the loop's chain.
	await mk(
		"eager-curie",
		{
			"goal.md": "# Two tasks\n",
			"task01.md": "# First\n",
			"task02.md": "# Second\n",
		},
		"88888888-hhhh-4hhh-8hhh-888888888888",
	);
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
	await command!.handler("resume eager-curie", ctx3);
	assert.ok(commitMessages().includes("loop: resumed from 88888888"), "resume commits its root");
	assert.ok(refsTouched().includes("refs/ralphish/eager-curie"), "the loop's chain is loop-keyed");

	// task transition: event-tagged milestone carrying the note
	const r9 = (await tool!.execute("id2", { status: "done", note: "first one done" }, undefined, undefined, ctx3)) as {
		content: Array<{ type: string; text: string }>;
		terminate?: boolean;
	};
	assert.match(r9.content[0]!.text, /Task marked done/, "transition reports the mark");
	assert.equal(r9.terminate, true, "transition terminates the run (reset follows)");
	assert.ok(commitMessages().includes("task/done: first one done"), "transition commit is event-tagged");
	const planEager = path.join(ralphishRoot, "eager-curie", "PLAN");
	const filesEager = await fs.readdir(planEager);
	assert.ok(filesEager.includes("task01.done.md"), "task01 renamed with stem preserved");
	assert.ok(filesEager.includes("task02.md"), "task02 still pending");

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
	assert.equal((lastState() as { autoCompactions: number }).autoCompactions, 0, "ralph reset zeroes the compaction counter");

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

	// --- 9. plan → approve: the name is claimed at plan ----------------------------
	// back in session 5555 (module state is shared; idle after the abort above)
	const random = Math.random;

	// collision: force the generator onto a name whose dir already exists.
	// Math.random() → 0 picks the first adjective + first person every time, so
	// the 40 retries exhaust and the timestamped fallback kicks in.
	await fs.mkdir(path.join(ralphishRoot, "admiring-archimedes"), { recursive: true });
	Math.random = () => 0;
	await command!.handler("plan", ctx);
	Math.random = random;
	const claimed = lastState().name as string;
	assert.ok(claimed.startsWith("admiring-archimedes-"), "collision falls back to a timestamped name");
	assert.equal(
		(await fs.readFile(path.join(ralphishRoot, claimed, "session-id"), "utf8")).trim(),
		"55555555-eeee-4eee-8eee-555555555555",
		"claimed dir has a session-id file recording the planning session",
	);
	assert.equal(
		(await fs.readdir(path.join(ralphishRoot, claimed, "PLAN"))).length,
		0,
		"fresh claim is an empty PLAN (nothing to clean)",
	);
	assert.equal(lastState().mode, "planning");

	// reject with nothing drafted removes the claimed dir
	notifications.length = 0;
	await command!.handler("reject", ctx);
	await assert.rejects(
		fs.stat(path.join(ralphishRoot, claimed)),
		{ code: "ENOENT" },
		"empty claimed dir removed on reject",
	);
	assert.equal(lastState().mode, "idle");
	assert.equal(lastState().name, "", "state drops the name of the removed dir");
	assert.ok(
		notifications.some((n) => n.message.includes("empty loop dir was removed")),
		"reject reports the cleanup",
	);

	// plan → draft → approve: a normal claim runs the loop
	Math.random = () => 0.25; // deterministic pick, no fixture collision
	await command!.handler("plan", ctx);
	Math.random = random;
	const loop2 = lastState().name as string;
	assert.match(loop2, /^[a-z]+-[a-z]+$/, "normal claim is a plain docker-style name");
	const plan2 = path.join(ralphishRoot, loop2, "PLAN");
	await fs.writeFile(path.join(plan2, "goal.md"), "# Ship it\n", "utf8");
	await fs.writeFile(path.join(plan2, "task01.md"), "# Do the thing\n", "utf8");

	notifications.length = 0;
	await command!.handler("approve", ctx);
	assert.equal(lastState().mode, "running");
	assert.equal(lastState().name, loop2, "approve keeps the name claimed at plan");
	assert.equal(
		(await fs.readFile(path.join(ralphishRoot, loop2, "session-id"), "utf8")).trim(),
		"55555555-eeee-4eee-8eee-555555555555",
		"session-id file current at approve",
	);
	assert.ok(
		notifications.some((n) => n.message.includes(`Loop commenced: ${loop2}`)),
		"approve names the claimed loop",
	);
	assert.ok(commitMessages().includes("loop: commenced"), "loop start is a chapter mark");
	assert.ok(refsTouched().includes(`refs/ralphish/${loop2}`), "chain for a fresh loop is loop-keyed");
	const live3 = statuses.filter((s) => s.text !== undefined).at(-1);
	assert.match(live3!.text!, new RegExp(`^⟳ ${loop2} · 1/1 · Do the thing$`), "footer shows the new loop");

	// plan while running is refused; the loop is not disturbed
	notifications.length = 0;
	await command!.handler("plan", ctx);
	assert.ok(notifications.some((n) => n.message.includes("already running")), "plan refused while running");
	assert.equal(lastState().name, loop2, "no second dir claimed");

	await command!.handler("abort", ctx);
	assert.equal(lastState().mode, "idle");

	// --- 10. manual reset continues from ctx.compact onComplete, not session_compact --
	// pi 1.x rejects new prompts while a *manual* compaction is in progress, and
	// the session_compact event fires before the controller clears. So the reset
	// continuation must come from ctx.compact()'s onComplete; sending it from
	// session_compact silently fails and the loop stops (planning → first task,
	// finished task → next task).
	const compactCalls: Array<{ onComplete?: (r: { details?: unknown }) => void }> = [];
	const ctxC = {
		cwd,
		mode: "print",
		hasUI: false,
		ui,
		sessionManager: {
			getSessionId: () => "55555555-eeee-4eee-8eee-555555555555",
			getEntries: () => [],
			getBranch: () => [],
		},
		compact: (options: { onComplete?: (r: { details?: unknown }) => void }) => {
			compactCalls.push(options);
		},
	} as never;
	await command!.handler("resume " + loop2, ctxC);
	assert.equal(lastState().mode, "running");
	assert.equal(compactCalls.length, 1, "resume fires exactly one manual reset");
	const resetOptions = compactCalls[0]!;
	assert.ok(resetOptions.onComplete, "the manual reset exposes onComplete for its continuation");

	// a manual ralph reset must be inert in session_compact: pi is still compacting
	const sentBeforeManual = sentMessages.length;
	await afterCompact(
		{ reason: "manual", willRetry: false, fromExtension: true, compactionEntry: { details: { ralph: true } } },
		ctxC,
	);
	assert.equal(sentMessages.length, sentBeforeManual, "manual reset does not continue from session_compact");
	assert.equal(
		(lastState() as { autoCompactions: number }).autoCompactions,
		0,
		"manual reset still zeroes the compaction counter",
	);

	// onComplete runs after the compaction controller clears and owns the nudge
	resetOptions.onComplete!({ details: { ralph: true } });
	assert.equal(sentMessages.length, sentBeforeManual + 1, "reset continuation sent from onComplete");
	assert.match(sentMessages.at(-1)!, /Ralph reset complete/, "onComplete sends the reset continuation");

	console.log("ALL LOOP-NAME-STORAGE / RESUME / STATUS / SNAPSHOT-EVENT TESTS PASSED");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
