import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { type ZodLikeIssue, z } from "@oh-my-pi/omptype/zod";
import { type ResolvedEvidence, resolveEvidence } from "./brief.ts";
import { fileErrorText } from "./errors.ts";
import type { AskQuestion } from "./schema.ts";

const text = (description: string) => z.string().min(1).describe(description);

const stepSchema = z
	.object({
		claim: text(
			"One concise sentence stating what is true or what follows, in the order it leads to the choice; a short evidence-backed argument, not a transcript of your reasoning.",
		),
		evidence: text(
			'Exactly "path:line" for a line of a text file inside the workspace that you read (for example "src/brief.ts:97"; the line must exist; no URLs, protocols, directories or paths outside the workspace), or exactly "inference: <supporting premise>" when the claim rests on reasoning and not on a file line, with the premise written out after the colon. Nothing else is accepted.',
		),
	})
	.strict()
	.describe("One link of the logical chain: a single claim and the evidence that supports it.");

const positionSchema = z
	.object({
		id: text("The id of the question this answer belongs to, copied exactly from the question."),
		choice: text(
			"The label of exactly one option of that question, copied character for character. Never Other, never a new option, never a combination of options.",
		),
		scope: text(
			"Why this decision lies inside the active objective and inside what the user has already authorized, naming the part of the objective or the existing grant that covers it. This only justifies the reach of the decision. Never infer permission, consent or approval from the objective being broad, from the user's silence or from the option being sensible; when you cannot show the coverage, yield kind human for the whole report instead of answering.",
		),
		steps: z
			.array(stepSchema)
			.min(1)
			.describe(
				"The ordered chain of concise, evidence-backed arguments from observed facts to your choice, at least one step, each with its own evidence.",
			),
		uncertainties: z
			.array(text("One thing you have not confirmed that could change the choice."))
			.describe("Everything not yet confirmed that could change the choice. Give an explicit empty array when nothing is uncertain."),
		responses: z
			.array(text("Your reply to one step of the other advisor's argument: concede it, rebut it or refine it, with the reason."))
			.describe(
				"In the first round give an empty array. After you are shown the other advisor's answer, give exactly one non-empty response per step of that advisor's answer to this same question, in the order of those steps.",
			),
	})
	.strict()
	.describe("Your complete answer to one question.");

const humanSchema = z
	.object({
		kind: z.literal("human").describe('The literal "human".'),
		reason: text(
			"Which question ids need the user and why: the permission, consent or out-of-objective decision involved, and what you checked to conclude that the objective and the existing authorization do not cover it.",
		),
	})
	.strict()
	.describe(
		"Use this instead of answering when ANY of the questions asks for permission, consent, approval, authorization, credentials or a personal preference of the user, or when ANY decision is not demonstrably inside the active objective and the authorization already given. It covers the whole batch: do not answer part of the questions and do not pick the least bad option.",
	);

const decisionsSchema = z
	.object({
		kind: z.literal("decisions").describe('The literal "decisions".'),
		answers: z.array(positionSchema).min(1).describe("Exactly one answer per question, in the order the questions were given."),
	})
	.strict()
	.describe("Use this only when every question can be decided from the evidence inside the active objective and existing authorization.");

const reportType = z
	.union([decisionsSchema, humanSchema])
	.describe(
		'The single report you yield, submitted once and complete. Either {"kind":"decisions","answers":[...]} with one answer for every question, or {"kind":"human","reason":"..."} when anything in the batch needs the user.',
	);

export type ArgumentStep = z.infer<typeof stepSchema>;

export type Position = z.infer<typeof positionSchema>;

export type Report = z.infer<typeof reportType>;

export const reportSchema: Record<string, unknown> = reportType.toJsonSchema();

const INFERENCE_PREFIX = "inference:";
const PROTOCOL = /^[A-Za-z][A-Za-z0-9+.-]+:/;
const ECHO_LIMIT = 120;

type Citation = { readonly at: string; readonly path: string; readonly line: number };

type Context = {
	readonly questions: ReadonlyMap<string, AskQuestion>;
	readonly peer: ReadonlyMap<string, Position> | undefined;
	readonly problems: string[];
	readonly citations: Citation[];
};

function echo(value: string): string {
	const flat = value.replace(/\s+/g, " ");
	return JSON.stringify(flat.length > ECHO_LIMIT ? `${flat.slice(0, ECHO_LIMIT)}...` : flat);
}

function issueProblem(issue: ZodLikeIssue): string {
	const at = issue.path
		.map((key, index) => (typeof key === "number" ? `[${key}]` : index === 0 ? String(key) : `.${String(key)}`))
		.join("");
	return `${at === "" ? "report" : at}: ${issue.message}`;
}

function checkBlank(value: string, at: string, ctx: Context): void {
	if (value.trim() === "") ctx.problems.push(`${at}: must not be empty or blank`);
}

function checkEvidence(evidence: string, at: string, ctx: Context): void {
	if (evidence !== evidence.trim()) {
		ctx.problems.push(
			`${at}: remove the whitespace around the evidence; it must be exactly "path:line" or "inference: <supporting premise>"`,
		);
		return;
	}
	if (evidence.startsWith(INFERENCE_PREFIX)) {
		if (evidence.slice(INFERENCE_PREFIX.length).trim() === "") {
			ctx.problems.push(`${at}: "inference:" needs the supporting premise written after the colon, or cite a real "path:line"`);
		}
		return;
	}
	const split = evidence.lastIndexOf(":");
	const path = evidence.slice(0, split);
	const lineText = evidence.slice(split + 1);
	if (split <= 0 || !/^\d+$/.test(lineText) || /[\r\n]/.test(path)) {
		ctx.problems.push(
			`${at}: ${echo(evidence)} must be exactly "path:line" with a positive line number, or exactly "inference: <supporting premise>"`,
		);
		return;
	}
	if (PROTOCOL.test(path)) {
		ctx.problems.push(
			`${at}: ${echo(path)} is a URL or protocol; cite a text file inside the workspace as "path:line", or write "inference: <supporting premise>"`,
		);
		return;
	}
	const line = Number(lineText);
	if (!Number.isSafeInteger(line) || line < 1) {
		ctx.problems.push(`${at}: line ${lineText} is not a positive line number`);
		return;
	}
	ctx.citations.push({ at, path, line });
}

function checkChoice(choice: string, question: AskQuestion, at: string, problems: string[]): void {
	const labels = question.options.map((option) => option.label);
	if (labels.includes(choice)) return;
	const near = labels.find((label) => label.trim().toLowerCase() === choice.trim().toLowerCase());
	const hint = near === undefined ? "" : `; did you mean ${JSON.stringify(near)}`;
	problems.push(
		`${at}.choice: ${echo(choice)} is not an option label of question ${JSON.stringify(question.id)}${hint}; copy exactly one of ${labels.map((label) => JSON.stringify(label)).join(", ")}`,
	);
}

function checkResponses(position: Position, at: string, ctx: Context): void {
	const count = position.responses.length;
	if (ctx.peer === undefined) {
		if (count > 0) {
			ctx.problems.push(
				`${at}.responses: must be an empty array in a first-round report; responses answer the other advisor's steps and none has been shown yet`,
			);
		}
		return;
	}
	const expected = ctx.peer.get(position.id)?.steps.length ?? 0;
	if (count !== expected) {
		ctx.problems.push(
			`${at}.responses: ${count} given, but the other advisor's answer to question ${JSON.stringify(position.id)} has ${expected} steps; give exactly one non-empty response per step, in step order`,
		);
	}
}

function checkPosition(position: Position, at: string, ctx: Context): void {
	const question = ctx.questions.get(position.id);
	if (question === undefined) {
		const ids = [...ctx.questions.keys()].map((known) => JSON.stringify(known)).join(", ");
		ctx.problems.push(`${at}.id: ${echo(position.id)} matches no question; use exactly one of ${ids}`);
	} else {
		checkChoice(position.choice, question, at, ctx.problems);
	}
	checkResponses(position, at, ctx);
	checkBlank(position.scope, `${at}.scope`, ctx);
	position.uncertainties.forEach((item, index) => {
		checkBlank(item, `${at}.uncertainties[${index}]`, ctx);
	});
	position.responses.forEach((item, index) => {
		checkBlank(item, `${at}.responses[${index}]`, ctx);
	});
	position.steps.forEach((step, index) => {
		const stepAt = `${at}.steps[${index}]`;
		checkBlank(step.claim, `${stepAt}.claim`, ctx);
		checkEvidence(step.evidence, `${stepAt}.evidence`, ctx);
	});
}

function checkAnswers(answers: readonly Position[], questions: readonly AskQuestion[], ctx: Context): Position[] {
	const seen = new Set<string>();
	answers.forEach((position, index) => {
		const at = `answers[${index}]`;
		checkPosition(position, at, ctx);
		if (seen.has(position.id)) ctx.problems.push(`${at}.id: duplicate ${JSON.stringify(position.id)}; answer each question exactly once`);
		else seen.add(position.id);
	});
	for (const question of questions) {
		if (!seen.has(question.id)) {
			ctx.problems.push(
				`answers: question ${JSON.stringify(question.id)} has no answer; every question needs exactly one, with id exactly ${JSON.stringify(question.id)}`,
			);
		}
	}
	return questions.flatMap((question) => answers.filter((position) => position.id === question.id).slice(0, 1));
}

function citationLabel(citation: Citation): string {
	return `${citation.path}:${citation.line}`;
}

function lineProblem(entry: ResolvedEvidence, citation: Citation): string | undefined {
	const label = citationLabel(citation);
	switch (entry.kind) {
		case "file":
			return undefined;
		case "unreadable":
			return `${citation.at}: ${label} cannot be cited (${entry.error}); cite a line that exists, or write "inference: <supporting premise>"`;
		case "directory":
			return `${citation.at}: ${label} is a directory; cite one line of a text file`;
		case "image":
		case "binary":
			return `${citation.at}: ${label} is not a text file; cite a line of a text file, or write "inference: <supporting premise>"`;
		case "text":
			return `${citation.at}: ${label} is not a file line`;
	}
}

async function citationProblem(citation: Citation, root: string, cwd: string): Promise<string | undefined> {
	const label = citationLabel(citation);
	let absolute: string;
	try {
		absolute = await realpath(resolve(cwd, citation.path));
	} catch (error) {
		return `${citation.at}: ${label} cannot be cited (${fileErrorText(error)}); cite an existing workspace file, or write "inference: <supporting premise>"`;
	}
	const inside = relative(root, absolute);
	if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
		return `${citation.at}: ${label} resolves outside the workspace; cite a file inside it, or write "inference: <supporting premise>"`;
	}
	if (!(await stat(absolute)).isFile()) {
		return `${citation.at}: ${label} is not a regular file; cite one line of a text file, or write "inference: <supporting premise>"`;
	}
	const [entry] = await resolveEvidence([{ kind: "file", path: absolute, start: citation.line, note: label }], cwd);
	return entry === undefined
		? `${citation.at}: ${label} could not be read; cite a line of a text file, or write "inference: <supporting premise>"`
		: lineProblem(entry, citation);
}

async function citationProblems(citations: readonly Citation[], cwd: string): Promise<string[]> {
	if (citations.length === 0) return [];
	const root = await realpath(cwd);
	const outcomes = await Promise.all(citations.map((citation) => citationProblem(citation, root, cwd)));
	return outcomes.filter((outcome): outcome is string => outcome !== undefined);
}

function correction(problems: readonly string[]): string {
	return [
		`The report was rejected with ${problems.length} problem${problems.length === 1 ? "" : "s"}. Fix every one of them, then yield the complete report again (the whole report, not only the fixed parts):`,
		...problems.map((problem) => `- ${problem}`),
	].join("\n");
}

export async function checkReport(
	value: unknown,
	questions: readonly AskQuestion[],
	cwd: string,
	peer?: readonly Position[],
): Promise<Report> {
	const parsed = reportType.safeParse(value);
	if (!parsed.success) throw new Error(correction(parsed.error.issues.map(issueProblem)));
	const report = parsed.data;
	const ctx: Context = {
		questions: new Map(questions.map((question) => [question.id, question])),
		peer: peer === undefined ? undefined : new Map(peer.map((position) => [position.id, position])),
		problems: [],
		citations: [],
	};
	if (report.kind === "human") {
		checkBlank(report.reason, "reason", ctx);
		if (ctx.problems.length > 0) throw new Error(correction(ctx.problems));
		return report;
	}
	const answers = checkAnswers(report.answers, questions, ctx);
	const problems = [...ctx.problems, ...(await citationProblems(ctx.citations, cwd))];
	if (problems.length > 0) throw new Error(correction(problems));
	return { kind: "decisions", answers };
}
