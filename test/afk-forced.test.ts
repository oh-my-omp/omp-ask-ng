import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkForcedSolver, FORCED_OUTCOME_ENV, processForcedSolver, publishForcedOutcome, runStartCheck } from "../src/afk-forced.ts";
import { SOLVER_TOKEN_ENV, SOLVER_TOKEN_FILE_ENV } from "../src/settings.ts";

let cwd: string;
let server: Bun.Server<undefined>;
let health: (request: Request) => Response = () => Response.json({ ok: true, protocolVersion: 1 });
const seen: { path: string; authorization: string | null }[] = [];
const saved = [SOLVER_TOKEN_ENV, SOLVER_TOKEN_FILE_ENV, FORCED_OUTCOME_ENV].map((key) => [key, process.env[key]] as const);

async function override(settings: Record<string, unknown>): Promise<void> {
	await Bun.write(join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-ask-ng": settings } }));
}

function solverUrl(path = "/"): string {
	return `http://127.0.0.1:${server.port}${path}`;
}

function inWorker(): Promise<unknown> {
	const worker = new Worker(new URL("./fixtures/forced-worker.ts", import.meta.url).href, { type: "module" });
	return new Promise((resolve, reject) => {
		worker.onmessage = (event) => {
			resolve(event.data);
			worker.terminate();
		};
		worker.onerror = (event) => {
			reject(new Error(event.message));
			worker.terminate();
		};
	});
}

beforeAll(async () => {
	cwd = await mkdtemp("/tmp/omp-ask-ng-forced-");
	await mkdir(join(cwd, ".omp"));
	server = Bun.serve({
		port: 0,
		fetch: (request) => {
			seen.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization") });
			return health(request);
		},
	});
});

afterAll(async () => {
	await server.stop(true);
});

afterEach(async () => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	globalThis.ompAskNgForcedOutcome = undefined;
	seen.length = 0;
	health = () => Response.json({ ok: true, protocolVersion: 1 });
	await override({});
});

describe("the --afk-solver start check", () => {
	it("stays off without the flag, also when --afk-solver only appears after --", async () => {
		expect(await checkForcedSolver(undefined, ["omp", "-p", "hello"], { cwd })).toEqual({ kind: "off" });
		expect(await checkForcedSolver(undefined, ["omp", "-p", "--", "--afk-solver"], { cwd })).toEqual({ kind: "off" });
	});

	it("refuses a bare, empty or blank flag as a missing URL", async () => {
		const cases: [unknown, string[]][] = [
			[undefined, ["omp", "--afk-solver"]],
			[undefined, ["omp", "--afk-solver", "--model", "x"]],
			["", ["omp", "--afk-solver="]],
			["  ", ["omp", "--afk-solver", "  "]],
		];
		for (const [flag, argv] of cases) {
			const outcome = await checkForcedSolver(flag, argv, { cwd });
			expect(outcome.kind === "failed" ? outcome.message : outcome).toContain("the flag has no value");
		}
	});

	it("refuses a URL with a user name or password without repeating the password in the refusal", async () => {
		for (const raw of [
			"http://user:hunter2@127.0.0.1:7/",
			"http://:hunter2@127.0.0.1:7/",
			"http://user:hunter2@127.0.0.1:abc/",
			"http://user:hunter2@[::1/",
			"http://user:hunt/er2@127.0.0.1:7/",
			"user:hunter2@127.0.0.1",
		]) {
			const outcome = await checkForcedSolver(raw, [], { cwd });
			expect(outcome.kind).toBe("failed");
			expect(outcome.kind === "failed" ? outcome.message : "").not.toMatch(/hunter2|hunt\/er2|er2@/);
		}
	});

	it("refuses a URL that is not http or https naming only its scheme, also when it carries credentials", async () => {
		const outcome = await checkForcedSolver("ftp://user:hunter2@solver.example/path?token=abc#frag", [], { cwd });
		expect(outcome.kind === "failed" ? outcome.message : outcome).toBe(
			"omp-ask-ng: --afk-solver <a ftp: URL> failed its start check, so omp will not start and no ask falls back to a user form or a subagent. Reason: the AFK solver URL uses the ftp: scheme; it must be http: or https:",
		);
	});

	it("is ready after GET /v1/health answers ok with protocol 1, sending the token from OMP_AFK_SOLVER_TOKEN_FILE", async () => {
		await override({ "afk.solverToken": "setting-token" });
		const file = join(cwd, "start.token");
		await Bun.write(file, "file-token\n");
		delete process.env[SOLVER_TOKEN_ENV];
		process.env[SOLVER_TOKEN_FILE_ENV] = file;
		expect(await checkForcedSolver(solverUrl("/broker/"), [], { cwd })).toEqual({ kind: "ready", url: solverUrl("/broker/"), cwd });
		expect(seen).toEqual([{ path: "/broker/v1/health", authorization: "Bearer file-token" }]);
	});

	it("refuses to start on an incompatible protocol, an unreachable solver, a non-http URL or an unreadable token file", async () => {
		delete process.env[SOLVER_TOKEN_ENV];
		delete process.env[SOLVER_TOKEN_FILE_ENV];
		health = () => Response.json({ ok: true, protocolVersion: 2 });
		expect((await checkForcedSolver(solverUrl(), [], { cwd })).kind).toBe("failed");
		const closed = Bun.serve({ port: 0, fetch: () => new Response() });
		const port = closed.port;
		await closed.stop(true);
		expect((await checkForcedSolver(`http://127.0.0.1:${port}`, [], { cwd })).kind).toBe("failed");
		expect((await checkForcedSolver("file:///tmp/solver", [], { cwd })).kind).toBe("failed");
		health = () => Response.json({ ok: true, protocolVersion: 1 });
		process.env[SOLVER_TOKEN_FILE_ENV] = join(cwd, "none.token");
		const unreadable = await checkForcedSolver(solverUrl(), [], { cwd });
		expect(unreadable.kind === "failed" ? unreadable.message : unreadable).toContain("cannot be read");
		expect(seen.filter((request) => request.path === "/v1/health")).toHaveLength(1);
	});
});

describe("the outcome kept for the whole process", () => {
	it("checks once per process image: a second main session of the same image does not probe again", async () => {
		expect((await runStartCheck(solverUrl(), [], { cwd }))?.kind).toBe("ready");
		expect(await runStartCheck(solverUrl(), [], { cwd })).toBeUndefined();
		expect(seen.filter((request) => request.path === "/v1/health")).toHaveLength(1);
	});

	it("checks again after the process image is replaced under the same pid, as /restart does", async () => {
		let probes = 0;
		health = () => (probes++ === 0 ? Response.json({ ok: true, protocolVersion: 1 }) : new Response("solver stopped", { status: 503 }));
		const child = Bun.spawn(
			[process.execPath, new URL("./fixtures/forced-exec.ts", import.meta.url).pathname, "before", solverUrl(), cwd],
			{
				stdout: "pipe",
				stderr: "inherit",
			},
		);
		const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		expect(code).toBe(0);
		const report = JSON.parse(stdout);
		expect(report.pidAfter).toBe(report.pidBefore);
		expect(report.first).toEqual({ kind: "ready", url: solverUrl(), cwd });
		expect(report.after.kind).toBe("failed");
		expect(report.after.message).toContain("503");
		expect(seen.filter((request) => request.path === "/v1/health")).toHaveLength(2);
	});

	it("leaves no outcome for child processes when the flag is off, replacing one inherited from a parent omp", async () => {
		process.env[FORCED_OUTCOME_ENV] = JSON.stringify({ pid: process.pid, kind: "ready", url: solverUrl(), cwd });
		expect(await runStartCheck(undefined, ["omp"], { cwd })).toEqual({ kind: "off" });
		expect(process.env[FORCED_OUTCOME_ENV]).toBeUndefined();
		expect(await inWorker()).toEqual({ route: "human" });
	});

	it("routes an ask in a worker thread of this process to the checked solver, with the token read again from its source", async () => {
		process.env[SOLVER_TOKEN_ENV] = "env-token";
		publishForcedOutcome(await checkForcedSolver(solverUrl("/broker"), [], { cwd }));
		expect(await inWorker()).toEqual({ route: "solver", base: solverUrl("/broker"), token: "env-token" });
	});

	it("routes an ask in a worker thread of a process whose check failed to a refusal", async () => {
		publishForcedOutcome({ kind: "failed", message: "health check failed" });
		expect(await inWorker()).toEqual({ route: "refused", message: "health check failed" });
	});

	it("ignores in a worker thread an outcome another process published, such as a parent omp that ran this one", async () => {
		process.env[FORCED_OUTCOME_ENV] = JSON.stringify({ pid: process.pid + 1, kind: "ready", url: solverUrl(), cwd });
		expect(await inWorker()).toEqual({ route: "human" });
	});

	it("refuses an ask whose token file became unreadable after the start check", async () => {
		delete process.env[SOLVER_TOKEN_ENV];
		const file = join(cwd, "later-removed.token");
		await Bun.write(file, "file-token\n");
		process.env[SOLVER_TOKEN_FILE_ENV] = file;
		expect((await runStartCheck(solverUrl(), [], { cwd }))?.kind).toBe("ready");
		await rm(file);
		const solver = await processForcedSolver();
		expect(solver?.kind === "failed" ? solver.message : solver).toContain("cannot be read");
	});
});
