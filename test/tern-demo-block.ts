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

export interface Span {
	readonly t: string;
	readonly s?: string;
}

export interface DrawnDemo {
	readonly role: string;
	readonly head: readonly Span[];
	readonly parts: readonly ({ readonly caption: readonly Span[] } | { readonly media: string })[];
}

export interface DrawnBlock {
	readonly title: string;
	readonly demos: readonly DrawnDemo[];
}

async function withHostHalf<T>(use: (fake: TernFake) => Promise<T>): Promise<T> {
	const manifest = await readTernManifest();
	const fake = await loadTernFake([{ name: manifest.host, source: await ternSource(manifest.host) }]);
	try {
		return await use(fake);
	} finally {
		fake.destroy();
	}
}

export function definedBlocks(): Promise<readonly string[]> {
	return withHostHalf(async (fake) => z.array(z.string()).parse(await fake.json("fake.defined()")));
}

export function drawDemoBlock(id: string, args: readonly string[]): Promise<DrawnBlock> {
	return withHostHalf(async (fake) => {
		const drawn = blockSchema.parse(await fake.json(`fake.block(${luauLiteral(id)}, ${luauLiteral(args)})`));
		return {
			title: drawn.title,
			demos: drawn.view.main.c.map((card) => ({
				role: card.p.role,
				head: card.p.head,
				parts: card.c.map((part) => (part.k === "media" ? { media: part.p.path } : { caption: part.p.spans })),
			})),
		};
	});
}
