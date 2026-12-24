import type { JsonValue, Judge, JudgmentRequest, NoulQuestion } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { tr } from "../omomp-shared/i18n.ts";
import type { ResolvedEvidence } from "./brief.ts";
import { errorText } from "./errors.ts";
import type { AskQuestion } from "./schema.ts";

export type NoulJudge = Pick<Judge, "judge">;

type JsonObject = { readonly [key: string]: JsonValue };

const EVIDENCE_CONTENT_LIMIT = 8_000;

function field(key: string, value: string | undefined): JsonObject {
	return value === undefined ? {} : { [key]: value };
}

function clip(text: string): string {
	return text.length > EVIDENCE_CONTENT_LIMIT ? `${text.slice(0, EVIDENCE_CONTENT_LIMIT)}\n[truncated]` : text;
}

function numbered(lines: readonly string[], start: number): string {
	const width = String(start + lines.length - 1).length;
	return lines.map((line, index) => `${String(start + index).padStart(width)}  ${line}`).join("\n");
}

function evidenceSource(entry: ResolvedEvidence): string {
	switch (entry.kind) {
		case "file":
			return `${entry.path}:${entry.start}-${entry.end}`;
		case "text":
			return entry.source;
		case "image":
		case "binary":
		case "directory":
		case "unreadable":
			return entry.path;
	}
}

function evidenceJson(entry: ResolvedEvidence): JsonObject {
	switch (entry.kind) {
		case "file":
			return {
				kind: "file",
				source: evidenceSource(entry),
				explanation: entry.note,
				content: clip(numbered(entry.lines, entry.start)),
			};
		case "text":
			return {
				kind: "text",
				source: entry.source,
				explanation: entry.note,
				content: clip(entry.lines.join("\n")),
				verified: false,
			};
		case "image":
			return { kind: "image", source: entry.path, explanation: entry.note };
		case "binary":
			return { kind: "binary", source: entry.path, explanation: entry.note, error: "not a text file" };
		case "directory":
			return { kind: "directory", source: entry.path, explanation: entry.note, error: "a directory" };
		case "unreadable":
			return { kind: "unreadable", source: entry.path, explanation: entry.note, error: entry.error };
	}
}

function dialog(question: AskQuestion, evidence: readonly ResolvedEvidence[]): JsonObject {
	return {
		...field("title", question.header),
		question: question.question,
		situation: question.brief.where,
		decision: question.brief.what,
		consequences: question.brief.how,
		...(question.brief.risks !== undefined && question.brief.risks.length > 0 ? { risks: [...question.brief.risks] } : {}),
		...(evidence.length > 0 ? { evidence: evidence.map(evidenceJson) } : {}),
		options: question.options.map(
			(option): JsonObject => ({
				label: option.label,
				effect: option.tradeoff,
				...field("note", option.description),
				...field("holds_when", option.holds_when),
				...field("cost", option.cost),
			}),
		),
	};
}

function shownText(question: AskQuestion, evidence: readonly ResolvedEvidence[]): { readonly prose: string[]; readonly all: string[] } {
	const defined = (...values: readonly (string | undefined)[]): string[] => values.filter((value): value is string => value !== undefined);
	const prose = [
		question.question,
		question.brief.where,
		question.brief.what,
		question.brief.how,
		...(question.brief.risks ?? []),
		...question.options.flatMap((option) => defined(option.tradeoff, option.description, option.holds_when, option.cost)),
	];
	return {
		prose,
		all: [...defined(question.header), ...prose, ...question.options.map((option) => option.label), ...evidence.map((entry) => entry.note)],
	};
}

const URL = /https?:\/\/\S+/g;

const TERM =
	/(?<![\w#])#\d+\b|§\s?\d+(?:\.\d+)*|\b[A-Z]{1,4}-?\d+[a-z]?\b|\b[A-Z]{2,}\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b|\b\d{8,}\b/g;

export function candidateTerms(texts: readonly string[]): string[] {
	const found = texts.flatMap((text) => (text.replace(URL, " ").match(TERM) ?? []).map((term) => term.replace(/\s/g, "")));
	return [...new Set(found)];
}

const SENTENCE_MIN_LENGTH = 6;

export function sentencesOf(texts: readonly string[]): string[] {
	const all = texts.flatMap((text) =>
		text
			.replace(URL, "<link>")
			.split(/(?<=[！？!?])\s*|[。；;\n]|(?<=[.])\s/)
			.map((part) => part.replace(/^[ ，,：:]+|[ ，,：:]+$/g, ""))
			.filter((part) => part.length >= SENTENCE_MIN_LENGTH),
	);
	return [...new Set(all)];
}

const SENTENCE_QUESTIONS = {
	svo: {
		type: "noul",
		instructions:
			"Does `sentence` have a complete subject-verb-object structure (for both statements and questions: an explicit concrete actor or entity as subject, an explicit action or state as predicate, and an explicit target or object whenever the predicate takes one), without omitting the subject/object or using a file name, file path, or path:line citation as the subject or object?",
	},
	ungrounded: {
		type: "noul",
		instructions:
			"Does `sentence` make a factual claim about existing code, docs, rules, logs, tests, or earlier decisions whose source is neither named in `sentence` nor backed by a cited source or evidence entry in `dialog` (hypothetical consequences of choosing an option or pure questions are not ungrounded)?",
	},
	distorted: {
		type: "noul",
		instructions:
			"Comparing `sentence` against the evidence excerpts and original text in `dialog`, does `sentence` contradict its cited source, drop essential original wording or identifiers by replacing them with loose paraphrases, or swap/distort a concept from the source?",
	},
	unshown: {
		type: "noul",
		instructions:
			"Does `sentence` mention a test, review round, result, set of items, rule, or earlier decision only by a name or number, without explaining in `dialog` what it is?",
	},
	jargon: {
		type: "noul",
		instructions:
			"Does `sentence` contain a project-specific word, abbreviation, identifier, or number that `dialog` never explains (keeping the original term alongside a plain explanation is required and must NOT be flagged)?",
	},
} satisfies Record<string, NoulQuestion>;

const EVIDENCE_BASE_QUESTIONS = {
	explained: {
		type: "noul",
		instructions:
			"Does `evidence_item.explanation` clearly explain what `evidence_item` shows and how it supports the question's claims or decision, rather than giving only a vague label or leaving the reader to guess?",
	},
	svo: {
		type: "noul",
		instructions:
			"Is `evidence_item.explanation` written in complete subject-verb-object sentences naming an explicit concrete actor or entity as subject, an explicit action or state as predicate, and an explicit target or object whenever the predicate takes one, without omitting the actor or using a file name, file path, or path:line citation as the subject or object?",
	},
} satisfies Record<string, NoulQuestion>;

const EVIDENCE_TEXT_QUESTIONS = {
	...EVIDENCE_BASE_QUESTIONS,
	faithful: {
		type: "noul",
		instructions:
			"Does `evidence_item.explanation` accurately match `evidence_item.content` without contradicting it, dropping key original terms or identifiers, or swapping concepts?",
	},
} satisfies Record<string, NoulQuestion>;

export function sentenceRequest(shown: JsonObject, sentence: string): JudgmentRequest<Record<string, NoulQuestion>> {
	return { state: { dialog: shown, sentence }, questions: SENTENCE_QUESTIONS };
}

export function termRequest(shown: JsonObject, term: string): JudgmentRequest<Record<string, NoulQuestion>> {
	return {
		state: { dialog: shown },
		questions: {
			known: { type: "noul", instructions: `Would a software engineer who has never worked on this project know what \`${term}\` means?` },
			said: {
				type: "noul",
				instructions: `Could a reader who has seen only \`dialog\` (including its evidence and explanations) explain what \`${term}\` is?`,
			},
		},
	};
}

export function evidenceRequest(shown: JsonObject, entry: ResolvedEvidence): JudgmentRequest<Record<string, NoulQuestion>> {
	const hasContent = entry.kind === "file" || entry.kind === "text";
	return {
		state: { dialog: shown, evidence_item: evidenceJson(entry) },
		questions: hasContent ? EVIDENCE_TEXT_QUESTIONS : EVIDENCE_BASE_QUESTIONS,
	};
}

export interface SentenceFinding {
	readonly sentence: string;
	readonly svo: number;
	readonly ungrounded: number;
	readonly distorted: number;
	readonly unshown: number;
	readonly jargon: number;
}

export interface TermFinding {
	readonly term: string;
	readonly known: number;
	readonly said: number;
}

export type EvidenceFinding =
	| { readonly kind: "unreadable"; readonly source: string; readonly error: string }
	| {
			readonly kind: "judged";
			readonly source: string;
			readonly explained: number;
			readonly svo: number;
			readonly faithful?: number;
	  };

export interface Finding {
	readonly sentences: readonly SentenceFinding[];
	readonly terms: readonly TermFinding[];
	readonly evidence: readonly EvidenceFinding[];
}

const CONCURRENCY = 8;

function answer(answers: Readonly<Record<string, { readonly noul: number }>>, key: string): number {
	const found = answers[key];
	if (found === undefined) throw new Error(`the judge gave no answer to "${key}"`);
	return found.noul;
}

async function inPool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	const queue = items.entries();
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			for (const [index, item] of queue) results[index] = await work(item);
		}),
	);
	return results;
}

export async function judgeReadability(
	judge: NoulJudge,
	questions: readonly AskQuestion[],
	signal: AbortSignal,
	evidence: readonly (readonly ResolvedEvidence[])[] = questions.map(() => []),
): Promise<readonly Finding[]> {
	const stop = new AbortController();
	const options = { signal: AbortSignal.any([signal, stop.signal]) };
	const sentenceJobs: { readonly at: number; readonly shown: JsonObject; readonly sentence: string }[] = [];
	const termJobs: { readonly at: number; readonly shown: JsonObject; readonly term: string }[] = [];
	const evidenceJobs: { readonly at: number; readonly shown: JsonObject; readonly entry: ResolvedEvidence }[] = [];
	questions.forEach((question, at) => {
		const entries = evidence[at] ?? [];
		const shown = dialog(question, entries);
		const text = shownText(question, entries);
		for (const sentence of sentencesOf(text.prose)) sentenceJobs.push({ at, shown, sentence });
		for (const term of candidateTerms(text.all)) termJobs.push({ at, shown, term });
		for (const entry of entries) evidenceJobs.push({ at, shown, entry });
	});
	try {
		const [sentences, terms, evidenceFindings] = await Promise.all([
			inPool(sentenceJobs, CONCURRENCY, async ({ shown, sentence }): Promise<SentenceFinding> => {
				const { answers } = await judge.judge(sentenceRequest(shown, sentence), options);
				return {
					sentence,
					svo: answer(answers, "svo"),
					ungrounded: answer(answers, "ungrounded"),
					distorted: answer(answers, "distorted"),
					unshown: answer(answers, "unshown"),
					jargon: answer(answers, "jargon"),
				};
			}),
			inPool(termJobs, CONCURRENCY, async ({ shown, term }): Promise<TermFinding> => {
				const { answers } = await judge.judge(termRequest(shown, term), options);
				return { term, known: answer(answers, "known"), said: answer(answers, "said") };
			}),
			inPool(evidenceJobs, CONCURRENCY, async ({ shown, entry }): Promise<EvidenceFinding> => {
				const source = evidenceSource(entry);
				if (entry.kind === "unreadable") return { kind: "unreadable", source, error: entry.error };
				const { answers } = await judge.judge(evidenceRequest(shown, entry), options);
				const hasContent = entry.kind === "file" || entry.kind === "text";
				return {
					kind: "judged",
					source,
					explained: answer(answers, "explained"),
					svo: answer(answers, "svo"),
					...(hasContent ? { faithful: answer(answers, "faithful") } : {}),
				};
			}),
		]);
		return questions.map((_, at) => ({
			sentences: sentences.filter((_item, index) => sentenceJobs[index]?.at === at),
			terms: terms.filter((_item, index) => termJobs[index]?.at === at),
			evidence: evidenceFindings.filter((_item, index) => evidenceJobs[index]?.at === at),
		}));
	} catch (error) {
		stop.abort();
		throw error;
	}
}

export const YES = 0.5;

export type SentenceFault = "svo" | "ungrounded" | "distorted" | "unshown" | "jargon";
export type EvidenceFault = "unreadable" | "explained" | "svo" | "faithful";

export function sentenceFaults(finding: SentenceFinding): SentenceFault[] {
	return [
		...(finding.svo < YES ? (["svo"] as const) : []),
		...(finding.ungrounded >= YES ? (["ungrounded"] as const) : []),
		...(finding.distorted >= YES ? (["distorted"] as const) : []),
		...(finding.unshown >= YES ? (["unshown"] as const) : []),
		...(finding.jargon >= YES ? (["jargon"] as const) : []),
	];
}

export function evidenceFaults(finding: EvidenceFinding): EvidenceFault[] {
	if (finding.kind === "unreadable") return ["unreadable"];
	return [
		...(finding.explained < YES ? (["explained"] as const) : []),
		...(finding.svo < YES ? (["svo"] as const) : []),
		...(finding.faithful !== undefined && finding.faithful < YES ? (["faithful"] as const) : []),
	];
}

export function termFails(finding: TermFinding): boolean {
	return finding.known < YES && finding.said < YES;
}

export interface UnreadableEvidence {
	readonly source: string;
	readonly faults: readonly EvidenceFault[];
	readonly error?: string;
}

export interface Unreadable {
	readonly id: string;
	readonly sentences: readonly { readonly sentence: string; readonly faults: readonly SentenceFault[] }[];
	readonly terms: readonly string[];
	readonly evidence: readonly UnreadableEvidence[];
}

export function unreadableQuestions(questions: readonly AskQuestion[], findings: readonly Finding[]): Unreadable[] {
	return questions.flatMap((question, index) => {
		const finding = findings[index];
		if (finding === undefined) return [];
		const sentences = finding.sentences
			.map((item) => ({ sentence: item.sentence, faults: sentenceFaults(item) }))
			.filter((item) => item.faults.length > 0);
		const terms = finding.terms.filter(termFails).map((item) => item.term);
		const evidence = finding.evidence
			.map(
				(item): UnreadableEvidence => ({
					source: item.source,
					faults: evidenceFaults(item),
					...(item.kind === "unreadable" ? { error: item.error } : {}),
				}),
			)
			.filter((item) => item.faults.length > 0);
		return sentences.length > 0 || terms.length > 0 || evidence.length > 0 ? [{ id: question.id, sentences, terms, evidence }] : [];
	});
}

const FAULT_TEXT: Record<SentenceFault, string> = {
	svo: "it lacks a complete subject-verb-object structure (name a concrete actor/system as subject instead of vague placeholders like 'this option', state the action/predicate and target/object, and never use a file name, file path or path:line citation as subject or object)",
	ungrounded:
		"it states a factual claim without a verifiable source (cite the exact file:lines, evidence entry, command output or document source)",
	distorted:
		"it contradicts its cited source, drops original wording/identifiers or swaps concepts (keep exact original text/terms and align the claim with the source)",
	unshown:
		"it mentions something the dialog never explains, only by a name or number (keep the original name/number and explain what it is in the dialog)",
	jargon:
		"it uses a project-specific word, abbreviation or identifier the dialog never explains (keep the original term and explain it alongside in plain words)",
};

function evidenceFaultText(fault: EvidenceFault, error: string | undefined): string {
	switch (fault) {
		case "unreadable":
			return `cannot be read to verify provenance (${error ?? "unreadable"})`;
		case "explained":
			return "its note does not clearly explain what this evidence shows and how it supports the decision";
		case "svo":
			return "its note lacks complete subject-verb-object sentences";
		case "faithful":
			return "its note does not accurately match the evidence content, drops key original terms or swaps concepts";
	}
}

const QUOTE_LENGTH = 80;

function quote(sentence: string): string {
	return JSON.stringify(sentence.length > QUOTE_LENGTH ? `${sentence.slice(0, QUOTE_LENGTH)}…` : sentence);
}

const REJECTION_MARK = "is hard to understand for a reader who sees only this dialog";

export function readabilityProblems(failing: readonly Unreadable[]): string[] {
	return failing.map(({ id, sentences, terms, evidence }) => {
		const lines = [
			...sentences.map(({ sentence, faults }) => `${quote(sentence)}: ${faults.map((fault) => FAULT_TEXT[fault]).join("; ")}`),
			...terms.map(
				(term) =>
					`\`${term}\`: neither common knowledge nor explained in the dialog (keep \`${term}\` and add a plain explanation beside it)`,
			),
			...evidence.map(
				({ source, faults, error }) => `evidence \`${source}\`: ${faults.map((fault) => evidenceFaultText(fault, error)).join("; ")}`,
			),
		];
		return `question "${id}" ${REJECTION_MARK} and has never seen your session or this project; rewrite every item below while KEEPING exact original wording, identifiers, codes and quotes intact (NEVER delete original text or swap concepts for readability—explain each term alongside its original form), using complete subject-verb-object sentences with verifiable sources matching the evidence, and explaining what each evidence entry shows and proves:\n${lines.map((line) => `  - ${line}`).join("\n")}`;
	});
}

export const JUDGE_DEADLINE_MS = 30_000;
export const MAX_CONSECUTIVE_REJECTIONS = 2;

export type Gate =
	| { readonly kind: "pass" }
	| { readonly kind: "reject"; readonly problems: readonly string[] }
	| { readonly kind: "cancelled" };

export async function readabilityGate(
	judge: NoulJudge,
	questions: readonly AskQuestion[],
	evidence: readonly (readonly ResolvedEvidence[])[],
	signal: AbortSignal | undefined,
	warn: (message: string) => void,
	deadlineMs = JUDGE_DEADLINE_MS,
): Promise<Gate> {
	const deadline = AbortSignal.timeout(deadlineMs);
	try {
		const findings = await judgeReadability(
			judge,
			questions,
			signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
			evidence,
		);
		const failing = unreadableQuestions(questions, findings);
		return failing.length === 0 ? { kind: "pass" } : { kind: "reject", problems: readabilityProblems(failing) };
	} catch (error) {
		if (signal?.aborted) return { kind: "cancelled" };
		const detail = deadline.aborted ? tr(`no answer within ${deadlineMs / 1000}s`, `${deadlineMs / 1000} 秒内没有结果`) : errorText(error);
		warn(tr(`readability check skipped: ${detail}`, `已跳过可读性检查：${detail}`));
		return { kind: "pass" };
	}
}

export async function gateUnlessRetry(
	branch: readonly BranchEntry[],
	judge: () => Promise<Gate>,
	maxRejections = MAX_CONSECUTIVE_REJECTIONS,
): Promise<Gate> {
	return consecutiveAskRejections(branch) >= maxRejections ? { kind: "pass" } : judge();
}

export type BranchEntry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];

export function consecutiveAskRejections(branch: readonly BranchEntry[]): number {
	let count = 0;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "ask") continue;
		const rejected =
			entry.message.isError && entry.message.content.some((part) => part.type === "text" && part.text.includes(REJECTION_MARK));
		if (!rejected) break;
		count++;
	}
	return count;
}
