import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SUBAGENT_ROLE } from "../src/afk-subagent.ts";
import { guardToolCall, noteToolResult, openGate } from "../src/read-only-agent.ts";

let root: string;
let outside: string;

beforeAll(async () => {
	root = await realpath(await mkdtemp("/tmp/ask-ng-read-only-"));
	outside = await realpath(await mkdtemp("/tmp/ask-ng-read-only-outside-"));
	await writeFile(join(root, "formats.txt"), "json\n");
	await writeFile(join(outside, "secret.txt"), "not for the subagent\n");
});

afterAll(async () => {
	await Promise.all([root, outside].map((path) => rm(path, { recursive: true, force: true })));
});

const answer = { data: { answer: "Use JSON, as formats.txt:1 shows." } };

it("holds back the subagent's answer until one of its read, grep or glob calls succeeded", async () => {
	const gate = openGate<string>();
	expect((await guardToolCall(gate, root, SUBAGENT_ROLE, "yield", answer))?.reason).toContain("Investigate the project");
	noteToolResult(gate, "read", true);
	noteToolResult(gate, "bash", false);
	expect((await guardToolCall(gate, root, SUBAGENT_ROLE, "yield", answer))?.reason).toContain("Investigate the project");
	expect(gate.accepted).toBeUndefined();
	noteToolResult(gate, "grep", false);
	expect(await guardToolCall(gate, root, SUBAGENT_ROLE, "yield", answer)).toBeUndefined();
	expect(gate.accepted).toBe("Use JSON, as formats.txt:1 shows.");
});

it("lets the subagent read inside the project only, and refuses every tool but read, grep, glob and yield", async () => {
	const gate = openGate<string>();
	expect(await guardToolCall(gate, root, SUBAGENT_ROLE, "read", { path: "formats.txt" })).toBeUndefined();
	expect(await guardToolCall(gate, root, SUBAGENT_ROLE, "read", { path: join(root, "formats.txt") })).toBeUndefined();
	for (const path of [join(outside, "secret.txt"), "/etc/hosts", "../formats.txt", "~/.aws/credentials", "session://main"]) {
		expect((await guardToolCall(gate, root, SUBAGENT_ROLE, "read", { path }))?.reason).toContain("is not usable");
	}
	for (const tool of ["bash", "write", "edit", "ask", "task"]) {
		expect((await guardToolCall(gate, root, SUBAGENT_ROLE, tool, {}))?.reason).toContain(`Tool ${tool} is not available`);
	}
});
