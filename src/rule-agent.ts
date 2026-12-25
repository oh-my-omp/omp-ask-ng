import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Judge } from "@oh-my-pi/pi-ai";
import type { ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import type { TtsrOutput } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { ExtensionFactory, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { historyOutputs } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-rule";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TtsrToolInspector } from "@oh-my-pi/pi-coding-agent/session/ttsr-outputs";
import { CONFIG_DIR_NAME, isRecord } from "@oh-my-pi/pi-utils";
import { tr } from "../omomp-shared/i18n.ts";
import { workspaceToolProblem } from "./afk-workspace.ts";
import type { ResolvedEvidence } from "./brief.ts";
import { errorText } from "./errors.ts";
import { type CompiledRuleProposal, compileRuleProposal, type LiveRuleHost, ruleProposalSchema } from "./rule-spec.ts";
import type { AskQuestion } from "./schema.ts";

export interface RuleQuestionNote {
	readonly option: string;
	readonly text: string;
}

export interface RulePromotionSeed {
	readonly id: string;
	readonly question: AskQuestion;
	readonly evidence: readonly ResolvedEvidence[];
	readonly userAnswer: string;
	readonly notes: readonly RuleQuestionNote[];
}

export interface RuleAgentCallbacks {
	onStatus(message: string): void;
	onTextDelta(delta: string): void;
	onProposal(proposal: CompiledRuleProposal): void;
}

export interface RuleAgentHandle {
	start(): Promise<string>;
	reply(userMessage: string): Promise<string>;
	abort(): void;
	dispose(): Promise<void>;
}

export interface RuleSessionEnvironment {
	readonly cwd: string;
	readonly agentDir: string;
	readonly host?: LiveRuleHost;
	createAgent(seed: RulePromotionSeed, callbacks: RuleAgentCallbacks): Promise<RuleAgentHandle>;
}

const READ_TOOLS = new Set(["read", "grep", "glob"]);
const MAX_EXCERPT_MESSAGES = 10;
const MAX_EXCERPT_CHARS = 3_500;
const GUARD_EXTENSION_SOURCE = "<inline-ask-ng-rule-guard>";

const RULE_AGENT_SYSTEM_PROMPT = `You are a side-channel rule designer for omp.
The user answered a decision question in \`ask\` and marked that the decision should be promoted into a reusable rule.
Your job is to design the best standalone rule file (\`rules/<name>.md\`), autonomously choosing BOTH its location and its rule kind, submit it via \`propose_rule\`, and discuss or revise it with the user until they approve or dismiss it.

Never modify top-level \`RULES.md\`. Only propose standalone files in:
- \`project\`: \`.omp/rules/<name>.md\` — choose when the rule is specific to this repository, its architecture, conventions, domain, or tooling.
- \`global\`: \`~/.omp/agent/rules/<name>.md\` — choose when the rule is a general engineering, workflow, or communication preference that applies across repositories.

Choose ONE rule kind:
- \`ttsr\`: Time Traveling Stream Rule. Best when the decision forbids or corrects a specific recurring agent mistake detectable in output or tool calls:
  - Prefer \`condition\` (JS regex) for literal tokens/phrases or \`astCondition\` (ast-grep) for code structure.
  - Use \`question\` (yes/no classifier question) only when semantic judgment is needed; pair with a literal \`condition\` prefilter when possible.
  - Always set the narrowest \`scope\` (e.g. \`["tool:edit(*.ts)", "tool:write(*.ts)"]\`, \`["text"]\`).
  - Escape regex backslashes once for JSON.
- \`always\`: Permanent system-prompt rule (\`alwaysApply: true\`). Best for compact, high-value invariants that must shape every turn up front before the agent acts, rather than catching mistakes reactively. Optionally narrow with \`globs\` or \`agents\`.
- \`rulebook\`: On-demand rulebook rule (\`description\` + optional \`globs\` / \`agents\`). Best for subsystem-specific or conditional guidance that should be consulted when relevant without consuming permanent prompt budget on unrelated turns.

Workflow:
1. Inspect existing rules in \`.omp/rules/\` or global \`rules/\` (and repo files if helpful) using read-only tools when checking for duplicates, naming style, or repo context.
2. Call \`propose_rule\` with your complete designed rule. If \`propose_rule\` reports a validation error, fix it and call \`propose_rule\` again.
3. Reply concisely in the user's language explaining what you proposed (location, kind, filename, trigger/scope if TTSR) and why, inviting the user to save or request changes.
4. On follow-up user messages: answer questions directly in prose, and call \`propose_rule\` whenever the user asks to change location, kind, name, triggers, scope, or wording.
5. Never claim you saved the file yourself; only the user saves the rule from the review dialog.`;

export function findHostSession(ctx: ExtensionContext): AgentSession | undefined {
	for (const ref of AgentRegistry.global().list()) {
		const session = ref.session;
		if (session != null && isLocalAgentSession(session) && session.sessionManager === ctx.sessionManager) {
			return session;
		}
	}
	return undefined;
}

function messageText(message: AgentMessage): string {
	const candidate = message as { readonly role?: unknown; readonly content?: unknown };
	if (typeof candidate.content === "string") return candidate.content;
	if (!Array.isArray(candidate.content)) return "";
	const parts: string[] = [];
	for (const block of candidate.content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function latestAssistantText(messages: readonly AgentMessage[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message === undefined) continue;
		const candidate = message as { readonly role?: unknown };
		if (candidate.role !== "assistant") continue;
		const text = messageText(message as AssistantMessage).trim();
		if (text.length > 0) return text;
	}
	return "";
}

export function extractConversationExcerpt(messages: readonly AgentMessage[]): string {
	const entries: string[] = [];
	for (const message of messages) {
		const role = (message as { readonly role?: unknown }).role;
		if (role !== "user" && role !== "assistant") continue;
		const text = messageText(message).replace(/\s+/g, " ").trim();
		if (text.length === 0) continue;
		entries.push(`${role}: ${text.length > 400 ? `${text.slice(0, 399)}…` : text}`);
	}
	const recent = entries.slice(-MAX_EXCERPT_MESSAGES).join("\n");
	return recent.length > MAX_EXCERPT_CHARS ? `${recent.slice(0, MAX_EXCERPT_CHARS - 1)}…` : recent;
}

async function listRuleNames(dir: string): Promise<string[]> {
	try {
		const entries = await readdir(dir, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isFile() && /\.(md|mdc)$/i.test(entry.name))
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

async function resolveExistingDir(target: string): Promise<string | undefined> {
	try {
		return await realpath(target);
	} catch {
		return undefined;
	}
}

function createReadGuard(roots: readonly string[]): PreparedExtension {
	const factory: ExtensionFactory = (pi) => {
		pi.on("tool_call", async (event) => {
			if (event.toolName === "propose_rule") return undefined;
			if (!READ_TOOLS.has(event.toolName)) {
				return { block: true, reason: `Tool ${event.toolName} is not available to the rule designer.` };
			}
			const tool = event.toolName as "read" | "grep" | "glob";
			let lastProblem: string | undefined;
			for (const root of roots) {
				const problem = await workspaceToolProblem(root, tool, event.input);
				if (problem === undefined) return undefined;
				lastProblem = problem;
			}
			return { block: true, reason: lastProblem ?? "Path is outside the allowed project and global rule directories." };
		});
	};
	return { path: GUARD_EXTENSION_SOURCE, resolvedPath: GUARD_EXTENSION_SOURCE, factory, error: null };
}

function formatEvidence(evidence: readonly ResolvedEvidence[]): string {
	if (evidence.length === 0) return "";
	const lines: string[] = ["Evidence:"];
	for (const entry of evidence) {
		switch (entry.kind) {
			case "file":
				lines.push(`- ${entry.path}:${entry.start}-${entry.end} (${entry.note})`);
				lines.push("```", ...entry.lines, "```");
				break;
			case "text":
				lines.push(`- ${entry.source} (${entry.note})`);
				lines.push("```", ...entry.lines, "```");
				break;
			case "image":
				lines.push(`- ${entry.path} [image] (${entry.note})`);
				break;
			case "binary":
			case "directory":
				lines.push(`- ${entry.path} [${entry.kind}] (${entry.note})`);
				break;
			case "unreadable":
				lines.push(`- ${entry.path} [unreadable: ${entry.error}] (${entry.note})`);
				break;
		}
	}
	return lines.join("\n");
}

function buildInitialPrompt(
	seed: RulePromotionSeed,
	details: {
		readonly cwd: string;
		readonly agentDir: string;
		readonly projectRules: readonly string[];
		readonly globalRules: readonly string[];
		readonly excerpt: string;
	},
): string {
	const { question } = seed;
	const parts: string[] = [
		`Working directory: ${details.cwd}`,
		`Global rules directory: ${path.join(details.agentDir, "rules")}`,
		`Project rules directory: ${path.join(details.cwd, CONFIG_DIR_NAME, "rules")}`,
		`Existing project rules: ${details.projectRules.length > 0 ? details.projectRules.join(", ") : "(none)"}`,
		`Existing global rules: ${details.globalRules.length > 0 ? details.globalRules.join(", ") : "(none)"}`,
		"",
		"## Decision promoted to a rule",
		question.header === undefined
			? `Question (${question.id}): ${question.question}`
			: `Question (${question.id} · ${question.header}): ${question.question}`,
		`Where: ${question.brief.where}`,
		`What: ${question.brief.what}`,
		`How: ${question.brief.how}`,
	];
	if (question.brief.risks !== undefined && question.brief.risks.length > 0) {
		parts.push(`Risks:\n${question.brief.risks.map((risk) => `- ${risk}`).join("\n")}`);
	}
	const evidenceText = formatEvidence(seed.evidence);
	if (evidenceText.length > 0) parts.push(evidenceText);
	parts.push(
		"Options:",
		...question.options.map((option, index) => {
			const rec = index === question.recommended ? " (recommended)" : "";
			return `- ${option.label}${rec}: ${option.tradeoff}`;
		}),
		"",
		`User's answer: ${seed.userAnswer}`,
	);
	if (seed.notes.length > 0) {
		parts.push("User notes:", ...seed.notes.map((note) => `- ${note.option}: ${note.text}`));
	}
	if (details.excerpt.length > 0) {
		parts.push("", "## Recent main-session context", details.excerpt);
	}
	parts.push(
		"",
		"Design the best standalone rule file (location + kind + content) for this decision, call `propose_rule`, and explain your proposal concisely to the user.",
	);
	return parts.join("\n");
}

function summarizeProposalReceipt(proposal: CompiledRuleProposal): string {
	const lines = [
		`Proposal recorded for user review.`,
		`Target: ${proposal.targetPath}${proposal.existsOnDisk ? " (existing file — saving will overwrite it)" : " (new file)"}`,
		`Kind: ${proposal.input.kind} (${proposal.input.location})`,
	];
	switch (proposal.validation.kind) {
		case "not_applicable":
			break;
		case "matched":
			lines.push("TTSR validation: matched an earlier assistant output in the main conversation.");
			break;
		case "forward_looking":
			lines.push(`TTSR validation: forward-looking (did not match earlier assistant outputs). Detail: ${proposal.validation.note}`);
			break;
		case "judge_unavailable":
			lines.push(`TTSR validation: judge unavailable. Detail: ${proposal.validation.note}`);
			break;
	}
	return lines.join("\n");
}

function createProposeRuleTool(
	context: {
		readonly cwd: string;
		readonly agentDir: string;
		readonly assistantOutputs: readonly TtsrOutput[];
		readonly judge: Judge | undefined;
	},
	callbacks: RuleAgentCallbacks,
): ToolDefinition<typeof ruleProposalSchema> {
	return {
		name: "propose_rule",
		label: tr("Propose rule", "提交规则草案"),
		description:
			"Validate and present a standalone rule file proposal (.omp/rules/<name>.md or ~/.omp/agent/rules/<name>.md) for human review.",
		parameters: ruleProposalSchema,
		execute: async (_toolCallId, params) => {
			callbacks.onStatus(tr("Validating rule proposal…", "正在校验规则草案…"));
			const compiled = await compileRuleProposal(params, context);
			if (!compiled.ok) {
				return {
					content: [{ type: "text", text: `Rule proposal rejected: ${compiled.error}\nFix the issue and call propose_rule again.` }],
					details: {},
					isError: true,
				};
			}
			callbacks.onProposal(compiled.proposal);
			return {
				content: [{ type: "text", text: summarizeProposalReceipt(compiled.proposal) }],
				details: {},
			};
		},
	};
}

function handleSessionEvent(event: AgentSessionEvent, callbacks: RuleAgentCallbacks): void {
	if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
		callbacks.onTextDelta(event.assistantMessageEvent.delta);
		return;
	}
	if (event.type === "tool_execution_start") {
		if (event.toolName === "propose_rule") {
			callbacks.onStatus(tr("Validating rule proposal…", "正在校验规则草案…"));
		} else {
			callbacks.onStatus(tr(`Inspecting workspace (${event.toolName})…`, `正在查看上下文（${event.toolName}）…`));
		}
	}
}

export function createHostRuleEnvironment(ctx: ExtensionContext): RuleSessionEnvironment | undefined {
	const host = findHostSession(ctx);
	if (host === undefined) return undefined;
	const cwd = ctx.cwd;
	const agentDir = host.settings.getAgentDir();
	const inspector = new TtsrToolInspector(
		() => host.agent.state.tools,
		() => host.sessionManager.getCwd(),
	);
	const assistantOutputs = historyOutputs(host.messages, inspector);
	const excerpt = extractConversationExcerpt(host.messages);
	const judge = host.ruleJudge();

	return {
		cwd,
		agentDir,
		host,
		async createAgent(seed, callbacks) {
			const [cwdRoot, globalRulesRoot, projectRules, globalRules] = await Promise.all([
				resolveExistingDir(cwd),
				resolveExistingDir(path.join(agentDir, "rules")),
				listRuleNames(path.join(cwd, CONFIG_DIR_NAME, "rules")),
				listRuleNames(path.join(agentDir, "rules")),
			]);
			const roots = [cwdRoot, globalRulesRoot].filter((value): value is string => value !== undefined);
			const proposeTool = createProposeRuleTool({ cwd, agentDir, assistantOutputs, judge }, callbacks);
			const created = await createAgentSession({
				cwd,
				agentDir,
				settings: host.settings,
				modelRegistry: host.modelRegistry,
				model: host.model,
				costGate: host.costGate,
				sessionManager: SessionManager.inMemory(cwd),
				bindProcessState: false,
				agentRegistry: new AgentRegistry(),
				cacheWarming: "off",
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				skipPythonPreflight: true,
				skills: [],
				rules: [],
				contextFiles: [],
				noContextFiles: true,
				promptTemplates: [],
				slashCommands: [],
				toolNames: ["read", "grep", "glob", "propose_rule"],
				restrictToolNames: true,
				allowRestrictedCustomTools: true,
				customTools: [proposeTool],
				preloadedPreparedExtensions: [createReadGuard(roots)],
				customSystemPrompt: RULE_AGENT_SYSTEM_PROMPT,
			});
			const session = created.session;
			const unsubscribe = session.subscribe((event) => handleSessionEvent(event, callbacks));
			const initialPrompt = buildInitialPrompt(seed, { cwd, agentDir, projectRules, globalRules, excerpt });
			let disposed = false;

			const runTurn = async (text: string): Promise<string> => {
				if (disposed) throw new Error("Rule session is already closed.");
				const beforeCount = session.messages.length;
				await session.prompt(text);
				const newMessages = session.messages.slice(beforeCount);
				return latestAssistantText(newMessages);
			};

			return {
				start: () => runTurn(initialPrompt),
				reply: (userMessage) => runTurn(userMessage),
				abort: () => {
					if (!disposed) void session.abort().catch(() => undefined);
				},
				dispose: async () => {
					if (disposed) return;
					disposed = true;
					unsubscribe();
					try {
						await session.abort();
					} catch {}
					try {
						await session.dispose();
					} catch (error) {
						callbacks.onStatus(errorText(error));
					}
				},
			};
		},
	};
}
