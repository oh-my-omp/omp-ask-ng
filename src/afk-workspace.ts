import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";

type WorkspaceTool = "read" | "grep" | "glob";

type Located = { readonly kind: "found"; readonly directory: boolean } | { readonly kind: "refused"; readonly reason: string };

const INTENT_KEYS = ["i", "__intent"];

const ALLOWED_KEYS: Readonly<Record<WorkspaceTool, ReadonlySet<string>>> = {
	read: new Set(["path", ...INTENT_KEYS]),
	grep: new Set(["pattern", "path", "case", "gitignore", "skip", ...INTENT_KEYS]),
	glob: new Set(["path", "hidden", "gitignore", "limit", ...INTENT_KEYS]),
};

const UNSAFE_PATH = /[\0-\x20\x7f;,\\:*?[\]{}()!$]/;
const LINE_SELECTOR = /^(.+?):(\d+)(?:-(\d+))?$/;
const GLOB_NAME = /^[\w.*-]+$/;

function within(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function refusal(raw: string, detail: string): string {
	return `${JSON.stringify(raw)} is not usable: ${detail}. Give exactly one plain path to an existing file or directory inside the project working directory, relative or absolute, with no URL, internal URI, ~, space, comma, semicolon, wildcard, query, archive member, database selector or "..".`;
}

async function locate(root: string, raw: string): Promise<Located> {
	const refuse = (detail: string): Located => ({ kind: "refused", reason: refusal(raw, detail) });
	if (raw === "") return refuse("the path is empty");
	if (UNSAFE_PATH.test(raw) || raw.startsWith("~") || raw.split("/").includes("..")) {
		return refuse("it contains characters or segments the host would interpret specially");
	}
	try {
		const real = await realpath(path.resolve(root, raw));
		if (!within(root, real)) return refuse("it resolves outside the project working directory");
		const info = await stat(real);
		if (info.isDirectory()) return { kind: "found", directory: true };
		if (info.isFile()) return { kind: "found", directory: false };
		return refuse("it is neither a regular file nor a directory");
	} catch {
		return refuse("it does not exist");
	}
}

async function exists(root: string, raw: string): Promise<boolean> {
	return lstat(path.resolve(root, raw)).then(
		() => true,
		() => false,
	);
}

function patternProblem(raw: string, name: string): string | undefined {
	if (!GLOB_NAME.test(name) || name === "." || name === ".." || name.includes("**")) {
		return `${JSON.stringify(raw)} is not a supported glob. Use one existing directory followed by a simple basename pattern such as "src/*.ts" or "src/**/*.ts".`;
	}
	return undefined;
}

async function readProblem(root: string, raw: string): Promise<string | undefined> {
	const selector = LINE_SELECTOR.exec(raw);
	if (selector === null) {
		const located = await locate(root, raw);
		return located.kind === "refused" ? located.reason : undefined;
	}
	const [, base = "", from = "", to] = selector;
	const start = Number(from);
	if (start < 1 || (to !== undefined && Number(to) < start)) {
		return `${JSON.stringify(raw)} has an invalid line selector. Use ":N" or ":N-M" with 1 <= N <= M.`;
	}
	if (await exists(root, raw)) {
		return `${JSON.stringify(raw)} is ambiguous: a file with that literal name exists. Read it without a line selector or rename the request.`;
	}
	const located = await locate(root, base);
	if (located.kind === "refused") return located.reason;
	return located.directory
		? `${JSON.stringify(raw)} puts a line selector on a directory. Read the directory without a selector.`
		: undefined;
}

async function globProblem(root: string, raw: string): Promise<string | undefined> {
	const segments = raw.split("/");
	const name = segments.pop() ?? "";
	if (!name.includes("*")) {
		const located = await locate(root, raw);
		return located.kind === "refused" ? located.reason : undefined;
	}
	const problem = patternProblem(raw, name);
	if (problem !== undefined) return problem;
	if (segments.at(-1) === "**") segments.pop();
	const located = await locate(root, segments.join("/") || (raw.startsWith("/") ? "/" : "."));
	if (located.kind === "refused") return located.reason;
	return located.directory ? undefined : refusal(raw, "the pattern must be applied to a directory");
}

async function optionalPathProblem(
	root: string,
	value: unknown,
	check: (root: string, raw: string) => Promise<string | undefined>,
): Promise<string | undefined> {
	if (value === undefined) return undefined;
	if (typeof value !== "string") return "path must be a single string; omit it to use the project working directory.";
	return check(root, value);
}

async function plainProblem(root: string, raw: string): Promise<string | undefined> {
	const located = await locate(root, raw);
	return located.kind === "refused" ? located.reason : undefined;
}

export async function workspaceToolProblem(root: string, tool: WorkspaceTool, input: unknown): Promise<string | undefined> {
	if (!isRecord(input)) return "Tool arguments must be an object.";
	const unsupported = Object.keys(input).filter((key) => !ALLOWED_KEYS[tool].has(key));
	if (unsupported.length > 0) return `Unsupported argument(s) for ${tool}: ${unsupported.join(", ")}.`;
	for (const key of INTENT_KEYS) {
		if (input[key] !== undefined && typeof input[key] !== "string") return `${key} must be a string.`;
	}
	switch (tool) {
		case "read": {
			if (typeof input.path !== "string") return "read needs a single string path.";
			return readProblem(root, input.path);
		}
		case "grep": {
			if (typeof input.pattern !== "string" || input.pattern === "") return "grep needs a non-empty string pattern.";
			return optionalPathProblem(root, input.path, plainProblem);
		}
		case "glob":
			return optionalPathProblem(root, input.path, globProblem);
	}
}
