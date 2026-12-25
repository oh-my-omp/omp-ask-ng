import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { AskToolDetails, ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { journalJudgmentUsage, resolveJudge, sharedJudgmentCache } from "@oh-my-pi/pi-coding-agent/judgment";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type {} from "@oh-my-pi/pi-coding-agent/tools/context";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { tr } from "./omomp-shared/i18n.ts";
import { omompTool } from "./omomp-shared/tool-entry.ts";
import { openAdvisor } from "./src/afk-advisor.ts";
import { sessionArbiter } from "./src/afk-arbiter.ts";
import { type ForcedSolver, type ForcedSolverState, installForcedSolver } from "./src/afk-forced.ts";
import { type AfkGoal, installAfkGoal } from "./src/afk-goal.ts";
import { type AskBundle, loadAskBundle, renderAskPrompt } from "./src/afk-prompt.ts";
import { AfkHumanRequired, type Discussion, proxyAsk } from "./src/afk-proxy.ts";
import { type AwayPolicy, type Route, routeOf } from "./src/afk-route.ts";
import { solveAsk, solverLabel } from "./src/afk-solver.ts";
import { subagentAnswer } from "./src/afk-subagent.ts";
import type { ResolvedEvidence } from "./src/brief.ts";
import { DESCRIPTION, docTopics, registerAskTopics } from "./src/description.ts";
import { errorText } from "./src/errors.ts";
import { compileForm, ruleFieldMap } from "./src/form.ts";
import { type Gate, gateUnlessRetry, type NoulJudge, readabilityGate } from "./src/readability.ts";
import { renderAskResult } from "./src/render.ts";
import {
	type AskDetails,
	answeredResult,
	automaticError,
	automaticResult,
	extractRuleSelections,
	labelMap,
	rejectedResult,
} from "./src/result.ts";
import { createHostRuleEnvironment, type RulePromotionSeed, type RuleSessionEnvironment } from "./src/rule-agent.ts";
import { RuleReviewManager } from "./src/rule-review.ts";
import { renderRuleReviewCard } from "./src/rule-review-ui.ts";
import { type AskParamsWire, type AskQuestion, parametersSchema, parseParams } from "./src/schema.ts";
import { readReadabilityJudge } from "./src/settings.ts";
import { withSkillAskRule } from "./src/skill-prompt.ts";
import { ensureTernPlugin, isTernRuleEligible, ternNotice } from "./src/tern-setup.ts";

export interface AskBackends extends Discussion {
	judge(ctx: ExtensionContext): NoulJudge | undefined;
	subagent(ctx: ExtensionContext, prompt: string, signal: AbortSignal | undefined): Promise<string>;
	rulePromotionEnabled?(ctx: ExtensionContext): Promise<boolean> | boolean;
	ruleEnvironment?(ctx: ExtensionContext): RuleSessionEnvironment | undefined;
}

function sessionJudge(ctx: ExtensionContext): NoulJudge | undefined {
	const session = AgentRegistry.global()
		.list()
		.find((ref) => ref.session != null && isLocalAgentSession(ref.session) && ref.session.sessionManager === ctx.sessionManager)?.session;
	if (session == null || !isLocalAgentSession(session)) return undefined;
	const chain = resolveJudge({
		settings: session.settings,
		registry: session.modelRegistry,
		sessionModel: session.model,
		sessionId: session.sessionId,
		metadataResolver: (provider) => session.agent.metadataForProvider(provider),
		purpose: "ask-readability",
		onUsage: journalJudgmentUsage(session.sessionManager),
		telemetry: session.agent.telemetry,
		cache: sharedJudgmentCache(),
		costGate: session.costGate,
	});
	return chain.primaryModel() === undefined ? undefined : chain;
}

async function defaultRulePromotionEnabled(ctx: ExtensionContext): Promise<boolean> {
	if (ctx.agent.kind !== "main" || !ctx.hasUI) return false;
	return isTernRuleEligible(await ensureTernPlugin());
}

const SESSION_BACKENDS: AskBackends = {
	judge: sessionJudge,
	openAdvisor,
	openArbiter: sessionArbiter,
	subagent: subagentAnswer,
	rulePromotionEnabled: defaultRulePromotionEnabled,
	ruleEnvironment: createHostRuleEnvironment,
};

function screen(
	backends: AskBackends,
	ctx: ExtensionContext,
	questions: readonly AskQuestion[],
	evidence: readonly (readonly ResolvedEvidence[])[],
	signal: AbortSignal | undefined,
): Promise<Gate> {
	return gateUnlessRetry(ctx.sessionManager.getBranch(), async () => {
		const warn = (message: string) => ctx.ui.notify?.(`ask-ng: ${message}`, "warning");
		let enabled: boolean;
		try {
			enabled = await readReadabilityJudge(ctx);
		} catch (error) {
			warn(errorText(error));
			return { kind: "pass" };
		}
		if (!enabled) return { kind: "pass" };
		const judge = backends.judge(ctx);
		return judge === undefined ? { kind: "pass" } : readabilityGate(judge, questions, evidence, signal, warn);
	});
}

const NOT_ANSWERED = "No answer or permission was given. Record this as a blocker and continue with other reachable work.";

function notAnswered(headline: string, reason: string | undefined): string {
	return reason === undefined ? `${headline} ${NOT_ANSWERED}` : `${headline} ${NOT_ANSWERED}\n\nReason: ${reason}`;
}

type SolverRoute = Extract<Route, { kind: "solver" }>;

function automaticText(header: string, answer: string): string {
	return `${header} The user did not answer; this reply is not the user's answer and grants no permission. Record each question it declines as a blocker and continue with other reachable work.\n\n${answer}`;
}

async function solverAsk(
	afk: AfkGoal,
	ctx: ExtensionContext,
	route: SolverRoute,
	askId: string,
	bundle: AskBundle,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const label = solverLabel(route.endpoint.base);
	const objective = route.goal === undefined ? undefined : afk.objective(ctx, route.goal);
	const prompt = await renderAskPrompt(bundle, { cwd: ctx.cwd, objective });
	const solved = await solveAsk(
		route.endpoint,
		{ sessionId: ctx.sessionManager.getSessionId(), askId, cwd: ctx.cwd, objective, prompt },
		{ signal, onStatus: (message) => onUpdate?.(automaticResult("solver", `AFK solver ${label}: ${message}`)) },
	);
	switch (solved.kind) {
		case "answered":
			if (route.goal !== undefined && afk.active(ctx) === route.goal)
				afk.record(ctx, route.goal, bundle.questions, "solver", solved.answer);
			return automaticResult("solver", automaticText(`AFK solver answer from ${label}.`, solved.answer));
		case "cancelled":
			return automaticError("solver", notAnswered(`The AFK solver ${label} cancelled this ask.`, solved.reason));
		case "failed":
			return automaticError("solver", notAnswered(`The AFK solver ${label} failed.`, solved.error));
	}
}

async function subagentAsk(
	backends: AskBackends,
	afk: AfkGoal,
	ctx: ExtensionContext,
	goal: string,
	bundle: AskBundle,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const prompt = await renderAskPrompt(bundle, { cwd: ctx.cwd, objective: afk.objective(ctx, goal) });
	let answer: string;
	try {
		answer = await backends.subagent(ctx, prompt, signal);
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof ToolAbortError) throw error;
		return automaticError("subagent", notAnswered("The read-only AFK subagent failed.", errorText(error)));
	}
	if (afk.active(ctx) !== goal) throw new ToolAbortError("AFK goal ended while the subagent was answering");
	afk.record(ctx, goal, bundle.questions, "subagent", answer);
	return automaticResult("subagent", automaticText("AFK read-only subagent reply.", answer));
}

function deferredText(questions: readonly AskQuestion[]): string {
	return `AFK: The user has not seen or rejected these questions: ${questions.map((q) => q.id).join(", ")}. Do independent work first. If a decision is necessary, ask it again with the same decision id and options to open the user form. No answer or permission was given.`;
}

const RULE_REVIEW_WIDGET_KEY = "omp-ask-ng.rules";

interface RuleReviewController {
	enqueue(ctx: ExtensionContext, seeds: readonly RulePromotionSeed[], env: RuleSessionEnvironment): void;
	dispose(): Promise<void>;
}

function createRuleReviewController(): RuleReviewController {
	let ui: ExtensionContext["ui"] | undefined;
	let manager: RuleReviewManager | undefined;
	const ensureManager = (): RuleReviewManager => {
		if (manager !== undefined) return manager;
		const created = new RuleReviewManager({
			mount: () => {
				ui?.setWidget(RULE_REVIEW_WIDGET_KEY, () => renderRuleReviewCard(created), { placement: "aboveEditor" });
			},
			unmount: () => {
				ui?.setWidget(RULE_REVIEW_WIDGET_KEY, undefined);
			},
			notify: (message, level) => ui?.notify(message, level),
		});
		manager = created;
		return created;
	};
	return {
		enqueue(ctx, seeds, env) {
			ui = ctx.ui;
			ensureManager().enqueue(seeds, env);
		},
		async dispose() {
			if (manager !== undefined) await manager.disposeAll();
		},
	};
}

interface Routing {
	readonly backends: AskBackends;
	readonly afk: AfkGoal;
	readonly forced: ForcedSolverState;
	readonly rules: RuleReviewController;
	nextRuleSeq(): number;
}

async function ask(
	routing: Routing,
	ctx: ExtensionContext,
	askId: string,
	params: AskParamsWire,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const steering = ctx.toolContext?.toolCall?.steeringSignal;
	const forced = await routing.forced.current();
	const unattended = forced.kind === "ready" || routing.afk.active(ctx) !== undefined;
	if (steering === undefined || !unattended) return routeAsk(routing, forced, ctx, askId, params, signal, onUpdate);
	const user = new AbortController();
	const onSteer = () => {
		if (steering.reason === "user") user.abort(new ToolAbortError("Ask interrupted by message"));
	};
	if (steering.aborted) onSteer();
	else steering.addEventListener("abort", onSteer, { once: true });
	try {
		const until = signal ? AbortSignal.any([signal, user.signal]) : user.signal;
		until.throwIfAborted();
		return await routeAsk(routing, forced, ctx, askId, params, until, onUpdate);
	} finally {
		steering.removeEventListener("abort", onSteer);
	}
}

function sliceBundle(bundle: AskBundle, indices: readonly number[]): AskBundle {
	return {
		questions: indices.flatMap((index) => {
			const question = bundle.questions[index];
			return question === undefined ? [] : [question];
		}),
		evidence: indices.map((index) => bundle.evidence[index] ?? []),
		demos: indices.map((index) => bundle.demos[index] ?? { options: [] }),
	};
}

async function routeAsk(
	routing: Routing,
	forced: ForcedSolver,
	ctx: ExtensionContext,
	askId: string,
	params: AskParamsWire,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const { backends, afk } = routing;
	const checked = parseParams(params);
	if (!checked.ok) return rejectedResult(checked.problems);
	const questions = checked.questions;
	const route = await routeOf(forced, afk.active(ctx), ctx);
	signal?.throwIfAborted();
	if (route.kind === "refused") {
		return automaticError("solver", notAnswered("This ask was not sent to an AFK solver.", route.message));
	}
	if ((route.kind === "human" || route.kind === "away") && ctx.invokeTool === undefined) {
		return rejectedResult(["ask needs an interactive session, and this session cannot prompt the user"]);
	}
	if (route.kind === "subagent" && afk.active(ctx) !== route.goal) {
		throw new ToolAbortError("AFK goal is no longer active");
	}
	const bundle = await loadAskBundle(questions, ctx.cwd);
	signal?.throwIfAborted();
	const gate = await screen(backends, ctx, questions, bundle.evidence, signal);
	switch (gate.kind) {
		case "pass":
			break;
		case "reject":
			return rejectedResult(gate.problems);
		case "cancelled":
			if (signal?.reason instanceof ToolAbortError) throw signal.reason;
			throw new ToolAbortError("Ask input was cancelled");
	}
	signal?.throwIfAborted();
	switch (route.kind) {
		case "solver":
			return solverAsk(afk, ctx, route, askId, bundle, signal, onUpdate);
		case "subagent":
			if (afk.active(ctx) !== route.goal) throw new ToolAbortError("AFK goal is no longer active");
			return subagentAsk(backends, afk, ctx, route.goal, bundle, signal);
		case "away":
			return humanAsk(routing, ctx, bundle, route.away, signal, onUpdate);
		case "human":
			return humanAsk(routing, ctx, bundle, undefined, signal, onUpdate);
	}
}

function buildPromotionSeeds(
	routing: Routing,
	bundle: AskBundle,
	selectedIds: readonly string[],
	details: AskToolDetails | undefined,
): RulePromotionSeed[] {
	const selectedSet = new Set(selectedIds);
	const answerByName = new Map((details?.answers ?? []).map((entry) => [entry.name, entry.answer]));
	const notesByName = new Map<string, { readonly option: string; readonly text: string }[]>();
	for (const note of details?.notes ?? []) {
		const bucket = notesByName.get(note.name) ?? [];
		bucket.push({ option: note.option, text: note.text });
		notesByName.set(note.name, bucket);
	}
	const seeds: RulePromotionSeed[] = [];
	for (const [index, question] of bundle.questions.entries()) {
		if (!selectedSet.has(question.id)) continue;
		seeds.push({
			id: `rule-${routing.nextRuleSeq()}`,
			question,
			evidence: bundle.evidence[index] ?? [],
			userAnswer: answerByName.get(question.id)?.trim() || "(no answer)",
			notes: notesByName.get(question.id) ?? [],
		});
	}
	return seeds;
}

async function humanAsk(
	routing: Routing,
	ctx: ExtensionContext,
	bundle: AskBundle,
	away: AwayPolicy | undefined,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const { backends, afk } = routing;
	const invoke = ctx.invokeTool;
	if (invoke === undefined) return rejectedResult(["ask needs an interactive session, and this session cannot prompt the user"]);

	let humanBundle = bundle;
	let postponed: readonly AskQuestion[] = [];
	if (away !== undefined) {
		const token = away.goal;
		signal?.throwIfAborted();
		if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal is no longer active");
		switch (away.policy) {
			case "defer": {
				const repeatedIndices: number[] = [];
				const first: AskQuestion[] = [];
				bundle.questions.forEach((question, index) => {
					if (afk.deferred(ctx, token, question)) repeatedIndices.push(index);
					else first.push(question);
				});
				if (first.length > 0) {
					afk.record(ctx, token, first, "defer", "");
					if (repeatedIndices.length === 0) return automaticResult("defer", deferredText(first));
					humanBundle = sliceBundle(bundle, repeatedIndices);
					postponed = first;
				}
				break;
			}
			case "proxy":
				try {
					const text = await proxyAsk(ctx, backends, bundle.questions, signal);
					signal?.throwIfAborted();
					if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal ended during discussion");
					afk.record(ctx, token, bundle.questions, "proxy", text);
					return automaticResult("proxy", text);
				} catch (error) {
					signal?.throwIfAborted();
					if (!(error instanceof AfkHumanRequired)) throw error;
					if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal ended during discussion");
					ctx.ui.notify(tr("This decision needs your input.", "这个决定需要你本人回答。"), "info");
				}
				break;
		}
	}

	const includeRuleOption = backends.rulePromotionEnabled === undefined ? false : await backends.rulePromotionEnabled(ctx);
	signal?.throwIfAborted();
	const html = compileForm(humanBundle.questions, humanBundle.evidence, humanBundle.demos, { includeRuleOption });
	const ruleFields = includeRuleOption ? ruleFieldMap(humanBundle.questions) : new Map<string, string>();
	const result = await invoke<AskToolDetails>({ html }, { signal, onUpdate });
	const labels = labelMap(html);
	const { selectedIds, cleaned } = extractRuleSelections(humanBundle.questions, labels, result, ruleFields);
	const human = answeredResult(humanBundle.questions, labels, cleaned);
	if (selectedIds.length > 0) {
		const env = backends.ruleEnvironment?.(ctx);
		if (env !== undefined) {
			routing.rules.enqueue(ctx, buildPromotionSeeds(routing, humanBundle, selectedIds, human.details), env);
		} else {
			ctx.ui.notify(tr("ask-ng: rule promotion requires an active local session.", "ask-ng: 规则提升需要本地主会话环境。"), "warning");
		}
	}
	if (postponed.length === 0) return human;
	return { ...human, content: [...human.content, { type: "text", text: deferredText(postponed) }] };
}

export function installAsk(pi: ExtensionAPI, backends: AskBackends): void {
	registerAskTopics();
	let ruleSeq = 0;
	const rules = createRuleReviewController();
	const routing: Routing = {
		backends,
		afk: installAfkGoal(pi),
		forced: installForcedSolver(pi),
		rules,
		nextRuleSeq: () => ++ruleSeq,
	};
	pi.on("session_switch", async () => {
		await rules.dispose();
	});
	pi.on("session_shutdown", async () => {
		await rules.dispose();
	});
	const tool = {
		name: "ask",
		label: tr("Ask", "询问"),
		description: DESCRIPTION,
		docTopics,
		parameters: parametersSchema,
		approval: "read",
		concurrency: "exclusive",
		strict: true,
		loadMode: "essential",
		execute: (toolCallId, params, signal, onUpdate, ctx) => ask(routing, ctx, toolCallId, params, signal, onUpdate),
		renderResult: (result, options, _theme, args) => renderAskResult(result, options, args),
		mergeCallAndResult: true,
	} satisfies ToolDefinition<typeof parametersSchema, AskDetails> & {
		docTopics(): Readonly<Record<string, string>>;
		concurrency: "exclusive";
		mergeCallAndResult: true;
	};
	pi.registerTool(omompTool(tool));
	// CACHE-PREFIX-EXEMPT(context-mutation): appends the fixed SKILL_ASK_RULE once to each user skill prompt, so every request carries the same bytes
	pi.on("context", (event) => {
		if (!pi.getActiveTools().includes("ask")) return undefined;
		const messages = withSkillAskRule(event.messages);
		return messages === undefined ? undefined : { messages };
	});
}

export default function askNg(pi: ExtensionAPI): void {
	installAsk(pi, SESSION_BACKENDS);
	const tern = ensureTernPlugin();
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const notice = ternNotice(await tern);
		if (notice !== null) ctx.ui.notify(notice.text, notice.level);
	});
}
