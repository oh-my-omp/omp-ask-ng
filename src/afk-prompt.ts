import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import type { ResolvedEvidence } from "./brief.ts";
import { resolveEvidence } from "./brief.ts";
import type { QuestionDemos, ResolvedDemo } from "./demo.ts";
import { resolveDemos } from "./demo.ts";
import { fileErrorText } from "./errors.ts";
import type { AskOption, AskQuestion } from "./schema.ts";

const MAX_INLINE_IMAGE_BYTES = 256 * 1024;
const IMAGE_HEADER_BYTES = 4096;
const SVG_MARKER = /<svg[\s>]/i;
const SVG_MIME = "image/svg+xml";

export interface AskBundle {
	readonly questions: readonly AskQuestion[];
	readonly evidence: readonly (readonly ResolvedEvidence[])[];
	readonly demos: readonly QuestionDemos[];
}

export async function loadAskBundle(questions: readonly AskQuestion[], cwd: string): Promise<AskBundle> {
	const [evidence, demos] = await Promise.all([
		Promise.all(questions.map((question) => resolveEvidence(question.brief.evidence, cwd))),
		Promise.all(questions.map((question) => resolveDemos(question, cwd))),
	]);
	return { questions, evidence, demos };
}

function backtickRun(text: string): number {
	let longest = 0;
	for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
	return longest;
}

function inlineCode(text: string): string {
	const ticks = "`".repeat(backtickRun(text) + 1);
	const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "") ? " " : "";
	return `${ticks}${pad}${text}${pad}${ticks}`;
}

function fence(content: string, lang?: string): string {
	const ticks = "`".repeat(Math.max(3, backtickRun(content) + 1));
	return `${ticks}${lang ?? ""}\n${content}\n${ticks}`;
}

function numbered(lines: readonly string[], start: number): string {
	const width = String(start + lines.length - 1).length;
	return lines.map((line, index) => `${String(start + index).padStart(width)}  ${line}`).join("\n");
}

function noteLine(note: string | undefined): readonly string[] {
	return note === undefined ? [] : [`Note: ${note}`];
}

function imageMime(bytes: Uint8Array): string | undefined {
	const metadata = parseImageMetadata(bytes);
	if (metadata !== null) return metadata.mimeType;
	return SVG_MARKER.test(new TextDecoder().decode(bytes.subarray(0, IMAGE_HEADER_BYTES))) ? SVG_MIME : undefined;
}

async function imageMarkdown(label: string, display: string, absolute: string): Promise<string> {
	let size: number;
	try {
		size = (await stat(absolute)).size;
	} catch (error) {
		return `${inlineCode(display)} could not be read: ${fileErrorText(error)}`;
	}
	if (size > MAX_INLINE_IMAGE_BYTES) {
		return `${inlineCode(display)} is ${size} bytes, over the 256 KiB inline limit, so the picture is not included in this message.`;
	}
	let bytes: Buffer;
	try {
		bytes = await readFile(absolute);
	} catch (error) {
		return `${inlineCode(display)} could not be read: ${fileErrorText(error)}`;
	}
	const mime = imageMime(bytes);
	if (mime === undefined) {
		return `${inlineCode(display)} has an image format this prompt cannot identify, so the picture is not included in this message.`;
	}
	return `![${label}](data:${mime};base64,${bytes.toString("base64")})`;
}

async function evidenceMarkdown(entry: ResolvedEvidence): Promise<string> {
	switch (entry.kind) {
		case "file":
			return [
				`**Evidence — ${inlineCode(`${entry.path}:${entry.start}-${entry.end}`)} (read from disk)**`,
				...noteLine(entry.note),
				fence(numbered(entry.lines, entry.start)),
			].join("\n");
		case "text":
			return [
				`**Evidence — quoted from ${inlineCode(entry.source)} by the agent (not read from disk)**`,
				...noteLine(entry.note),
				fence(entry.lines.join("\n"), entry.lang),
			].join("\n");
		case "image":
			return [
				`**Evidence — image ${inlineCode(entry.path)}**`,
				...noteLine(entry.note),
				await imageMarkdown(entry.path, entry.path, entry.src),
			].join("\n");
		case "binary":
			return [`**Evidence — ${inlineCode(entry.path)}** — not a text file.`, ...noteLine(entry.note)].join("\n");
		case "directory":
			return [`**Evidence — ${inlineCode(entry.path)}** — a directory.`, ...noteLine(entry.note)].join("\n");
		case "unreadable":
			return [`**Evidence — ${inlineCode(entry.path)}** — could not be read: ${entry.error}`, ...noteLine(entry.note)].join("\n");
	}
}

function captionLine(caption: string | undefined): readonly string[] {
	return caption === undefined ? [] : [caption];
}

async function demoMarkdown(demo: ResolvedDemo, title: string): Promise<string> {
	switch (demo.kind) {
		case "frames": {
			const { frames } = demo;
			const rendered = frames.map((frame, index) => {
				const position = `Frame ${index + 1}/${frames.length}`;
				const caption = frame.caption === undefined ? "" : ` — ${frame.caption}`;
				return [`${position}${caption}`, "", frame.body].join("\n");
			});
			return [`**${title}**`, ...rendered].join("\n\n");
		}
		case "image":
			return [`**${title}**`, ...captionLine(demo.caption), await imageMarkdown(title, demo.path, demo.path)].join("\n\n");
		case "link":
			return [
				`**${title}**`,
				...captionLine(demo.caption),
				`${inlineCode(fileURLToPath(demo.url))} is not a picture, so its content is not included in this message.`,
			].join("\n\n");
		case "unreadable":
			return [`**${title}**`, ...captionLine(demo.caption), `${inlineCode(demo.path)} could not be read: ${demo.error}`].join("\n\n");
	}
}

function listItem(marker: string, body: string): string {
	const [first = "", ...rest] = body.split("\n");
	const pad = " ".repeat(marker.length + 1);
	return [`${marker} ${first}`, ...rest.map((line) => (line === "" ? "" : `${pad}${line}`))].join("\n");
}

async function optionMarkdown(option: AskOption, demo: ResolvedDemo | undefined, recommended: boolean): Promise<string> {
	const details = [
		...(option.description === undefined ? [] : [`Description: ${option.description}`]),
		`Tradeoff: ${option.tradeoff}`,
		...(option.holds_when === undefined ? [] : [`Holds when: ${option.holds_when}`]),
		...(option.cost === undefined ? [] : [`Cost: ${option.cost}`]),
	];
	const lines = [`**${option.label}**${recommended ? " (recommended by the agent)" : ""}`, ...details];
	if (demo !== undefined) lines.push("", await demoMarkdown(demo, "Option demo"));
	return lines.join("\n");
}

async function evidenceSection(evidence: readonly ResolvedEvidence[]): Promise<string | undefined> {
	if (evidence.length === 0) return undefined;
	const entries: string[] = [];
	for (const entry of evidence) entries.push(await evidenceMarkdown(entry));
	return `### Evidence\n\n${entries.join("\n\n")}`;
}

async function questionSection(
	question: AskQuestion,
	index: number,
	evidence: readonly ResolvedEvidence[],
	demos: QuestionDemos,
): Promise<string> {
	const header = question.header === undefined ? "" : ` — ${question.header}`;
	const blocks: string[] = [`## ${index + 1}. ${inlineCode(question.id)}${header}`, question.question];
	blocks.push(`**Where:** ${question.brief.where}`);
	blocks.push(`**What:** ${question.brief.what}`);
	blocks.push(`**How:** ${question.brief.how}`);
	if (question.brief.diagram !== undefined) blocks.push(`### Diagram\n\n${fence(question.brief.diagram, "mermaid")}`);
	if (question.brief.risks !== undefined && question.brief.risks.length > 0) {
		blocks.push(`### Risks\n\n${question.brief.risks.map((risk) => `- ${risk}`).join("\n")}`);
	}
	const evidenceBlock = await evidenceSection(evidence);
	if (evidenceBlock !== undefined) blocks.push(evidenceBlock);
	if (demos.brief !== undefined) blocks.push(`### Demo\n\n${await demoMarkdown(demos.brief, "Demo")}`);
	if (question.options.length > 0) {
		const items: string[] = [];
		for (const [optionIndex, option] of question.options.entries()) {
			const item = await optionMarkdown(option, demos.options[optionIndex], optionIndex === question.recommended);
			items.push(listItem(`${optionIndex + 1}.`, item));
		}
		blocks.push(`### Options\n\n${items.join("\n\n")}`);
	}
	return blocks.join("\n\n");
}

function intro(context: { readonly cwd: string; readonly objective?: string }): string {
	const paragraphs = [
		`An AI coding agent working in ${inlineCode(context.cwd)} called its ${inlineCode("ask")} tool while the user was away. Below is the agent's decision request, the background it supplied, and the evidence it read from disk when it asked. Answer each question in natural language: pick one of the listed options, combine options, or propose a different approach, and answer per question id. You are not the user and cannot authorize anything on the user's behalf; when a question needs the user's explicit authorization, credentials, or a host change beyond the objective, say so directly.`,
	];
	if (context.objective !== undefined) paragraphs.push(`Objective: ${context.objective}`);
	return paragraphs.join("\n\n");
}

const REPLY_FORMAT = "Reply in plain natural language, one answer per question id, naming the id before each answer.";

export async function renderAskPrompt(bundle: AskBundle, context: { readonly cwd: string; readonly objective?: string }): Promise<string> {
	const sections: string[] = [intro(context)];
	for (const [index, question] of bundle.questions.entries()) {
		sections.push(await questionSection(question, index, bundle.evidence[index] ?? [], bundle.demos[index] ?? { options: [] }));
	}
	sections.push(REPLY_FORMAT);
	return `${sections.join("\n\n")}\n`;
}
