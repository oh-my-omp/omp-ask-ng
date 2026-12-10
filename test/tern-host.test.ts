import { describe, expect, it } from "bun:test";
import { type DrawnBlock, definedBlocks, drawDemoBlock } from "./tern-demo-block.ts";
import { readTernManifest } from "./tern-plugin-files.ts";

async function openDemoBlock(args: readonly string[]): Promise<DrawnBlock> {
	const [block] = (await readTernManifest()).blocks;
	if (block === undefined) throw new Error("the manifest declares no block");
	return drawDemoBlock(block.id, args);
}

describe("the demo block of the host half", () => {
	it("is the one block the manifest declares", async () => {
		const manifest = await readTernManifest();
		expect(await definedBlocks()).toEqual(manifest.blocks.map((block) => block.id));
	});

	it("draws one card per demo in the form's order, headed by its label, with the caption over the file's media", async () => {
		const demos = [
			{ label: "Demo", path: "/work/clips/cold start.mp4", caption: "the cold start — before the cache" },
			{ label: "Keep it: demo", path: "D:/clips/keep.mov" },
		];
		expect(await openDemoBlock([JSON.stringify(demos)])).toEqual({
			title: "Demo · Keep it: demo",
			demos: [
				{
					role: "omp-ask-ng.demo.0",
					head: [{ t: "Demo", s: "strong" }],
					parts: [{ caption: [{ t: "the cold start — before the cache", s: "muted" }] }, { media: "/work/clips/cold start.mp4" }],
				},
				{ role: "omp-ask-ng.demo.1", head: [{ t: "Keep it: demo", s: "strong" }], parts: [{ media: "D:/clips/keep.mov" }] },
			],
		});
	});

	it("skips entries without a string label and path, and drops a caption that is not a string", async () => {
		const args = [
			JSON.stringify([{ label: "A", path: "/a", caption: 7 }, { label: 3, path: "/b" }, { path: "/c" }, "d", { label: "E", path: "/e" }]),
		];
		const block = await openDemoBlock(args);
		expect(block.title).toBe("A · E");
		expect(block.demos.map((demo) => ({ role: demo.role, parts: demo.parts }))).toEqual([
			{ role: "omp-ask-ng.demo.0", parts: [{ media: "/a" }] },
			{ role: "omp-ask-ng.demo.1", parts: [{ media: "/e" }] },
		]);
	});

	it("opens empty without an argument, with an empty one, or with one that is not a JSON array of demos", async () => {
		for (const args of [[], [""], ["not json"], [JSON.stringify({ label: "A", path: "/a" })]]) {
			expect({ args, opened: await openDemoBlock(args) }).toEqual({ args, opened: { title: "", demos: [] } });
		}
	});
});
