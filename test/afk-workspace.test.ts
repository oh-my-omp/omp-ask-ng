import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { workspaceToolProblem } from "../src/afk-workspace.ts";
import { scratchDir } from "./harness.ts";

let root = "";
let outside = "";

beforeAll(async () => {
	root = await scratchDir("ask-ng-workspace-");
	outside = await scratchDir("ask-ng-workspace-outside-");
	await mkdir(path.join(root, "src", "nested"), { recursive: true });
	await writeFile(path.join(root, "src", "a.ts"), "one\ntwo\nthree\n");
	await writeFile(path.join(root, "data:1"), "a file whose name looks like a line selector\n");
	await writeFile(path.join(outside, "secret.ts"), "private\n");
	await symlink(outside, path.join(root, "outside"));
});

afterAll(async () => {
	await Promise.all([root, outside].map((dir) => rm(dir, { recursive: true, force: true })));
});

const REFUSED_SYNTAX = "contains characters or segments the host would interpret specially";
const OUTSIDE = "resolves outside the project working directory";
const MISSING = "does not exist";

describe("advisor tool arguments", () => {
	it("accepts only an object with the tool's own keys and string intents", async () => {
		expect(await workspaceToolProblem(root, "read", "src/a.ts")).toBe("Tool arguments must be an object.");
		expect(await workspaceToolProblem(root, "read", { path: "src/a.ts", limit: 5, offset: 1 })).toBe(
			"Unsupported argument(s) for read: limit, offset.",
		);
		expect(await workspaceToolProblem(root, "glob", { path: "src", pattern: "*.ts" })).toBe("Unsupported argument(s) for glob: pattern.");
		expect(await workspaceToolProblem(root, "read", { path: "src/a.ts", i: 3 })).toBe("i must be a string.");
		expect(await workspaceToolProblem(root, "read", { path: "src/a.ts", __intent: false })).toBe("__intent must be a string.");
		expect(await workspaceToolProblem(root, "read", { path: "src/a.ts", i: "Reading the source", __intent: "read" })).toBeUndefined();
	});
});

describe("read", () => {
	it("allows a workspace file or directory by relative or absolute path, with a valid line selector on a file", async () => {
		for (const raw of ["src/a.ts", "src", "src/nested", path.join(root, "src", "a.ts"), "src/a.ts:2", "src/a.ts:2-3", "./src/a.ts"]) {
			expect({ raw, problem: await workspaceToolProblem(root, "read", { path: raw }) }).toEqual({ raw, problem: undefined });
		}
	});

	it("names what is wrong with a selector, an ambiguous name or a missing path", async () => {
		expect(await workspaceToolProblem(root, "read", {})).toBe("read needs a single string path.");
		expect(await workspaceToolProblem(root, "read", { path: "src/a.ts:0" })).toContain("has an invalid line selector");
		expect(await workspaceToolProblem(root, "read", { path: "src/a.ts:5-3" })).toContain("has an invalid line selector");
		expect(await workspaceToolProblem(root, "read", { path: "src:4" })).toContain("puts a line selector on a directory");
		expect(await workspaceToolProblem(root, "read", { path: "data:1" })).toContain("is ambiguous: a file with that literal name exists");
		expect(await workspaceToolProblem(root, "read", { path: "src/missing.ts" })).toContain(MISSING);
		expect(await workspaceToolProblem(root, "read", { path: "src/missing.ts:3" })).toContain(MISSING);
	});

	it("refuses URIs, home and parent segments, lists, wildcards and symlinks that leave the workspace", async () => {
		const cases: readonly (readonly [string, string])[] = [
			["session://sensitive", REFUSED_SYNTAX],
			["~/notes", REFUSED_SYNTAX],
			["../outside", REFUSED_SYNTAX],
			["src/../../etc/passwd", REFUSED_SYNTAX],
			["src/a.ts,src", REFUSED_SYNTAX],
			["src/*.ts", REFUSED_SYNTAX],
			["src/a ts", REFUSED_SYNTAX],
			["", "the path is empty"],
			["outside/secret.ts", OUTSIDE],
			["outside", OUTSIDE],
			[path.join(outside, "secret.ts"), OUTSIDE],
		];
		for (const [raw, reason] of cases) {
			const problem = await workspaceToolProblem(root, "read", { path: raw });
			expect({ raw, refused: problem?.includes(reason) === true && problem.startsWith(JSON.stringify(raw)) }).toEqual({
				raw,
				refused: true,
			});
		}
	});
});

describe("grep", () => {
	it("needs a non-empty pattern and an optional workspace path", async () => {
		expect(await workspaceToolProblem(root, "grep", { path: "src" })).toBe("grep needs a non-empty string pattern.");
		expect(await workspaceToolProblem(root, "grep", { pattern: "" })).toBe("grep needs a non-empty string pattern.");
		expect(await workspaceToolProblem(root, "grep", { pattern: "two", path: 3 })).toBe(
			"path must be a single string; omit it to use the project working directory.",
		);
		expect(await workspaceToolProblem(root, "grep", { pattern: "two" })).toBeUndefined();
		expect(
			await workspaceToolProblem(root, "grep", { pattern: "two", path: "src/a.ts", case: false, gitignore: true, skip: 1 }),
		).toBeUndefined();
		expect(await workspaceToolProblem(root, "grep", { pattern: "two", path: "outside" })).toContain(OUTSIDE);
		expect(await workspaceToolProblem(root, "grep", { pattern: "two", path: "src/a.ts:2" })).toContain(REFUSED_SYNTAX);
	});
});

describe("glob", () => {
	it("allows one existing directory followed by a simple basename pattern", async () => {
		for (const raw of [undefined, "src", "src/*.ts", "src/**/*.ts", "*.ts", "src/nested/*", path.join(root, "src", "*.ts")]) {
			expect({ raw, problem: await workspaceToolProblem(root, "glob", raw === undefined ? {} : { path: raw }) }).toEqual({
				raw,
				problem: undefined,
			});
		}
	});

	it("refuses patterns it cannot keep inside one workspace directory", async () => {
		expect(await workspaceToolProblem(root, "glob", { path: "src/**" })).toContain("is not a supported glob");
		expect(await workspaceToolProblem(root, "glob", { path: "src/{a,b}*.ts" })).toContain("is not a supported glob");
		expect(await workspaceToolProblem(root, "glob", { path: "src/{a,b}.ts" })).toContain(REFUSED_SYNTAX);
		expect(await workspaceToolProblem(root, "glob", { path: "src/a.ts/*.ts" })).toContain("the pattern must be applied to a directory");
		expect(await workspaceToolProblem(root, "glob", { path: "missing/*.ts" })).toContain(MISSING);
		expect(await workspaceToolProblem(root, "glob", { path: "outside/*.ts" })).toContain(OUTSIDE);
		expect(await workspaceToolProblem(root, "glob", { path: "../*.ts" })).toContain(REFUSED_SYNTAX);
		expect(await workspaceToolProblem(root, "glob", { path: ["src"] })).toBe(
			"path must be a single string; omit it to use the project working directory.",
		);
	});
});
