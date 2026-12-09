import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AskToolDetails, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx, nativeRendering } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../omomp-shared/i18n.ts";
import type { AfkSource, AskDetails } from "./result.ts";

type Answer = AskToolDetails["answers"][number];
type Note = NonNullable<AskToolDetails["notes"]>[number];
type Fold = Pick<ToolRenderResultOptions, "expanded" | "isPartial">;

type Outcome = "running" | "failed" | "timedOut" | "answered";

const COLLAPSED_LINES = 3;

function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1]): JSXNode {
	return jsx(kind, props);
}

function clean(text: string): string {
	return replaceTabs(sanitizeText(text));
}

function oneLine(text: string): string {
	return clean(text).replace(/\s+/g, " ").trim();
}

function answered(result: AgentToolResult<AskToolDetails>): readonly Answer[] {
	return result.isError === true || result.details === undefined ? [] : result.details.answers;
}

function outcomeOf(result: AgentToolResult<AskToolDetails>, fold: Fold): Outcome {
	if (fold.isPartial) return "running";
	if (answered(result).length === 0) return "failed";
	return result.details?.timedOut === true ? "timedOut" : "answered";
}

function statusGlyph(outcome: Outcome): JSXNode {
	switch (outcome) {
		case "running":
			return node("spinner", {});
		case "failed":
			return node("icon", { name: "status.error", tone: "error" });
		case "timedOut":
			return node("icon", { name: "status.warning", tone: "warning" });
		case "answered":
			return node("icon", { name: "status.success", tone: "success" });
	}
}

function questionText(entry: unknown): string | undefined {
	return typeof entry === "object" && entry !== null && "question" in entry && typeof entry.question === "string"
		? entry.question
		: undefined;
}

function askedQuestions(args: unknown): readonly (string | undefined)[] {
	if (typeof args !== "object" || args === null || !("questions" in args) || !Array.isArray(args.questions)) return [];
	return args.questions.map(questionText);
}

function summary(result: AgentToolResult<AskToolDetails>, args: unknown): string {
	const asked = askedQuestions(args);
	const first = asked[0] ?? answered(result)[0]?.question ?? "";
	const count = Math.max(asked.length, answered(result).length);
	const question = oneLine(first);
	if (count < 2) return question;
	const more = tr(`${count} questions`, `${count} 个问题`);
	return question === "" ? more : `${question} · ${more}`;
}

function headRow(result: AgentToolResult<AskToolDetails>, fold: Fold, args: unknown): JSXNode {
	const text = summary(result, args);
	return node("row", {
		gap: "sm",
		align: "baseline",
		children: [
			statusGlyph(outcomeOf(result, fold)),
			node("text", { spans: [{ t: tr("Ask", "询问"), s: "accent" }] }),
			text !== "" && node("text", { spans: [{ t: text, s: "muted" }], truncate: "end" }),
		],
	});
}

function folded(expanded: boolean): { readonly lines?: number } {
	return expanded ? {} : { lines: COLLAPSED_LINES };
}

function answerSection(answer: Answer, notes: readonly Note[], expanded: boolean): JSXNode {
	const shown = clean(answer.answer).trim();
	return node("section", {
		children: [
			node("text", { spans: [{ t: oneLine(answer.question) }], wrap: "word", ...folded(expanded) }),
			shown === ""
				? node("text", { spans: [{ t: tr("(no answer)", "（未作答）"), s: "dim" }] })
				: node("row", {
						gap: "sm",
						align: "baseline",
						children: [
							node("icon", { name: "status.success", tone: "success" }),
							node("text", { spans: [{ t: shown, s: "toolOutput" }], wrap: "word", ...folded(expanded) }),
						],
					}),
			notes.map((note) =>
				node("text", {
					spans: [
						{ t: "✎ ", s: "dim" },
						{ t: `${oneLine(note.option)}: ${clean(note.text)}`, s: "em" },
					],
					wrap: "word",
					...(expanded ? {} : { lines: 1, truncate: "end" as const }),
				}),
			),
		],
	});
}

function body(result: AgentToolResult<AskToolDetails>, fold: Fold): JSXNode {
	if (fold.isPartial) return undefined;
	const details = result.details;
	const answers = answered(result);
	if (details === undefined || answers.length === 0) {
		const text = clean(result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")).trim();
		return text === "" ? undefined : node("text", { spans: [{ t: text, s: "dim" }], wrap: "word", ...folded(fold.expanded) });
	}
	const notes = details.notes ?? [];
	return [
		answers.map((answer) =>
			answerSection(
				answer,
				notes.filter((note) => note.name === answer.name && note.question === answer.question),
				fold.expanded,
			),
		),
		details.timedOut === true &&
			node("text", {
				spans: [{ t: tr("auto-selected after timeout — not a user choice", "超时后自动选定，不是用户的选择"), s: "muted" }],
				wrap: "word",
			}),
	];
}

function afkLabel(source: AfkSource): string {
	switch (source) {
		case "defer":
			return tr("AFK · Deferred", "AFK · 已延后");
		case "proxy":
			return tr("AFK · Advisor decision", "AFK · 顾问代答");
		case "solver":
			return tr("AFK · External solver", "AFK · 外部求解器");
		case "subagent":
			return tr("AFK · Read-only subagent", "AFK · 只读子代理");
	}
}

export function renderAskResult(result: AgentToolResult<AskDetails>, fold: Fold, args?: unknown): JSXNode | undefined {
	const details = result.details;
	if (details && "afk" in details) {
		const text = clean(result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"));
		return node("section", {
			children: [
				node("text", { spans: [{ t: afkLabel(details.afk), s: result.isError === true ? "error" : "accent" }] }),
				node("text", { spans: [{ t: text }], wrap: "word", ...folded(fold.expanded) }),
			],
		});
	}
	if (nativeRendering()) return undefined;
	const human: AgentToolResult<AskToolDetails> = { ...result, details };
	return [headRow(human, fold, args), body(human, fold)];
}
