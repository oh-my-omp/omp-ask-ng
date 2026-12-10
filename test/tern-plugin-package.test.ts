import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { REPO_DIR, readTernManifest, TERN_DIR, ternSource } from "./tern-plugin-files.ts";

const packageSchema = z.object({ version: z.string() });

const releaseSchema = z.object({
	jobs: z.object({ release: z.object({ steps: z.array(z.object({ run: z.string().optional() })) }) }),
});

async function packedFiles(): Promise<string[]> {
	const child = Bun.spawn([process.execPath, "pm", "pack", "--dry-run"], { cwd: REPO_DIR, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`bun pm pack --dry-run exited ${code}: ${stderr}`);
	return stdout.split("\n").flatMap((line) => {
		const packed = /^packed \S+ (.+)$/.exec(line.trim())?.[1];
		return packed === undefined ? [] : [packed];
	});
}

async function releaseVersionFiles(): Promise<string[]> {
	const workflow = releaseSchema.parse(Bun.YAML.parse(await readFile(path.join(REPO_DIR, ".github/workflows/omomp-release.yml"), "utf8")));
	return workflow.jobs.release.steps.flatMap((step) => {
		const flag = /--version-files\s+(?:"([^"]*)"|(\S+))/.exec(step.run ?? "");
		return (flag?.[1] ?? flag?.[2] ?? "").split(/\s+/).filter(Boolean);
	});
}

describe("the Tern plugin this package ships", () => {
	it("declares a host half, a window half and styles that the plugin directory holds as non-empty files", async () => {
		const manifest = await readTernManifest();
		const declared = [manifest.host, manifest.window, ...manifest.styles];
		expect(manifest.styles.length).toBeGreaterThan(0);
		const contents = await Promise.all(declared.map(async (file) => ({ file, chars: (await ternSource(file)).trim().length })));
		expect(contents.filter((entry) => entry.chars === 0)).toEqual([]);
	});

	it("packs the manifest and every file it declares into the package", async () => {
		const manifest = await readTernManifest();
		const wanted = ["plugin.toml", manifest.host, manifest.window, ...manifest.styles].map((file) =>
			path.relative(REPO_DIR, path.join(TERN_DIR, file)),
		);
		const packed = await packedFiles();
		expect(wanted.filter((file) => !packed.includes(file))).toEqual([]);
	});

	it("carries the package version, which every release bumps in the manifest too", async () => {
		const manifest = await readTernManifest();
		const pkg = packageSchema.parse(JSON.parse(await readFile(path.join(REPO_DIR, "package.json"), "utf8")));
		expect(manifest.version).toBe(pkg.version);
		expect(await releaseVersionFiles()).toContain(path.relative(REPO_DIR, path.join(TERN_DIR, "plugin.toml")));
	});
});
