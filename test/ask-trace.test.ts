import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { TextJudge } from "@oh-my-pi/pi-ai";
import { goalFromModeData } from "@oh-my-pi/pi-coding-agent";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type AskBackends, installAsk } from "../index.ts";
import type { AdvisorRole } from "../src/afk-advisor.ts";
import type { Position, Report } from "../src/afk-report.ts";
import type { AskParamsWire } from "../src/schema.ts";
import { type AskCall, type AskOutcome, type HostSession, openSession, question, type Settings } from "./harness.ts";

const BEGIN = "omp-ask-ng:afk-begin";
const DECISION = "omp-ask-ng:afk-decision";
const END = "omp-ask-ng:afk-end";
const REPORT = "omp-ask-ng:afk-report";
const REJECTION_MARK = "is hard to understand for a reader who sees only this dialog";
const OBJECTIVE = "Ship the quarterly report";

const DEFER: Settings = { "afk.askPolicy": "defer", "readability.judge": false };
const PROXY: Settings = { "afk.askPolicy": "proxy", "readability.judge": false };

type Side = "steady" | "divergent";

interface Script {
	readonly judge?: "pass" | "reject";
	readonly advise?: (side: Side, round: number) => Report | Promise<Report>;
	readonly rule?: (attempt: number, prompt: string) => string | Promise<string>;
	readonly answer?: (prompt: string) => string | Promise<string>;
	readonly onJudge?: (stateText: string) => void;
}

interface Call {
	readonly outcome: AskOutcome;
	readonly judged: number;
}

interface Trace {
	readonly log: string[];
	readonly calls: Call[];
	readonly prompts: string[];
	readonly subagentPrompts: string[];
	readonly backends: AskBackends;
}

type Journal = Pick<SessionManager, "getEntries" | "getBranch">;

const lang = process.env.OMOMP_LANG;

beforeAll(() => {
	process.env.OMOMP_LANG = "en";
});

afterAll(() => {
	if (lang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = lang;
});

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	const { promise, reject } = Promise.withResolvers<never>();
	signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	return Promise.race([work, promise]);
}

function sideOf(role: AdvisorRole): Side {
	return role === "discuss:steady" ? "steady" : "divergent";
}

function traced(script: Script): Trace {
	const log: string[] = [];
	const prompts: string[] = [];
	const subagentPrompts: string[] = [];
	const judge = new TextJudge({
		api: "trace",
		provider: "trace",
		model: "judge",
		complete: async (prompt) => {
			log.push("judge");
			script.onJudge?.(JSON.stringify(prompt));
			const jargon = script.judge === "reject" ? "yes" : "no";
			return {
				text: [
					"svo: yes",
					"ungrounded: no",
					"distorted: no",
					"unshown: no",
					`jargon: ${jargon}`,
					"known: yes",
					"said: yes",
					"explained: yes",
					"faithful: yes",
				].join("\n"),
			};
		},
	});
	const backends: AskBackends = {
		judge: () => (script.judge === undefined ? undefined : judge),
		openAdvisor: async (_ctx, role, _questions, signal) => {
			const side = sideOf(role);
			log.push(`open ${side}`);
			let round = 0;
			return {
				turn: async () => {
					round++;
					log.push(`turn ${side} ${round}`);
					const advise = script.advise;
					if (advise === undefined) throw new Error("this scenario has no advisors");
					return untilAborted(Promise.resolve(advise(side, round)), signal);
				},
				close: async () => {
					log.push(`close ${side}`);
				},
			};
		},
		openArbiter: async () => {
			log.push("open arbiter");
			let attempt = 0;
			return {
				label: "test arbiter",
				rule: async (prompt) => {
					attempt++;
					log.push(`rule ${attempt}`);
					prompts.push(prompt);
					const rule = script.rule;
					if (rule === undefined) throw new Error("this scenario has no arbiter");
					return rule(attempt, prompt);
				},
			};
		},
		subagent: async (_ctx, prompt) => {
			log.push("subagent");
			subagentPrompts.push(prompt);
			const answer = script.answer;
			if (answer === undefined) throw new Error("this scenario has no subagent");
			return answer(prompt);
		},
	};
	return { log, calls: [], prompts, subagentPrompts, backends };
}

async function start(script: Script, settings: Settings, probes: readonly ExtensionFactory[] = []) {
	const trace = traced(script);
	const session = await openSession(
		[
			(pi) => {
				installAsk(pi, trace.backends);
			},
			...probes,
		],
		settings,
	);
	return { session, trace };
}

async function call(session: HostSession, trace: Trace, params: AskParamsWire, options?: AskCall): Promise<AskOutcome> {
	const judgedBefore = trace.log.filter((event) => event === "judge").length;
	const outcome = await session.ask(params, options);
	trace.calls.push({ outcome, judged: trace.log.filter((event) => event === "judge").length - judgedBefore });
	return outcome;
}

function asking(...ids: string[]): AskParamsWire {
	return { questions: ids.map((id) => question(id)) };
}

function position(id: string, choice: string): Position {
	return {
		id,
		choice,
		scope: `The objective "${OBJECTIVE}" covers the ${id} setting.`,
		steps: [{ claim: `${choice} keeps the report on schedule.`, evidence: "inference: the report ships this week" }],
		uncertainties: [],
		responses: [],
	};
}

function decisions(...answers: readonly (readonly [string, string])[]): Report {
	return { kind: "decisions", answers: answers.map(([id, choice]) => position(id, choice)) };
}

function ruling(id: string, option: string): string {
	return JSON.stringify({
		rulings: [
			{
				id,
				option,
				rationale: `${option} is the better supported choice.`,
				accepted: [{ side: "steady", step: 1, reason: "it holds" }],
				rejected: [],
			},
		],
	});
}

function textOf(outcome: AskOutcome): string {
	if (outcome.kind === "thrown") return "";
	return outcome.result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function thrown(outcome: AskOutcome): string | undefined {
	if (outcome.kind !== "thrown") return undefined;
	return outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
}

function goalIdOf(entry: SessionEntry, customType: string): string | undefined {
	if (entry.type !== "custom" || entry.customType !== customType) return undefined;
	const data: unknown = entry.data;
	if (typeof data !== "object" || data === null || !("goalId" in data) || typeof data.goalId !== "string") return undefined;
	return data.goalId;
}

function hostGoalText(entry: SessionEntry | undefined): string {
	if (entry?.type !== "mode_change") return "absent";
	const goal = entry.mode === "goal" ? goalFromModeData(entry.data) : undefined;
	return goal === undefined ? `in mode ${entry.mode}` : `${goal.id} (${goal.status})`;
}

function decisionViolations(journal: Journal): string[] {
	return journal.getEntries().flatMap((entry) => {
		if (entry.type !== "custom" || entry.customType !== DECISION) return [];
		const goalId = goalIdOf(entry, DECISION);
		if (goalId === undefined) return [`${entry.id}: decision without a goal id`];
		const ancestry = journal.getBranch(entry.id).slice(0, -1);
		const begin = ancestry.findLastIndex((earlier) => goalIdOf(earlier, BEGIN) === goalId);
		if (begin < 0) return [`${entry.id}: decision for goal ${goalId} has no begin marker on its branch`];
		const end = ancestry.slice(begin + 1).find((earlier) => goalIdOf(earlier, END) === goalId);
		if (end !== undefined) return [`${entry.id}: decision for goal ${goalId} after its end ${end.id}`];
		const host = ancestry.findLast((earlier) => earlier.type === "mode_change");
		const goal = host?.type === "mode_change" && host.mode === "goal" ? goalFromModeData(host.data) : undefined;
		if (goal?.id !== goalId || goal.status !== "active") {
			return [`${entry.id}: decision for goal ${goalId} while the host goal is ${hostGoalText(host)}`];
		}
		return [];
	});
}

function endViolations(journal: Journal): string[] {
	return journal.getEntries().flatMap((entry) => {
		if (entry.type !== "custom" || entry.customType !== END) return [];
		const goalId = goalIdOf(entry, END);
		if (goalId === undefined) return [`${entry.id}: end without a goal id`];
		const earlier = journal
			.getBranch(entry.id)
			.slice(0, -1)
			.find((before) => goalIdOf(before, END) === goalId);
		return earlier === undefined ? [] : [`${entry.id}: second end for goal ${goalId} after ${earlier.id}`];
	});
}

function abortedWrites(calls: readonly Call[]): string[] {
	return calls.flatMap(({ outcome }, index) =>
		outcome.kind === "thrown"
			? outcome.appended.flatMap((entry) =>
					goalIdOf(entry, DECISION) === undefined ? [] : [`call ${index + 1} appended decision ${entry.id} and then threw`],
				)
			: [],
	);
}

function readabilityRejected(outcome: AskOutcome): boolean {
	return outcome.kind === "result" && outcome.result.isError === true && textOf(outcome).includes(REJECTION_MARK);
}

function retryViolations(calls: readonly Call[]): string[] {
	return calls.flatMap((current, index) => {
		const previous = calls[index - 1];
		const earlier = calls[index - 2];
		if (
			earlier === undefined ||
			previous === undefined ||
			!readabilityRejected(earlier.outcome) ||
			!readabilityRejected(previous.outcome) ||
			current.judged === 0
		) {
			return [];
		}
		return [`call ${index + 1} re-judged the retry after two consecutive readability rejections ${current.judged} times`];
	});
}

function advisorLeaks(log: readonly string[]): string[] {
	return (["steady", "divergent"] as const).flatMap((side) => {
		const opened = log.filter((event) => event === `open ${side}`).length;
		const closed = log.filter((event) => event === `close ${side}`).length;
		return opened === closed ? [] : [`${side}: opened ${opened}, closed ${closed}`];
	});
}

function cleanTrace(session: HostSession, trace: Trace) {
	return {
		decisions: decisionViolations(session.sm),
		ends: endViolations(session.sm),
		aborted: abortedWrites(trace.calls),
		retries: retryViolations(trace.calls),
		advisors: advisorLeaks(trace.log),
		errors: session.errors,
	};
}

const CLEAN = { decisions: [], ends: [], aborted: [], retries: [], advisors: [], errors: [] };

function held(): { readonly reached: Promise<void>; readonly release: () => void; readonly wait: () => Promise<void> } {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		release: () => gate.resolve(),
		wait: () => {
			reached.resolve();
			return gate.promise;
		},
	};
}

function goalIdIn(session: HostSession): string {
	const [begin] = session.customEntries(BEGIN);
	const goalId = begin === undefined ? undefined : goalIdOf(begin, BEGIN);
	if (goalId === undefined) throw new Error("no AFK segment began");
	return goalId;
}

function probe(): { readonly factory: ExtensionFactory; readonly pi: () => ExtensionAPI } {
	let captured: ExtensionAPI | undefined;
	return {
		factory: (pi) => {
			captured = pi;
		},
		pi: () => {
			if (captured === undefined) throw new Error("the probe extension was not loaded");
			return captured;
		},
	};
}

function hostGoalIn(session: HostSession) {
	const host = session.sm.getBranch().findLast((entry) => entry.type === "mode_change");
	const goal = host?.type === "mode_change" && host.mode === "goal" ? goalFromModeData(host.data) : undefined;
	if (goal === undefined) throw new Error("no host goal on the branch");
	return goal;
}

function forgedDecision(goalId: string) {
	return { goalId, kind: "defer", summary: "", questions: [{ id: "cache", question: "forged", options: ["Keep it", "Change it"] }] };
}

describe("goal end during an in-flight ask", () => {
	it("refuses to record the advisors' consensus once the goal paused during the discussion", async () => {
		const turn = held();
		const { session, trace } = await start(
			{
				advise: async () => {
					await turn.wait();
					return decisions(["cache", "Keep it"]);
				},
			},
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const pending = call(session, trace, asking("cache"));
		await turn.reached;
		await session.pause();
		turn.release();
		const outcome = await pending;

		expect(thrown(outcome)).toBe("AFK goal ended during discussion");
		expect(session.customEntries(DECISION)).toEqual([]);
		expect(session.customEntries(END)).toHaveLength(1);
		expect(session.sent).toEqual([{ customType: REPORT, content: expect.stringContaining("AFK goal ended: paused"), deliverAs: "aside" }]);
		expect(session.forms).toEqual([]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("does not open the form for an escalation that arrives after the goal paused", async () => {
		const turn = held();
		const { session, trace } = await start(
			{
				advise: async () => {
					await turn.wait();
					return { kind: "human", reason: "cache needs the user's own preference" };
				},
			},
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const pending = call(session, trace, asking("cache"));
		await turn.reached;
		await session.pause();
		turn.release();
		const outcome = await pending;

		expect(thrown(outcome)).toBe("AFK goal ended during discussion");
		expect(session.forms).toEqual([]);
		expect(session.notices.map((notice) => notice.text)).not.toContain("This decision needs your input.");
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("refuses to record the arbiter's ruling once the goal was dropped during arbitration", async () => {
		const ruled = held();
		const { session, trace } = await start(
			{
				advise: (side) => decisions(["cache", side === "steady" ? "Keep it" : "Change it"]),
				rule: async () => {
					await ruled.wait();
					return ruling("cache", "Keep it");
				},
			},
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const pending = call(session, trace, asking("cache"));
		await ruled.reached;
		await session.drop();
		ruled.release();
		const outcome = await pending;

		expect(thrown(outcome)).toBe("AFK goal ended during discussion");
		expect(trace.log.filter((event) => event.startsWith("turn ") || event.includes("arbiter") || event.startsWith("rule"))).toEqual([
			"turn steady 1",
			"turn divergent 1",
			"turn steady 2",
			"turn divergent 2",
			"turn steady 3",
			"turn divergent 3",
			"open arbiter",
			"rule 1",
		]);
		expect(session.customEntries(DECISION)).toEqual([]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});
});

describe("session branch and switch", () => {
	it("applies a deferral only on its own branch and leaves a switched session without AFK state", async () => {
		const { session, trace } = await start({}, DEFER);
		session.sm.appendMessage({ role: "user", content: "Before the goal", attribution: "user", timestamp: Date.now() });
		const beforeGoal = session.sm.getLeafId() ?? "";
		await session.command("afk", OBJECTIVE);

		const deferred = await call(session, trace, asking("cache"));
		expect(textOf(deferred)).toStartWith("AFK: The user has not seen or rejected these questions: cache.");
		const deferredLeaf = session.sm.getLeafId() ?? "";

		await session.branch(beforeGoal);
		const offSegment = await call(session, trace, asking("cache"));
		expect(textOf(offSegment)).toBe("User answers:\ncache: Keep it");

		await session.branch(deferredLeaf);
		const repeated = await call(session, trace, asking("cache"));
		expect(textOf(repeated)).toBe("User answers:\ncache: Keep it");
		expect(session.customEntries(DECISION)).toHaveLength(1);
		expect(session.customEntries(END)).toEqual([]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);

		await session.switchSession();
		const fresh = await call(session, trace, asking("cache"));
		expect(textOf(fresh)).toBe("User answers:\ncache: Keep it");
		expect(session.sm.getEntries().filter((entry) => entry.type === "custom" && entry.customType.startsWith("omp-ask-ng:"))).toEqual([]);
		expect(session.forms.map((form) => form.ids)).toEqual([["cache"], ["cache"], ["cache"]]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});
});

describe("user steering", () => {
	it("interrupts the discussion cleanly when the user sends a message, and keeps the goal", async () => {
		const turn = held();
		const steering = new AbortController();
		const { session, trace } = await start(
			{
				advise: async () => {
					await turn.wait();
					return decisions(["cache", "Keep it"]);
				},
			},
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const pending = call(session, trace, asking("cache"), { steering: steering.signal });
		await turn.reached;
		steering.abort("user");
		const outcome = await pending;

		expect(thrown(outcome)).toBe("Ask interrupted by message");
		expect(trace.log).toEqual(["open steady", "open divergent", "turn steady 1", "turn divergent 1", "close steady", "close divergent"]);
		expect(session.customEntries(DECISION)).toEqual([]);
		expect(session.customEntries(END)).toEqual([]);
		expect(session.forms).toEqual([]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);

		const steered = new AbortController();
		steered.abort("user");
		const early = await call(session, trace, asking("cache"), { steering: steered.signal });
		expect(thrown(early)).toBe("Ask interrupted by message");
		expect(trace.log).toHaveLength(6);
		turn.release();
	});

	it("keeps discussing when the steering signal aborts for a reason other than a user message", async () => {
		const turn = held();
		const steering = new AbortController();
		const { session, trace } = await start(
			{
				advise: async () => {
					await turn.wait();
					return decisions(["cache", "Keep it"]);
				},
			},
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const pending = call(session, trace, asking("cache"), { steering: steering.signal });
		await turn.reached;
		steering.abort("tool");
		turn.release();
		const outcome = await pending;

		expect(textOf(outcome)).toContain("Decision source: two-advisor consensus, reached in round 1");
		expect(session.customEntries(DECISION)).toHaveLength(1);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});
});

describe("retries", () => {
	it("judges the first retry, lets the third attempt through after two consecutive rejections, and judges again after an answer", async () => {
		const { session, trace } = await start({ judge: "reject" }, { "readability.judge": true });
		const first = await call(session, trace, asking("cache"));
		const second = await call(session, trace, asking("cache"));
		const third = await call(session, trace, asking("cache"));
		const next = await call(session, trace, asking("cache"));

		expect(readabilityRejected(first)).toBe(true);
		expect(readabilityRejected(second)).toBe(true);
		expect(textOf(third)).toBe("User answers:\ncache: Keep it");
		expect(readabilityRejected(next)).toBe(true);
		expect(trace.calls.map((entry) => entry.judged > 0)).toEqual([true, true, false, true]);
		expect(session.forms).toHaveLength(1);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("loads file evidence from disk before running the judge so provenance checks see original lines", async () => {
		const seenStates: string[] = [];
		const { session, trace } = await start(
			{ judge: "pass", onJudge: (stateText) => seenStates.push(stateText) },
			{ "readability.judge": true },
		);
		await writeFile(path.join(session.cwd, "config.ts"), "export const CACHE_TTL_SECONDS = 60;\n");
		const outcome = await call(session, trace, {
			questions: [
				{
					...question("cache"),
					evidence_files: [{ path: "config.ts", start: 1, end: 1, note: "The config module defines CACHE_TTL_SECONDS as 60." }],
				},
			],
		});

		expect(textOf(outcome)).toBe("User answers:\ncache: Keep it");
		expect(seenStates.some((state) => state.includes("CACHE_TTL_SECONDS = 60"))).toBe(true);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("throws the abort instead of deferring when the ask is aborted while the readability judge passes it", async () => {
		const controller = new AbortController();
		const { session, trace } = await start(
			{ judge: "pass", onJudge: () => controller.abort(new Error("aborted during the readability check")) },
			{ "afk.askPolicy": "defer", "readability.judge": true },
		);
		await session.command("afk", OBJECTIVE);
		const outcome = await call(session, trace, asking("cache"), { signal: controller.signal });

		expect(thrown(outcome)).toBe("aborted during the readability check");
		expect(session.customEntries(DECISION)).toEqual([]);
		expect(session.forms).toEqual([]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("opens the form for a deferred question asked again and defers only the new ones", async () => {
		const { session, trace } = await start({}, DEFER);
		await session.command("afk", OBJECTIVE);
		const first = await call(session, trace, asking("cache"));
		const again = await call(session, trace, { questions: [question("cache", ["change it", "KEEP IT"])] });
		const mixed = await call(session, trace, asking("cache", "region"));
		const regionAgain = await call(session, trace, asking("region"));

		expect(first.kind === "result" ? first.result.details : undefined).toEqual({ afk: "defer" });
		expect(textOf(again)).toBe("User answers:\ncache: change it");
		expect(textOf(mixed)).toStartWith("User answers:\ncache: Keep it\nAFK: The user has not seen or rejected these questions: region.");
		expect(textOf(regionAgain)).toBe("User answers:\nregion: Keep it");
		expect(session.forms.map((form) => form.ids)).toEqual([["cache"], ["cache"], ["region"]]);
		expect(session.customEntries(DECISION)).toHaveLength(2);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});
});

describe("advisor discussion and arbitration", () => {
	it("records the consensus reached in round 2 without opening the arbiter", async () => {
		const { session, trace } = await start(
			{ advise: (side, round) => decisions(["cache", side === "divergent" && round === 1 ? "Change it" : "Keep it"]) },
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const outcome = await call(session, trace, asking("cache"));

		expect(textOf(outcome)).toContain(
			"Decision source: two-advisor consensus, reached in round 2 (after reading the other advisor's complete argument).",
		);
		expect(trace.log).toEqual([
			"open steady",
			"open divergent",
			"turn steady 1",
			"turn divergent 1",
			"turn steady 2",
			"turn divergent 2",
			"close steady",
			"close divergent",
		]);
		const [decision] = session.customEntries(DECISION);
		expect(decision?.type === "custom" ? decision.data : undefined).toEqual({
			goalId: goalIdIn(session),
			kind: "proxy",
			summary: textOf(outcome),
			questions: [{ id: "cache", question: question("cache").question, options: ["Keep it", "Change it"] }],
		});
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("repairs invalid rulings until the arbiter names a choice one advisor made", async () => {
		const { session, trace } = await start(
			{
				advise: (side) => decisions(["cache", side === "steady" ? "Keep it" : "Change it"]),
				rule: (attempt) => (attempt === 1 ? "I prefer Keep it." : attempt === 2 ? ruling("cache", "Drop it") : ruling("cache", "Keep it")),
			},
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const outcome = await call(session, trace, asking("cache"));

		expect(textOf(outcome)).toContain("Decision source: arbiter.");
		expect(textOf(outcome)).toContain("AFK arbitration by test arbiter after the discuss:steady and discuss:divergent reports disagreed.");
		expect(textOf(outcome)).toContain('Decided option: "Keep it"');
		expect(trace.log.filter((event) => event.startsWith("rule") || event.includes("arbiter"))).toEqual([
			"open arbiter",
			"rule 1",
			"rule 2",
			"rule 3",
		]);
		expect(trace.prompts[1]).toContain("- the reply is not a single JSON value:");
		expect(trace.prompts[2]).toContain('choose one of the scoped advisor choices: "Keep it", "Change it"');
		expect(session.customEntries(DECISION)).toHaveLength(1);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("fails the ask without a decision when the arbiter stays invalid after two repairs", async () => {
		const { session, trace } = await start(
			{ advise: (side) => decisions(["cache", side === "steady" ? "Keep it" : "Change it"]), rule: () => "no ruling" },
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const outcome = await call(session, trace, asking("cache"));

		expect(thrown(outcome)).toStartWith("arbitration by test arbiter stayed invalid after 2 repairs: the reply is not a single JSON value");
		expect(trace.log.filter((event) => event.startsWith("rule"))).toEqual(["rule 1", "rule 2", "rule 3"]);
		expect(session.customEntries(DECISION)).toEqual([]);
		expect(session.forms).toEqual([]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("hands the whole form to the user when one advisor requires the user", async () => {
		const divergent = held();
		const { session, trace } = await start(
			{
				advise: async (side) => {
					if (side === "steady") return { kind: "human", reason: "cache needs the user's own preference" };
					await divergent.wait();
					return decisions(["cache", "Keep it"]);
				},
			},
			PROXY,
		);
		await session.command("afk", OBJECTIVE);
		const outcome = await call(session, trace, asking("cache"));

		expect(textOf(outcome)).toBe("User answers:\ncache: Keep it");
		expect(session.notices.at(-1)).toEqual({ level: "info", text: "This decision needs your input." });
		expect(session.forms.map((form) => form.ids)).toEqual([["cache"]]);
		expect(trace.log).not.toContain("turn steady 2");
		expect(session.customEntries(DECISION)).toEqual([]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
		divergent.release();
	});
});

describe("read-only subagent route", () => {
	const reply = "cache: Keep it. The quarterly report reads the current setting.";

	it("runs the readability gate on /afk subagent asks, rejects twice without opening a form, and routes to the subagent once it passes or hits the retry cap", async () => {
		const { session, trace } = await start({ judge: "reject", answer: () => reply }, { "readability.judge": true });
		await session.command("afk", OBJECTIVE);
		const first = await call(session, trace, asking("cache"));
		const second = await call(session, trace, asking("cache"));
		const third = await call(session, trace, asking("cache"));

		expect(readabilityRejected(first)).toBe(true);
		expect(readabilityRejected(second)).toBe(true);
		expect(third.kind === "result" ? third.result.details : undefined).toEqual({ afk: "subagent" });
		expect(textOf(third)).toStartWith("AFK read-only subagent reply. The user did not answer;");
		expect(textOf(third)).toEndWith(`\n\n${reply}`);
		expect(trace.calls.map((entry) => entry.judged > 0)).toEqual([true, true, false]);
		expect(trace.subagentPrompts).toHaveLength(1);
		expect(trace.subagentPrompts[0]).toContain(question("cache").question);
		expect(trace.subagentPrompts[0]).toContain(question("cache").brief.where);
		expect(session.forms).toEqual([]);
		const [decision] = session.customEntries(DECISION);
		expect(decision?.type === "custom" ? decision.data : undefined).toEqual({
			goalId: goalIdIn(session),
			kind: "subagent",
			summary: reply,
			questions: [{ id: "cache", question: question("cache").question, options: ["Keep it", "Change it"] }],
		});
		await session.complete();
		expect(session.notices.at(-1)?.text).toContain("Questions answered by the read-only AFK subagent");
		expect(session.notices.at(-1)?.text).toContain(reply);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});

	it("runs the readability gate on /afk solver asks before posting to the external HTTP solver", async () => {
		let posts = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				posts++;
				return Response.json({ answer: "cache: Keep it." });
			},
		});
		try {
			const { session, trace } = await start({ judge: "reject" }, { "readability.judge": true });
			await writeFile(
				path.join(session.cwd, ".omp/plugin-overrides.json"),
				JSON.stringify({ settings: { "omp-ask-ng": { "readability.judge": true, "afk.solverUrl": `http://127.0.0.1:${server.port}` } } }),
			);
			await session.command("afk", OBJECTIVE);
			const first = await call(session, trace, asking("cache"));
			const second = await call(session, trace, asking("cache"));
			const third = await call(session, trace, asking("cache"));

			expect(readabilityRejected(first)).toBe(true);
			expect(readabilityRejected(second)).toBe(true);
			expect(posts).toBe(1);
			expect(third.kind === "result" ? third.result.details : undefined).toEqual({ afk: "solver" });
			expect(textOf(third)).toContain("cache: Keep it.");
			expect(session.forms).toEqual([]);
			expect(cleanTrace(session, trace)).toEqual(CLEAN);
		} finally {
			await server.stop(true);
		}
	});

	it("returns an error result and opens no form when the subagent fails", async () => {
		const { session, trace } = await start(
			{
				answer: () => {
					throw new Error("the subagent model is unavailable");
				},
			},
			{ "readability.judge": false },
		);
		await session.command("afk", OBJECTIVE);
		const outcome = await call(session, trace, asking("cache"));

		expect(outcome.kind === "result" ? outcome.result.isError : outcome).toBe(true);
		expect(textOf(outcome)).toStartWith("The read-only AFK subagent failed.");
		expect(textOf(outcome)).toContain("Reason: the subagent model is unavailable");
		expect(session.forms).toEqual([]);
		expect(session.customEntries(DECISION)).toEqual([]);
		expect(cleanTrace(session, trace)).toEqual(CLEAN);
	});
});

describe("oracle counterexamples", () => {
	it("the decision oracle reports a decision a probe writes after the goal ended", async () => {
		const tamper = probe();
		const { session, trace } = await start({}, DEFER, [tamper.factory]);
		await session.command("afk", OBJECTIVE);
		await call(session, trace, asking("cache"));
		await session.pause();
		const goalId = goalIdIn(session);
		const [end] = session.customEntries(END);
		tamper.pi().appendEntry(DECISION, forgedDecision(goalId));
		const forged = session.sm.getLeafId();

		expect(decisionViolations(session.sm)).toEqual([`${forged}: decision for goal ${goalId} after its end ${end?.id}`]);
	});

	it("the retry oracle reports a re-judged retry when history is rewritten to hide the rejections", async () => {
		const { session, trace } = await start({ judge: "reject" }, { "readability.judge": true });
		await call(session, trace, asking("cache"));
		await call(session, trace, asking("cache"));
		session.sm.appendMessage({
			role: "toolResult",
			toolCallId: "forged",
			toolName: "ask",
			content: [{ type: "text", text: "User answers:\ncache: Keep it" }],
			isError: false,
			timestamp: Date.now(),
		});
		await call(session, trace, asking("cache"));

		expect(retryViolations(trace.calls)).toEqual([
			`call 3 re-judged the retry after two consecutive readability rejections ${trace.calls[2]?.judged} times`,
		]);
	});

	it("the aborted-write oracle reports a decision a probe writes during an interrupted ask", async () => {
		const tamper = probe();
		const turn = held();
		const steering = new AbortController();
		const { session, trace } = await start(
			{
				advise: async () => {
					await turn.wait();
					return decisions(["cache", "Keep it"]);
				},
			},
			PROXY,
			[tamper.factory],
		);
		await session.command("afk", OBJECTIVE);
		const pending = call(session, trace, asking("cache"), { steering: steering.signal });
		await turn.reached;
		tamper.pi().appendEntry(DECISION, forgedDecision(goalIdIn(session)));
		const forged = session.sm.getLeafId();
		steering.abort("user");
		await pending;

		expect(abortedWrites(trace.calls)).toEqual([`call 1 appended decision ${forged} and then threw`]);
		expect(decisionViolations(session.sm)).toEqual([]);
		turn.release();
	});

	it("the decision oracle reports a decision a probe writes for another goal or on a branch without the goal's begin marker", async () => {
		const tamper = probe();
		const { session, trace } = await start({}, DEFER, [tamper.factory]);
		session.sm.appendMessage({ role: "user", content: "Before the goal", attribution: "user", timestamp: Date.now() });
		const beforeGoal = session.sm.getLeafId() ?? "";
		await session.command("afk", OBJECTIVE);
		await call(session, trace, asking("cache"));
		const goalId = goalIdIn(session);
		expect(decisionViolations(session.sm)).toEqual([]);

		tamper.pi().appendEntry(DECISION, forgedDecision("never-begun"));
		const foreign = session.sm.getLeafId();
		await session.branch(beforeGoal);
		tamper.pi().appendEntry(DECISION, forgedDecision(goalId));
		const offBranch = session.sm.getLeafId();

		expect(decisionViolations(session.sm)).toEqual([
			`${foreign}: decision for goal never-begun has no begin marker on its branch`,
			`${offBranch}: decision for goal ${goalId} has no begin marker on its branch`,
		]);
	});

	it("the decision oracle reports a decision written after the host journal left the goal without an end marker", async () => {
		const departures: readonly { readonly host: (goalId: string) => string; readonly leave: (session: HostSession) => void }[] = [
			{
				host: (goalId) => `${goalId} (paused)`,
				leave: (session) => session.sm.appendModeChange("goal", { goal: { ...hostGoalIn(session), status: "paused" } }),
			},
			{ host: () => "in mode none", leave: (session) => session.sm.appendModeChange("none") },
		];
		for (const { host, leave } of departures) {
			const tamper = probe();
			const { session, trace } = await start({}, DEFER, [tamper.factory]);
			await session.command("afk", OBJECTIVE);
			await call(session, trace, asking("cache"));
			const goalId = goalIdIn(session);
			leave(session);
			tamper.pi().appendEntry(DECISION, forgedDecision(goalId));
			const forged = session.sm.getLeafId();

			expect({ ends: session.customEntries(END), violations: decisionViolations(session.sm) }).toEqual({
				ends: [],
				violations: [`${forged}: decision for goal ${goalId} while the host goal is ${host(goalId)}`],
			});
		}
	});

	it("the end oracle reports a second end marker a probe writes for a goal that already ended", async () => {
		const tamper = probe();
		const { session, trace } = await start({}, DEFER, [tamper.factory]);
		await session.command("afk", OBJECTIVE);
		await call(session, trace, asking("cache"));
		await session.pause();
		const goalId = goalIdIn(session);
		const [end] = session.customEntries(END);
		expect(endViolations(session.sm)).toEqual([]);

		tamper.pi().appendEntry(END, { goalId, reason: "paused", report: "forged" });
		const forged = session.sm.getLeafId();

		expect(endViolations(session.sm)).toEqual([`${forged}: second end for goal ${goalId} after ${end?.id}`]);
		expect(decisionViolations(session.sm)).toEqual([]);
	});

	it("the decision and end oracles report markers whose goal id a probe corrupted", async () => {
		const tamper = probe();
		const { session, trace } = await start({}, DEFER, [tamper.factory]);
		await session.command("afk", OBJECTIVE);
		await call(session, trace, asking("cache"));
		tamper.pi().appendEntry(DECISION, { ...forgedDecision(goalIdIn(session)), goalId: 7 });
		const decision = session.sm.getLeafId();
		tamper.pi().appendEntry(END, { reason: "paused", report: "forged" });
		const end = session.sm.getLeafId();

		expect(decisionViolations(session.sm)).toEqual([`${decision}: decision without a goal id`]);
		expect(endViolations(session.sm)).toEqual([`${end}: end without a goal id`]);
	});

	it("the advisor oracle reports an advisor a probe opens and never closes", async () => {
		const { session, trace } = await start({ advise: () => decisions(["cache", "Keep it"]) }, PROXY);
		await session.command("afk", OBJECTIVE);
		await call(session, trace, asking("cache"));
		expect(advisorLeaks(trace.log)).toEqual([]);

		await trace.backends.openAdvisor(session.context(), "discuss:steady", [], new AbortController().signal);

		expect(advisorLeaks(trace.log)).toEqual(["steady: opened 2, closed 1"]);
	});
});
