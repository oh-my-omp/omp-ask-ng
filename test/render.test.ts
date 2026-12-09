import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AskToolDetails } from "@oh-my-pi/pi-coding-agent";
import { resolveChildren, setNativeRenderingForTest, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import { renderAskResult } from "../src/render.ts";
import { answeredResult, automaticError, automaticResult, rejectedResult } from "../src/result.ts";
import type { AskParamsWire, AskQuestion } from "../src/schema.ts";

const retry: AskQuestion = {
	id: "retry",
	question: "How should failed\trequests retry?",
	brief: { where: "Requests fail.", what: "Retry policy.", how: "Backoff needs a migration.", evidence: [] },
	options: [
		{ label: "Exponential backoff", tradeoff: "safe" },
		{ label: "Fixed", tradeoff: "fast" },
	],
};

const cache: AskQuestion = {
	id: "cache",
	question: "Which cache policy?",
	brief: { where: "Never expires.", what: "Expiry.", how: "TTL is simple.", evidence: [] },
	options: [
		{ label: "TTL 60s", tradeoff: "simple" },
		{ label: "Invalidate", tradeoff: "exact" },
	],
};

function wire(question: AskQuestion): AskParamsWire["questions"][number] {
	return {
		id: question.id,
		question: question.question,
		options: question.options.map((option) => ({ label: option.label, tradeoff: option.tradeoff })),
		brief: { where: question.brief.where, what: question.brief.what, how: question.brief.how },
	};
}

const args: AskParamsWire = { questions: [wire(retry), wire(cache)] };

function answered(details: AskToolDetails): AgentToolResult<AskToolDetails> {
	return answeredResult([retry, cache], new Map(), { content: [{ type: "text", text: "host text" }], details });
}

const both = answered({
	answers: [
		{ name: "retry", question: retry.question, answer: "Exponential\tbackoff\u0007" },
		{ name: "cache", question: cache.question, answer: "" },
	],
	notes: [{ name: "retry", question: retry.question, option: "Exponential backoff", value: "Exponential backoff", text: "cap at 30s" }],
});

const settled = { expanded: false, isPartial: false };

function nodesIn(value: unknown): UiNode[] {
	return resolveChildren(value)().flatMap((node) => [node, ...nodesIn(node.children())]);
}

function isKind<K extends UiKind>(node: UiNode, kind: K): node is UiNode<K> {
	return node.kind === kind;
}

function ofKind<K extends UiKind>(value: unknown, kind: K): UiNode<K>[] {
	return nodesIn(value).filter((node): node is UiNode<K> => isKind(node, kind));
}

function top(value: unknown): readonly UiNode[] {
	return resolveChildren(value)();
}

function head(value: unknown): UiNode<"row"> {
	const first = top(value)[0];
	if (first === undefined || !isKind(first, "row")) throw new Error("the card does not start with a head row");
	return first;
}

function spansOf(node: UiNode | undefined): unknown {
	if (node === undefined || !isKind(node, "text")) throw new Error(`expected a text node, got ${node?.kind}`);
	return node.props().spans;
}

function texts(value: unknown): unknown[] {
	return ofKind(value, "text").map(spansOf);
}

function linesOf(value: unknown): (number | undefined)[] {
	return ofKind(value, "text").map((text) => text.props().lines);
}

let language: string | undefined;

beforeEach(() => {
	language = process.env.OMOMP_LANG;
	process.env.OMOMP_LANG = "en";
	setNativeRenderingForTest(false);
});

afterEach(() => {
	if (language === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = language;
	setNativeRenderingForTest(false);
});

describe("renderAskResult for an unattended answer", () => {
	it("labels the external solver and the read-only subagent apart from each other", () => {
		for (const native of [false, true]) {
			setNativeRenderingForTest(native);
			const solver = renderAskResult(automaticResult("solver", "AFK solver answer from http://127.0.0.1:7070. Use JSON."), settled, args);
			expect(texts(solver)).toEqual([
				[{ t: "AFK · External solver", s: "accent" }],
				[{ t: "AFK solver answer from http://127.0.0.1:7070. Use JSON." }],
			]);
			const subagent = renderAskResult(automaticResult("subagent", "AFK read-only subagent reply. Use CSV."), settled, args);
			expect(texts(subagent)).toEqual([
				[{ t: "AFK · Read-only subagent", s: "accent" }],
				[{ t: "AFK read-only subagent reply. Use CSV." }],
			]);
		}
	});

	it("marks a failed solver call as an error and shows why", () => {
		const failure = "The AFK solver http://127.0.0.1:7070 failed.\n\nReason: POST http://127.0.0.1:7070/v1/asks returned HTTP 503: busy.";
		const card = renderAskResult(automaticError("solver", failure), settled, args);
		expect(texts(card)).toEqual([[{ t: "AFK · External solver", s: "error" }], [{ t: failure }]]);
	});
});
describe("renderAskResult in Tern", () => {
	it("draws nothing, so the host ask presenter keeps its own head and answer rows", () => {
		setNativeRenderingForTest(true);
		expect(renderAskResult(both, settled, args)).toBeUndefined();
		expect(renderAskResult(rejectedResult(["no options"]), settled, args)).toBeUndefined();
	});

	it("gives a rejection no answers list, so the host draws the failed card over the rejection text instead of an answered card", () => {
		const rejected = rejectedResult(["needs two options"]);
		expect(Array.isArray(rejected.details?.answers)).toBe(false);
		expect(rejected).toMatchObject({ isError: true, content: [{ type: "text", text: "ask rejected:\n- needs two options" }] });
	});
});

describe("renderAskResult in the terminal", () => {
	it("starts with a head row: success glyph, the Ask label and the first question with the count", () => {
		const row = head(renderAskResult(both, settled, args));
		const parts = top(row.children());
		expect(parts.map((part) => part.kind)).toEqual(["icon", "text", "text"]);
		expect(parts[0]?.props()).toMatchObject({ name: "status.success", tone: "success" });
		expect(spansOf(parts[1])).toEqual([{ t: "Ask", s: "accent" }]);
		expect(spansOf(parts[2])).toEqual([{ t: "How should failed requests retry? · 2 questions", s: "muted" }]);
		expect(parts[2]?.props()).toMatchObject({ truncate: "end" });
	});

	it("draws each question with its answer, the no-answer line and the option note, from details with external text cleaned", () => {
		const card = renderAskResult(both, settled, args);
		const sections = ofKind(card, "section");
		expect(sections).toHaveLength(2);
		const first = texts(sections[0]?.children());
		expect(first[0]).toEqual([{ t: "How should failed requests retry?" }]);
		expect(first[1]).toEqual([{ t: "Exponential   backoff", s: "toolOutput" }]);
		expect(first[2]).toEqual([
			{ t: "✎ ", s: "dim" },
			{ t: "Exponential backoff: cap at 30s", s: "em" },
		]);
		expect(ofKind(sections[0]?.children(), "icon").map((icon) => icon.props())).toEqual([{ name: "status.success", tone: "success" }]);
		expect(texts(sections[1]?.children())[1]).toEqual([{ t: "(no answer)", s: "dim" }]);
	});

	it("folds long answers and notes when collapsed and shows them whole when expanded", () => {
		expect(linesOf(ofKind(renderAskResult(both, settled, args), "section")[0]?.children())).toEqual([3, 3, 1]);
		const expanded = ofKind(renderAskResult(both, { expanded: true, isPartial: false }, args), "section")[0]?.children();
		expect(linesOf(expanded)).toEqual([undefined, undefined, undefined]);
	});

	it("shows only the head row with a spinner while the result is partial", () => {
		const card = renderAskResult(both, { expanded: false, isPartial: true }, args);
		expect(top(head(card).children())[0]?.kind).toBe("spinner");
		expect(ofKind(card, "section")).toEqual([]);
	});

	it("marks a rejected ask with the error glyph and shows its reason dimmed", () => {
		const card = renderAskResult(rejectedResult(["needs two options"]), settled, args);
		expect(top(head(card).children())[0]?.props()).toMatchObject({ name: "status.error", tone: "error" });
		expect(texts(top(card)[1])).toEqual([[{ t: "ask rejected:\n- needs two options", s: "dim" }]]);
	});

	it("shows no question count when the model sent questions as something other than a list", () => {
		const card = renderAskResult(rejectedResult(["questions must be an array"]), settled, { questions: "x".repeat(471) });
		expect(top(head(card).children()).map((part) => part.kind)).toEqual(["icon", "text"]);
		expect(spansOf(top(head(card).children())[1])).toEqual([{ t: "Ask", s: "accent" }]);
	});

	it("marks a timed-out ask with the warning glyph and the timeout notice", () => {
		const card = renderAskResult(
			answered({ answers: [{ name: "retry", question: retry.question, answer: "" }], timedOut: true }),
			settled,
			{
				questions: [wire(retry)],
			},
		);
		expect(top(head(card).children())[0]?.props()).toMatchObject({ name: "status.warning", tone: "warning" });
		expect(spansOf(top(head(card).children())[2])).toEqual([{ t: "How should failed requests retry?", s: "muted" }]);
		expect(texts(card).at(-1)).toEqual([{ t: "auto-selected after timeout — not a user choice", s: "muted" }]);
	});

	it("follows the omomp language at render time", () => {
		process.env.OMOMP_LANG = "zh";
		const card = renderAskResult(
			answered({ answers: [{ name: "cache", question: cache.question, answer: "" }], timedOut: true }),
			settled,
			args,
		);
		expect(spansOf(top(head(card).children())[1])).toEqual([{ t: "询问", s: "accent" }]);
		expect(spansOf(top(head(card).children())[2])).toEqual([{ t: "How should failed requests retry? · 2 个问题", s: "muted" }]);
		const shown = texts(card);
		expect(shown).toContainEqual([{ t: "（未作答）", s: "dim" }]);
		expect(shown.at(-1)).toEqual([{ t: "超时后自动选定，不是用户的选择", s: "muted" }]);
	});
});
