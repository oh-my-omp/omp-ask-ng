import { readFile } from "node:fs/promises";
import { LuauState } from "luau-web";

const RUNTIME = new URL("./fixtures/tern-runtime.luau", import.meta.url);

export interface LuauChunk {
	readonly name: string;
	readonly source: string;
}

export interface TernFake {
	run(code: string): Promise<void>;
	json(code: string): Promise<unknown>;
	destroy(): void;
}

function luauString(text: string): string {
	let out = "";
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (char === "\\" || char === '"') out += `\\${char}`;
		else if (code < 0x20 || code === 0x7f) out += `\\${String(code).padStart(3, "0")}`;
		else out += char;
	}
	return `"${out}"`;
}

export function luauLiteral(value: unknown): string {
	if (value === null || value === undefined) return "nil";
	if (typeof value === "string") return luauString(value);
	if (typeof value === "boolean") return String(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`no Luau literal for ${value}`);
		return String(value);
	}
	if (Array.isArray(value)) return `{ ${value.map((item: unknown) => luauLiteral(item)).join(", ")} }`;
	if (typeof value === "object") {
		const fields = Object.entries(value).flatMap(([key, field]) =>
			field === undefined ? [] : [`[${luauString(key)}] = ${luauLiteral(field)}`],
		);
		return `{ ${fields.join(", ")} }`;
	}
	throw new Error(`no Luau literal for a ${typeof value}`);
}

export async function loadTernFake(plugin: readonly LuauChunk[]): Promise<TernFake> {
	const state = await LuauState.createAsync();
	let chunks = 0;
	const run = async (code: string, name: string): Promise<unknown[]> => {
		const result = await state.loadstring(code, name, true)();
		return Array.isArray(result) ? result : [];
	};
	await run(await readFile(RUNTIME, "utf8"), "tern-runtime.luau");
	for (const chunk of plugin) await run(chunk.source, chunk.name);
	return {
		run: async (code) => {
			await run(code, `driver-${++chunks}`);
		},
		json: async (code) => {
			const [text] = await run(`return ${code}`, `driver-${++chunks}`);
			if (typeof text !== "string") throw new Error(`${code} returned no JSON text`);
			return JSON.parse(text);
		},
		destroy: () => state.destroy(),
	};
}
