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
import { type AfkGoal, installAfkGoal } from "./src/afk-goal.ts";
import { AfkHumanRequired, type Discussion, proxyAsk } from "./src/afk-proxy.ts";
import { resolveEvidence } from "./src/brief.ts";
import { resolveDemos } from "./src/demo.ts";
import { DESCRIPTION, docTopics, registerAskTopics } from "./src/description.ts";
import { errorText } from "./src/errors.ts";
import { compileForm } from "./src/form.ts";
import { type Gate, gateUnlessRetry, type NoulJudge, readabilityGate } from "./src/readability.ts";
import { renderAskResult } from "./src/render.ts";
import { type AskDetails, answeredResult, automaticResult, labelMap, rejectedResult } from "./src/result.ts";
import { type AskParamsWire, type AskQuestion, parametersSchema, parseParams } from "./src/schema.ts";
import { readAfkPolicy, readReadabilityJudge } from "./src/settings.ts";
import { withSkillAskRule } from "./src/skill-prompt.ts";
import { ensureTernPlugin, ternNotice } from "./src/tern-setup.ts";

export interface AskBackends extends Discussion {
	judge(ctx: ExtensionContext): NoulJudge | undefined;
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

const SESSION_BACKENDS: AskBackends = { judge: sessionJudge, openAdvisor, openArbiter: sessionArbiter };

function screen(
	backends: AskBackends,
	ctx: ExtensionContext,
	questions: readonly AskQuestion[],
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
		return judge === undefined ? { kind: "pass" } : readabilityGate(judge, questions, signal, warn);
	});
}

function deferredText(questions: readonly AskQuestion[]): string {
	return `AFK: The user has not seen or rejected these questions: ${questions.map((q) => q.id).join(", ")}. Do independent work first. If a decision is necessary, ask it again with the same decision id and options to open the user form. No answer or permission was given.`;
}

async function ask(
	backends: AskBackends,
	afk: AfkGoal,
	ctx: ExtensionContext,
	params: AskParamsWire,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const steering = ctx.toolContext?.toolCall?.steeringSignal;
	if (steering === undefined || afk.active(ctx) === undefined) return routeAsk(backends, afk, ctx, params, signal, onUpdate);
	const user = new AbortController();
	const onSteer = () => {
		if (steering.reason === "user") user.abort(new ToolAbortError("Ask interrupted by message"));
	};
	if (steering.aborted) onSteer();
	else steering.addEventListener("abort", onSteer, { once: true });
	try {
		const until = signal ? AbortSignal.any([signal, user.signal]) : user.signal;
		until.throwIfAborted();
		return await routeAsk(backends, afk, ctx, params, until, onUpdate);
	} finally {
		steering.removeEventListener("abort", onSteer);
	}
}

async function routeAsk(
	backends: AskBackends,
	afk: AfkGoal,
	ctx: ExtensionContext,
	params: AskParamsWire,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AskDetails> | undefined,
): Promise<AgentToolResult<AskDetails>> {
	const checked = parseParams(params);
	if (!checked.ok) return rejectedResult(checked.problems);
	const questions = checked.questions;
	const invoke = ctx.invokeTool;
	if (invoke === undefined) return rejectedResult(["ask needs an interactive session, and this session cannot prompt the user"]);

	const gate = await screen(backends, ctx, questions, signal);
	switch (gate.kind) {
		case "pass":
			break;
		case "reject":
			return rejectedResult(gate.problems);
		case "cancelled":
			throw new ToolAbortError("Ask input was cancelled");
	}

	let humanQuestions = questions;
	let postponed: readonly AskQuestion[] = [];
	const token = afk.active(ctx);
	if (token !== undefined) {
		const policy = await readAfkPolicy(ctx);
		signal?.throwIfAborted();
		if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal is no longer active");
		if (policy === "defer") {
			const repeated: AskQuestion[] = [];
			const first: AskQuestion[] = [];
			for (const question of questions) (afk.deferred(ctx, token, question) ? repeated : first).push(question);
			if (first.length > 0) {
				afk.record(ctx, token, first, "defer", "");
				if (repeated.length === 0) return automaticResult("defer", deferredText(first));
				humanQuestions = repeated;
				postponed = first;
			}
		}
		if (policy === "proxy") {
			try {
				const text = await proxyAsk(ctx, backends, questions, signal);
				signal?.throwIfAborted();
				if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal ended during discussion");
				afk.record(ctx, token, questions, "proxy", text);
				return automaticResult("proxy", text);
			} catch (error) {
				signal?.throwIfAborted();
				if (!(error instanceof AfkHumanRequired)) throw error;
				if (afk.active(ctx) !== token) throw new ToolAbortError("AFK goal ended during discussion");
				ctx.ui.notify(tr("This decision needs your input.", "这个决定需要你本人回答。"), "info");
			}
		}
	}

	const [evidence, demos] = await Promise.all([
		Promise.all(humanQuestions.map((question) => resolveEvidence(question.brief.evidence, ctx.cwd))),
		Promise.all(humanQuestions.map((question) => resolveDemos(question, ctx.cwd))),
	]);
	const html = compileForm(humanQuestions, evidence, demos);
	const result = await invoke<AskToolDetails>({ html }, { signal, onUpdate });
	const human = answeredResult(humanQuestions, labelMap(html), result);
	if (postponed.length === 0) return human;
	return { ...human, content: [...human.content, { type: "text", text: deferredText(postponed) }] };
}

export function installAsk(pi: ExtensionAPI, backends: AskBackends): void {
	registerAskTopics();
	const afk = installAfkGoal(pi);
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
		execute: (_toolCallId, params, signal, onUpdate, ctx) => ask(backends, afk, ctx, params, signal, onUpdate),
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
