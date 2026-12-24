import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAskBundle, renderAskPrompt } from "../src/afk-prompt.ts";
import { fileErrorText } from "../src/errors.ts";
import type { AskQuestion } from "../src/schema.ts";

const GIF_BYTES = Uint8Array.from([
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01,
	0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
]);

const PNG_MAGIC = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const dir = mkdtempSync(join(tmpdir(), "ask-ng-prompt-"));
const fenced = ["export const one = 1;", 'const quote = "```";', "export const two = 2;"];
writeFileSync(join(dir, "three.ts"), `${fenced.join("\n")}\n`);
writeFileSync(join(dir, "dot.gif"), GIF_BYTES);
writeFileSync(join(dir, "big.png"), Uint8Array.from([...PNG_MAGIC, ...new Uint8Array(300 * 1024)]));
writeFileSync(join(dir, "tool.bin"), Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]));
writeFileSync(join(dir, "notes.txt"), "plain notes\n");

const question: AskQuestion = {
	id: "restart-pboard",
	header: "Restart policy",
	question: "Should the pboard service restart now, or drain its queue first?",
	recommended: 0,
	options: [
		{
			label: "Restart now",
			description: "Take the downtime immediately",
			tradeoff: "clears the stuck queue, but drops in-flight jobs",
			holds_when: "the queue is already stalled",
			cost: "one minute of downtime",
			demo: { kind: "frames", frames: [{ body: "before\n\nafter", caption: "queue depth" }] },
		},
		{
			label: "Drain first",
			tradeoff: "keeps in-flight jobs, but takes longer",
			demo: { kind: "file", path: "dot.gif", caption: "the animation" },
		},
		{
			label: "Leave it",
			tradeoff: "no downtime, but the queue stays stuck",
			demo: { kind: "file", path: "notes.txt" },
		},
	],
	brief: {
		where: "src/restart.ts:2 holds the restart flag",
		what: "Whether the restart happens before or after the queue drains",
		how: "A restart frees the lock immediately; draining keeps every job",
		diagram: "flowchart TD\n  A --> B",
		risks: ["dropping in-flight jobs", "the lock stays held"],
		evidence: [
			{ kind: "file", path: "three.ts", start: 2, end: 2, note: "the literal fence" },
			{ kind: "file", path: "dot.gif", note: "the dot" },
			{ kind: "file", path: "big.png", note: "too large to inline" },
			{ kind: "file", path: "tool.bin", note: "an executable" },
			{ kind: "file", path: "missing.txt", note: "gone since the ask" },
			{ kind: "text", source: "bun test", text: "3 pass\n0 fail", lang: "text", note: "after the change" },
			{ kind: "text", source: "`git log`", text: "abc123 ship it", note: "latest commit on main" },
		],
		demo: { kind: "frames", frames: [{ body: "```\nbefore\n```", caption: "how it shows now" }] },
	},
};

const bundle = await loadAskBundle([question], dir);
const prompt = await renderAskPrompt(bundle, { cwd: dir, objective: "ship the AFK solver" });

describe("renderAskPrompt", () => {
	it("opens with the cwd and the objective, gives the question with its brief, and ends with the reply format", () => {
		expect(prompt).toContain(`An AI coding agent working in \`${dir}\` called its \`ask\` tool while the user was away.`);
		expect(prompt).toContain("You are not the user and cannot authorize anything on the user's behalf");
		expect(prompt).toContain("Objective: ship the AFK solver");
		expect(prompt.trimEnd().endsWith("one answer per question id, naming the id before each answer.")).toBe(true);
		expect(prompt).toContain("## 1. `restart-pboard` — Restart policy");
		expect(prompt).toContain("Should the pboard service restart now, or drain its queue first?");
		expect(prompt).toContain("src/restart.ts:2 holds the restart flag");
		expect(prompt).toContain("Whether the restart happens before or after the queue drains");
		expect(prompt).toContain("A restart frees the lock immediately; draining keeps every job");
	});

	it("writes every disk line with its line number inside a fence longer than the code's own backticks", () => {
		expect(prompt).toContain('````\n2  const quote = "```";\n````');
		expect(prompt).toContain("`three.ts:2-2` (read from disk)");
		expect(prompt).toContain("Note: the literal fence");
	});

	it("quotes model text with its source, its language and the note", () => {
		expect(prompt).toContain("**Evidence — quoted from `bun test` by the agent (not read from disk)**");
		expect(prompt).toContain("```text\n3 pass\n0 fail\n```");
		expect(prompt).toContain("Note: after the change");
		expect(prompt).toContain("`` `git log` ``");
	});

	it("inlines the small GIF as base64 and leaves the oversized PNG out with its size", () => {
		expect(prompt.match(/data:image\/gif;base64,/g)?.length).toBe(2);
		expect(prompt).toContain("![dot.gif](data:image/gif;base64,");
		expect(prompt).toContain("![Option demo](data:image/gif;base64,");
		expect(prompt).toContain("`big.png` is 307208 bytes");
		expect(prompt).not.toContain("![big.png]");
	});

	it("states that a binary is not text and why a missing file cannot be read", () => {
		expect(prompt).toContain("**Evidence — `tool.bin`** — not a text file.\nNote: an executable");
		expect(prompt).toContain(`**Evidence — \`missing.txt\`** — could not be read: ${fileErrorText({ code: "ENOENT" })}`);
		expect(prompt).toContain("Note: gone since the ask");
	});

	it("renders the diagram, the risks and both frames demos", () => {
		expect(prompt).toContain("```mermaid\nflowchart TD\n  A --> B\n```");
		expect(prompt).toContain("- dropping in-flight jobs\n- the lock stays held");
		expect(prompt).toContain("Frame 1/1 — how it shows now");
		expect(prompt).toContain("```\nbefore\n```");
		expect(prompt).toContain("Frame 1/1 — queue depth");
	});

	it("numbers the options with label, tradeoff, holds_when, cost and the recommendation", () => {
		expect(prompt).toContain("1. **Restart now** (recommended by the agent)");
		expect(prompt).toContain("Tradeoff: clears the stuck queue, but drops in-flight jobs");
		expect(prompt).toContain("Holds when: the queue is already stalled");
		expect(prompt).toContain("Cost: one minute of downtime");
		expect(prompt).toContain("Description: Take the downtime immediately");
		expect(prompt).toContain("2. **Drain first**\n   Tradeoff: keeps in-flight jobs, but takes longer");
		expect(prompt).toContain("3. **Leave it**\n   Tradeoff: no downtime, but the queue stays stuck");
	});

	it("names a non-picture demo file and says its content is not included, without a link the reader cannot open", () => {
		const line = prompt.split("\n").find((text) => text.includes(join(dir, "notes.txt")));
		expect(line).toContain("content is not included");
		expect(prompt).not.toContain("plain notes");
		expect(prompt).not.toContain("file://");
	});
});

describe("renderAskPrompt inline code", () => {
	it("keeps backticks and spaces at the edges of a source name or a path as written", async () => {
		const quoted: AskQuestion = {
			...question,
			brief: {
				where: "here",
				what: "this",
				how: "so",
				evidence: [
					{ kind: "text", source: "run `x`", text: "x", note: "command output" },
					{ kind: "file", path: " spaced ", note: "spaced filename" },
					{ kind: "file", path: " \t ", note: "tab filename" },
					{ kind: "file", path: "   ", note: "blank filename" },
				],
			},
		};
		const text = await renderAskPrompt(await loadAskBundle([quoted], dir), { cwd: dir });
		expect(text).toContain("quoted from `` run `x` `` by the agent");
		expect(text).toContain("**Evidence — `  spaced  `** — could not be read");
		expect(text).toContain("**Evidence — `  \t  `** — could not be read");
		expect(text).toContain("**Evidence — `   `** — could not be read");
	});
});
