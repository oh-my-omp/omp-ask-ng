import { realpath } from "node:fs/promises";
import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import type { ExtensionFactory, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { isRecord, Snowflake } from "@oh-my-pi/pi-utils";
import { openIsolatedAgent } from "../omomp-shared/shared-agent.ts";
import { omompTool } from "../omomp-shared/tool-entry.ts";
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
const OVERRIDE_ROLE = "omp-ask-ng";

const yieldParamsSchema = z.object({
	data: z.unknown().describe("Complete structured report matching the required JSON schema"),
});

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

function createYieldTool(): ToolDefinition<typeof yieldParamsSchema> {
	return {
		name: "yield",
		label: "Yield",
		description: "Submit the complete validated report for this read-only advisory turn.",
		parameters: yieldParamsSchema,
		execute: async () => ({
			content: [{ type: "text", text: "Report accepted." }],
			details: {},
		}),
	};
}

export async function openReadOnlyAgent<T>(ctx: ExtensionContext, role: ReadOnlyRole<T>, signal: AbortSignal): Promise<ReadOnlyAgent<T>> {
	signal.throwIfAborted();
	const scope: Scope = { cwd: ctx.cwd, root: await realpath(ctx.cwd) };
	const id = `${role.idPrefix}-${Snowflake.next()}`;
	const gate = openGate<T>();
	const extension = guardExtension(gate, scope, role);
	const yieldTool = createYieldTool();
	const opened = await openIsolatedAgent(ctx, {
		agentId: id,
		slot: { kind: "advisor", overrideRole: OVERRIDE_ROLE },
		cwd: ctx.cwd,
		systemPrompt: `${role.systemPrompt}\n\nCall \`yield\` with \`data\` matching this JSON schema:\n${JSON.stringify(role.outputSchema)}`,
		toolNames: ALLOWED_TOOLS,
		allowRestrictedCustomTools: true,
		customTools: [omompTool(yieldTool)],
		preparedExtensions: [extension],
		isolatedRegistry: true,
		noContextFiles: true,
	});
	switch (opened.kind) {
		case "no-model":
			throw new Error(`${role.label} could not start: no advisor or session model is available.`);
		case "failed":
			throw new Error(`${role.label} could not start: ${opened.message}`);
		case "ok":
			break;
		default: {
			const unreachable: never = opened;
			return unreachable;
		}
	}

	const agent = opened.agent;
	let closed = false;
	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		await agent.dispose();
	};

	const run = async (prompt: string): Promise<T> => {
		signal.throwIfAborted();
		gate.accepted = undefined;
		const result = await agent.prompt(prompt, { signal });
		if (signal.aborted || result.kind === "canceled") throw new ToolAbortError();
		if (!gate.bound) throw new Error(`${role.label} ran without its yield checker bound.`);
		switch (result.kind) {
			case "text":
				break;
			case "provider-error":
			case "failed":
				throw new Error(`${role.label} did not deliver a valid report: ${result.message}`);
			case "no-model":
				throw new Error(`${role.label} did not deliver a valid report: no model resolved.`);
			default: {
				const unreachable: never = result;
				return unreachable;
			}
		}
		const value = gate.accepted;
		if (value === undefined) {
			throw new Error(`${role.label} did not deliver a valid report: no validated terminal yield was received.`);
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
}
