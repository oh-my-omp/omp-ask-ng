import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";

export const REPO_DIR = path.resolve(import.meta.dir, "..");
export const TERN_DIR = path.join(REPO_DIR, "tern");

const manifestSchema = z.object({
	schema: z.number(),
	id: z.string(),
	version: z.string(),
	host: z.string(),
	window: z.string(),
	styles: z.array(z.string()),
	blocks: z.array(z.object({ id: z.string() })),
});

export interface TernManifest {
	readonly schema: number;
	readonly id: string;
	readonly version: string;
	readonly host: string;
	readonly window: string;
	readonly styles: readonly string[];
	readonly blocks: readonly { readonly id: string }[];
}

export async function readTernManifest(): Promise<TernManifest> {
	const file = path.join(TERN_DIR, "plugin.toml");
	const parsed = manifestSchema.safeParse(Bun.TOML.parse(await readFile(file, "utf8")));
	if (!parsed.success) {
		throw new Error(`${file}: ${parsed.error.issues.map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`).join("; ")}`);
	}
	return parsed.data;
}

export async function ternSource(manifestPath: string): Promise<string> {
	return readFile(path.join(TERN_DIR, manifestPath), "utf8");
}
