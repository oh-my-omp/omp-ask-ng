import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { AgentTool, AgentToolContext, AgentToolResult, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type AskToolDetails, type GoalModeState, GoalRuntime, goalFromModeData } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionActions,
	ExtensionAgentIdentity,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionFactory,
	ExtensionSessionModes,
	SessionModeRequest,
	SessionModeResult,
	SessionModeState,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { wrapRegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { normalizeCustomMessagePayload } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { formAnswers, type HtmlFormData } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { AskDetails } from "../src/result.ts";
import type { AskParamsWire } from "../src/schema.ts";

export const PLUGIN = "omp-ask-ng";

const FORM_PARAMS = Type.Object({ html: Type.String() });

export type Notice = { readonly level: string; readonly text: string };

export type Sent = { readonly customType: string; readonly content: string; readonly deliverAs: string | undefined };

export type HumanForm = { readonly ids: readonly string[]; readonly html: string };

export type AskOutcome =
	| { readonly kind: "result"; readonly result: AgentToolResult<AskDetails>; readonly appended: readonly SessionEntry[] }
	| { readonly kind: "thrown"; readonly error: unknown; readonly appended: readonly SessionEntry[] };

export type AskCall = {
	readonly steering?: AbortSignal;
	readonly signal?: AbortSignal;
	readonly choose?: HtmlFormData;
};

export type Settings = { readonly "afk.askPolicy"?: string; readonly "readability.judge"?: boolean };

export interface HostSession {
	readonly cwd: string;
	readonly sm: SessionManager;
	readonly runner: ExtensionRunner;
	readonly goals: GoalRuntime;
	readonly notices: Notice[];
	readonly sent: Sent[];
	readonly prompts: string[];
	readonly forms: HumanForm[];
	readonly errors: string[];
	readonly widgets: Map<string, unknown>;
	context(): ExtensionContext;
	command(name: string, args: string): Promise<void>;
	ask(params: AskParamsWire, call?: AskCall): Promise<AskOutcome>;
	pause(): Promise<void>;
	drop(): Promise<void>;
	complete(): Promise<void>;
	branch(entryId: string): Promise<void>;
	switchSession(): Promise<void>;
	customEntries(customType: string): SessionEntry[];
}

const INACTIVE: SessionModeState = {
	plan: { status: "inactive" },
	vibe: { status: "inactive" },
	goal: { status: "inactive" },
	loop: { status: "inactive" },
	precise: { status: "inactive" },
};

function modeState(state: GoalModeState | undefined): SessionModeState {
	if (state === undefined) return INACTIVE;
	const { objective, tokenBudget } = state.goal;
	if (state.enabled || state.mode === "exiting") return { ...INACTIVE, goal: { status: "active", objective, tokenBudget } };
	if (state.goal.status === "paused") return { ...INACTIVE, goal: { status: "paused", objective, tokenBudget } };
	return INACTIVE;
}

function restoredGoal(branch: readonly SessionEntry[]): GoalModeState | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "mode_change") continue;
		if (entry.mode !== "goal" && entry.mode !== "goal_paused") return undefined;
		const goal = goalFromModeData(entry.data);
		if (goal === undefined) return undefined;
		return { enabled: entry.mode === "goal" && goal.status === "active", mode: "active", goal };
	}
	return undefined;
}

function textOf(content: string | readonly { readonly type: string; readonly text?: string }[] | undefined): string {
	if (content === undefined) return "";
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])).join("\n");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function scratchDir(prefix: string): Promise<string> {
	return realpath(await mkdtemp(path.join(tmpdir(), prefix)));
}

export async function openSession(
	extensions: readonly ExtensionFactory[],
	settings: Settings = {},
	agent?: ExtensionAgentIdentity,
): Promise<HostSession> {
	const cwd = await scratchDir("omp-ask-ng-host-");
	await mkdir(path.join(cwd, ".omp"));
	await writeFile(path.join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { [PLUGIN]: settings } }));
	const agentDir = path.join(cwd, ".agent");
	await mkdir(agentDir);
	const registry = new ModelRegistry(await AuthStorage.create(path.join(agentDir, "agent.db")), path.join(agentDir, "models.yml"));
	const sm = SessionManager.inMemory(cwd);
	const notices: Notice[] = [];
	const sent: Sent[] = [];
	const prompts: string[] = [];
	const forms: HumanForm[] = [];
	const errors: string[] = [];
	const widgets = new Map<string, unknown>();
	let idle = true;
	let goalState: GoalModeState | undefined;
	let reported = JSON.stringify(INACTIVE);
	let choose: HtmlFormData | undefined;

	const runtime = new ExtensionRuntime();
	const loaded = await Promise.all(
		extensions.map((factory, index) =>
			loadExtensionFromFactory(factory, cwd, new EventBus(), runtime, index === 0 ? PLUGIN : `probe-${index}`),
		),
	);
	const runner = new ExtensionRunner(loaded, runtime, cwd, sm, registry, undefined, undefined, undefined, undefined, agent);
	runner.onError((error) => {
		errors.push(`${error.event}: ${error.error}`);
	});

	const notifyModes = async (): Promise<void> => {
		const state = modeState(goalState);
		const key = JSON.stringify(state);
		if (key === reported) return;
		const previous: SessionModeState = JSON.parse(reported);
		reported = key;
		await runner.emit({ type: "mode_changed", previous, state });
	};

	const goals = new GoalRuntime({
		getState: () => goalState,
		setState: (state) => {
			goalState = state;
		},
		getCurrentUsage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
		emit: async (event) => {
			if (event.type === "goal_updated") await runner.emit({ type: "goal_updated", goal: event.goal, state: event.state });
		},
		persist: (mode, state) => {
			if (mode === "none") sm.appendModeChange("none");
			else if (state !== undefined) sm.appendModeChange(mode, { goal: state.goal });
		},
		sendHiddenMessage: async () => {},
	});

	const setMode = async (request: SessionModeRequest): Promise<SessionModeResult> => {
		const before = modeState(goalState);
		if (request.mode !== "goal" || request.action !== "enter") {
			return { ok: false, code: "invalid_request", message: "only goal entry is wired", state: before };
		}
		if (before.goal.status === "active") {
			if (goalState?.goal.objective === request.objective.trim()) return { ok: true, changed: false, state: before };
			return {
				ok: false,
				code: "invalid_request",
				message: "A goal is already active; drop it before setting a new objective.",
				state: before,
			};
		}
		if (before.goal.status === "paused") {
			return { ok: false, code: "invalid_request", message: "Resume or drop the paused goal first.", state: before };
		}
		await goals.createGoal({ objective: request.objective });
		await notifyModes();
		const state = modeState(goalState);
		return { ok: true, changed: JSON.stringify(state) !== JSON.stringify(before), state };
	};
	const sessionModes: ExtensionSessionModes = { getState: () => modeState(goalState), set: setMode };

	const actions: ExtensionActions = {
		sendMessage: (message, options) => {
			const normalized = normalizeCustomMessagePayload(message);
			sent.push({ customType: normalized.customType, content: textOf(normalized.content), deliverAs: options?.deliverAs });
			sm.appendCustomMessageEntry(normalized.customType, normalized.content, normalized.display, normalized.details);
		},
		sendUserMessage: async (content) => {
			prompts.push(textOf(content));
		},
		appendEntry: (customType, data) => {
			sm.appendCustomEntry(customType, data);
		},
		setLabel: () => {},
		getActiveTools: () => ["ask"],
		getAllTools: () => [],
		setActiveTools: async () => {},
		getCommands: () => [],
		setModel: async () => false,
		getThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		getSessionName: () => undefined,
		setSessionName: async () => {},
	};
	const contextActions: ExtensionContextActions = {
		getModel: () => undefined,
		isIdle: () => idle,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		sessionModes,
		getContextUsage: () => undefined,
		compact: async () => {},
		getSystemPrompt: () => [],
		getSkills: () => [],
		setSkillHidden: async () => {},
	};
	const ui = createNoOpUIContext(() => false);
	ui.notify = (text, level) => {
		notices.push({ level: level ?? "info", text });
	};
	ui.setWidget = (key, content) => {
		if (content === undefined) widgets.delete(key);
		else widgets.set(key, content);
	};
	runner.initialize(actions, contextActions, undefined, ui, "tui");

	const toolContext = (toolCall: ToolCallContext | undefined): AgentToolContext => ({
		sessionManager: sm,
		modelRegistry: registry,
		model: undefined,
		isIdle: () => idle,
		hasQueuedMessages: () => false,
		abort: () => {},
		ui,
		hasUI: true,
		toolCall,
	});

	const humanForm: AgentTool<typeof FORM_PARAMS, AskToolDetails> = {
		name: "ask",
		label: "Ask",
		description: "The host's own ask form, answered by the scripted user.",
		parameters: FORM_PARAMS,
		execute: async (_toolCallId, params) => {
			const form = parseHtmlForm(params.html);
			const ids = form.fields.flatMap((field) => (field.kind === "choice" ? [field.name] : []));
			forms.push({ ids, html: params.html });
			const data: HtmlFormData =
				choose ??
				Object.fromEntries(
					form.fields.flatMap((field) =>
						field.kind === "choice" && field.options[0] !== undefined ? [[field.name, field.options[0].value]] : [],
					),
				);
			return { content: [{ type: "text", text: "submitted" }], details: { answers: formAnswers(form, data) } };
		},
	};
	runner.setNativeToolResolver((name) => (name === "ask" ? { tool: humanForm, makeContext: () => toolContext(undefined) } : undefined));

	let calls = 0;
	const ask = async (params: AskParamsWire, call: AskCall = {}): Promise<AskOutcome> => {
		const registered = runner.getAllRegisteredTools().find((tool) => tool.definition.name === "ask");
		if (registered === undefined) throw new Error("the plugin registered no ask tool");
		calls++;
		const toolCallId = `call-${calls}`;
		const toolCall: ToolCallContext = {
			batchId: `batch-${calls}`,
			index: 0,
			total: 1,
			toolCalls: [{ id: toolCallId, name: "ask" }],
			steeringSignal: call.steering,
		};
		const before = sm.getEntries().length;
		const record = (content: string, isError: boolean, details: unknown): void => {
			const message: ToolResultMessage = {
				role: "toolResult",
				toolCallId,
				toolName: "ask",
				content: [{ type: "text", text: content }],
				details,
				isError,
				timestamp: Date.now(),
			};
			sm.appendMessage(message);
		};
		idle = false;
		choose = call.choose;
		try {
			const result: AgentToolResult<AskDetails> = await wrapRegisteredTool(registered, runner).execute(
				toolCallId,
				params,
				call.signal,
				undefined,
				toolContext(toolCall),
			);
			const appended = sm.getEntries().slice(before);
			record(textOf(result.content), result.isError === true, result.details);
			return { kind: "result", result, appended };
		} catch (error) {
			const appended = sm.getEntries().slice(before);
			record(errorMessage(error), true, undefined);
			return { kind: "thrown", error, appended };
		} finally {
			idle = true;
			choose = undefined;
		}
	};

	const restore = async (event: "session_switch" | "session_branch"): Promise<void> => {
		goalState = restoredGoal(sm.getBranch());
		if (event === "session_switch") await runner.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		else await runner.emit({ type: "session_branch", reason: "fork", previousSessionFile: undefined });
		await notifyModes();
	};

	return {
		cwd,
		sm,
		runner,
		goals,
		notices,
		sent,
		prompts,
		forms,
		errors,
		widgets,
		context: () => runner.createContext(),
		command: async (name, args) => {
			const command = runner.getCommand(name);
			if (command === undefined) throw new Error(`no /${name} command`);
			await command.handler(args, runner.createCommandContext(command.extensionPath));
		},
		ask,
		pause: async () => {
			await goals.pauseGoal();
			await notifyModes();
		},
		drop: async () => {
			await goals.dropGoal();
			await notifyModes();
		},
		complete: async () => {
			await goals.completeGoalFromTool();
			await notifyModes();
		},
		branch: async (entryId) => {
			sm.branch(entryId);
			await restore("session_branch");
		},
		switchSession: async () => {
			await sm.newSession();
			await restore("session_switch");
		},
		customEntries: (customType) => sm.getBranch().filter((entry) => entry.type === "custom" && entry.customType === customType),
	};
}

export function question(id: string, labels: readonly string[] = ["Keep it", "Change it"]): AskParamsWire["questions"][number] {
	return {
		id,
		question: `Should the project keep the current ${id} setting?`,
		brief: {
			where: `The ${id} setting is read when the service starts.`,
			what: `Whether the ${id} setting stays as it is.`,
			how: "Keeping it changes nothing; changing it needs a restart.",
		},
		options: labels.map((label) => ({ label, tradeoff: `${label} has a cost and a benefit.` })),
	};
}
