import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { checkReport, type Position, type Report, reportSchema } from "./afk-report.ts";
import { errorText } from "./errors.ts";
import { openReadOnlyAgent, type ReadOnlyRole } from "./read-only-agent.ts";
import type { AskQuestion } from "./schema.ts";

export type AdvisorRole = "discuss:steady" | "discuss:divergent";

export interface Advisor {
	turn(prompt: string, peer?: readonly Position[]): Promise<Report>;
	close(): Promise<void>;
}

const ROLE_STANCE: Readonly<Record<AdvisorRole, string>> = {
	"discuss:steady":
		"Take the skeptical stance: prefer the smallest choice the evidence in the project supports, and reject options whose benefit you cannot confirm by reading it.",
	"discuss:divergent":
		"Take the divergent stance: surface the alternatives the options leave out, weigh their tradeoffs against the project's evidence, and choose the option that keeps the most useful alternatives open.",
};

const ID_PREFIX: Readonly<Record<AdvisorRole, string>> = {
	"discuss:steady": "AfkSteady",
	"discuss:divergent": "AfkDivergent",
};

interface CurrentPeer {
	current: readonly Position[] | undefined;
}

function advisorRole(ctx: ExtensionContext, role: AdvisorRole, questions: readonly AskQuestion[], peer: CurrentPeer): ReadOnlyRole<Report> {
	return {
		name: role,
		label: `AFK advisor ${role}`,
		idPrefix: ID_PREFIX[role],
		description: `Read-only AFK advisor that answers a set of decisions (${role}).`,
		systemPrompt: `You are a read-only advisor answering the decisions in the user's message. You may only read, grep and glob files inside the project and yield. ${ROLE_STANCE[role]} Finish with exactly one terminal yield carrying the complete report.`,
		outputSchema: reportSchema,
		async accept(data, investigated) {
			try {
				const report = await checkReport(data, questions, ctx.cwd, peer.current);
				if (report.kind === "decisions" && !investigated) {
					return { ok: false, problem: "Investigate the project with a read or search before deciding." };
				}
				return { ok: true, value: report };
			} catch (error) {
				return { ok: false, problem: `Report rejected. ${errorText(error)}` };
			}
		},
	};
}

export async function openAdvisor(
	ctx: ExtensionContext,
	role: AdvisorRole,
	questions: readonly AskQuestion[],
	signal: AbortSignal,
): Promise<Advisor> {
	const peer: CurrentPeer = { current: undefined };
	const agent = await openReadOnlyAgent(ctx, advisorRole(ctx, role, questions, peer), signal);
	return {
		turn(prompt, next) {
			peer.current = next;
			return agent.turn(prompt);
		},
		close: () => agent.close(),
	};
}
