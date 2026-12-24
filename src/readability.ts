import type { JsonValue, Judge, JudgmentRequest, NoulQuestion } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { tr } from "../omomp-shared/i18n.ts";
import type { ResolvedEvidence } from "./brief.ts";
import { errorText } from "./errors.ts";
import type { AskQuestion } from "./schema.ts";

export type NoulJudge = Pick<Judge, "judge">;

type JsonObject = { readonly [key: string]: JsonValue };

const EVIDENCE_CONTENT_LIMIT = 8_000;

export type ProseField =
	| "question"
	| "situation"
	| "decision"
	| "consequences"
	| "risk"
	| "option_description"
	| "option_tradeoff"
	| "option_holds_when"
	| "option_cost";

const FACTUAL_FIELDS = new Set<ProseField>(["situation", "decision", "risk"]);

const FILE_TOKEN = /(?:[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|md|json|yml|yaml|toml|py|go|rs|sh|sql|css|html|luau|txt)\b)/;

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

interface TaggedSentence {
	readonly field: ProseField;
	readonly sentence: string;
}

function shownProse(question: AskQuestion): TaggedSentence[] {
	const tagged: { readonly field: ProseField; readonly text: string }[] = [
		{ field: "question", text: question.question },
		{ field: "situation", text: question.brief.where },
		{ field: "decision", text: question.brief.what },
		{ field: "consequences", text: question.brief.how },
		...(question.brief.risks ?? []).map((text): { readonly field: ProseField; readonly text: string } => ({ field: "risk", text })),
		...question.options.flatMap((option) => {
			const entries: { readonly field: ProseField; readonly text: string }[] = [{ field: "option_tradeoff", text: option.tradeoff }];
			if (option.description !== undefined) entries.push({ field: "option_description", text: option.description });
			if (option.holds_when !== undefined) entries.push({ field: "option_holds_when", text: option.holds_when });
			if (option.cost !== undefined) entries.push({ field: "option_cost", text: option.cost });
			return entries;
		}),
	];
	const seen = new Set<string>();
	const prose: TaggedSentence[] = [];
	for (const item of tagged) {
		for (const sentence of sentencesOf([item.text])) {
			const key = `${item.field}\0${sentence}`;
			if (seen.has(key)) continue;
			seen.add(key);
			prose.push({ field: item.field, sentence });
		}
	}
	return prose;
}

const URL = /https?:\/\/\S+/g;
const SENTENCE_MIN_LENGTH = 6;

export function sentencesOf(texts: readonly string[]): string[] {
	const all = texts.flatMap((text) =>
		text
			.replace(URL, "<link>")
			.split(/(?<=[！？!?])(?![”’"')）\]】])\s*|[。；;\n]|(?<=[.])\s/)
			.map((part) => part.replace(/^[ ，,：:]+|[ ，,：:]+$/g, ""))
			.filter((part) => part.length >= SENTENCE_MIN_LENGTH),
	);
	return [...new Set(all)];
}

const SVO_QUESTION: NoulQuestion = {
	type: "noul",
	instructions: "Does `sentence` have an explicit subject, verb, and object (when the verb takes one)?",
};

const PATH_SVO_QUESTION: NoulQuestion = {
	type: "noul",
	instructions: "Does `sentence` use a file name or path as the verb's subject or direct object, rather than as a citation?",
};

const UNGROUNDED_QUESTION: NoulQuestion = {
	type: "noul",
	instructions: "Does `sentence` assert a fact about existing code, docs, or outputs without a source in `dialog`?",
};

const DISTORTED_QUESTION: NoulQuestion = {
	type: "noul",
	instructions: "When `sentence` describes existing code, docs, or evidence in `dialog`, does it contradict or distort that source?",
};

const EVIDENCE_EXPLAINED_QUESTION: NoulQuestion = {
	type: "noul",
	instructions: "Does `evidence_item.explanation` explain what the evidence shows and how it supports the decision?",
};

const EVIDENCE_FAITHFUL_QUESTION: NoulQuestion = {
	type: "noul",
	instructions: "Does `evidence_item.explanation` match `evidence_item.content` without distorting it?",
};

export function sentenceRequest(
	shown: JsonObject,
	sentence: string,
	proseField: ProseField = "situation",
	hasEvidence = Array.isArray(shown.evidence) && shown.evidence.length > 0,
): JudgmentRequest<Record<string, NoulQuestion>> {
	const factual = FACTUAL_FIELDS.has(proseField);
	const hasFile = FILE_TOKEN.test(sentence);
	return {
		state: { dialog: shown, field: proseField, sentence },
		questions: {
			svo: SVO_QUESTION,
			...(hasFile ? { path_svo: PATH_SVO_QUESTION } : {}),
			...(factual ? { ungrounded: UNGROUNDED_QUESTION } : {}),
			...(factual && hasEvidence ? { distorted: DISTORTED_QUESTION } : {}),
		},
	};
}

export function evidenceRequest(shown: JsonObject, entry: ResolvedEvidence): JudgmentRequest<Record<string, NoulQuestion>> {
	const hasContent = entry.kind === "file" || entry.kind === "text";
	return {
		state: { dialog: shown, evidence_item: evidenceJson(entry) },
		questions: {
			explained: EVIDENCE_EXPLAINED_QUESTION,
			...(hasContent ? { faithful: EVIDENCE_FAITHFUL_QUESTION } : {}),
		},
	};
}

export interface SentenceFinding {
	readonly sentence: string;
	readonly svo: number;
	readonly pathSvo?: number;
	readonly ungrounded?: number;
	readonly distorted?: number;
}

export type EvidenceFinding =
	| { readonly kind: "unreadable"; readonly source: string; readonly error: string }
	| {
			readonly kind: "judged";
			readonly source: string;
			readonly explained: number;
			readonly faithful?: number;
	  };

export interface Finding {
	readonly sentences: readonly SentenceFinding[];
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
	const sentenceJobs: {
		readonly at: number;
		readonly shown: JsonObject;
		readonly field: ProseField;
		readonly sentence: string;
		readonly hasEvidence: boolean;
	}[] = [];
	const evidenceJobs: { readonly at: number; readonly shown: JsonObject; readonly entry: ResolvedEvidence }[] = [];
	questions.forEach((question, at) => {
		const entries = evidence[at] ?? [];
		const shown = dialog(question, entries);
		const hasEvidence = entries.some((entry) => entry.kind === "file" || entry.kind === "text");
		for (const item of shownProse(question)) {
			sentenceJobs.push({ at, shown, field: item.field, sentence: item.sentence, hasEvidence });
		}
		for (const entry of entries) evidenceJobs.push({ at, shown, entry });
	});
	try {
		const [sentences, evidenceFindings] = await Promise.all([
			inPool(sentenceJobs, CONCURRENCY, async ({ shown, field: proseField, sentence, hasEvidence }): Promise<SentenceFinding> => {
				const request = sentenceRequest(shown, sentence, proseField, hasEvidence);
				const { answers } = await judge.judge(request, options);
				return {
					sentence,
					svo: answer(answers, "svo"),
					...("path_svo" in request.questions ? { pathSvo: answer(answers, "path_svo") } : {}),
					...("ungrounded" in request.questions ? { ungrounded: answer(answers, "ungrounded") } : {}),
					...("distorted" in request.questions ? { distorted: answer(answers, "distorted") } : {}),
				};
			}),
			inPool(evidenceJobs, CONCURRENCY, async ({ shown, entry }): Promise<EvidenceFinding> => {
				const source = evidenceSource(entry);
				if (entry.kind === "unreadable") return { kind: "unreadable", source, error: entry.error };
				const request = evidenceRequest(shown, entry);
				const { answers } = await judge.judge(request, options);
				return {
					kind: "judged",
					source,
					explained: answer(answers, "explained"),
					...("faithful" in request.questions ? { faithful: answer(answers, "faithful") } : {}),
				};
			}),
		]);
		return questions.map((_, at) => ({
			sentences: sentences.filter((_item, index) => sentenceJobs[index]?.at === at),
			evidence: evidenceFindings.filter((_item, index) => evidenceJobs[index]?.at === at),
		}));
	} catch (error) {
		stop.abort();
		throw error;
	}
}

export const YES = 0.5;

export type SentenceFault = "svo" | "path_svo" | "ungrounded" | "distorted";
export type EvidenceFault = "unreadable" | "explained" | "faithful";

export function sentenceFaults(finding: SentenceFinding): SentenceFault[] {
	return [
		...(finding.svo < YES ? (["svo"] as const) : []),
		...(finding.pathSvo !== undefined && finding.pathSvo >= YES ? (["path_svo"] as const) : []),
		...(finding.ungrounded !== undefined && finding.ungrounded >= YES ? (["ungrounded"] as const) : []),
		...(finding.distorted !== undefined && finding.distorted >= YES ? (["distorted"] as const) : []),
	];
}

export function evidenceFaults(finding: EvidenceFinding): EvidenceFault[] {
	if (finding.kind === "unreadable") return ["unreadable"];
	return [
		...(finding.explained < YES ? (["explained"] as const) : []),
		...(finding.faithful !== undefined && finding.faithful < YES ? (["faithful"] as const) : []),
	];
}

export interface UnreadableEvidence {
	readonly source: string;
	readonly faults: readonly EvidenceFault[];
	readonly error?: string;
}

export interface Unreadable {
	readonly id: string;
	readonly sentences: readonly { readonly sentence: string; readonly faults: readonly SentenceFault[] }[];
	readonly evidence: readonly UnreadableEvidence[];
}

export function unreadableQuestions(questions: readonly AskQuestion[], findings: readonly Finding[]): Unreadable[] {
	return questions.flatMap((question, index) => {
		const finding = findings[index];
		if (finding === undefined) return [];
		const sentences = finding.sentences
			.map((item) => ({ sentence: item.sentence, faults: sentenceFaults(item) }))
			.filter((item) => item.faults.length > 0);
		const evidence = finding.evidence
			.map(
				(item): UnreadableEvidence => ({
					source: item.source,
					faults: evidenceFaults(item),
					...(item.kind === "unreadable" ? { error: item.error } : {}),
				}),
			)
			.filter((item) => item.faults.length > 0);
		return sentences.length > 0 || evidence.length > 0 ? [{ id: question.id, sentences, evidence }] : [];
	});
}

const FAULT_TEXT: Record<SentenceFault, string> = {
	svo: "missing explicit subject, verb or object",
	path_svo: "uses a file name or path as subject or object; cite it as a source instead",
	ungrounded: "states a factual claim without a verifiable source in the dialog",
	distorted: "contradicts or distorts the cited evidence; keep original wording intact",
};

function evidenceFaultText(fault: EvidenceFault, error: string | undefined): string {
	switch (fault) {
		case "unreadable":
			return `cannot be read (${error ?? "unreadable"})`;
		case "explained":
			return "note does not explain what this evidence shows and how it supports the decision";
		case "faithful":
			return "note does not match the evidence content or distorts it";
	}
}

const QUOTE_LENGTH = 80;

function quote(sentence: string): string {
	return JSON.stringify(sentence.length > QUOTE_LENGTH ? `${sentence.slice(0, QUOTE_LENGTH)}…` : sentence);
}

const REJECTION_MARK = "is hard to understand for a reader who sees only this dialog";

export function readabilityProblems(failing: readonly Unreadable[]): string[] {
	return failing.map(({ id, sentences, evidence }) => {
		const lines = [
			...sentences.map(({ sentence, faults }) => `${quote(sentence)}: ${faults.map((fault) => FAULT_TEXT[fault]).join("; ")}`),
			...evidence.map(
				({ source, faults, error }) => `evidence \`${source}\`: ${faults.map((fault) => evidenceFaultText(fault, error)).join("; ")}`,
			),
		];
		return `question "${id}" ${REJECTION_MARK}; fix the items below while keeping original wording and symbols verbatim:\n${lines.map((line) => `  - ${line}`).join("\n")}`;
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
