import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { clearToolTopics, listToolTopics, resolveToolTopic } from "../omomp-shared/internal-url.ts";
import { DESCRIPTION, docTopics, registerAskTopics, routingTopicBody } from "../src/description.ts";
import {
	readAfkPolicy,
	readReadabilityJudge,
	readSolverToken,
	readSolverUrl,
	SettingsError,
	SOLVER_TOKEN_ENV,
	SOLVER_TOKEN_FILE_ENV,
} from "../src/settings.ts";

let cwd: string;
const lang = process.env.OMOMP_LANG;
const tokenEnv = process.env[SOLVER_TOKEN_ENV];
const tokenFileEnv = process.env[SOLVER_TOKEN_FILE_ENV];

function restore(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

beforeAll(async () => {
	cwd = await mkdtemp("/tmp/omp-ask-ng-settings-");
	await mkdir(join(cwd, ".omp"));
});

afterAll(() => {
	restore("OMOMP_LANG", lang);
});

afterEach(() => {
	clearToolTopics("omp-ask-ng");
	restore(SOLVER_TOKEN_ENV, tokenEnv);
	restore(SOLVER_TOKEN_FILE_ENV, tokenFileEnv);
});

async function override(settings: Record<string, unknown>): Promise<void> {
	await Bun.write(join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-ask-ng": settings } }));
}

describe("native plugin settings", () => {
	it("judges readability by default, honours false, and rejects a non-boolean", async () => {
		await override({});
		expect(await readReadabilityJudge({ cwd })).toBe(true);
		await override({ "readability.judge": false });
		expect(await readReadabilityJudge({ cwd })).toBe(false);
		await override({ "readability.judge": "false" });
		await expect(readReadabilityJudge({ cwd })).rejects.toBeInstanceOf(SettingsError);
	});

	it("reads project overrides only from .omp and falls back to the default when that file is malformed", async () => {
		await mkdir(join(cwd, ".claude"));
		await Bun.write(
			join(cwd, ".claude/plugin-overrides.json"),
			JSON.stringify({ settings: { "omp-ask-ng": { "readability.judge": false } } }),
		);
		await override({});
		expect(await readReadabilityJudge({ cwd })).toBe(true);
		await override({ "readability.judge": false });
		expect(await readReadabilityJudge({ cwd })).toBe(false);
		await Bun.write(join(cwd, ".omp/plugin-overrides.json"), "{");
		expect(await readReadabilityJudge({ cwd })).toBe(true);
	});

	it("answers /afk asks with the read-only subagent by default, keeps defer and proxy, and rejects anything else", async () => {
		await override({});
		expect(await readAfkPolicy({ cwd })).toBe("subagent");
		await override({ "afk.askPolicy": "defer" });
		expect(await readAfkPolicy({ cwd })).toBe("defer");
		await override({ "afk.askPolicy": "proxy" });
		expect(await readAfkPolicy({ cwd })).toBe("proxy");
		await override({ "afk.askPolicy": "human" });
		await expect(readAfkPolicy({ cwd })).rejects.toBeInstanceOf(SettingsError);
	});

	it("reads afk.solverUrl trimmed and treats an empty value as no solver", async () => {
		await override({});
		expect(await readSolverUrl({ cwd })).toBeUndefined();
		await override({ "afk.solverUrl": "  http://127.0.0.1:7070/broker  " });
		expect(await readSolverUrl({ cwd })).toBe("http://127.0.0.1:7070/broker");
		await override({ "afk.solverUrl": 7070 });
		await expect(readSolverUrl({ cwd })).rejects.toBeInstanceOf(SettingsError);
	});

	it("takes the solver token from OMP_AFK_SOLVER_TOKEN, then the token file, then afk.solverToken", async () => {
		const file = join(cwd, "solver.token");
		await Bun.write(file, "  file-token\n");
		await override({ "afk.solverToken": "setting-token" });
		delete process.env[SOLVER_TOKEN_ENV];
		delete process.env[SOLVER_TOKEN_FILE_ENV];
		expect(await readSolverToken({ cwd })).toBe("setting-token");
		process.env[SOLVER_TOKEN_FILE_ENV] = file;
		expect(await readSolverToken({ cwd })).toBe("file-token");
		process.env[SOLVER_TOKEN_ENV] = "env-token";
		expect(await readSolverToken({ cwd })).toBe("env-token");
		delete process.env[SOLVER_TOKEN_ENV];
		delete process.env[SOLVER_TOKEN_FILE_ENV];
		await override({});
		expect(await readSolverToken({ cwd })).toBeUndefined();
	});

	it("refuses a token file that cannot be read or is empty instead of falling back", async () => {
		await override({ "afk.solverToken": "setting-token" });
		delete process.env[SOLVER_TOKEN_ENV];
		process.env[SOLVER_TOKEN_FILE_ENV] = join(cwd, "missing.token");
		await expect(readSolverToken({ cwd })).rejects.toThrow(
			`${SOLVER_TOKEN_FILE_ENV} ${JSON.stringify(join(cwd, "missing.token"))} cannot be read`,
		);
		const empty = join(cwd, "empty.token");
		await Bun.write(empty, " \n");
		process.env[SOLVER_TOKEN_FILE_ENV] = empty;
		await expect(readSolverToken({ cwd })).rejects.toThrow(`${SOLVER_TOKEN_FILE_ENV} ${JSON.stringify(empty)} is empty`);
	});
	it("renders the diagnostic in the current language", () => {
		process.env.OMOMP_LANG = "zh";
		expect(new SettingsError().message).toContain("必须为 true 或 false");
		process.env.OMOMP_LANG = "en";
		expect(new SettingsError().message).toContain("must be true or false");
	});
});

it("registers the routing topic the description points to under help://ask/routing and docTopics", () => {
	registerAskTopics();
	expect(DESCRIPTION).toContain("help://ask/routing");

	const topics = listToolTopics("ask");
	expect(topics.map((doc) => doc.topic)).toEqual(["routing"]);

	const resolved = resolveToolTopic("ask", "routing");
	expect(resolved).toBeDefined();
	const body = routingTopicBody();
	expect(resolved?.content).toBe(body);
	expect(docTopics()).toEqual({ routing: body });
});
