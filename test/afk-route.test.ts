import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type { ForcedSolver } from "../src/afk-forced.ts";
import { routeOf } from "../src/afk-route.ts";
import { SOLVER_TOKEN_ENV, SOLVER_TOKEN_FILE_ENV } from "../src/settings.ts";

let cwd: string;
const tokenEnv = process.env[SOLVER_TOKEN_ENV];
const tokenFileEnv = process.env[SOLVER_TOKEN_FILE_ENV];

function restore(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

async function override(settings: Record<string, unknown>): Promise<void> {
	await Bun.write(join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-ask-ng": settings } }));
}

const off: ForcedSolver = { kind: "off" };
const forcedEndpoint = { base: new URL("http://127.0.0.1:9/forced"), token: "forced-token" };
const forced: ForcedSolver = { kind: "ready", endpoint: forcedEndpoint };

beforeAll(async () => {
	cwd = await mkdtemp("/tmp/omp-ask-ng-route-");
	await mkdir(join(cwd, ".omp"));
});

afterEach(() => {
	restore(SOLVER_TOKEN_ENV, tokenEnv);
	restore(SOLVER_TOKEN_FILE_ENV, tokenFileEnv);
});

describe("which backend answers an ask", () => {
	it("routes every ask of a --afk-solver process to that solver, ahead of afk.solverUrl and the policy, with or without a goal", async () => {
		await override({ "afk.solverUrl": "http://127.0.0.1:8/configured", "afk.askPolicy": "defer" });
		expect(await routeOf(forced, "goal-1:entry", { cwd })).toEqual({ kind: "solver", endpoint: forcedEndpoint, goal: "goal-1:entry" });
		expect(await routeOf(forced, undefined, { cwd })).toEqual({ kind: "solver", endpoint: forcedEndpoint, goal: undefined });
	});

	it("routes every ask after a failed --afk-solver start to a refusal, never to the form or a subagent", async () => {
		await override({});
		expect(await routeOf({ kind: "failed", message: "health check failed" }, "goal-1:entry", { cwd })).toEqual({
			kind: "refused",
			message: "health check failed",
		});
		expect(await routeOf({ kind: "failed", message: "health check failed" }, undefined, { cwd })).toEqual({
			kind: "refused",
			message: "health check failed",
		});
	});

	it("routes an ask outside an /afk goal to the user form even when afk.solverUrl is set", async () => {
		await override({ "afk.solverUrl": "http://127.0.0.1:8/configured" });
		expect(await routeOf(off, undefined, { cwd })).toEqual({ kind: "human" });
	});

	it("routes an /afk ask to afk.solverUrl ahead of the policy, and an invalid URL to a refusal", async () => {
		await override({ "afk.solverUrl": "http://127.0.0.1:8/configured", "afk.askPolicy": "proxy" });
		const route = await routeOf(off, "goal-1:entry", { cwd });
		expect(route.kind === "solver" ? [route.endpoint.base.href, route.goal] : route).toEqual([
			"http://127.0.0.1:8/configured",
			"goal-1:entry",
		]);
		await override({ "afk.solverUrl": "ftp://127.0.0.1/solver", "afk.askPolicy": "proxy" });
		const refused = await routeOf(off, "goal-1:entry", { cwd });
		expect(refused.kind).toBe("refused");
		expect(refused.kind === "refused" ? refused.message : "").toStartWith("afk.solverUrl: ");
	});

	it("routes an /afk ask to a refusal that repeats neither the password nor a non-http URL when afk.solverUrl carries credentials", async () => {
		for (const url of [
			"http://user:hunter2@127.0.0.1:8/configured",
			"http://user:hunter2@127.0.0.1:abc/",
			"ftp://user:hunter2@solver.example/path?token=abc#frag",
		]) {
			await override({ "afk.solverUrl": url });
			const route = await routeOf(off, "goal-1:entry", { cwd });
			expect(route.kind).toBe("refused");
			expect(route.kind === "refused" ? route.message : "").toStartWith("afk.solverUrl: ");
			expect(route.kind === "refused" ? route.message : "").not.toMatch(/hunter2|solver\.example|\/path|token=abc/);
		}
	});

	it("routes an /afk ask to a refusal when afk.solverUrl is not a string", async () => {
		await override({ "afk.solverUrl": 42 });
		const route = await routeOf(off, "goal-1:entry", { cwd });
		expect(route.kind).toBe("refused");
		expect(route.kind === "refused" ? route.message : "").toContain("afk.solverUrl");
	});

	it("routes an /afk ask to a refusal when the token file named for afk.solverUrl cannot be read", async () => {
		await override({ "afk.solverUrl": "http://127.0.0.1:8/configured" });
		delete process.env[SOLVER_TOKEN_ENV];
		process.env[SOLVER_TOKEN_FILE_ENV] = join(cwd, "absent.token");
		const route = await routeOf(off, "goal-1:entry", { cwd });
		expect(route.kind === "refused" ? route.message : route).toContain(
			`${SOLVER_TOKEN_FILE_ENV} ${JSON.stringify(join(cwd, "absent.token"))} cannot be read`,
		);
	});

	it("routes an /afk ask to a refusal when afk.askPolicy is not subagent, defer or proxy", async () => {
		for (const policy of ["human", "", 42, null]) {
			await override({ "afk.askPolicy": policy });
			const route = await routeOf(off, "goal-1:entry", { cwd });
			expect(route.kind === "refused" ? route.message : route).toContain("afk.askPolicy");
		}
	});

	it("routes an /afk ask without afk.solverUrl to the read-only subagent by default, and to explicit defer and proxy", async () => {
		await override({});
		expect(await routeOf(off, "goal-1:entry", { cwd })).toEqual({ kind: "subagent", goal: "goal-1:entry" });
		await override({ "afk.askPolicy": "defer" });
		expect(await routeOf(off, "goal-1:entry", { cwd })).toEqual({ kind: "away", away: { policy: "defer", goal: "goal-1:entry" } });
		await override({ "afk.askPolicy": "proxy" });
		expect(await routeOf(off, "goal-1:entry", { cwd })).toEqual({ kind: "away", away: { policy: "proxy", goal: "goal-1:entry" } });
	});
});
