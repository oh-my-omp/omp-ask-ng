import { isMainThread } from "node:worker_threads";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { isRecord, postmortem } from "@oh-my-pi/pi-utils";
import { parseSolverUrl, probeSolver, type SolverEndpoint, shownSolverUrl } from "./afk-solver.ts";
import { errorText } from "./errors.ts";
import { readSolverToken } from "./settings.ts";

export const SOLVER_FLAG = "afk-solver";
export const FORCED_OUTCOME_ENV = "OMP_ASK_NG_AFK_SOLVER";

type Scope = Pick<ExtensionContext, "cwd">;

export type ForcedSolver =
	| { readonly kind: "off" }
	| { readonly kind: "ready"; readonly endpoint: SolverEndpoint }
	| { readonly kind: "failed"; readonly message: string };

export type ForcedOutcome =
	| { readonly kind: "off" }
	| { readonly kind: "ready"; readonly url: string; readonly cwd: string }
	| { readonly kind: "failed"; readonly message: string };

declare global {
	var ompAskNgForcedOutcome: ForcedOutcome | undefined;
}

export interface ForcedSolverState {
	current(): Promise<ForcedSolver>;
}

type Endpoint = { readonly ok: true; readonly endpoint: SolverEndpoint } | { readonly ok: false; readonly error: string };

async function solverEndpoint(url: string, scope: Scope): Promise<Endpoint> {
	const parsed = parseSolverUrl(url);
	if (!parsed.ok) return { ok: false, error: parsed.error };
	try {
		return { ok: true, endpoint: { base: parsed.base, token: await readSolverToken(scope) } };
	} catch (error) {
		return { ok: false, error: errorText(error) };
	}
}

function refusal(subject: string, reason: string): string {
	return `omp-ask-ng: ${subject} failed its start check, so omp will not start and no ask falls back to a user form or a subagent. Reason: ${reason}`;
}

function flagGiven(flag: unknown, argv: readonly string[]): boolean {
	if (typeof flag === "string") return true;
	const end = argv.indexOf("--");
	return (end < 0 ? argv : argv.slice(0, end)).includes(`--${SOLVER_FLAG}`);
}

export async function checkForcedSolver(flag: unknown, argv: readonly string[], scope: Scope): Promise<ForcedOutcome> {
	if (!flagGiven(flag, argv)) return { kind: "off" };
	const raw = typeof flag === "string" ? flag.trim() : "";
	if (raw === "") {
		return {
			kind: "failed",
			message: refusal(`--${SOLVER_FLAG} without a URL`, `the flag has no value; pass --${SOLVER_FLAG} <url> or --${SOLVER_FLAG}=<url>.`),
		};
	}
	const subject = `--${SOLVER_FLAG} ${shownSolverUrl(raw)}`;
	const endpoint = await solverEndpoint(raw, scope);
	if (!endpoint.ok) return { kind: "failed", message: refusal(subject, endpoint.error) };
	const health = await probeSolver(endpoint.endpoint);
	if (!health.ok) return { kind: "failed", message: refusal(subject, health.error) };
	return { kind: "ready", url: endpoint.endpoint.base.href, cwd: scope.cwd };
}

export function publishForcedOutcome(outcome: ForcedOutcome): void {
	globalThis.ompAskNgForcedOutcome = outcome;
	if (outcome.kind === "off") delete process.env[FORCED_OUTCOME_ENV];
	else process.env[FORCED_OUTCOME_ENV] = JSON.stringify({ pid: process.pid, ...outcome });
}

function inheritedOutcome(): ForcedOutcome | undefined {
	const raw = process.env[FORCED_OUTCOME_ENV];
	if (raw === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(value) || value.pid !== process.pid) return undefined;
	switch (value.kind) {
		case "ready":
			return typeof value.url === "string" && typeof value.cwd === "string" ? { kind: "ready", url: value.url, cwd: value.cwd } : undefined;
		case "failed":
			return typeof value.message === "string" ? { kind: "failed", message: value.message } : undefined;
		default:
			return undefined;
	}
}

function imageOutcome(): ForcedOutcome | undefined {
	return isMainThread ? globalThis.ompAskNgForcedOutcome : inheritedOutcome();
}

export async function processForcedSolver(): Promise<ForcedSolver | undefined> {
	const outcome = imageOutcome();
	if (outcome === undefined) return undefined;
	switch (outcome.kind) {
		case "off":
		case "failed":
			return outcome;
		case "ready": {
			const endpoint = await solverEndpoint(outcome.url, { cwd: outcome.cwd });
			return endpoint.ok ? { kind: "ready", endpoint: endpoint.endpoint } : { kind: "failed", message: endpoint.error };
		}
	}
}

export async function runStartCheck(flag: unknown, argv: readonly string[], scope: Scope): Promise<ForcedOutcome | undefined> {
	if (imageOutcome() !== undefined) return undefined;
	const outcome = await checkForcedSolver(flag, argv, scope);
	publishForcedOutcome(outcome);
	return outcome;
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

export function installForcedSolver(pi: ExtensionAPI): ForcedSolverState {
	pi.registerFlag(SOLVER_FLAG, {
		type: "string",
		description:
			"Route every ask of this omp process to the external AFK solver at this http(s) URL; omp refuses to start when its GET /v1/health check fails",
	});
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const outcome = await runStartCheck(pi.getFlag(SOLVER_FLAG), process.argv, ctx);
		if (outcome?.kind === "failed") await refuseStartup(ctx, outcome.message);
	});
	return {
		async current() {
			const solver = await processForcedSolver();
			if (solver !== undefined) return solver;
			return flagGiven(pi.getFlag(SOLVER_FLAG), process.argv)
				? { kind: "failed", message: `omp-ask-ng: the --${SOLVER_FLAG} health check has not run in this session.` }
				: { kind: "off" };
		},
	};
}
