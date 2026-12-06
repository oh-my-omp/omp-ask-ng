import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { formatModelStringWithRouting, resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { ExtensionFactory, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import {
	type ExecutorOptions,
	runSubagentFollowUpTurn,
	runSubagentRunRequest,
	subagentRunRequest,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { renderSubagentUserPrompt } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { SingleResult, YieldItem } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { checkReport, type Position, type Report, reportSchema } from "./afk-report.ts";
import { workspaceToolProblem } from "./afk-workspace.ts";
import type { AskQuestion } from "./schema.ts";

export type AdvisorRole = "discuss:steady" | "discuss:divergent";

export interface Advisor {
	turn(prompt: string, peer?: readonly Position[]): Promise<Report>;
	close(): Promise<void>;
}

type Block = { readonly block: true; readonly reason: string };

interface Gate {
	investigated: boolean;
	bound: boolean;
	peer: readonly Position[] | undefined;
	accepted: Report | undefined;
}

interface Scope {
	readonly cwd: string;
	readonly root: string;
}

const NATIVE_TOOLS = ["read", "grep", "glob"] as const;
const ALLOWED_TOOLS: readonly string[] = [...NATIVE_TOOLS, "yield"];
const EXTENSION_SOURCE = "<inline-afk-advisor>";

const ROLE_STANCE: Readonly<Record<AdvisorRole, string>> = {
	"discuss:steady":
		"Take the skeptical stance: prefer the smallest choice the evidence in the project supports, and reject options whose benefit you cannot confirm by reading it.",
	"discuss:divergent":
		"Take the divergent stance: surface the alternatives the options leave out, weigh their tradeoffs against the project's evidence, and choose the option that keeps the most useful alternatives open.",
};

function bundledRole(role: AdvisorRole): AgentDefinition {
	return {
		name: role,
		description: `Read-only AFK advisor that answers a set of decisions (${role}).`,
		systemPrompt: `You are a read-only advisor answering the decisions in the user's message. You may only read, grep and glob files inside the project and yield. ${ROLE_STANCE[role]} Finish with exactly one terminal yield carrying the complete report.`,
		tools: [...ALLOWED_TOOLS],
		source: "bundled",
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function block(reason: string): Block {
	return { block: true, reason };
}

function yieldedData(raw: unknown): unknown {
	if (typeof raw !== "string") return raw;
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

async function checkYield(gate: Gate, scope: Scope, questions: readonly AskQuestion[], input: unknown): Promise<Block | undefined> {
	const repair = "Call yield once more with the complete corrected report.";
	if (!isRecord(input)) return block(`yield arguments must be an object. ${repair}`);
	if (input.type !== undefined && input.type !== null && typeof input.type !== "string") {
		return block(`Incremental sections are not accepted: send the whole report in one terminal yield call. ${repair}`);
	}
	try {
		const report = await checkReport(yieldedData(input.data), questions, scope.cwd, gate.peer);
		if (report.kind === "decisions" && !gate.investigated) {
			return block(`Investigate the project with a read or search before deciding. ${repair}`);
		}
		gate.accepted = report;
		return undefined;
	} catch (error) {
		gate.accepted = undefined;
		return block(`Report rejected. ${messageOf(error)}\n${repair}`);
	}
}

async function decide(
	gate: Gate,
	scope: Scope,
	questions: readonly AskQuestion[],
	toolName: string,
	input: unknown,
): Promise<Block | undefined> {
	switch (toolName) {
		case "yield":
			return checkYield(gate, scope, questions, input);
		case "read":
		case "grep":
		case "glob": {
			const problem = await workspaceToolProblem(scope.root, toolName, input);
			return problem === undefined ? undefined : block(problem);
		}
		default:
			return block(`Tool ${toolName} is not available to this advisor. Only read, grep, glob and yield are.`);
	}
}

function guardExtension(gate: Gate, scope: Scope, questions: readonly AskQuestion[]): PreparedExtension {
	const factory: ExtensionFactory = (pi) => {
		gate.bound = true;
		pi.on("tool_result", (event) => {
			if (!event.isError && (event.toolName === "read" || event.toolName === "grep" || event.toolName === "glob")) gate.investigated = true;
		});
		pi.on("tool_call", (event) => decide(gate, scope, questions, event.toolName, event.input));
	};
	return { path: EXTENSION_SOURCE, resolvedPath: EXTENSION_SOURCE, factory, error: null };
}

function hostSession(ctx: ExtensionContext): AgentSession {
	for (const ref of AgentRegistry.global().list()) {
		const session = ref.session;
		if (session != null && isLocalAgentSession(session) && session.sessionManager === ctx.sessionManager) return session;
	}
	throw new Error("The main session is not available to host advisors.");
}

async function advisorDefinition(host: AgentSession, cwd: string, role: AdvisorRole): Promise<AgentDefinition> {
	if (cfgTaskDisabledAgents.get(host.settings).includes(role)) throw new Error(`Advisor role ${role} is disabled in settings.`);
	const found = getAgent((await discoverAgents(cwd)).agents, role) ?? bundledRole(role);
	const granted = found.tools;
	const missing = NATIVE_TOOLS.filter((name) => granted === undefined || !granted.includes(name));
	if (missing.length > 0) throw new Error(`Advisor role ${role} does not permit ${missing.join(", ")}.`);
	return {
		...found,
		tools: ALLOWED_TOOLS.filter((name) => name === "yield" || granted?.includes(name) === true),
		spawns: undefined,
		prewalk: undefined,
		advisor: undefined,
		autoloadSkills: undefined,
		memory: false,
		output: undefined,
	};
}

function receiptProblem(result: SingleResult): string | undefined {
	if (result.aborted === true) return "the run was aborted.";
	if (result.exitCode !== 0 || result.error !== undefined) {
		return result.error ?? (result.stderr.trim() || `the run ended with exit code ${result.exitCode}`);
	}
	const output = result.structuredOutput;
	if (output === undefined || output.status !== "valid" || output.source !== "caller" || output.mode !== "strict") {
		return "no validated terminal yield was received.";
	}
	const receipt = (result.extractedToolData?.yield?.at(-1) ?? undefined) as YieldItem | undefined;
	if (
		receipt === undefined ||
		receipt.status !== "success" ||
		receipt.error !== undefined ||
		Array.isArray(receipt.type) ||
		receipt.schemaOverridden === true
	) {
		return "the last yield was not a successful terminal yield.";
	}
	return undefined;
}

export async function openAdvisor(
	ctx: ExtensionContext,
	role: AdvisorRole,
	questions: readonly AskQuestion[],
	signal: AbortSignal,
): Promise<Advisor> {
	signal.throwIfAborted();
	const host = hostSession(ctx);
	const agent = await advisorDefinition(host, ctx.cwd, role);
	const scope: Scope = { cwd: ctx.cwd, root: await realpath(ctx.cwd) };
	const activeModel = ctx.model === undefined ? undefined : formatModelStringWithRouting(ctx.model);
	const selection = resolveAgentModelSelection({
		settingsOverride: cfgTaskAgentModelOverrides.get(host.settings)[role],
		agentModel: agent.model,
		settings: host.settings,
		activeModelPattern: activeModel,
	});
	const artifactsDir = await mkdtemp(path.join(tmpdir(), "omp-afk-advisor-"));
	const cleanup = (): Promise<void> => rm(artifactsDir, { recursive: true, force: true });
	try {
		const id = `Afk${role === "discuss:steady" ? "Steady" : "Divergent"}-${Snowflake.next()}`;
		const gate: Gate = { bound: false, investigated: false, peer: undefined, accepted: undefined };
		const extension = guardExtension(gate, scope, questions);
		let started = false;
		let closed = false;

		const executorOptions = (message: string): ExecutorOptions => ({
			cwd: ctx.cwd,
			agent,
			task: renderSubagentUserPrompt(message),
			assignment: message.trim(),
			description: `AFK advisor ${role}`,
			index: 0,
			id,
			modelOverride: selection.patterns,
			modelRole: selection.role,
			parentActiveModelPattern: activeModel,
			parentActiveProvider: ctx.model?.provider,
			thinkingLevel: agent.thinkingLevel,
			outputSchema: reportSchema,
			outputSchemaMode: "strict",
			outputSchemaSource: "caller",
			outputSchemaOverridesAgent: true,
			restrictToolNames: true,
			allowRestrictedExtensionTools: false,
			enableIrc: false,
			enableLsp: false,
			enableMCP: false,
			keepAlive: true,
			signal,
			artifactsDir,
			settings: host.settings,
			modelRegistry: host.modelRegistry,
			costGate: host.costGate,
			asyncJobManager: host.asyncJobManager,
			parentAgentId: host.getAgentId() ?? MAIN_AGENT_ID,
			rootSessionId: host.getSpawnRootSessionId(),
			parentSessionKey: host.instanceKey,
			preloadedPreparedExtensions: [extension],
			onRelease: cleanup,
		});

		const dispatch = (message: string): Promise<SingleResult> => {
			if (!started) {
				started = true;
				return runSubagentRunRequest(subagentRunRequest(executorOptions(message)));
			}
			return runSubagentFollowUpTurn({
				id,
				agent,
				message,
				outputSchema: reportSchema,
				outputSchemaMode: "strict",
				outputSchemaSource: "caller",
				artifactsDir,
				signal,
			});
		};

		const close = async (): Promise<void> => {
			if (closed) return;
			closed = true;
			try {
				await AgentLifecycleManager.global().release(id);
			} finally {
				await cleanup();
			}
		};

		const run = async (prompt: string, peer: readonly Position[] | undefined): Promise<Report> => {
			signal.throwIfAborted();
			gate.peer = peer;
			gate.accepted = undefined;
			const result = await dispatch(prompt);
			if (signal.aborted || result.aborted === true) throw new ToolAbortError();
			if (!gate.bound) throw new Error(`Advisor ${role} ran without its yield checker bound.`);
			const problem = receiptProblem(result);
			if (problem !== undefined) throw new Error(`Advisor ${role} did not deliver a valid report: ${problem}`);
			const report = gate.accepted;
			if (report === undefined) {
				throw new Error(`Advisor ${role} did not deliver a valid report: the yield did not pass the checker.`);
			}
			return report;
		};

		return {
			async turn(prompt, peer) {
				if (closed) throw new Error(`Advisor ${role} is closed.`);
				try {
					return await run(prompt, peer);
				} catch (error) {
					await close().catch(() => undefined);
					throw error;
				}
			},
			close,
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}
