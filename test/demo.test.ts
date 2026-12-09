import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveDemos } from "../src/demo.ts";
import type { AskQuestion } from "../src/schema.ts";
import { scratchDir } from "./harness.ts";

const GIF = Uint8Array.from([
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01,
	0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
]);

const lang = process.env.OMOMP_LANG;
let work = "";

beforeAll(async () => {
	process.env.OMOMP_LANG = "en";
	work = await scratchDir("ask-ng-demo-");
	await mkdir(path.join(work, "clips"));
	await writeFile(path.join(work, "shot.gif"), GIF);
	await writeFile(path.join(work, "flow.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>');
	await writeFile(path.join(work, "notes.txt"), "plain text\n");
	await writeFile(path.join(work, "trace.bin"), Uint8Array.from([0, 1, 2, 3]));
});

afterAll(async () => {
	if (lang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = lang;
	await rm(work, { recursive: true, force: true });
});

function withDemos(brief: AskQuestion["brief"]["demo"], options: readonly AskQuestion["options"][number]["demo"][]): AskQuestion {
	return {
		id: "layout",
		question: "Which layout should the page use?",
		brief: {
			where: "The page has one column.",
			what: "The column count.",
			how: "Two columns need a wider screen.",
			evidence: [],
			demo: brief,
		},
		options: options.map((demo, index) => ({ label: `Layout ${index + 1}`, tradeoff: "fits some screens", demo })),
	};
}

it("shows pictures inline, links every other existing file or directory, and keeps option positions", async () => {
	const frames = [{ body: "```mermaid\nflowchart LR\n  a --> b\n```", caption: "now" }];
	const demos = await resolveDemos(
		withDemos({ kind: "file", path: "shot.gif", caption: "today" }, [
			{ kind: "frames", frames },
			undefined,
			{ kind: "file", path: "flow.svg" },
			{ kind: "file", path: "notes.txt", caption: "read me" },
			{ kind: "file", path: path.join(work, "clips") },
		]),
		work,
	);
	expect(demos).toEqual({
		brief: { kind: "image", path: path.join(work, "shot.gif"), caption: "today" },
		options: [
			{ kind: "frames", frames },
			undefined,
			{ kind: "image", path: path.join(work, "flow.svg"), caption: undefined },
			{ kind: "link", url: pathToFileURL(path.join(work, "notes.txt")).href, caption: "read me" },
			{ kind: "link", url: pathToFileURL(path.join(work, "clips")).href, caption: undefined },
		],
	});
});

it("reports a missing file as unreadable with the path the agent gave, and links a binary file", async () => {
	const demos = await resolveDemos(
		withDemos(undefined, [
			{ kind: "file", path: "missing.mp4", caption: "the run" },
			{ kind: "file", path: "trace.bin" },
		]),
		work,
	);
	expect(demos).toEqual({
		brief: undefined,
		options: [
			{ kind: "unreadable", path: "missing.mp4", error: "file not found", caption: "the run" },
			{ kind: "link", url: pathToFileURL(path.join(work, "trace.bin")).href, caption: undefined },
		],
	});
});
