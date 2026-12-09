import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { postmortem } from "@oh-my-pi/pi-utils";
import { parseSolverUrl, probeSolver, type SolverEndpoint } from "./afk-solver.ts";
import { errorText } from "./errors.ts";
import { readSolverToken } from "./settings.ts";

export const SOLVER_FLAG = "afk-solver";

export type ForcedSolver =
	| { readonly kind: "off" }
	| { readonly kind: "ready"; readonly endpoint: SolverEndpoint }
	| { readonly kind: "failed"; readonly message: string };

export interface ForcedSolverState {
	current(): ForcedSolver;
}

type Started = { readonly ok: true; readonly endpoint: SolverEndpoint } | { readonly ok: false; readonly error: string };

export async function startForcedSolver(raw: string, ctx: Pick<ExtensionContext, "cwd">): Promise<Started> {
	const parsed = parseSolverUrl(raw);
	if (!parsed.ok) return { ok: false, error: parsed.error };
	let token: string | undefined;
	try {
		token = await readSolverToken(ctx);
	} catch (error) {
		return { ok: false, error: errorText(error) };
	}
	const endpoint: SolverEndpoint = { base: parsed.base, token };
	const health = await probeSolver(endpoint);
	return health.ok ? { ok: true, endpoint } : { ok: false, error: health.error };
}

async function refuseStartup(ctx: ExtensionContext, message: string): Promise<void> {
	process.stderr.write(`${message}\n`);
	ctx.ui.notify(message, "error");
	process.exitCode = 1;
	try {
		await postmortem.quit(1);
	} catch {
		postmortem.exitProcess(1);
	}
}

let processSolver: ForcedSolver | undefined;

function flagWithoutValue(argv: readonly string[]): boolean {
	const end = argv.indexOf("--");
	return (end < 0 ? argv : argv.slice(0, end)).includes(`--${SOLVER_FLAG}`);
}

function refusal(subject: string, reason: string): string {
	return `omp-ask-ng: ${subject} failed its start check, so omp will not start and no ask falls back to a user form or a subagent. Reason: ${reason}`;
}

export function installForcedSolver(pi: ExtensionAPI): ForcedSolverState {
	pi.registerFlag(SOLVER_FLAG, {
		type: "string",
		description:
			"Route every ask of this omp process to the external AFK solver at this http(s) URL; omp refuses to start when its GET /v1/health check fails",
	});
	pi.on("session_start", async (_event, ctx) => {
		if (processSolver !== undefined || ctx.agent.kind !== "main") return;
		const flag = pi.getFlag(SOLVER_FLAG);
		if (typeof flag !== "string") {
			if (!flagWithoutValue(process.argv)) {
				processSolver = { kind: "off" };
				return;
			}
			const message = refusal(
				`--${SOLVER_FLAG} without a URL`,
				`the flag has no value; pass --${SOLVER_FLAG} <url> or --${SOLVER_FLAG}=<url>.`,
			);
			processSolver = { kind: "failed", message };
			await refuseStartup(ctx, message);
			return;
		}
		const started = await startForcedSolver(flag, ctx);
		if (started.ok) {
			processSolver = { kind: "ready", endpoint: started.endpoint };
			return;
		}
		const message = refusal(`--${SOLVER_FLAG} ${flag}`, started.error);
		processSolver = { kind: "failed", message };
		await refuseStartup(ctx, message);
	});
	return {
		current() {
			if (processSolver !== undefined) return processSolver;
			return typeof pi.getFlag(SOLVER_FLAG) === "string"
				? { kind: "failed", message: `omp-ask-ng: the --${SOLVER_FLAG} health check has not run in this session.` }
				: { kind: "off" };
		},
	};
}
