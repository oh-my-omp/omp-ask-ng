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
import { isRecord, Snowflake } from "@oh-my-pi/pi-utils";
import { workspaceToolProblem } from "./afk-workspace.ts";

export type Accepted<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: string };

export interface ReadOnlyRole<T> {
	readonly name: string;
	readonly label: string;
	readonly idPrefix: string;
	readonly description: string;
	readonly systemPrompt: string;
	readonly outputSchema: Record<string, unknown>;
	accept(data: unknown, investigated: boolean): Promise<Accepted<T>>;
}

export interface ReadOnlyAgent<T> {
	turn(prompt: string): Promise<T>;
	close(): Promise<void>;
}

type Block = { readonly block: true; readonly reason: string };

export interface Gate<T> {
	investigated: boolean;
	bound: boolean;
	accepted: T | undefined;
}

export function openGate<T>(): Gate<T> {
	return { bound: false, investigated: false, accepted: undefined };
}

interface Scope {
	readonly cwd: string;
	readonly root: string;
}

const NATIVE_TOOLS = ["read", "grep", "glob"] as const;
const ALLOWED_TOOLS: readonly string[] = [...NATIVE_TOOLS, "yield"];
const EXTENSION_SOURCE = "<inline-afk-read-only-agent>";

function bundledRole(role: ReadOnlyRole<unknown>): AgentDefinition {
	return {
		name: role.name,
		description: role.description,
		systemPrompt: role.systemPrompt,
		tools: [...ALLOWED_TOOLS],
		source: "bundled",
	};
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

async function checkYield<T>(gate: Gate<T>, role: ReadOnlyRole<T>, input: unknown): Promise<Block | undefined> {
	const repair = "Call yield once more with the complete corrected report.";
	if (!isRecord(input)) return block(`yield arguments must be an object. ${repair}`);
	if (input.type !== undefined && input.type !== null && typeof input.type !== "string") {
		return block(`Incremental sections are not accepted: send the whole report in one terminal yield call. ${repair}`);
	}
	const verdict = await role.accept(yieldedData(input.data), gate.investigated);
	if (!verdict.ok) {
		gate.accepted = undefined;
		return block(`${verdict.problem}\n${repair}`);
	}
	gate.accepted = verdict.value;
	return undefined;
}

export function noteToolResult<T>(gate: Gate<T>, toolName: string, isError: boolean): void {
	if (!isError && (toolName === "read" || toolName === "grep" || toolName === "glob")) gate.investigated = true;
}

export async function guardToolCall<T>(
	gate: Gate<T>,
	root: string,
	role: ReadOnlyRole<T>,
	toolName: string,
	input: unknown,
): Promise<Block | undefined> {
	switch (toolName) {
		case "yield":
			return checkYield(gate, role, input);
		case "read":
		case "grep":
		case "glob": {
			const problem = await workspaceToolProblem(root, toolName, input);
			return problem === undefined ? undefined : block(problem);
		}
		default:
			return block(`Tool ${toolName} is not available to this read-only agent. Only read, grep, glob and yield are.`);
	}
}

function guardExtension<T>(gate: Gate<T>, scope: Scope, role: ReadOnlyRole<T>): PreparedExtension {
	const factory: ExtensionFactory = (pi) => {
		gate.bound = true;
		pi.on("tool_result", (event) => noteToolResult(gate, event.toolName, event.isError));
		pi.on("tool_call", (event) => guardToolCall(gate, scope.root, role, event.toolName, event.input));
	};
	return { path: EXTENSION_SOURCE, resolvedPath: EXTENSION_SOURCE, factory, error: null };
}

function hostSession(ctx: ExtensionContext): AgentSession {
	for (const ref of AgentRegistry.global().list()) {
		const session = ref.session;
		if (session != null && isLocalAgentSession(session) && session.sessionManager === ctx.sessionManager) return session;
	}
	throw new Error("The main session is not available to host read-only agents.");
}

async function roleDefinition(host: AgentSession, cwd: string, role: ReadOnlyRole<unknown>): Promise<AgentDefinition> {
	if (cfgTaskDisabledAgents.get(host.settings).includes(role.name)) throw new Error(`${role.label} is disabled in settings.`);
	const found = getAgent((await discoverAgents(cwd)).agents, role.name) ?? bundledRole(role);
	const granted = found.tools;
	const missing = NATIVE_TOOLS.filter((name) => granted === undefined || !granted.includes(name));
	if (missing.length > 0) throw new Error(`${role.label} does not permit ${missing.join(", ")}.`);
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

export async function openReadOnlyAgent<T>(ctx: ExtensionContext, role: ReadOnlyRole<T>, signal: AbortSignal): Promise<ReadOnlyAgent<T>> {
	signal.throwIfAborted();
	const host = hostSession(ctx);
	const agent = await roleDefinition(host, ctx.cwd, role);
	const scope: Scope = { cwd: ctx.cwd, root: await realpath(ctx.cwd) };
	const activeModel = ctx.model === undefined ? undefined : formatModelStringWithRouting(ctx.model);
	const selection = resolveAgentModelSelection({
		settingsOverride: cfgTaskAgentModelOverrides.get(host.settings)[role.name],
		agentModel: agent.model,
		settings: host.settings,
		activeModelPattern: activeModel,
	});
	const artifactsDir = await mkdtemp(path.join(tmpdir(), "omp-afk-read-only-"));
	const cleanup = (): Promise<void> => rm(artifactsDir, { recursive: true, force: true });
	try {
		const id = `${role.idPrefix}-${Snowflake.next()}`;
		const gate = openGate<T>();
		const extension = guardExtension(gate, scope, role);
		let started = false;
		let closed = false;

		const executorOptions = (message: string): ExecutorOptions => ({
			cwd: ctx.cwd,
			agent,
			task: renderSubagentUserPrompt(message),
			assignment: message.trim(),
			description: role.label,
			index: 0,
			id,
			modelOverride: selection.patterns,
			modelRole: selection.role,
			parentActiveModelPattern: activeModel,
			parentActiveProvider: ctx.model?.provider,
			thinkingLevel: agent.thinkingLevel,
			outputSchema: role.outputSchema,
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
				outputSchema: role.outputSchema,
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

		const run = async (prompt: string): Promise<T> => {
			signal.throwIfAborted();
			gate.accepted = undefined;
			const result = await dispatch(prompt);
			if (signal.aborted || result.aborted === true) throw new ToolAbortError();
			if (!gate.bound) throw new Error(`${role.label} ran without its yield checker bound.`);
			const problem = receiptProblem(result);
			if (problem !== undefined) throw new Error(`${role.label} did not deliver a valid report: ${problem}`);
			const value = gate.accepted;
			if (value === undefined) {
				throw new Error(`${role.label} did not deliver a valid report: the yield did not pass the checker.`);
			}
			return value;
		};

		return {
			async turn(prompt) {
				if (closed) throw new Error(`${role.label} is closed.`);
				try {
					return await run(prompt);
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
