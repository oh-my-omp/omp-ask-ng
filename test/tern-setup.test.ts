import { afterEach, describe, expect, it } from "bun:test";
import { realpath } from "node:fs/promises";
import { z } from "@oh-my-pi/omptype/zod";
import { type FakeTern, type FakeTernSetup, fakeTern } from "./tern-cli-fake.ts";
import { readTernManifest, TERN_DIR } from "./tern-plugin-files.ts";

const FIXTURE = new URL("./fixtures/tern-notice.ts", import.meta.url).pathname;
const SYSTEM_PATH = "/usr/bin:/bin";
const WARNING_HEAD = "omp-ask-ng: Tern's omp view shows an option's tradeoff lines run together, because its Tern plugin did not load:\n";

const sessionStartSchema = z.object({
	notices: z.array(z.object({ level: z.string(), text: z.string() })),
	errors: z.array(z.string()),
});

interface SessionStart {
	readonly notices: readonly { readonly level: string; readonly text: string }[];
	readonly errors: readonly string[];
}

const started: FakeTern[] = [];

afterEach(async () => {
	await Promise.all(started.splice(0).map((tern) => tern.remove()));
});

async function withTern(setup: FakeTernSetup = {}): Promise<FakeTern> {
	const tern = await fakeTern(setup);
	started.push(tern);
	return tern;
}

async function sessionStart(
	searchPath: string,
	options: { readonly lang?: "en" | "zh"; readonly agent?: "subagent" } = {},
): Promise<SessionStart> {
	const child = Bun.spawn([process.execPath, FIXTURE, ...(options.agent === undefined ? [] : [options.agent])], {
		env: { ...process.env, PATH: searchPath, OMOMP_LANG: options.lang ?? "en" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`the session-start fixture exited ${code}: ${stderr}`);
	return sessionStartSchema.parse(JSON.parse(stdout.trim().split("\n").at(-1) ?? "null"));
}

async function plugin() {
	const manifest = await readTernManifest();
	return { id: manifest.id, version: manifest.version, dir: await realpath(TERN_DIR) };
}

describe("the Tern plugin at the start of a main session", () => {
	it("stays silent without a tern on PATH", async () => {
		expect(await sessionStart(SYSTEM_PATH)).toEqual({ notices: [], errors: [] });
	}, 60_000);

	it("links the packaged plugin into a Tern that never had it and stays silent once Tern loaded it", async () => {
		const { id, dir } = await plugin();
		const tern = await withTern();
		expect(await sessionStart(`${tern.bin}:${SYSTEM_PATH}`)).toEqual({ notices: [], errors: [] });
		expect(await tern.calls()).toEqual(["dir", `link ${dir}`, "list"]);
		expect(await tern.linkOf(id)).toBe(dir);
	}, 60_000);

	it("reloads a Tern that runs an older copy and tells the user which version it loaded", async () => {
		const { id, version, dir } = await plugin();
		const tern = await withTern({ linked: dir, loaded: { id, version: "0.0.0" } });
		expect(await sessionStart(`${tern.bin}:${SYSTEM_PATH}`)).toEqual({
			notices: [{ level: "info", text: `omp-ask-ng: Tern plugin loaded ${version} (was 0.0.0)` }],
			errors: [],
		});
		expect(await tern.calls()).toEqual(["dir", "list", `reload ${id}`, "list"]);
	}, 60_000);

	it("names no earlier version when Tern had not loaded the plugin at all", async () => {
		const { version, dir } = await plugin();
		const tern = await withTern({ linked: dir });
		expect((await sessionStart(`${tern.bin}:${SYSTEM_PATH}`)).notices).toEqual([
			{ level: "info", text: `omp-ask-ng: Tern plugin loaded ${version}` },
		]);
	}, 60_000);

	it("speaks Chinese when OMOMP_LANG asks for it", async () => {
		const { id, version, dir } = await plugin();
		const tern = await withTern({ linked: dir, loaded: { id, version: "0.0.0" } });
		expect((await sessionStart(`${tern.bin}:${SYSTEM_PATH}`, { lang: "zh" })).notices).toEqual([
			{ level: "info", text: `omp-ask-ng: Tern 插件已加载 ${version}（原为 0.0.0）` },
		]);
	}, 60_000);

	it("replaces a plugin Tern refuses to link once by removing it and linking again", async () => {
		const { id, dir } = await plugin();
		const tern = await withTern({ fail: { link: { message: `plugin ${id} is installed`, once: true } } });
		expect(await sessionStart(`${tern.bin}:${SYSTEM_PATH}`)).toEqual({ notices: [], errors: [] });
		expect(await tern.calls()).toEqual(["dir", `link ${dir}`, `remove ${id}`, `link ${dir}`, "list"]);
		expect(await tern.linkOf(id)).toBe(dir);
	}, 60_000);

	it("warns with both of Tern's diagnostics when the link and the removal fail", async () => {
		const { id, dir } = await plugin();
		const tern = await withTern({ fail: { link: { message: "link refused" }, remove: { message: "remove refused" } } });
		const [notice, ...rest] = (await sessionStart(`${tern.bin}:${SYSTEM_PATH}`)).notices;
		expect(rest).toEqual([]);
		expect(notice?.level).toBe("warning");
		expect(notice?.text).toBe(
			`${WARNING_HEAD}tern plugin link: tern plugin link ${dir} --json exited 3: link refused\ntern plugin remove: tern plugin remove ${id} --json exited 3: remove refused`,
		);
		expect(await tern.calls()).toEqual(["dir", `link ${dir}`, `remove ${id}`]);
	}, 60_000);

	it("warns with Tern's diagnostic when Tern cannot list its plugins", async () => {
		const { dir } = await plugin();
		const tern = await withTern({ linked: dir, fail: { list: { message: "daemon unreachable" } } });
		expect((await sessionStart(`${tern.bin}:${SYSTEM_PATH}`)).notices).toEqual([
			{ level: "warning", text: `${WARNING_HEAD}tern plugin list: tern plugin list --json exited 3: daemon unreachable` },
		]);
	}, 60_000);

	it("warns when a reload leaves Tern on the older copy", async () => {
		const { id, version, dir } = await plugin();
		const tern = await withTern({ linked: dir, loaded: { id, version: "0.0.0" }, stuck: true });
		expect((await sessionStart(`${tern.bin}:${SYSTEM_PATH}`)).notices).toEqual([
			{ level: "warning", text: `${WARNING_HEAD}Tern runs 0.0.0, the package has ${version}` },
		]);
		expect(await tern.calls()).toEqual(["dir", "list", `reload ${id}`, "list"]);
	}, 60_000);
});

describe("the Tern plugin at the start of a subagent session", () => {
	it("still sets the plugin up but leaves the notice to the main session", async () => {
		const { id, dir } = await plugin();
		const tern = await withTern({ linked: dir, loaded: { id, version: "0.0.0" } });
		expect(await sessionStart(`${tern.bin}:${SYSTEM_PATH}`, { agent: "subagent" })).toEqual({ notices: [], errors: [] });
		expect(await tern.calls()).toEqual(["dir", "list", `reload ${id}`, "list"]);
	}, 60_000);
});
