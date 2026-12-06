import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkReport, type Position, type Report } from "../src/afk-report.ts";
import { workspaceToolProblem } from "../src/afk-workspace.ts";
import type { AskQuestion } from "../src/schema.ts";

const question: AskQuestion = {
	id: "format",
	question: "Which format does the project use?",
	brief: { where: "A sample is available.", what: "Identify its format.", how: "Check the sample.", evidence: [] },
	options: [
		{ label: "JSON", tradeoff: "Uses an object" },
		{ label: "CSV", tradeoff: "Uses rows" },
	],
};
const position: Position = {
	id: "format",
	choice: "JSON",
	scope: "Identify the provided example without changing it.",
	steps: [{ claim: "The sample is an object.", evidence: "sample:1" }],
	uncertainties: [],
	responses: [],
};
let root: string;
let outside: string;

beforeAll(async () => {
	root = await mkdtemp("/tmp/ask-ng-questions-");
	outside = await mkdtemp("/tmp/ask-ng-outside-");
	await writeFile(join(root, "sample"), "{}\n");
	await writeFile(join(outside, "private"), "not available\n");
	await symlink(outside, join(root, "elsewhere"));
});

afterAll(async () => {
	await Promise.all([root, outside].map((path) => rm(path, { recursive: true, force: true })));
});

function inspect(answer: Position, peer?: readonly Position[]) {
	return checkReport({ kind: "decisions", answers: [answer] }, [question], root, peer);
}

it("accepts a supported choice, rejects a nonexistent line and refuses workspace-escaping citations", async () => {
	expect(await inspect(position)).toEqual({ kind: "decisions", answers: [position] });
	for (const evidence of ["sample:2", "elsewhere/private:1"]) {
		await expect(inspect({ ...position, steps: [{ claim: "An object.", evidence }] })).rejects.toThrow(evidence);
	}
	await expect(inspect({ ...position, choice: "YAML" })).rejects.toThrow("YAML");
});

it("requires a response to each peer argument without turning human-required reports into choices", async () => {
	await expect(inspect(position, [position])).rejects.toThrow("responses");
	const reply = { ...position, responses: ["The syntax on line 1 supports JSON."] };
	expect(await inspect(reply, [position])).toEqual({ kind: "decisions", answers: [reply] });
	const human: Report = { kind: "human", reason: "Only the operator can authorize changing the data." };
	expect(await checkReport(human, [question], root)).toEqual(human);
});

it("allows a project line read, not an external symlink or a session URI", async () => {
	const resolved = await realpath(root);
	expect(await workspaceToolProblem(resolved, "read", { path: "sample:1" })).toBeUndefined();
	expect(await workspaceToolProblem(resolved, "read", { path: "elsewhere/private" })).toBeDefined();
	expect(await workspaceToolProblem(resolved, "read", { path: "session://sensitive" })).toBeDefined();
});
