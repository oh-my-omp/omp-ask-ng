import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { goalFromModeData } from "@oh-my-pi/pi-coding-agent/goals/state";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type AfkGoal, installAfkGoal } from "../src/afk-goal.ts";
import type { AskQuestion } from "../src/schema.ts";
import { type HostSession, openSession, question } from "./harness.ts";

const BEGIN = "omp-ask-ng:afk-begin";
const DECISION = "omp-ask-ng:afk-decision";
const END = "omp-ask-ng:afk-end";
const REPORT = "omp-ask-ng:afk-report";

const lang = process.env.OMOMP_LANG;

beforeAll(() => {
	process.env.OMOMP_LANG = "en";
});

afterAll(() => {
	if (lang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = lang;
});

async function afkSession(): Promise<{ readonly session: HostSession; readonly afk: AfkGoal }> {
	let installed: AfkGoal | undefined;
	const session = await openSession([
		(pi) => {
			installed = installAfkGoal(pi);
		},
	]);
	if (installed === undefined) throw new Error("installAfkGoal did not run");
	return { session, afk: installed };
}

function asked(id: string, labels?: readonly string[]): AskQuestion {
	const wire = question(id, labels);
	return { ...wire, brief: { ...wire.brief, evidence: [] } };
}

function dataOf(entries: readonly SessionEntry[]): unknown[] {
	return entries.flatMap((entry) => (entry.type === "custom" ? [entry.data] : []));
}

function hostGoal(session: HostSession) {
	const entry = session.sm.getBranch().findLast((candidate) => candidate.type === "mode_change");
	const goal = entry?.type === "mode_change" ? goalFromModeData(entry.data) : undefined;
	if (goal === undefined) throw new Error("no host goal on the branch");
	return goal;
}

async function started(objective = "Ship the report") {
	const { session, afk } = await afkSession();
	await session.command("afk", objective);
	const token = afk.active(session.context());
	if (token === undefined) throw new Error("/afk did not start a segment");
	return { session, afk, token, goalId: hostGoal(session).id };
}

async function announceModes(session: HostSession): Promise<void> {
	const state = session.context().sessionModes?.getState();
	if (state === undefined) throw new Error("the session has no modes");
	await session.runner.emit({ type: "mode_changed", previous: state, state });
}

const PAUSED_REPORT = [
	"AFK goal ended: paused or interrupted.",
	"Objective: Ship the report",
	"Postponed questions (at the time each was first asked the user had not seen, answered or rejected it; the user may have asked or answered it normally since):",
	"- cache: Should the project keep the current cache setting? [Keep it | Change it]",
	"Questions decided by advisor discussion (conclusions only, not user answers or user authorization):",
	"- region: Should the project keep the current region setting? [EU | US]",
	"  Decision source: arbiter.",
	"  Ruling: EU",
].join("\n");

describe("/afk", () => {
	it("refuses an empty objective and a goal it did not create, without writing a marker or prompting", async () => {
		const { session, afk } = await afkSession();
		await session.command("afk", "   ");
		await session.goals.createGoal({ objective: "Host goal" });
		await session.command("afk", "Another goal");
		await session.command("afk", "Host goal");
		expect(session.notices).toEqual([
			{ level: "warning", text: "Usage: /afk <objective>" },
			{ level: "warning", text: "A goal is already active; drop it before setting a new objective." },
			{ level: "warning", text: "A goal already exists; /afk did not adopt it." },
		]);
		expect(session.customEntries(BEGIN)).toEqual([]);
		expect(session.prompts).toEqual([]);
		expect(afk.active(session.context())).toBeUndefined();
	});

	it("binds a begin marker to the goal the host created and prompts with the objective", async () => {
		const { session, afk } = await afkSession();
		await session.command("afk", "  Ship the report  ");
		const [begin, ...rest] = session.customEntries(BEGIN);
		const goal = hostGoal(session);
		expect(rest).toEqual([]);
		expect(goal).toMatchObject({ objective: "Ship the report", status: "active" });
		expect(begin?.type === "custom" ? begin.data : undefined).toEqual({ goalId: goal.id, objective: "Ship the report" });
		expect(afk.active(session.context())).toBe(`${goal.id}:${begin?.id}`);
		expect(session.prompts).toEqual(["Ship the report"]);
	});
});

describe("segment end", () => {
	it("records decisions only under the live token and reports them once when the goal pauses", async () => {
		const { session, afk, token, goalId } = await started();
		const ctx = session.context();
		afk.record(ctx, token, [asked("cache")], "defer", "Deferred until the user returns.");
		afk.record(ctx, token, [asked("region", ["EU", "US"])], "proxy", "Decision source: arbiter.\nRuling: EU");
		expect(() => afk.record(ctx, `${goalId}:stale`, [asked("other")], "defer", "stale")).toThrow("The AFK goal is no longer active");

		await session.pause();
		const ended = session.context();
		const [end] = session.customEntries(END);
		expect(dataOf(session.customEntries(END))).toEqual([{ goalId, reason: "paused", report: PAUSED_REPORT }]);
		expect(session.notices.at(-1)).toEqual({ level: "info", text: PAUSED_REPORT });
		expect(afk.active(ended)).toBeUndefined();
		expect(afk.deferred(ended, token, asked("cache"))).toBe(false);
		expect(() => afk.record(ended, token, [asked("late")], "defer", "late")).toThrow("The AFK goal is no longer active");

		await session.drop();
		expect(session.customEntries(END)).toHaveLength(1);
		expect(session.customEntries(DECISION)).toHaveLength(2);

		const next = await session.runner.emitBeforeAgentStart("continue", undefined, []);
		const report = { customType: REPORT, display: true, content: PAUSED_REPORT, details: { endEntryId: end?.id } };
		expect(next?.messages).toEqual([report]);
		session.sm.appendCustomMessageEntry(REPORT, PAUSED_REPORT, true, report.details);
		expect(await session.runner.emitBeforeAgentStart("continue", undefined, [])).toBeUndefined();
	});

	it("names the reason the host goal stopped being this segment's active goal", async () => {
		const transitions: readonly (readonly [string, (session: HostSession) => Promise<void>])[] = [
			["completed", (session) => session.complete()],
			["dropped", (session) => session.drop()],
			[
				"superseded",
				async (session) => {
					await session.goals.replaceGoal({ objective: "Another objective" });
				},
			],
			[
				"budget-limited",
				async (session) => {
					session.sm.appendModeChange("goal", { goal: { ...hostGoal(session), status: "budget-limited" } });
					await announceModes(session);
				},
			],
			[
				"completed",
				async (session) => {
					session.sm.appendCustomEntry("goal-completed", {});
					session.sm.appendModeChange("none");
					await announceModes(session);
				},
			],
			[
				"dropped",
				async (session) => {
					session.sm.appendModeChange("none");
					await announceModes(session);
				},
			],
		];
		for (const [reason, transition] of transitions) {
			const { session, afk, goalId } = await started();
			await transition(session);
			expect({ reason, ends: dataOf(session.customEntries(END)) }).toEqual({
				reason,
				ends: [expect.objectContaining({ goalId, reason })],
			});
			expect(afk.active(session.context())).toBeUndefined();
		}
	});
});

describe("deferred questions", () => {
	it("match a repeated question by exact id and the same option labels after folding", async () => {
		const { session, afk, token } = await started();
		const ctx = session.context();
		afk.record(ctx, token, [asked("cache", ["Keep it", "Change it"])], "defer", "Deferred.");
		afk.record(ctx, token, [asked("region", ["EU", "US"])], "proxy", "Decision source: arbiter.");
		const cases: readonly (readonly [AskQuestion, string, boolean])[] = [
			[asked("cache", ["  change   IT ", "keep it"]), token, true],
			[asked("cache", ["Ｋｅｅｐ ｉｔ", "Change it"]), token, true],
			[asked("cache", ["Keep it"]), token, false],
			[asked("cache", ["Keep it", "Change it", "Drop it"]), token, false],
			[asked("Cache", ["Keep it", "Change it"]), token, false],
			[asked("region", ["EU", "US"]), token, false],
			[asked("cache", ["Keep it", "Change it"]), `${token}:other`, false],
		];
		for (const [repeat, using, expected] of cases) {
			expect({
				id: repeat.id,
				labels: repeat.options.map((option) => option.label),
				using,
				deferred: afk.deferred(ctx, using, repeat),
			}).toEqual({
				id: repeat.id,
				labels: repeat.options.map((option) => option.label),
				using,
				deferred: expected,
			});
		}
	});
});

describe("branches and sessions", () => {
	it("keeps decisions on the branch that recorded them and ends nothing when leaving the segment", async () => {
		const { session, afk } = await afkSession();
		session.sm.appendMessage({ role: "user", content: "hello", attribution: "user", timestamp: Date.now() });
		const beforeGoal = session.sm.getBranch().at(-1)?.id ?? "";
		await session.command("afk", "Ship the report");
		const [begin] = session.customEntries(BEGIN);
		const token = afk.active(session.context()) ?? "";
		afk.record(session.context(), token, [asked("cache")], "defer", "Deferred.");
		expect(afk.deferred(session.context(), token, asked("cache"))).toBe(true);

		await session.branch(begin?.id ?? "");
		expect(afk.active(session.context())).toBe(token);
		expect(afk.deferred(session.context(), token, asked("cache"))).toBe(false);

		await session.branch(beforeGoal);
		expect(afk.active(session.context())).toBeUndefined();
		expect(() => afk.record(session.context(), token, [asked("cache")], "defer", "Deferred.")).toThrow("The AFK goal is no longer active");

		await session.switchSession();
		expect(afk.active(session.context())).toBeUndefined();
		expect(session.sm.getEntries()).toEqual([]);
		expect(session.notices).toEqual([]);
		expect(session.errors).toEqual([]);
	});

	it("announces an end whose report was never delivered again when the branch returns to it", async () => {
		const { session } = await started();
		await session.pause();
		const [end] = session.customEntries(END);
		const report = session.notices.at(-1)?.text;
		await session.branch(end?.id ?? "");
		expect(session.notices.filter((notice) => notice.text === report)).toHaveLength(2);

		session.sm.appendCustomMessageEntry(REPORT, report ?? "", true, { endEntryId: end?.id });
		await session.branch(session.sm.getBranch().at(-1)?.id ?? "");
		expect(session.notices.filter((notice) => notice.text === report)).toHaveLength(2);
	});
});
