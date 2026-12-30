import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { z } from "@oh-my-pi/omptype/zod";
import { Reconciler } from "@oh-my-pi/pi-tui/native/reconcile";
import { createSurface } from "@oh-my-pi/pi-tui/surface";
import type { TspNode } from "@oh-my-pi/pi-wire";
import { RuleReviewManager } from "../src/rule-review.ts";
import { renderRuleReviewCard } from "../src/rule-review-ui.ts";
import { compileRuleProposal } from "../src/rule-spec.ts";
import { askPage, nativeAskSurface, type WireDocument, type WireNode, wireNodes } from "./ask-form-wire.ts";
import { question } from "./harness.ts";
import { readTernManifest, ternSource } from "./tern-plugin-files.ts";

const roleSchema = z.object({ role: z.string() });
const itemSchema = z.object({ role: z.string(), label: z.array(z.object({ t: z.string(), s: z.string().optional() })) });

const OPTION_ROLES: readonly string[] = ["omp.ask.option", "omp.ask.check"];
const FRAME_ROLES: readonly string[] = ["omp.dock.dialog"];

const CHECKBOX_FORM =
	'<form><fieldset><p>Which regions should serve the cache?</p><label><input type="checkbox" name="regions" value="EU"><strong>EU</strong><br><em>Tradeoff: Closer to the users.</em></label><label><input type="checkbox" name="regions" value="US"><strong>US</strong><br><em>Tradeoff: Closer to the servers.</em></label></fieldset></form>';

const lang = process.env.OMOMP_LANG;
let radio: WireDocument;
let checkbox: WireDocument;
let ruleReview: WireNode;

function placed(node: TspNode, index: Map<string, WireNode>): WireNode {
	const copy: WireNode = { id: node.id, k: node.k, p: node.p, c: (node.c ?? []).map((child) => placed(child, index)) };
	index.set(copy.id, copy);
	return copy;
}

async function renderRuleReviewTree(): Promise<WireNode> {
	const compiled = await compileRuleProposal(
		{
			location: "project",
			kind: "always",
			name: "keep-warm-cache",
			description: "Keep the build cache warm across builds",
			body: "Keep the warm dependency cache enabled.",
			rationale: "Project-wide build invariant.",
		},
		{ cwd: "/tmp/project", agentDir: "/tmp/agent" },
	);
	if (!compiled.ok) throw new Error(compiled.error);
	const manager = new RuleReviewManager({ mount: () => {}, unmount: () => {} });
	const [item] = manager.enqueue(
		[
			{
				id: "rule-1",
				question: {
					id: "cache",
					question: "Keep warm cache?",
					brief: { where: "Cache resets.", what: "Policy.", how: "Faster builds.", evidence: [] },
					options: [
						{ label: "Keep it", tradeoff: "Fast." },
						{ label: "Clear it", tradeoff: "Clean." },
					],
				},
				evidence: [],
				userAnswer: "Keep it",
				notes: [],
			},
		],
		{
			cwd: "/tmp/project",
			agentDir: "/tmp/agent",
			createAgent: async (_seed, callbacks) => ({
				start: async () => {
					callbacks.onProposal(compiled.proposal);
					return "Proposed project always-apply rule.";
				},
				reply: async () => "Updated.",
				abort: () => {},
				dispose: async () => {},
			}),
		},
	);
	await Bun.sleep(10);
	if (item === undefined) throw new Error("expected rule item");
	const surface = createSurface(() => ({ dock: renderRuleReviewCard(manager) }));
	const reconciler = new Reconciler(surface, "root", { cols: () => 120, rows: () => 40, hasFeature: () => true }, () => {});
	try {
		const index = new Map<string, WireNode>();
		let dock: WireNode | undefined;
		for (const op of reconciler.reconcile().ops) {
			if (op[0] !== "add") continue;
			const [, id, parent, before, node] = op;
			const child = placed(node, index);
			if (parent === "root") {
				if (id === "dock") dock = child;
				continue;
			}
			const owner = index.get(parent);
			if (owner === undefined) continue;
			const at = before === null ? -1 : owner.c.findIndex((sibling) => sibling.id === before);
			if (at < 0) owner.c.push(child);
			else owner.c.splice(at, 0, child);
		}
		if (dock === undefined) throw new Error("dock region missing");
		return dock;
	} finally {
		reconciler.dispose();
		surface.dispose();
		await manager.disposeAll();
	}
}

beforeAll(async () => {
	process.env.OMOMP_LANG = "en";
	const page = await askPage();
	const html = await page.form({
		questions: [
			{
				...question("cache"),
				recommended: 0,
				options: [
					{
						label: "Keep it",
						tradeoff: "Keeping it is fast.",
						description: "The cache stays warm.",
						holds_when: "Traffic is steady.",
						cost: "Memory.",
					},
					{ label: "Change it", tradeoff: "Changing it is fresh." },
				],
			},
		],
	});
	radio = nativeAskSurface([{ html }]);
	checkbox = nativeAskSurface([{ html: CHECKBOX_FORM }]);
	ruleReview = await renderRuleReviewTree();
});

afterAll(() => {
	if (lang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = lang;
});

function roleOf(node: WireNode): string | undefined {
	const props = roleSchema.safeParse(node.p);
	return props.success ? props.data.role : undefined;
}

function optionsWithin(node: WireNode, enclosing: readonly string[]): { readonly role: string; readonly enclosing: readonly string[] }[] {
	const role = roleOf(node);
	const here = role !== undefined && OPTION_ROLES.includes(role) ? [{ role, enclosing }] : [];
	const below = role === undefined ? enclosing : [...enclosing, role];
	return [...here, ...node.c.flatMap((child) => optionsWithin(child, below))];
}

async function styledRoles(): Promise<string[]> {
	const manifest = await readTernManifest();
	const roles = new Set<string>();
	for (const sheet of manifest.styles) {
		for (const match of (await ternSource(sheet)).matchAll(/\[data-role='([^']+)'\]/g)) {
			if (match[1] !== undefined) roles.add(match[1]);
		}
	}
	if (roles.size === 0) throw new Error("the stylesheets select no data-role");
	return [...roles].sort();
}

describe("the stylesheet against the host's drawing of an ask", () => {
	it("styles only roles drawn by the ask form, the host frame around it or the rule-review card", async () => {
		const drawn = new Set([
			...FRAME_ROLES,
			...[radio.main, checkbox.main, ruleReview].flatMap((root) => wireNodes(root).flatMap((node) => roleOf(node) ?? [])),
		]);
		expect((await styledRoles()).filter((role) => !drawn.has(role))).toEqual([]);
	});

	it("finds every option inside the options list the stylesheet scopes it to", () => {
		for (const doc of [radio, checkbox]) {
			const options = optionsWithin(doc.main, []);
			expect(options.length).toBeGreaterThan(1);
			expect(options.filter((option) => !option.enclosing.includes("omp.ask.options"))).toEqual([]);
		}
	});

	it("puts the option's name first and each line the form writes under it in a span of its own, for the stylesheet to set on its own line", () => {
		const items = wireNodes(radio.main).flatMap((node) => {
			const item = itemSchema.safeParse(node.p);
			return item.success && item.data.role === "omp.ask.option" ? [item.data.label] : [];
		});
		const shape = items.slice(0, 2).map((label) => ({
			first: label[0],
			lines: label.filter((span) => span.s === "em").map((span) => span.t),
		}));
		expect(shape).toEqual([
			{
				first: { t: "Keep it", s: "strong" },
				lines: ["Tradeoff: Keeping it is fast.", "The cache stays warm.", "Holds when: Traffic is steady.", "Cost: Memory."],
			},
			{ first: { t: "Change it", s: "strong" }, lines: ["Tradeoff: Changing it is fresh."] },
		]);
	});
});
