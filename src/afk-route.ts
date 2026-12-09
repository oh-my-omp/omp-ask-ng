import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ForcedSolver } from "./afk-forced.ts";
import { parseSolverUrl, type SolverEndpoint } from "./afk-solver.ts";
import { errorText } from "./errors.ts";
import { type AfkPolicy, readAfkPolicy, readSolverToken, readSolverUrl } from "./settings.ts";

export type AwayPolicy = { readonly policy: "defer" | "proxy"; readonly goal: string };

export type Route =
	| { readonly kind: "human" }
	| { readonly kind: "away"; readonly away: AwayPolicy }
	| { readonly kind: "solver"; readonly endpoint: SolverEndpoint; readonly goal: string | undefined }
	| { readonly kind: "subagent"; readonly goal: string }
	| { readonly kind: "refused"; readonly message: string };

export async function routeOf(forced: ForcedSolver, goal: string | undefined, scope: Pick<ExtensionContext, "cwd">): Promise<Route> {
	switch (forced.kind) {
		case "ready":
			return { kind: "solver", endpoint: forced.endpoint, goal };
		case "failed":
			return { kind: "refused", message: forced.message };
		case "off":
			break;
	}
	if (goal === undefined) return { kind: "human" };
	let url: string | undefined;
	try {
		url = await readSolverUrl(scope);
	} catch (error) {
		return { kind: "refused", message: errorText(error) };
	}
	if (url !== undefined) {
		const parsed = parseSolverUrl(url);
		if (!parsed.ok) return { kind: "refused", message: `afk.solverUrl: ${parsed.error}` };
		let token: string | undefined;
		try {
			token = await readSolverToken(scope);
		} catch (error) {
			return { kind: "refused", message: errorText(error) };
		}
		return { kind: "solver", endpoint: { base: parsed.base, token }, goal };
	}
	let policy: AfkPolicy;
	try {
		policy = await readAfkPolicy(scope);
	} catch (error) {
		return { kind: "refused", message: errorText(error) };
	}
	switch (policy) {
		case "subagent":
			return { kind: "subagent", goal };
		case "defer":
		case "proxy":
			return { kind: "away", away: { policy, goal } };
	}
}
