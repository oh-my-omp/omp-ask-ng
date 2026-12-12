import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
	defineUiE2eSuite,
	type TernMatchedElement,
	type TernScreen,
	type TuiScreen,
	type TuiTextMatch,
	ternStyleKey,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eRequest,
	type UiE2eTurn,
} from "../omomp-shared/ui-e2e.ts";

const PLUGIN = "omp-ask-ng";
const ASK_RENDER = { kind: "tool-render", file: "index.ts", name: "ask" } as const;
const AFK_COMMAND = { kind: "command", file: "src/afk-goal.ts", name: "afk" } as const;
const ASK_STYLESHEET = { kind: "tern-stylesheet", file: "tern/ask-ng.css", name: "ask-ng.css" } as const;

const CACHE_QUESTION = "Should the build service keep its warm dependency cache?";
const CACHE_ANSWER = "Keep the warm cache";
const WINDOW_QUESTION = "When should the nightly rebuild run?";
const WINDOW_ANSWER = "Nightly at 02:00 UTC";
const CARD_SESSION = "answered-ask.jsonl";
const CARD_REPLY = "Keeping the warm cache and rebuilding at 02:00 UTC.";

const AFK_OBJECTIVE = "Choose the release channel for the beta";
const CHANNEL_QUESTION = "Which channel should the beta ship on?";
const AFK_DEFERRED = "AFK · Deferred";
const AFK_DEFERRED_TEXT = "AFK: The user has not seen or rejected these questions: channel.";
const AFK_ENDED = "AFK goal ended: completed.";
const AFK_POSTPONED = `- channel: ${CHANNEL_QUESTION} [Stable | Edge]`;
const AFK_DONE = "Beta channel work wrapped up.";
const AFK_USAGE = "Usage: /afk <objective>";

const FORM_PROMPT = "Pick the cache policy";
const KEEP_LABEL = "Keep it";
const KEEP_TRADEOFF = "Tradeoff: Keeping it is fast.";
const KEEP_LINES = [KEEP_TRADEOFF, "The cache stays warm.", "Holds when: Traffic is steady.", "Cost: Memory."];
const CHANGE_LABEL = "Change it";
const CHANGE_LINES = ["Tradeoff: Changing it is fresh."];
/** The spans of an option's label column, scoped the way `tern/ask-ng.css` scopes them. */
const OPTION_LABEL_SPANS = "[data-role='omp.ask.options'] [data-role='omp.ask.option'] > :nth-child(2) > *";

const brief = {
	where: "The build service reads its cache settings at start.",
	what: "Whether the setting stays as it is.",
	how: "Keeping it changes nothing; changing it needs a restart.",
};

/** A saved session whose one ask was answered in the user form, for `omp --resume` to draw. */
function answeredAskSession(cwd: string): string {
	const at = (second: number): string => new Date(Date.UTC(2026, 11, 12, 9, 0, second)).toISOString();
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const assistant = (content: readonly unknown[], stopReason: "stop" | "toolUse", second: number) => ({
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "scripted",
		model: "main",
		usage,
		stopReason,
		timestamp: Date.parse(at(second)),
	});
	const questions = [
		{
			id: "cache",
			question: CACHE_QUESTION,
			brief,
			options: [
				{ label: CACHE_ANSWER, tradeoff: "Fast builds, more disk." },
				{ label: "Clear it each build", tradeoff: "Clean builds, slower." },
			],
		},
		{
			id: "window",
			question: WINDOW_QUESTION,
			brief,
			options: [
				{ label: WINDOW_ANSWER, tradeoff: "Quiet hours, late feedback." },
				{ label: "Every commit", tradeoff: "Fast feedback, busy runners." },
			],
		},
	];
	const entries = [
		{ type: "session", version: 3, id: "01a26a27-0000-7000-8000-0000000a5c74", timestamp: at(0), cwd },
		{
			type: "message",
			id: "a5c70001",
			parentId: null,
			timestamp: at(1),
			message: { role: "user", content: [{ type: "text", text: "Settle the build service cache plan." }], timestamp: Date.parse(at(1)) },
		},
		{
			type: "message",
			id: "a5c70002",
			parentId: "a5c70001",
			timestamp: at(2),
			message: assistant([{ type: "toolCall", id: "call_ask_1", name: "ask", arguments: { questions } }], "toolUse", 2),
		},
		{
			type: "message",
			id: "a5c70003",
			parentId: "a5c70002",
			timestamp: at(3),
			message: {
				role: "toolResult",
				toolCallId: "call_ask_1",
				toolName: "ask",
				content: [{ type: "text", text: `User answers:\ncache: ${CACHE_ANSWER}\nwindow: ${WINDOW_ANSWER}` }],
				details: {
					answers: [
						{ name: "cache", question: CACHE_QUESTION, answer: CACHE_ANSWER },
						{ name: "window", question: WINDOW_QUESTION, answer: WINDOW_ANSWER },
					],
				},
				isError: false,
				timestamp: Date.parse(at(3)),
			},
		},
		{
			type: "message",
			id: "a5c70004",
			parentId: "a5c70003",
			timestamp: at(4),
			message: assistant([{ type: "text", text: CARD_REPLY }], "stop", 4),
		},
	];
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

type WireMessage = { readonly role: string; readonly text: string };

/** Role and text of an OpenAI chat-completions message as the scripted provider received it. */
function wireMessage(message: unknown): WireMessage {
	if (typeof message !== "object" || message === null) return { role: "", text: "" };
	const role = "role" in message && typeof message.role === "string" ? message.role : "";
	const content = "content" in message ? message.content : undefined;
	if (typeof content === "string") return { role, text: content };
	if (!Array.isArray(content)) return { role, text: "" };
	const text = content
		.map((part: unknown) => (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("");
	return { role, text };
}

/** The objective prompt asks once, the deferred reply completes the goal, and the goal's report gets a closing line. */
function afkTurn(request: UiE2eRequest): UiE2eTurn {
	if (!request.messages.some((message) => wireMessage(message).role === "tool")) {
		const options = [
			{ label: "Stable", tradeoff: "Safe, slow." },
			{ label: "Edge", tradeoff: "Fresh, risky." },
		];
		return { calls: [{ name: "ask", arguments: { questions: [{ id: "channel", question: CHANNEL_QUESTION, brief, options }] } }] };
	}
	const last = wireMessage(request.messages.at(-1));
	if (last.role === "tool" && last.text.includes(AFK_DEFERRED_TEXT)) return { calls: [{ name: "goal", arguments: { op: "complete" } }] };
	return { text: AFK_DONE };
}

/** The prompt opens a user form whose first option carries every line the form writes under an option name. */
function formTurn(request: UiE2eRequest): UiE2eTurn {
	const last = wireMessage(request.messages.at(-1));
	if (last.role !== "user" || !last.text.includes(FORM_PROMPT)) return { text: "ok" };
	const options = [
		{
			label: KEEP_LABEL,
			tradeoff: "Keeping it is fast.",
			description: "The cache stays warm.",
			holds_when: "Traffic is steady.",
			cost: "Memory.",
		},
		{ label: CHANGE_LABEL, tradeoff: "Changing it is fresh." },
	];
	return { calls: [{ name: "ask", arguments: { questions: [{ id: "cache", question: CACHE_QUESTION, brief, options }] } }] };
}

/** The first match of `text` below row `after`. */
function tuiText(screen: TuiScreen, text: string, after = -1): TuiTextMatch {
	const match = screen.findText(text).find((candidate) => candidate.row > after);
	assert.ok(match, `the TUI shows no ${JSON.stringify(text)} below row ${after}\n${screen.dumpAnnotated()}`);
	return match;
}

/** The first `selector` element holding `text`, once it is laid out and visible. */
async function ternText(screen: TernScreen, selector: string, text: string): Promise<TernMatchedElement> {
	const match = await screen.findByText(selector, text);
	assert.ok(match, `Tern shows no ${selector} holding ${JSON.stringify(text)}`);
	assert.equal(match.computed.visible, true, `Tern lays out ${selector} holding ${JSON.stringify(text)} but hides it`);
	const [, , width, height] = match.tree.rect;
	assert.ok(
		width > 0 && height > 0,
		`Tern draws ${selector} holding ${JSON.stringify(text)} with an empty box ${JSON.stringify(match.tree.rect)}`,
	);
	return match;
}

/** An option's name span and the spans of the lines the form writes under it, in order. */
async function optionSpans(screen: TernScreen, label: string, lines: readonly string[]): Promise<readonly TernMatchedElement[]> {
	const spans = [await ternText(screen, OPTION_LABEL_SPANS, label)];
	for (const line of lines) spans.push(await ternText(screen, OPTION_LABEL_SPANS, line));
	return spans;
}

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "ask-answered-card",
			covers: [ASK_RENDER],
			session: { kind: "resume", file: CARD_SESSION },
			async fixture(context) {
				await writeFile(path.join(context.cwd, CARD_SESSION), answeredAskSession(context.cwd));
				return undefined;
			},
			provider: { kind: "dynamic", reply: () => ({ text: "ok" }) },
			steps: [
				{ kind: "expect-text", text: CACHE_ANSWER },
				{ kind: "expect-text", text: WINDOW_ANSWER },
				{ kind: "expect-text", text: CARD_REPLY },
				// Tern folds a finished turn's tool cards into its work log; opening the ask's line shows the card body.
				{ kind: "tern-click", selector: ".sf-work-line" },
				{ kind: "wait", ms: 300 },
			],
			activationMarkers: [CACHE_ANSWER, WINDOW_ANSWER, CARD_REPLY],
			assertCommon({ requests }) {
				assert.equal(requests.length, 0, "drawing a resumed ask sent a model request");
			},
			assertTui({ screen }) {
				const head = tuiText(screen, `Ask ${CACHE_QUESTION}`);
				assert.ok(
					head.lineText.includes(`${CACHE_QUESTION} · 2 questions`),
					`the head row does not count both questions: ${head.lineText}`,
				);
				const askStyle = head.cells[0]?.style;
				const summaryStyle = head.cells.at(-1)?.style;
				assert.ok(askStyle && summaryStyle, `the head row has no styled cells\n${screen.dumpAnnotated()}`);
				assert.ok(
					tuiStylesDiffer(askStyle, summaryStyle),
					`the Ask title (${tuiStyleKey(askStyle)}) must stand apart from the question summary (${tuiStyleKey(summaryStyle)})\n${screen.dumpAnnotated()}`,
				);

				const cacheQuestion = tuiText(screen, CACHE_QUESTION, head.row);
				const cacheAnswer = tuiText(screen, CACHE_ANSWER, cacheQuestion.row);
				const windowQuestion = tuiText(screen, WINDOW_QUESTION, cacheAnswer.row);
				const windowAnswer = tuiText(screen, WINDOW_ANSWER, windowQuestion.row);
				tuiText(screen, CARD_REPLY, windowAnswer.row);
				for (const [question, answer] of [
					[cacheQuestion, cacheAnswer],
					[windowQuestion, windowAnswer],
				] as const) {
					assert.equal(answer.row, question.row + 1, `the answer row must sit right under its question\n${screen.dumpAnnotated()}`);
					assert.ok(
						answer.col > question.col,
						`the answer must follow its status glyph, inset from the question\n${screen.dumpAnnotated()}`,
					);
					assert.ok(
						tuiStylesDiffer(answer.dominantStyle, question.dominantStyle),
						`the answer (${tuiStyleKey(answer.dominantStyle)}) must be styled apart from its question (${tuiStyleKey(question.dominantStyle)})\n${screen.dumpAnnotated()}`,
					);
				}
				assert.ok(
					tuiStylesDiffer(cacheQuestion.dominantStyle, summaryStyle),
					`the answered question (${tuiStyleKey(cacheQuestion.dominantStyle)}) must not take the muted head summary style\n${screen.dumpAnnotated()}`,
				);
			},
			async assertTern({ screen }) {
				const head = await ternText(screen, ".sf-work-line .sf-work-cmd", CACHE_QUESTION);
				const cacheQuestion = await ternText(screen, ".sf-text", CACHE_QUESTION);
				const cacheAnswer = await ternText(screen, "[data-role='omp.tool.answer'] .sf-text span", CACHE_ANSWER);
				const windowQuestion = await ternText(screen, ".sf-text", WINDOW_QUESTION);
				const windowAnswer = await ternText(screen, "[data-role='omp.tool.answer'] .sf-text span", WINDOW_ANSWER);
				const tops = [head, cacheQuestion, cacheAnswer, windowQuestion, windowAnswer].map((element) => element.tree.rect[1]);
				assert.deepEqual(
					tops,
					[...tops].sort((left, right) => left - right),
					`the head row, then each question over its answer, must stack top to bottom: ${JSON.stringify(tops)}`,
				);
				for (const [question, answer] of [
					[cacheQuestion, cacheAnswer],
					[windowQuestion, windowAnswer],
				] as const) {
					assert.ok(
						answer.tree.rect[0] > question.tree.rect[0],
						`the Tern answer ${JSON.stringify(answer.tree.rect)} must follow its status icon, inset from the question ${JSON.stringify(question.tree.rect)}`,
					);
					assert.notEqual(
						answer.computed.color,
						question.computed.color,
						`the Tern answer (${ternStyleKey(answer.computed)}) must be colored apart from its question (${ternStyleKey(question.computed)})`,
					);
				}
			},
		},
		{
			id: "afk-deferred-ask",
			covers: [AFK_COMMAND, ASK_RENDER],
			pluginSettings: { [PLUGIN]: { "afk.askPolicy": "defer", "readability.judge": false } },
			provider: { kind: "dynamic", reply: afkTurn },
			steps: [
				{ kind: "type", text: `/afk ${AFK_OBJECTIVE}` },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: AFK_DEFERRED },
				{ kind: "expect-text", text: AFK_ENDED },
				{ kind: "expect-text", text: AFK_DONE },
				{ kind: "tern-click", selector: ".sf-work-line" },
				{ kind: "wait", ms: 300 },
			],
			activationMarkers: [AFK_DEFERRED, AFK_DEFERRED_TEXT, AFK_ENDED, AFK_DONE],
			assertCommon({ requests }) {
				const [objective, deferred, report] = requests.map((request) => wireMessage(request.messages.at(-1)));
				assert.ok(
					objective?.role === "user" && objective.text.includes(AFK_OBJECTIVE),
					`/afk did not send its objective as the first prompt: ${JSON.stringify(objective)}`,
				);
				assert.ok(requests[0]?.toolNames.includes("goal"), `/afk did not enter goal mode: ${JSON.stringify(requests[0]?.toolNames)}`);
				assert.ok(
					deferred?.role === "tool" && deferred.text.includes(AFK_DEFERRED_TEXT),
					`the ask was not postponed without a user form: ${JSON.stringify(deferred)}`,
				);
				assert.ok(
					report?.role === "user" && report.text.includes(AFK_ENDED) && report.text.includes(AFK_POSTPONED),
					`the goal's report did not reach the model with the postponed question: ${JSON.stringify(report)}`,
				);
			},
			assertTui({ screen }) {
				const objective = tuiText(screen, AFK_OBJECTIVE);
				const label = tuiText(screen, AFK_DEFERRED, objective.row);
				const text = tuiText(screen, AFK_DEFERRED_TEXT, label.row);
				assert.equal(text.row, label.row + 1, `the deferral text must sit right under its AFK label\n${screen.dumpAnnotated()}`);
				assert.notEqual(label.dominantStyle.fg.kind, "default", `the AFK label must carry the accent color\n${screen.dumpAnnotated()}`);
				assert.ok(
					tuiStylesDiffer(label.dominantStyle, text.dominantStyle),
					`the AFK label (${tuiStyleKey(label.dominantStyle)}) must be styled apart from its text (${tuiStyleKey(text.dominantStyle)})\n${screen.dumpAnnotated()}`,
				);
				const ended = tuiText(screen, AFK_ENDED, text.row);
				assert.equal(
					tuiText(screen, `Objective: ${AFK_OBJECTIVE}`, ended.row).row,
					ended.row + 1,
					`the report must name the objective right under its first line\n${screen.dumpAnnotated()}`,
				);
				tuiText(screen, AFK_POSTPONED, ended.row);
				tuiText(screen, AFK_DONE, ended.row);
			},
			async assertTern({ screen }) {
				const label = await ternText(screen, ".sf-t-accent", AFK_DEFERRED);
				const text = await ternText(screen, ".sf-text", AFK_DEFERRED_TEXT);
				const report = await ternText(screen, "p", AFK_ENDED);
				const postponed = await ternText(screen, ".li-t", `channel: ${CHANNEL_QUESTION}`);
				const done = await ternText(screen, "p", AFK_DONE);
				const tops = [label, text, report, postponed, done].map((element) => element.tree.rect[1]);
				assert.deepEqual(
					tops,
					[...tops].sort((left, right) => left - right),
					`the AFK card, the goal's report and the closing reply must stack top to bottom: ${JSON.stringify(tops)}`,
				);
				assert.notEqual(
					label.computed.color,
					text.computed.color,
					`the Tern AFK label (${ternStyleKey(label.computed)}) must be colored apart from its text (${ternStyleKey(text.computed)})`,
				);
			},
		},
		{
			id: "afk-usage",
			covers: [AFK_COMMAND],
			provider: { kind: "dynamic", reply: () => ({ text: "ok" }) },
			steps: [
				{ kind: "type", text: "/afk" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: AFK_USAGE },
			],
			activationMarkers: [AFK_USAGE],
			assertCommon({ requests }) {
				assert.equal(requests.length, 0, "/afk without an objective sent a prompt");
			},
			assertTui({ screen }) {
				const usage = tuiText(screen, AFK_USAGE);
				assert.notEqual(usage.dominantStyle.fg.kind, "default", `the usage notice must carry the warning color\n${screen.dumpAnnotated()}`);
			},
			async assertTern({ screen }) {
				await ternText(screen, ".sf-text", AFK_USAGE);
			},
		},
		{
			id: "ask-options-stylesheet",
			covers: [ASK_STYLESHEET],
			backends: ["tern"],
			pluginSettings: { [PLUGIN]: { "readability.judge": false } },
			provider: { kind: "dynamic", reply: formTurn },
			steps: [
				{ kind: "tern-css", name: "ask-ng", file: "tern/ask-ng.css" },
				{ kind: "type", text: FORM_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: KEEP_TRADEOFF },
			],
			activationMarkers: [KEEP_LABEL, ...KEEP_LINES, CHANGE_LABEL, ...CHANGE_LINES],
			async assertTern({ screen }) {
				for (const [label, lines] of [
					[KEEP_LABEL, KEEP_LINES],
					[CHANGE_LABEL, CHANGE_LINES],
				] as const) {
					const spans = await optionSpans(screen, label, lines);
					const left = spans[0]?.tree.rect[0] ?? Number.NaN;
					for (const [index, span] of spans.entries()) {
						const above = spans[index - 1];
						if (above === undefined) continue;
						const [x, y] = span.tree.rect;
						assert.ok(
							Math.abs(x - left) <= 1,
							`${JSON.stringify(span.tree.text)} must start a line at the option name's left edge ${left}, not at x=${x}`,
						);
						assert.ok(
							y >= above.tree.rect[1] + above.tree.rect[3] - 1,
							`${JSON.stringify(span.tree.text)} at y=${y} must sit below ${JSON.stringify(above.tree.text)} ${JSON.stringify(above.tree.rect)}`,
						);
					}
				}
			},
		},
		{
			// The control for `ask-options-stylesheet`: the same form without the stylesheet runs an option's lines on after its name.
			id: "ask-options-without-stylesheet",
			covers: [ASK_STYLESHEET],
			backends: ["tern"],
			pluginSettings: { [PLUGIN]: { "readability.judge": false } },
			provider: { kind: "dynamic", reply: formTurn },
			steps: [
				{ kind: "type", text: FORM_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: KEEP_TRADEOFF },
			],
			activationMarkers: [KEEP_LABEL, ...KEEP_LINES, CHANGE_LABEL, ...CHANGE_LINES],
			async assertTern({ screen }) {
				const [name, first] = await optionSpans(screen, KEEP_LABEL, [KEEP_TRADEOFF]);
				assert.ok(name && first, "the option name or its first line is missing");
				const [nameX, nameY, nameWidth, nameHeight] = name.tree.rect;
				const [firstX, firstY] = first.tree.rect;
				assert.ok(
					firstX >= nameX + nameWidth && firstY < nameY + nameHeight,
					`without the stylesheet the first line ${JSON.stringify(first.tree.rect)} should run on after the option name ${JSON.stringify(name.tree.rect)}`,
				);
			},
		},
	],
});
