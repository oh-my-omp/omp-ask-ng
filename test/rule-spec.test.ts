import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TtsrManager, type TtsrOutput } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { omompTool } from "../omomp-shared/tool-entry.ts";
import { createProposeRuleTool } from "../src/rule-agent.ts";
import { type CompiledRuleProposal, compileRuleProposal, saveCompiledRule } from "../src/rule-spec.ts";

let workDir = "";
let agentDir = "";

beforeAll(async () => {
	workDir = await mkdtemp(path.join(tmpdir(), "ask-ng-rule-work-"));
	agentDir = await mkdtemp(path.join(tmpdir(), "ask-ng-rule-agent-"));
});

afterAll(async () => {
	await Promise.all([rm(workDir, { recursive: true, force: true }), rm(agentDir, { recursive: true, force: true })]);
});

describe("compileRuleProposal", () => {
	it("compiles a project alwaysApply rule and forbids TTSR fields on it", async () => {
		const valid = await compileRuleProposal(
			{
				location: "project",
				kind: "always",
				name: "Prefer Bun Test",
				description: "Always run repository tests with bun test",
				globs: ["**/*.ts"],
				body: "Run tests with `bun test` instead of node test runners.",
				rationale: "Applies to every turn in this repository.",
			},
			{ cwd: workDir, agentDir },
		);
		expect(valid.ok).toBe(true);
		if (!valid.ok) return;
		expect(valid.proposal.sanitizedName).toBe("prefer-bun-test");
		expect(valid.proposal.targetPath).toBe(path.join(workDir, ".omp", "rules", "prefer-bun-test.md"));
		expect(valid.proposal.rule.alwaysApply).toBe(true);
		expect(valid.proposal.validation).toEqual({ kind: "not_applicable" });
		expect(valid.proposal.fileContent).toContain("alwaysApply: true");

		const invalid = await compileRuleProposal(
			{
				location: "project",
				kind: "always",
				name: "bad-always",
				description: "Bad always rule",
				condition: ["foo"],
				scope: ["text"],
				body: "Body",
				rationale: "Why",
			},
			{ cwd: workDir, agentDir },
		);
		expect(invalid.ok).toBe(false);
	});

	it("compiles a global rulebook rule without alwaysApply", async () => {
		const compiled = await compileRuleProposal(
			{
				location: "global",
				kind: "rulebook",
				name: "sql-migrations",
				description: "Guidelines for additive SQL migrations",
				globs: ["**/migrations/*.sql"],
				agents: ["main"],
				body: "Always add nullable columns before backfilling.",
				rationale: "Reusable across repositories when touching SQL migrations.",
			},
			{ cwd: workDir, agentDir },
		);
		expect(compiled.ok).toBe(true);
		if (!compiled.ok) return;
		expect(compiled.proposal.targetPath).toBe(path.join(agentDir, "rules", "sql-migrations.md"));
		expect(compiled.proposal.rule.alwaysApply).not.toBe(true);
		expect(compiled.proposal.rule.description).toBe("Guidelines for additive SQL migrations");
		expect(compiled.proposal.fileContent).not.toContain("alwaysApply:");
	});

	it("forbids targeting RULES.md by rejecting the reserved name rules", async () => {
		const rejected = await compileRuleProposal(
			{
				location: "global",
				kind: "always",
				name: "RULES",
				description: "Should be rejected",
				body: "Never overwrite RULES.md",
				rationale: "Test reserved name rejection",
			},
			{ cwd: workDir, agentDir },
		);
		expect(rejected.ok).toBe(false);
	});

	it("validates TTSR rules against assistant history and repairs double-escaped regexes", async () => {
		const outputs: TtsrOutput[] = [
			{
				content: "const x: any = 1;",
				context: { source: "tool", toolName: "edit", filePaths: ["src/foo.ts"] },
				subject: "`edit` call on `src/foo.ts`",
			},
		];
		const matched = await compileRuleProposal(
			{
				location: "global",
				kind: "ttsr",
				name: "ts-no-any",
				description: "Never use explicit any in TypeScript",
				agents: ["main"],
				condition: ["\\\\bany\\\\b"],
				scope: ["tool:edit(*.ts)", "tool:write(*.ts)"],
				interruptMode: "prose-only",
				repeatMode: "after-gap",
				body: "Replace `any` with `unknown`, a generic, or a concrete type.",
				rationale: "Catches explicit any mid-stream across all TypeScript projects.",
			},
			{ cwd: workDir, agentDir, assistantOutputs: outputs },
		);
		expect(matched.ok).toBe(true);
		if (!matched.ok) return;
		expect(matched.proposal.validation).toEqual({ kind: "matched" });
		expect(matched.proposal.input.condition).toEqual(["\\bany\\b"]);
		expect(matched.proposal.rule.condition).toEqual(["\\bany\\b"]);
		expect(matched.proposal.rule.agents).toEqual(["main"]);
		expect(matched.proposal.rule.interruptMode).toBe("prose-only");
		expect(matched.proposal.rule.repeatMode).toBe("after-gap");
		expect(matched.proposal.fileContent).toContain('condition: "\\\\bany\\\\b"');
		expect(matched.proposal.fileContent).toContain('agents: "main"');
		expect(matched.proposal.fileContent).toContain("interruptMode: prose-only");
		expect(matched.proposal.fileContent).toContain("repeatMode: after-gap");

		const forward = await compileRuleProposal(
			{
				location: "project",
				kind: "ttsr",
				name: "no-eval-call",
				description: "Never call eval in JS",
				condition: ["\\beval\\s*\\("],
				scope: ["tool:edit(*.ts)"],
				body: "Avoid eval().",
				rationale: "Forward-looking security guard.",
			},
			{ cwd: workDir, agentDir, assistantOutputs: outputs },
		);
		expect(forward.ok).toBe(true);
		if (!forward.ok) return;
		expect(forward.proposal.validation.kind).toBe("forward_looking");
	});

	it("rejects TTSR rules with missing trigger, missing scope, or globs", async () => {
		const noTrigger = await compileRuleProposal(
			{
				location: "project",
				kind: "ttsr",
				name: "missing-trigger",
				description: "Missing trigger",
				scope: ["text"],
				body: "Body",
				rationale: "Why",
			},
			{ cwd: workDir, agentDir },
		);
		expect(noTrigger.ok).toBe(false);

		const noScope = await compileRuleProposal(
			{
				location: "project",
				kind: "ttsr",
				name: "missing-scope",
				description: "Missing scope",
				condition: ["foo"],
				body: "Body",
				rationale: "Why",
			},
			{ cwd: workDir, agentDir },
		);
		expect(noScope.ok).toBe(false);

		const withGlobs = await compileRuleProposal(
			{
				location: "project",
				kind: "ttsr",
				name: "with-globs",
				description: "With globs",
				condition: ["foo"],
				scope: ["tool:edit(*.ts)"],
				globs: ["*.ts"],
				body: "Body",
				rationale: "Why",
			},
			{ cwd: workDir, agentDir },
		);
		expect(withGlobs.ok).toBe(false);
	});
});

describe("saveCompiledRule", () => {
	it("writes the rule file to disk, detects overwrite on recompile, and live-registers TTSR rules", async () => {
		const compiled = await compileRuleProposal(
			{
				location: "project",
				kind: "ttsr",
				name: "no-console-log",
				description: "Avoid console.log in production source files",
				condition: ["console\\.log\\("],
				scope: ["tool:write(*.ts)"],
				body: "Use the structured logger instead of `console.log`.",
				rationale: "Repository logging standard.",
			},
			{ cwd: workDir, agentDir },
		);
		expect(compiled.ok).toBe(true);
		if (!compiled.ok) return;
		expect(compiled.proposal.existsOnDisk).toBe(false);

		const ttsr = new TtsrManager();
		await saveCompiledRule(compiled.proposal, { ttsrManager: ttsr });
		const written = await readFile(compiled.proposal.targetPath, "utf8");
		expect(written).toBe(compiled.proposal.fileContent);
		expect(ttsr.checkSnapshot("console.log('hi')", { source: "tool", toolName: "write", filePaths: ["src/a.ts"] })).toHaveLength(1);

		const recompiled = await compileRuleProposal(compiled.proposal.input, { cwd: workDir, agentDir });
		expect(recompiled.ok).toBe(true);
		if (!recompiled.ok) return;
		expect(recompiled.proposal.existsOnDisk).toBe(true);
	});
});

describe("createProposeRuleTool with omompTool", () => {
	it("passes omompTool registration checks and strips empty optional fields before compiling", async () => {
		let received: CompiledRuleProposal | undefined;
		const wrapped = omompTool(
			createProposeRuleTool(
				{ cwd: workDir, agentDir, assistantOutputs: [], judge: undefined },
				{
					onStatus() {},
					onTextDelta() {},
					onProposal(proposal) {
						received = proposal;
					},
				},
			),
		);
		const result = await wrapped.execute(
			"call-1",
			{
				location: "project",
				kind: "rulebook",
				name: "bun-test-only",
				description: "Use bun test for unit tests",
				globs: [],
				agents: [],
				condition: [],
				astCondition: [],
				question: "   ",
				scope: [],
				body: "Run tests with bun test.",
				rationale: "Applies to this repo.",
			} as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(result.isError).toBeUndefined();
		expect(received?.sanitizedName).toBe("bun-test-only");
		expect(received?.input.kind).toBe("rulebook");
	});
});
