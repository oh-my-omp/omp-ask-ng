import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { tr } from "../omomp-shared/i18n.ts";
import { errorText } from "./errors.ts";
import type { AskQuestion } from "./schema.ts";

export interface AfkGoal {
	active(ctx: ExtensionContext): string | undefined;
	deferred(ctx: ExtensionContext, token: string, question: AskQuestion): boolean;
	objective(ctx: ExtensionContext, token: string): string | undefined;
	record(ctx: ExtensionContext, token: string, questions: readonly AskQuestion[], kind: DecisionKind, summary: string): void;
}

const BEGIN = "omp-ask-ng:afk-begin";
const DECISION = "omp-ask-ng:afk-decision";
const END = "omp-ask-ng:afk-end";
const REPORT = "omp-ask-ng:afk-report";
const HOST_COMPLETED = "goal-completed";

const STATUSES = ["active", "paused", "budget-limited", "complete", "dropped"] as const;
type GoalStatus = (typeof STATUSES)[number];

type EndReason = "paused" | "budget-limited" | "completed" | "dropped" | "superseded";
const DECISION_KINDS = ["defer", "proxy", "solver", "subagent"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

interface HostGoal {
	readonly id: string;
	readonly objective: string;
	readonly status: GoalStatus;
}

type HostState = { readonly kind: "goal"; readonly goal: HostGoal } | { readonly kind: "none" };

interface BeginMarker {
	readonly goalId: string;
	readonly objective: string;
}

interface EndMarker {
	readonly goalId: string;
	readonly report: string;
}

interface StoredQuestion {
	readonly id: string;
	readonly question: string;
	readonly options: readonly string[];
}

interface Decision {
	readonly goalId: string;
	readonly kind: DecisionKind;
	readonly summary: string;
	readonly questions: readonly StoredQuestion[];
}

interface Segment {
	readonly begin: BeginMarker;
	readonly index: number;
	readonly entryId: string;
	readonly ended: boolean;
}

interface LiveSegment {
	readonly segment: Segment;
	readonly goal: HostGoal;
	readonly branch: readonly SessionEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function statusOf(value: unknown): GoalStatus | undefined {
	return STATUSES.find((status) => status === value);
}

function hostGoalOf(data: unknown): HostGoal | undefined {
	if (!isRecord(data) || !isRecord(data.goal)) return undefined;
	const { id, objective } = data.goal;
	const status = statusOf(data.goal.status);
	if (typeof id !== "string" || typeof objective !== "string" || status === undefined) return undefined;
	return { id, objective, status };
}

function hostStateOf(entry: SessionEntry): HostState | undefined {
	if (entry.type !== "mode_change") return undefined;
	if (entry.mode === "none") return { kind: "none" };
	if (entry.mode !== "goal" && entry.mode !== "goal_paused") return undefined;
	const goal = hostGoalOf(entry.data);
	return goal === undefined ? undefined : { kind: "goal", goal };
}

function lastHost(branch: readonly SessionEntry[]): HostState | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry === undefined || entry.type !== "mode_change") continue;
		return hostStateOf(entry);
	}
	return undefined;
}

function customData(entry: SessionEntry, customType: string): Record<string, unknown> | undefined {
	if (entry.type !== "custom" || entry.customType !== customType) return undefined;
	return isRecord(entry.data) ? entry.data : undefined;
}

function beginOf(entry: SessionEntry): BeginMarker | undefined {
	const data = customData(entry, BEGIN);
	if (data === undefined || typeof data.goalId !== "string" || typeof data.objective !== "string") return undefined;
	return { goalId: data.goalId, objective: data.objective };
}

function endOf(entry: SessionEntry): EndMarker | undefined {
	const data = customData(entry, END);
	if (data === undefined || typeof data.goalId !== "string" || typeof data.report !== "string") return undefined;
	return { goalId: data.goalId, report: data.report };
}

function storedQuestionOf(value: unknown): StoredQuestion | undefined {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.question !== "string" || !Array.isArray(value.options)) {
		return undefined;
	}
	const options: string[] = [];
	for (const option of value.options as readonly unknown[]) {
		if (typeof option !== "string") return undefined;
		options.push(option);
	}
	return { id: value.id, question: value.question, options };
}

function decisionOf(entry: SessionEntry): Decision | undefined {
	const data = customData(entry, DECISION);
	if (data === undefined || typeof data.goalId !== "string" || typeof data.summary !== "string" || !Array.isArray(data.questions)) {
		return undefined;
	}
	const kind = DECISION_KINDS.find((known) => known === data.kind);
	if (kind === undefined) return undefined;
	const questions: StoredQuestion[] = [];
	for (const value of data.questions as readonly unknown[]) {
		const question = storedQuestionOf(value);
		if (question === undefined) return undefined;
		questions.push(question);
	}
	return { goalId: data.goalId, kind, summary: data.summary, questions };
}

function reportedEndOf(entry: SessionEntry): string | undefined {
	if (entry.type !== "custom_message" || entry.customType !== REPORT || !isRecord(entry.details)) return undefined;
	return typeof entry.details.endEntryId === "string" ? entry.details.endEntryId : undefined;
}

function findSegment(branch: readonly SessionEntry[]): Segment | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		const begin = entry === undefined ? undefined : beginOf(entry);
		if (entry === undefined || begin === undefined) continue;
		const ended = branch.slice(index + 1).some((later) => endOf(later)?.goalId === begin.goalId);
		return { begin, index, entryId: entry.id, ended };
	}
	return undefined;
}

function liveSegment(ctx: ExtensionContext): LiveSegment | undefined {
	const modes = ctx.sessionModes;
	if (modes === undefined || ctx.agent.kind !== "main") return undefined;
	const branch = ctx.sessionManager.getBranch();
	const segment = findSegment(branch);
	if (segment === undefined || segment.ended) return undefined;
	const host = lastHost(branch);
	if (host?.kind !== "goal" || host.goal.id !== segment.begin.goalId || host.goal.status !== "active") return undefined;
	const state = modes.getState().goal;
	if (state.status !== "active" || state.objective !== host.goal.objective) return undefined;
	return { segment, goal: host.goal, branch };
}

function tokenOf(segment: Segment): string {
	return `${segment.begin.goalId}:${segment.entryId}`;
}

function decisionsOf(branch: readonly SessionEntry[], segment: Segment): readonly Decision[] {
	return branch.slice(segment.index + 1).flatMap((entry) => {
		const decision = decisionOf(entry);
		return decision !== undefined && decision.goalId === segment.begin.goalId ? [decision] : [];
	});
}

function fold(text: string): string {
	return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

function sameDecision(stored: StoredQuestion, id: string, labels: readonly string[]): boolean {
	if (stored.id !== id) return false;
	const left = stored.options.map(fold).sort();
	const right = labels.map(fold).sort();
	return left.length === right.length && left.every((label, index) => label === right[index]);
}

function statusReason(status: GoalStatus): EndReason | undefined {
	switch (status) {
		case "active":
			return undefined;
		case "paused":
			return "paused";
		case "budget-limited":
			return "budget-limited";
		case "complete":
			return "completed";
		case "dropped":
			return "dropped";
	}
}

function branchReason(branch: readonly SessionEntry[], segment: Segment): EndReason | undefined {
	const host = lastHost(branch);
	if (host === undefined) return undefined;
	if (host.kind === "none") {
		const completed = branch.slice(segment.index + 1).some((entry) => entry.type === "custom" && entry.customType === HOST_COMPLETED);
		return completed ? "completed" : "dropped";
	}
	if (host.goal.id !== segment.begin.goalId) return "superseded";
	return statusReason(host.goal.status);
}

function reasonText(reason: EndReason): string {
	switch (reason) {
		case "paused":
			return tr("paused or interrupted", "已暂停或被中断");
		case "budget-limited":
			return tr("stopped at its token budget", "已达到 token 预算而停止");
		case "completed":
			return tr("completed", "已完成");
		case "dropped":
			return tr("dropped", "已丢弃");
		case "superseded":
			return tr("replaced by another goal state", "已被其他目标状态取代");
	}
}

function questionLine(question: StoredQuestion): string {
	return `- ${question.id}: ${question.question.replace(/\s+/g, " ").trim()} [${question.options.join(" | ")}]`;
}

function answeredHeading(kind: Exclude<DecisionKind, "defer">): string {
	switch (kind) {
		case "proxy":
			return tr(
				"Questions decided by advisor discussion (conclusions only, not user answers or user authorization):",
				"由顾问讨论代答的问题（仅为讨论结论，不是用户回答，也不是用户授权）：",
			);
		case "solver":
			return tr(
				"Questions answered by the external AFK solver (its replies only, not user answers or user authorization):",
				"由外部 AFK 求解器答复的问题（仅为其答复，不是用户回答，也不是用户授权）：",
			);
		case "subagent":
			return tr(
				"Questions answered by the read-only AFK subagent (its replies only, not user answers or user authorization):",
				"由只读 AFK 子代理答复的问题（仅为其答复，不是用户回答，也不是用户授权）：",
			);
	}
}

function reportText(objective: string, reason: EndReason, decisions: readonly Decision[]): string {
	const deferred = decisions.filter((decision) => decision.kind === "defer").flatMap((decision) => decision.questions);
	const lines = [
		tr(`AFK goal ended: ${reasonText(reason)}.`, `AFK 目标结束：${reasonText(reason)}。`),
		tr(`Objective: ${objective}`, `目标：${objective}`),
	];
	if (decisions.length === 0) {
		lines.push(tr("No question was postponed or answered in the user's absence during this segment.", "本段没有被延后或代为答复的问题。"));
	}
	if (deferred.length > 0) {
		lines.push(
			tr(
				"Postponed questions (at the time each was first asked the user had not seen, answered or rejected it; the user may have asked or answered it normally since):",
				"已延后的问题（首次提问时用户未看到、未回答、也未拒绝；之后用户可能已再次提问或正常作答）：",
			),
			...deferred.map(questionLine),
		);
	}
	for (const kind of DECISION_KINDS) {
		if (kind === "defer") continue;
		const answered = decisions.filter((decision) => decision.kind === kind);
		if (answered.length === 0) continue;
		lines.push(answeredHeading(kind));
		for (const decision of answered) {
			lines.push(...decision.questions.map(questionLine), ...decision.summary.split("\n").map((line) => `  ${line}`));
		}
	}
	return lines.join("\n");
}

export function afkIntentSegment(ctx: ExtensionContext): { objective: string; entries: readonly SessionEntry[] } {
	const live = liveSegment(ctx);
	if (live === undefined) throw new Error(tr("No active AFK goal is bound to this branch", "当前分支没有绑定的活动 AFK 目标"));
	return { objective: live.goal.objective, entries: live.branch.slice(live.segment.index + 1) };
}

export function installAfkGoal(pi: ExtensionAPI): AfkGoal {
	function pendingReport(ctx: ExtensionContext) {
		const branch = ctx.sessionManager.getBranch();
		const pending: { id: string; report: string }[] = [];
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry === undefined) continue;
			if (reportedEndOf(entry) !== undefined) break;
			const end = endOf(entry);
			if (end !== undefined) pending.push({ id: entry.id, report: end.report });
		}
		const last = pending[0];
		if (last === undefined) return undefined;
		return {
			customType: REPORT,
			display: true,
			content: pending
				.reverse()
				.map((item) => item.report)
				.join("\n\n"),
			details: { endEntryId: last.id },
		};
	}

	function finalize(ctx: ExtensionContext, reason: EndReason): void {
		const branch = ctx.sessionManager.getBranch();
		const segment = findSegment(branch);
		if (segment === undefined || segment.ended) return;
		const report = reportText(segment.begin.objective, reason, decisionsOf(branch, segment));
		pi.appendEntry(END, { goalId: segment.begin.goalId, reason, report });
		ctx.ui.notify(report, "info");
		if (ctx.isIdle()) return;
		const message = pendingReport(ctx);
		if (message !== undefined) pi.sendMessage(message, { deliverAs: "aside" });
	}

	function reconcile(ctx: ExtensionContext): void {
		const branch = ctx.sessionManager.getBranch();
		const segment = findSegment(branch);
		if (segment !== undefined && !segment.ended) {
			const reason = branchReason(branch, segment);
			if (reason !== undefined) finalize(ctx, reason);
		}
	}

	function freshGoal(before: readonly SessionEntry[], after: readonly SessionEntry[], objective: string): HostGoal | undefined {
		if (after.length <= before.length || !before.every((entry, index) => after[index]?.id === entry.id)) return undefined;
		const host = lastHost(after.slice(before.length));
		if (host?.kind !== "goal" || host.goal.status !== "active" || host.goal.objective !== objective) return undefined;
		return host.goal;
	}

	async function start(ctx: ExtensionCommandContext, args: string): Promise<void> {
		const modes = ctx.sessionModes;
		if (modes === undefined || ctx.agent.kind !== "main") {
			ctx.ui.notify(tr("/afk needs the interactive main session.", "/afk 只能在交互式主会话中使用。"), "warning");
			return;
		}
		const objective = args.trim();
		if (objective.length === 0) {
			ctx.ui.notify(tr("Usage: /afk <objective>", "用法：/afk <目标>"), "warning");
			return;
		}
		const manager = ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const before = manager.getBranch();
		const entered = await modes.set({ mode: "goal", action: "enter", objective });
		if (!entered.ok) {
			ctx.ui.notify(entered.message, "warning");
			return;
		}
		if (!entered.changed) {
			ctx.ui.notify(tr("A goal already exists; /afk did not adopt it.", "已有目标；/afk 没有接管它。"), "warning");
			return;
		}
		const bound =
			manager.getSessionId() === sessionId && entered.state.goal.status === "active" && entered.state.goal.objective === objective
				? freshGoal(before, manager.getBranch(), objective)
				: undefined;
		if (bound === undefined) {
			ctx.ui.notify(
				tr(
					"/afk could not confirm the new goal on this session and branch; it sent no prompt and left the host goal as it is.",
					"/afk 无法在当前会话与分支上确认新目标；没有发出提示，宿主目标保持原状。",
				),
				"error",
			);
			return;
		}
		pi.appendEntry(BEGIN, { goalId: bound.id, objective: bound.objective });
		pi.sendUserMessage(bound.objective).catch((error: unknown) => {
			ctx.ui.notify(tr(`/afk could not send the first prompt: ${errorText(error)}`, `/afk 无法发出首轮提示：${errorText(error)}`), "error");
		});
	}

	pi.registerCommand("afk", {
		description: tr(
			"Start a goal whose ask questions go to the AFK solver, a read-only subagent, a postponement or advisor discussion",
			"启动目标；期间的提问交给 AFK 求解器、只读子代理、延后或顾问讨论",
		),
		handler: (args, ctx) => start(ctx, args),
	});

	pi.on("goal_updated", (event, ctx) => {
		const goal = event.goal;
		if (goal !== null) {
			const segment = findSegment(ctx.sessionManager.getBranch());
			const reason = statusReason(goal.status);
			if (segment !== undefined && !segment.ended && segment.begin.goalId === goal.id && reason !== undefined) finalize(ctx, reason);
		}
		reconcile(ctx);
	});
	function restoreReports(_event: unknown, ctx: ExtensionContext): void {
		const report = pendingReport(ctx);
		if (report !== undefined) ctx.ui.notify(report.content, "info");
		reconcile(ctx);
	}
	pi.on("session_start", restoreReports);
	pi.on("session_switch", restoreReports);
	pi.on("session_branch", restoreReports);
	pi.on("session_tree", restoreReports);
	pi.on("mode_changed", (_event, ctx) => reconcile(ctx));
	pi.on("before_agent_start", (_event, ctx) => {
		const message = pendingReport(ctx);
		if (message !== undefined) return { message };
	});

	return {
		active(ctx) {
			const live = liveSegment(ctx);
			return live === undefined ? undefined : tokenOf(live.segment);
		},
		deferred(ctx, token, question) {
			const live = liveSegment(ctx);
			if (live === undefined || tokenOf(live.segment) !== token) return false;
			const labels = question.options.map((option) => option.label);
			return decisionsOf(live.branch, live.segment).some(
				(decision) => decision.kind === "defer" && decision.questions.some((stored) => sameDecision(stored, question.id, labels)),
			);
		},
		objective(ctx, token) {
			const live = liveSegment(ctx);
			return live === undefined || tokenOf(live.segment) !== token ? undefined : live.goal.objective;
		},
		record(ctx, token, questions, kind, summary) {
			const live = liveSegment(ctx);
			if (live === undefined || tokenOf(live.segment) !== token) {
				throw new Error(tr("The AFK goal is no longer active", "AFK 目标已不再活跃"));
			}
			pi.appendEntry(DECISION, {
				goalId: live.segment.begin.goalId,
				kind,
				summary,
				questions: questions.map((question) => ({
					id: question.id,
					question: question.question,
					options: question.options.map((option) => option.label),
				})),
			});
		},
	};
}
