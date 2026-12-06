/**
 * Regression test for the GIT_INDEX_FILE leak around the snapshot chain.
 * Runs the real ralphish.ts factory against a mock ExtensionAPI with a REAL
 * git repository, then checks what the process environment and the
 * repository's own index look like once snapshots have been taken: the
 * alternate index must be in effect only while ralphish runs its own git
 * calls, never in what the agent runs around them.
 *
 *   node --experimental-strip-types test/index.test.ts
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

/** The environment a child inherits from this process, as pi's and the
 * agent's commands do. */
function inheritedEnv(): NodeJS.ProcessEnv {
	return { ...process.env };
}

/** The environment with GIT_INDEX_FILE removed: git then reads the
 * repository's own index, whatever this process carries. */
function realIndexEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	delete env.GIT_INDEX_FILE;
	return env;
}

async function main() {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ralphish-index-"));
	try {
		const ralphishRoot = path.join(cwd, ".ralphish");
		const sess = "aaaaaaaa-bbbb-4bbb-8bbb-cccccccccccc"; // the session this test runs as
		const loop = "index-leak"; // loop name = dir name
		const plan = path.join(ralphishRoot, loop, "PLAN");
		const altIndex = path.join(os.tmpdir(), "ralphish-index-test-outer-index");

		// --- a REAL git repository on an unborn branch ---------------------------
		process.env.GIT_AUTHOR_NAME = process.env.GIT_AUTHOR_EMAIL = "ralphish-test";
		process.env.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_EMAIL = "ralphish-test";
		await execFile("git", ["init", "-q"], { cwd });
		await fs.writeFile(path.join(cwd, "seed.txt"), "seed\n", "utf8");

		// --- fixture plan: 4 pending tasks, claimed by this session --------------
		await fs.mkdir(plan, { recursive: true });
		const mk = async (name: string, body: string) => fs.writeFile(path.join(plan, name), body, "utf8");
		await mk("goal.md", "# Index drill\n");
		await mk("context.md", "context\n");
		for (const n of [1, 2, 3, 4]) await mk(`task0${n}.md`, `# Task ${n}\n`);
		await fs.writeFile(path.join(ralphishRoot, loop, "session-id"), sess + "\n", "utf8");

		// --- mock ExtensionAPI (exec is REAL git, run like pi runs it) -----------
		const entries: Array<{ type: string; data: unknown }> = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		let tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> } | undefined;
		let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, handler);
			},
			registerTool: (def: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
				tool = def;
			},
			registerCommand: (_name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				command = def;
			},
			appendEntry: (type: string, data: unknown) => {
				entries.push({ type, data });
			},
			sendUserMessage: async () => {},
			exec: async (_cmd: string, args: string[], opts: { cwd: string }) => {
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
		assert.ok(tool, "goal_update tool registered");

		const ctx = {
			cwd,
			mode: "print",
			hasUI: false,
			ui: { notify: () => {}, setStatus: () => {} },
			sessionManager: {
				getSessionId: () => sess,
				getEntries: () => entries.map((e) => ({ type: "custom", customType: e.type, data: e.data })),
				getBranch: () => [],
			},
			compact: () => {},
		} as never;

		const git = async (...args: string[]) => (await execFile("git", args, { cwd })).stdout;
		const subjects = async () =>
			(await git("log", "--format=%s", `refs/ralphish/${loop}`)).trim().split("\n").filter((l) => l.trim());
		const transition = async (id: string, note: string) =>
			tool!.execute(id, { status: "done", note }, undefined, undefined, ctx);
		const assertUnset = (when: string) =>
			assert.equal(Object.hasOwn(process.env, "GIT_INDEX_FILE"), false, `GIT_INDEX_FILE is unset ${when}`);

		delete process.env.GIT_INDEX_FILE; // whatever an earlier test left

		// --- 1. every snapshot leaves the variable unset, not the literal "undefined" --
		await handlers.get("session_start")!({}, ctx);
		await command!.handler(`resume ${loop}`, ctx);
		assert.equal((await subjects()).length, 1, "chain root committed");
		assertUnset("after the loop's first snapshot");

		await fs.writeFile(path.join(cwd, "work.txt"), "task one\n", "utf8");
		await transition("t1", "task one done");
		assertUnset("after a task snapshot");
		assert.ok((await subjects()).includes("task/done: task one done"), "the task snapshot is on the chain");

		// --- 2. the agent's own commit lands in the repository's real index ------------
		// A commit the agent makes between snapshots, in a shell that inherits
		// this process's environment (as the agent's does).
		await fs.writeFile(path.join(cwd, "agent.txt"), "committed by the agent\n", "utf8");
		await execFile("git", ["add", "-A"], { cwd, env: inheritedEnv() });
		await execFile("git", ["commit", "-q", "-m", "agent commit"], { cwd, env: inheritedEnv() });

		await assert.rejects(fs.stat(path.join(cwd, "undefined")), { code: "ENOENT" }, "no stray `undefined` index in the repository");
		const status = (await execFile("git", ["status", "--porcelain"], { cwd, env: realIndexEnv() })).stdout;
		assert.equal(status.trim(), "", "the repository's own index knows the agent's commit (nothing left unstaged or untracked)");
		const tracked = (await execFile("git", ["ls-files"], { cwd, env: realIndexEnv() })).stdout.trim().split("\n");
		assert.deepEqual(tracked.sort(), ["agent.txt", "seed.txt", "work.txt"], "every file the agent staged is in the real index");

		// --- 3. a value that was set before a snapshot is put back unchanged -----------
		process.env.GIT_INDEX_FILE = altIndex;
		await sleep(1100); // own second, like any two consecutive events
		await transition("t2", "task two done");
		assert.equal(process.env.GIT_INDEX_FILE, altIndex, "a pre-existing GIT_INDEX_FILE survives the snapshot");
		delete process.env.GIT_INDEX_FILE;

		// --- 4. the literal leaked by an older load is cleaned up by the next snapshot --
		process.env.GIT_INDEX_FILE = "undefined";
		await sleep(1100);
		await transition("t3", "task three done");
		assertUnset("after a snapshot that started from the leaked literal");

		// --- 5. the loop ends with the variable unset -----------------------------------
		await sleep(1100);
		await transition("t4", "task four done");
		assert.ok((await subjects()).includes("loop: complete"), "loop complete: the last snapshot has run");
		assertUnset("once the loop has ended");
		assert.ok(
			(await fs.stat(path.join(ralphishRoot, loop, "index")).catch(() => null)) !== null,
			"snapshots still used the alternate index",
		);

		console.log("ALL GIT_INDEX_FILE TESTS PASSED");
	} finally {
		delete process.env.GIT_INDEX_FILE;
		await fs.rm(cwd, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
