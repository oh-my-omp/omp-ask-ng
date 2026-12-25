import { mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { Judge } from "@oh-my-pi/pi-ai";
import { invalidate as invalidateCapabilityCache } from "@oh-my-pi/pi-coding-agent/capability";
import { compileRuleCondition, type Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { TtsrManager, type TtsrOutput } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { sanitizeRuleName, validateParsedRuleAgainstAssistantHistory } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-rule";
import { CONFIG_DIR_NAME } from "@oh-my-pi/pi-utils";
import { errorText } from "./errors.ts";

export const RULE_LOCATIONS = ["project", "global"] as const;
export type RuleLocation = (typeof RULE_LOCATIONS)[number];

export const RULE_KINDS = ["always", "rulebook", "ttsr"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

export const RULE_INTERRUPT_MODES = ["never", "prose-only", "tool-only", "always"] as const;
export type RuleInterruptMode = (typeof RULE_INTERRUPT_MODES)[number];

export const RULE_REPEAT_MODES = ["once", "after-gap", "always"] as const;
export type RuleRepeatMode = (typeof RULE_REPEAT_MODES)[number];

export const ruleProposalSchema = z.object({
	location: z.enum(RULE_LOCATIONS).describe("project (.omp/rules/<name>.md) or global (<agentDir>/rules/<name>.md)"),
	kind: z.enum(RULE_KINDS).describe("always (alwaysApply: true), rulebook (description + optional globs), or ttsr (trigger + scope)"),
	name: z.string().min(1).describe("kebab-case rule stem without .md extension, never RULES"),
	description: z.string().min(1).describe("one-line summary of when and what the rule enforces"),
	globs: z.array(z.string().min(1)).describe("optional file globs for always or rulebook rules").optional(),
	agents: z.array(z.string().min(1)).describe("optional agent-name globs such as main").optional(),
	condition: z.array(z.string().min(1)).describe("TTSR JavaScript regex trigger patterns").optional(),
	astCondition: z.array(z.string().min(1)).describe("TTSR ast-grep patterns for edit/write scopes").optional(),
	question: z.string().min(1).describe("TTSR semantic yes/no judge question").optional(),
	scope: z.array(z.string().min(1)).describe("TTSR scope allowlist such as text, thinking, or tool:edit(*.ts)").optional(),
	interruptMode: z.enum(RULE_INTERRUPT_MODES).describe("optional TTSR interrupt mode override").optional(),
	repeatMode: z.enum(RULE_REPEAT_MODES).describe("optional TTSR repeat mode override").optional(),
	body: z.string().min(1).describe("concise markdown guidance injected or surfaced by the rule"),
	rationale: z.string().min(1).describe("concise explanation of why this location and rule kind were chosen"),
});

export type RuleProposalInput = z.infer<typeof ruleProposalSchema>;

export type TtsrValidationState =
	| { readonly kind: "not_applicable" }
	| { readonly kind: "matched" }
	| { readonly kind: "forward_looking"; readonly note: string }
	| { readonly kind: "judge_unavailable"; readonly note: string };

export interface CompiledRuleProposal {
	readonly input: RuleProposalInput;
	readonly sanitizedName: string;
	readonly targetPath: string;
	readonly existsOnDisk: boolean;
	readonly fileContent: string;
	readonly rule: Rule;
	readonly validation: TtsrValidationState;
}

export type CompileRuleResult =
	| { readonly ok: true; readonly proposal: CompiledRuleProposal }
	| { readonly ok: false; readonly error: string };

export interface CompileRuleContext {
	readonly cwd: string;
	readonly agentDir: string;
	readonly assistantOutputs?: readonly TtsrOutput[];
	readonly judge?: Judge;
}

export interface LiveRuleHost {
	readonly ttsrManager?: Pick<TtsrManager, "addRule">;
}

function trimList(values: readonly string[] | undefined): string[] | undefined {
	if (values === undefined) return undefined;
	const unique = new Set<string>();
	for (const raw of values) {
		const trimmed = raw.trim();
		if (trimmed.length > 0) unique.add(trimmed);
	}
	return unique.size > 0 ? [...unique] : undefined;
}

function formatFrontmatterList(values: readonly string[]): string {
	return values.length === 1 ? JSON.stringify(values[0]) : `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

function unescapeRegexOnce(pattern: string): string {
	return pattern.replace(/\\\\/g, "\\");
}

function normalizeConditionPattern(pattern: string): string | { readonly error: string } {
	try {
		compileRuleCondition(pattern);
		return pattern;
	} catch (originalError) {
		const repaired = unescapeRegexOnce(pattern);
		if (repaired !== pattern) {
			try {
				compileRuleCondition(repaired);
				return repaired;
			} catch {}
		}
		return { error: `Invalid condition regex ${JSON.stringify(pattern)}: ${errorText(originalError)}` };
	}
}

export function resolveRuleTarget(
	location: RuleLocation,
	sanitizedName: string,
	cwd: string,
	agentDir: string,
): { readonly targetPath: string; readonly level: "project" | "user" } {
	if (location === "global") {
		return {
			targetPath: path.join(agentDir, "rules", `${sanitizedName}.md`),
			level: "user",
		};
	}
	return {
		targetPath: path.join(cwd, CONFIG_DIR_NAME, "rules", `${sanitizedName}.md`),
		level: "project",
	};
}

function assembleRuleFile(
	sanitizedName: string,
	input: RuleProposalInput,
	normalized: {
		readonly description: string;
		readonly globs: readonly string[] | undefined;
		readonly agents: readonly string[] | undefined;
		readonly condition: readonly string[] | undefined;
		readonly astCondition: readonly string[] | undefined;
		readonly question: string | undefined;
		readonly scope: readonly string[] | undefined;
		readonly body: string;
	},
): string {
	const lines = ["---", `name: ${sanitizedName}`, `description: ${JSON.stringify(normalized.description)}`];
	switch (input.kind) {
		case "always":
			lines.push("alwaysApply: true");
			if (normalized.globs !== undefined) lines.push(`globs: ${formatFrontmatterList(normalized.globs)}`);
			if (normalized.agents !== undefined) lines.push(`agents: ${formatFrontmatterList(normalized.agents)}`);
			break;
		case "rulebook":
			if (normalized.globs !== undefined) lines.push(`globs: ${formatFrontmatterList(normalized.globs)}`);
			if (normalized.agents !== undefined) lines.push(`agents: ${formatFrontmatterList(normalized.agents)}`);
			break;
		case "ttsr":
			if (normalized.condition !== undefined) lines.push(`condition: ${formatFrontmatterList(normalized.condition)}`);
			if (normalized.astCondition !== undefined) lines.push(`astCondition: ${formatFrontmatterList(normalized.astCondition)}`);
			if (normalized.question !== undefined) lines.push(`question: ${JSON.stringify(normalized.question)}`);
			if (normalized.scope !== undefined) lines.push(`scope: ${formatFrontmatterList(normalized.scope)}`);
			if (normalized.agents !== undefined) lines.push(`agents: ${formatFrontmatterList(normalized.agents)}`);
			if (input.interruptMode !== undefined) lines.push(`interruptMode: ${input.interruptMode}`);
			if (input.repeatMode !== undefined) lines.push(`repeatMode: ${input.repeatMode}`);
			break;
	}
	lines.push("---", "", normalized.body.replace(/\r\n?/g, "\n"));
	return `${lines.join("\n")}\n`;
}

export async function compileRuleProposal(input: RuleProposalInput, context: CompileRuleContext): Promise<CompileRuleResult> {
	const sanitizedName = sanitizeRuleName(input.name);
	if (sanitizedName.length === 0) return { ok: false, error: "Rule name must contain at least one ASCII letter or digit." };
	if (sanitizedName === "rules") {
		return { ok: false, error: 'Rule name must not be "rules"; top-level RULES.md is not modified by ask rule promotion.' };
	}

	const description = input.description.replace(/\s+/g, " ").trim();
	if (description.length === 0) return { ok: false, error: "Rule description must be non-empty." };
	const body = input.body.trim();
	if (body.length === 0) return { ok: false, error: "Rule body must be non-empty." };
	const rationale = input.rationale.trim();
	if (rationale.length === 0) return { ok: false, error: "Rule rationale must be non-empty." };

	const globs = trimList(input.globs);
	const agents = trimList(input.agents);
	const rawCondition = trimList(input.condition);
	const astCondition = trimList(input.astCondition);
	const question = input.question?.trim() || undefined;
	const scope = trimList(input.scope);

	let condition: string[] | undefined;
	if (input.kind === "ttsr") {
		if (globs !== undefined) return { ok: false, error: "TTSR rules use `scope` (for example `tool:edit(*.ts)`), not `globs`." };
		if (rawCondition === undefined && astCondition === undefined && question === undefined) {
			return { ok: false, error: "TTSR rules must provide at least one of `condition`, `astCondition`, or `question`." };
		}
		if (scope === undefined) return { ok: false, error: "TTSR rules must specify a non-empty `scope`." };
		if (rawCondition !== undefined) {
			const normalized = new Set<string>();
			for (const raw of rawCondition) {
				const checked = normalizeConditionPattern(raw);
				if (typeof checked !== "string") return { ok: false, error: checked.error };
				normalized.add(checked);
			}
			condition = [...normalized];
		}
	} else {
		if (
			rawCondition !== undefined ||
			astCondition !== undefined ||
			question !== undefined ||
			scope !== undefined ||
			input.interruptMode !== undefined ||
			input.repeatMode !== undefined
		) {
			return {
				ok: false,
				error: `Non-TTSR rule kind "${input.kind}" must not set condition, astCondition, question, scope, interruptMode, or repeatMode.`,
			};
		}
	}

	const { targetPath, level } = resolveRuleTarget(input.location, sanitizedName, context.cwd, context.agentDir);
	let fileContent = assembleRuleFile(sanitizedName, input, {
		description,
		globs,
		agents,
		condition,
		astCondition,
		question,
		scope,
		body,
	});

	let rule: Rule;
	try {
		rule = buildRuleFromMarkdown(sanitizedName, fileContent, targetPath, createSourceMeta("ask-ng-rule", targetPath, level), {
			ruleName: sanitizedName,
		});
	} catch (error) {
		return { ok: false, error: errorText(error) };
	}

	let validation: TtsrValidationState = { kind: "not_applicable" };
	if (input.kind === "ttsr") {
		if (!new TtsrManager().addRule(rule)) {
			return { ok: false, error: "TTSR rejected the rule: invalid trigger or unreachable scope." };
		}
		const checked = await validateParsedRuleAgainstAssistantHistory(
			{ rule, fileContent },
			context.assistantOutputs ?? [],
			rule.question !== undefined ? context.judge : undefined,
		);
		if (checked.repairedCondition) {
			condition = trimList(checked.candidate.rule.condition);
			fileContent = assembleRuleFile(sanitizedName, input, {
				description,
				globs,
				agents,
				condition,
				astCondition,
				question,
				scope,
				body,
			});
			rule = buildRuleFromMarkdown(sanitizedName, fileContent, targetPath, createSourceMeta("ask-ng-rule", targetPath, level), {
				ruleName: sanitizedName,
			});
		}
		if (checked.validation.matched) {
			validation = { kind: "matched" };
		} else if (checked.validation.judgeUnavailable) {
			validation = { kind: "judge_unavailable", note: checked.validation.feedback ?? "Judge model is unavailable." };
		} else {
			validation = {
				kind: "forward_looking",
				note: checked.validation.feedback ?? "No earlier assistant output matched; treated as a forward-looking rule.",
			};
		}
	}

	const existsOnDisk = await Bun.file(targetPath).exists();
	return {
		ok: true,
		proposal: {
			input: { ...input, name: sanitizedName, description, globs, agents, condition, astCondition, question, scope, body, rationale },
			sanitizedName,
			targetPath,
			existsOnDisk,
			fileContent,
			rule,
			validation,
		},
	};
}

export async function saveCompiledRule(proposal: CompiledRuleProposal, host?: LiveRuleHost): Promise<Rule> {
	const rulesDir = path.dirname(proposal.targetPath);
	await mkdir(rulesDir, { recursive: true });
	await Bun.write(proposal.targetPath, proposal.fileContent);
	invalidateCapabilityCache(proposal.targetPath);
	invalidateCapabilityCache(rulesDir);
	invalidateCapabilityCache(path.dirname(rulesDir));
	const level = proposal.input.location === "global" ? "user" : "project";
	const savedRule = buildRuleFromMarkdown(
		proposal.sanitizedName,
		proposal.fileContent,
		proposal.targetPath,
		createSourceMeta("ask-ng-rule", proposal.targetPath, level),
		{ ruleName: proposal.sanitizedName },
	);
	if (proposal.input.kind === "ttsr") {
		host?.ttsrManager?.addRule(savedRule);
	}
	return savedRule;
}
