import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import { compileForm } from "../src/form.ts";
import { type AskParamsWire, parseParams } from "../src/schema.ts";
import { askPage, nativeAskSurface, type WireDocument } from "./ask-form-wire.ts";
import { question } from "./harness.ts";
import { definedBlocks, drawDemoBlock } from "./tern-demo-block.ts";
import { loadTernFake, luauLiteral, type TernFake } from "./tern-fake.ts";
import { readTernManifest, ternSource } from "./tern-plugin-files.ts";

const AGENT = 7;
const PNG = Uint8Array.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01,
	0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const demosSchema = z.array(z.object({ label: z.string(), path: z.string(), caption: z.string().optional() }));

const callsSchema = z.array(
	z.union([
		z.object({
			op: z.literal("new_block"),
			pane: z.number(),
			kind: z.string(),
			args: z.array(z.string()),
			how: z.string(),
			opts: z.object({ focus: z.boolean(), target: z.number(), dir: z.string() }),
		}),
		z.object({ op: z.literal("close"), pane: z.number() }),
	]),
);

interface Demo {
	readonly label: string;
	readonly path: string;
	readonly caption?: string;
}

type WindowCall = { readonly opened: readonly Demo[]; readonly pane: number; readonly beside: number } | { readonly closed: number };

interface Screens {
	readonly cwd: string;
	readonly cache: WireDocument;
	readonly region: WireDocument;
	readonly plain: WireDocument;
	readonly pairFirst: WireDocument;
	readonly pairSecond: WireDocument;
	readonly olderThenCache: WireDocument;
}

const lang = process.env.OMOMP_LANG;
let screens: Screens;
let kind = "";
const opened: TernFake[] = [];

function clip(name: string): string {
	return path.join(screens.cwd, "clips", name);
}

const COLD_START = "cold start 冷启动 100%.mp4";

const CACHE_QUESTION: AskParamsWire["questions"][number] = {
	...question("cache"),
	demo_file: { path: `clips/${COLD_START}`, caption: "the cold start — before the cache" },
	options: [
		{ label: "Keep it", tradeoff: "Keeping it is fast.", demo_file: { path: "clips/keep.mov" } },
		{ label: "Change it", tradeoff: "Changing it is fresh.", demo_file: { path: "pictures/chart.png", caption: "the chart" } },
	],
};

const REGION_QUESTION: AskParamsWire["questions"][number] = {
	...question("region", ["EU", "US"]),
	options: [
		{ label: "EU", tradeoff: "Closer to the users.", demo_file: { path: "clips/region.webm", caption: "EU latency" } },
		{ label: "US", tradeoff: "Closer to the servers." },
	],
};

beforeAll(async () => {
	process.env.OMOMP_LANG = "en";
	const manifest = await readTernManifest();
	kind = `${manifest.id}.${manifest.blocks[0]?.id}`;
	const page = await askPage();
	await mkdir(path.join(page.cwd, "clips"));
	await mkdir(path.join(page.cwd, "pictures"));
	for (const name of [COLD_START, "keep.mov", "region.webm"]) await writeFile(path.join(page.cwd, "clips", name), "not a picture");
	await writeFile(path.join(page.cwd, "pictures/chart.png"), PNG);
	const cache = await page.form({ questions: [CACHE_QUESTION] });
	const region = await page.form({ questions: [REGION_QUESTION] });
	const plain = await page.form({ questions: [question("retry")] });
	const pair = await page.form({ questions: [CACHE_QUESTION, REGION_QUESTION] });
	screens = {
		cwd: page.cwd,
		cache: nativeAskSurface([{ html: cache }]),
		region: nativeAskSurface([{ html: region }]),
		plain: nativeAskSurface([{ html: plain }]),
		pairFirst: nativeAskSurface([{ html: pair }]),
		pairSecond: nativeAskSurface([{ html: pair, advance: 1 }]),
		olderThenCache: nativeAskSurface([{ html: region }, { html: cache }]),
	};
});

afterAll(() => {
	if (lang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = lang;
});

afterEach(() => {
	for (const fake of opened.splice(0)) fake.destroy();
});

function cacheDemos(): Demo[] {
	return [
		{ label: "Demo", path: clip(COLD_START), caption: "the cold start — before the cache" },
		{ label: "Keep it: demo", path: clip("keep.mov") },
	];
}

function regionDemos(): Demo[] {
	return [{ label: "EU: demo", path: clip("region.webm"), caption: "EU latency" }];
}

async function windowHalf(): Promise<TernFake> {
	const manifest = await readTernManifest();
	const fake = await loadTernFake([{ name: manifest.window, source: await ternSource(manifest.window) }]);
	opened.push(fake);
	return fake;
}

async function show(fake: TernFake, pane: number, doc: WireDocument): Promise<void> {
	await fake.run(`fake.setSurface(${pane}, ${luauLiteral(doc)})`);
}

async function emit(fake: TernFake, name: string, ev?: object): Promise<void> {
	await fake.run(`fake.emit(${luauLiteral(name)}, ${luauLiteral(ev)})`);
}

async function calls(fake: TernFake): Promise<WindowCall[]> {
	return callsSchema.parse(await fake.json("fake.takeLog()")).map((call) => {
		if (call.op === "close") return { closed: call.pane };
		expect({ kind: call.kind, how: call.how, focus: call.opts.focus, dir: call.opts.dir }).toEqual({
			kind,
			how: "beside",
			focus: false,
			dir: "right",
		});
		const [demos, ...rest] = call.args;
		expect(rest).toEqual([]);
		return { opened: demosSchema.parse(JSON.parse(demos ?? "null")), pane: call.pane, beside: call.opts.target };
	});
}

async function pendingPolls(fake: TernFake): Promise<number> {
	return z.number().parse(await fake.json("tostring(fake.pendingTimers())"));
}

async function waitingOn(doc: WireDocument): Promise<{ readonly fake: TernFake; readonly block: number }> {
	const fake = await windowHalf();
	await fake.run(`fake.setPane({ pane = ${AGENT}, kind = "agent", title = "omp" })`);
	await show(fake, AGENT, doc);
	await emit(fake, "agent_state", { pane: AGENT, old: "working", new: "waiting_input" });
	const [first, ...rest] = await calls(fake);
	expect(rest).toEqual([]);
	if (first === undefined || !("opened" in first)) throw new Error(`the window opened no demo block: ${JSON.stringify(first)}`);
	return { fake, block: first.pane };
}

describe("the window half while an omp pane waits for an answer", () => {
	it("opens the open question's file demos beside the pane, without the keyboard, and leaves out the pictures the form draws itself", async () => {
		const fake = await windowHalf();
		await fake.run(`fake.setPane({ pane = ${AGENT}, kind = "agent", title = "omp" })`);
		await show(fake, AGENT, screens.cache);
		await emit(fake, "agent_state", { pane: AGENT, old: "working", new: "waiting_input" });
		expect(await calls(fake)).toEqual([{ opened: cacheDemos(), pane: expect.any(Number), beside: AGENT }]);
	});

	it("keeps the block while the question stays and opens it again with the demos of a new question", async () => {
		const { fake, block } = await waitingOn(screens.cache);
		await fake.run("fake.tick()");
		expect(await calls(fake)).toEqual([]);
		await show(fake, AGENT, screens.region);
		await fake.run("fake.tick()");
		expect(await calls(fake)).toEqual([{ closed: block }, { opened: regionDemos(), pane: expect.any(Number), beside: AGENT }]);
	});

	it("follows the form from one question to the next", async () => {
		const { fake, block } = await waitingOn(screens.pairFirst);
		await show(fake, AGENT, screens.pairSecond);
		await fake.run("fake.tick()");
		expect(await calls(fake)).toEqual([{ closed: block }, { opened: regionDemos(), pane: expect.any(Number), beside: AGENT }]);
	});

	it("closes the block and opens none when the open question has no file demos", async () => {
		const { fake, block } = await waitingOn(screens.cache);
		await show(fake, AGENT, screens.plain);
		await fake.run("fake.tick()");
		expect(await calls(fake)).toEqual([{ closed: block }]);
	});

	it("reads the last ask card on the surface", async () => {
		const fake = await windowHalf();
		await fake.run(`fake.setPane({ pane = ${AGENT}, kind = "agent", title = "omp" })`);
		await show(fake, AGENT, screens.olderThenCache);
		await emit(fake, "agent_state", { pane: AGENT, new: "waiting_input" });
		expect(await calls(fake)).toEqual([{ opened: cacheDemos(), pane: expect.any(Number), beside: AGENT }]);
	});

	it("leaves a block the user closed closed until the demos change", async () => {
		const { fake, block } = await waitingOn(screens.cache);
		await fake.run(`fake.removePane(${block})`);
		await emit(fake, "pane_closed", { pane: block });
		await fake.run("fake.tick()");
		expect(await calls(fake)).toEqual([]);
		await show(fake, AGENT, screens.region);
		await fake.run("fake.tick()");
		expect(await calls(fake)).toEqual([{ opened: regionDemos(), pane: expect.any(Number), beside: AGENT }]);
	});

	it("polls each waiting pane once however often it reports waiting", async () => {
		const { fake } = await waitingOn(screens.cache);
		await emit(fake, "agent_state", { pane: AGENT, old: "waiting_input", new: "waiting_input" });
		expect(await pendingPolls(fake)).toBe(1);
		expect(await calls(fake)).toEqual([]);
	});

	it("watches no pane outside its own window", async () => {
		const fake = await windowHalf();
		await show(fake, AGENT, screens.cache);
		await emit(fake, "agent_state", { pane: AGENT, new: "waiting_input" });
		expect({ calls: await calls(fake), polls: await pendingPolls(fake) }).toEqual({ calls: [], polls: 0 });
	});
});

describe("the window half when the pane stops waiting", () => {
	const endings: readonly { readonly name: string; readonly event: string; readonly payload: object }[] = [
		{ name: "the agent works again", event: "agent_state", payload: { pane: AGENT, old: "waiting_input", new: "working" } },
		{ name: "the agent finishes", event: "agent_finished", payload: { pane: AGENT, result: "done" } },
		{ name: "the pane closes", event: "pane_closed", payload: { pane: AGENT } },
	];
	for (const ending of endings) {
		it(`closes the block and stops polling when ${ending.name}`, async () => {
			const { fake, block } = await waitingOn(screens.cache);
			await emit(fake, ending.event, ending.payload);
			expect({ calls: await calls(fake), polls: await pendingPolls(fake) }).toEqual({ calls: [{ closed: block }], polls: 0 });
			await fake.run("fake.tick()");
			expect(await calls(fake)).toEqual([]);
		});
	}
});

describe("the window half when the window starts", () => {
	it("closes the demo blocks left from before and watches only the omp panes already waiting", async () => {
		const fake = await windowHalf();
		await fake.run(`fake.setPane({ pane = 50, kind = "plugin", title = "old", block = ${luauLiteral(kind)} })`);
		await fake.run(`fake.setPane({ pane = 51, kind = "plugin", title = "other", block = "another-plugin.view" })`);
		await fake.run(`fake.setPane({ pane = ${AGENT}, kind = "agent", title = "omp" })`);
		await fake.run(`fake.setPane({ pane = 8, kind = "agent", title = "busy omp" })`);
		await show(fake, AGENT, screens.cache);
		await show(fake, 8, screens.region);
		await fake.run(`fake.setAgents({ { pane = ${AGENT}, state = "waiting_input" }, { pane = 8, state = "working" } })`);
		await emit(fake, "window_start");
		expect(await calls(fake)).toEqual([{ closed: 50 }, { opened: cacheDemos(), pane: expect.any(Number), beside: AGENT }]);
	});
});

describe("the demo block the window half opens", () => {
	it("is a block the host half defines, and draws each file demo of the ask as that file's media under the label the form gave it", async () => {
		const manifest = await readTernManifest();
		const fake = await windowHalf();
		await fake.run(`fake.setPane({ pane = ${AGENT}, kind = "agent", title = "omp" })`);
		await show(fake, AGENT, screens.cache);
		await emit(fake, "agent_state", { pane: AGENT, new: "waiting_input" });
		const [call, ...rest] = callsSchema.parse(await fake.json("fake.takeLog()"));
		expect(rest).toEqual([]);
		if (call?.op !== "new_block") throw new Error(`the window opened no block: ${JSON.stringify(call)}`);
		const [plugin, block, ...extra] = call.kind.split(".");
		expect({ plugin, extra }).toEqual({ plugin: manifest.id, extra: [] });
		expect(await definedBlocks()).toContain(block ?? "");
		expect(await drawDemoBlock(block ?? "", call.args)).toEqual({
			title: "Demo · Keep it: demo",
			demos: [
				{
					role: "omp-ask-ng.demo.0",
					head: [{ t: "Demo", s: "strong" }],
					parts: [{ caption: [{ t: "the cold start — before the cache", s: "muted" }] }, { media: clip(COLD_START) }],
				},
				{ role: "omp-ask-ng.demo.1", head: [{ t: "Keep it: demo", s: "strong" }], parts: [{ media: clip("keep.mov") }] },
			],
		});
	});
});

describe("the window half reading demo file URLs written on Windows", () => {
	it("turns a drive-letter URL and a network-share URL back into paths Tern can open", async () => {
		const parsed = parseParams({ questions: [question("share")] });
		if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
		const html = compileForm(
			parsed.questions,
			[[]],
			[
				{
					brief: { kind: "link", url: pathToFileURL("D:\\clips\\cold start.mp4", { windows: true }).href, caption: "drive" },
					options: [{ kind: "link", url: pathToFileURL("\\\\nas\\share\\review.mp4", { windows: true }).href }, undefined],
				},
			],
		);
		const fake = await windowHalf();
		await fake.run(`fake.setPane({ pane = ${AGENT}, kind = "agent", title = "omp" })`);
		await show(fake, AGENT, nativeAskSurface([{ html }]));
		await emit(fake, "agent_state", { pane: AGENT, new: "waiting_input" });
		expect(await calls(fake)).toEqual([
			{
				opened: [
					{ label: "Demo", path: "D:/clips/cold start.mp4", caption: "drive" },
					{ label: "Keep it: demo", path: "//nas/share/review.mp4" },
				],
				pane: expect.any(Number),
				beside: AGENT,
			},
		]);
	});
});
