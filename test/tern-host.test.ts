import { afterEach, describe, expect, it } from "bun:test";
import { z } from "@oh-my-pi/omptype/zod";
import { loadTernFake, luauLiteral, type TernFake } from "./tern-fake.ts";
import { readTernManifest, ternSource } from "./tern-plugin-files.ts";

const spanSchema = z.object({ t: z.string(), s: z.string().optional() });

const blockSchema = z.object({
	view: z.object({
		main: z.object({
			k: z.literal("col"),
			c: z.array(
				z.object({
					k: z.literal("card"),
					p: z.object({ head: z.array(spanSchema), role: z.string() }),
					c: z.array(
						z.union([
							z.object({ k: z.literal("text"), p: z.object({ spans: z.array(spanSchema) }) }),
							z.object({ k: z.literal("media"), p: z.object({ path: z.string() }) }),
						]),
					),
				}),
			),
		}),
	}),
	title: z.string(),
});

interface DrawnDemo {
	readonly role: string;
	readonly head: readonly { readonly t: string; readonly s?: string }[];
	readonly parts: readonly ({ readonly caption: readonly { readonly t: string; readonly s?: string }[] } | { readonly media: string })[];
}

const opened: TernFake[] = [];

afterEach(() => {
	for (const fake of opened.splice(0)) fake.destroy();
});

async function hostHalf(): Promise<TernFake> {
	const manifest = await readTernManifest();
	const fake = await loadTernFake([{ name: manifest.host, source: await ternSource(manifest.host) }]);
	opened.push(fake);
	return fake;
}

async function openDemoBlock(args: readonly string[]): Promise<{ readonly demos: readonly DrawnDemo[]; readonly title: string }> {
	const manifest = await readTernManifest();
	const [block] = manifest.blocks;
	if (block === undefined) throw new Error("the manifest declares no block");
	const fake = await hostHalf();
	const drawn = blockSchema.parse(await fake.json(`fake.block(${luauLiteral(block.id)}, ${luauLiteral(args)})`));
	return {
		title: drawn.title,
		demos: drawn.view.main.c.map((card) => ({
			role: card.p.role,
			head: card.p.head,
			parts: card.c.map((part) => (part.k === "media" ? { media: part.p.path } : { caption: part.p.spans })),
		})),
	};
}

describe("the demo block of the host half", () => {
	it("is the one block the manifest declares", async () => {
		const manifest = await readTernManifest();
		const fake = await hostHalf();
		expect(await fake.json("fake.defined()")).toEqual(manifest.blocks.map((block) => block.id));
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
