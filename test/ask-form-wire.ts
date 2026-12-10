import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { HtmlFormDialog, HtmlFormModel } from "@oh-my-pi/pi-coding-agent/ui/forms/html-form/index";
import { Reconciler } from "@oh-my-pi/pi-tui/native/reconcile";
import { createSurface } from "@oh-my-pi/pi-tui/surface";
import type { TspNode } from "@oh-my-pi/pi-wire";
import { type AskBackends, installAsk } from "../index.ts";
import type { AskParamsWire } from "../src/schema.ts";
import { openSession } from "./harness.ts";

export interface WireNode {
	readonly id: string;
	readonly k: string;
	readonly p?: object;
	readonly c: WireNode[];
}

export interface WireDocument {
	readonly surface: { readonly id: string; readonly mode: "inline" };
	readonly main: WireNode;
	readonly dock: WireNode;
	readonly layer: WireNode;
}

export interface FormOnScreen {
	readonly html: string;
	readonly advance?: number;
}

export interface AskPage {
	readonly cwd: string;
	form(params: AskParamsWire): Promise<string>;
}

const HUMAN_ASK: AskBackends = {
	judge: () => undefined,
	openAdvisor: () => Promise.reject(new Error("a human ask opens no advisor")),
	openArbiter: () => Promise.reject(new Error("a human ask opens no arbiter")),
	subagent: () => Promise.reject(new Error("a human ask runs no subagent")),
};

export async function askPage(): Promise<AskPage> {
	const session = await openSession([(pi) => installAsk(pi, HUMAN_ASK)], { "readability.judge": false });
	return {
		cwd: session.cwd,
		form: async (params) => {
			const outcome = await session.ask(params);
			const form = session.forms.at(-1);
			if (outcome.kind !== "result" || outcome.result.isError === true || form === undefined) {
				throw new Error(`the ask opened no form: ${JSON.stringify(outcome.kind === "result" ? outcome.result.content : outcome.error)}`);
			}
			return form.html;
		},
	};
}

function placed(node: TspNode, index: Map<string, WireNode>): WireNode {
	const copy: WireNode = { id: node.id, k: node.k, p: node.p, c: (node.c ?? []).map((child) => placed(child, index)) };
	index.set(copy.id, copy);
	return copy;
}

export function nativeAskSurface(forms: readonly FormOnScreen[]): WireDocument {
	const models = forms.map((form) => {
		const model = new HtmlFormModel(parseHtmlForm(form.html), { onSubmit: () => {}, onCancel: () => {} }, { native: () => true });
		for (let step = 0; step < (form.advance ?? 0); step++) model.next();
		return model;
	});
	const surface = createSurface(() => ({ main: models.map((model) => HtmlFormDialog({ model })) }));
	const reconciler = new Reconciler(surface, "root", { cols: () => 120, rows: () => 40, hasFeature: () => true }, () => {});
	try {
		const index = new Map<string, WireNode>();
		const regions = new Map<string, WireNode>();
		for (const op of reconciler.reconcile().ops) {
			switch (op[0]) {
				case "add": {
					const [, id, parent, before, node] = op;
					const child = placed(node, index);
					if (parent === "root") {
						regions.set(id, child);
						break;
					}
					const owner = index.get(parent);
					if (owner === undefined) throw new Error(`the frame adds ${id} under ${parent}, which it never added`);
					const at = before === null ? -1 : owner.c.findIndex((sibling) => sibling.id === before);
					if (at < 0) owner.c.push(child);
					else owner.c.splice(at, 0, child);
					break;
				}
				case "reveal":
				case "focus":
				case "settle":
				case "scroll":
					break;
				case "set":
				case "text":
				case "splice":
				case "move":
				case "del":
				case "suspend":
				case "resume":
					throw new Error(`a first frame sent ${op[0]}`);
			}
		}
		const region = (id: string): WireNode => {
			const node = regions.get(id);
			if (node === undefined) throw new Error(`the frame added no ${id} region`);
			return node;
		};
		return { surface: { id: "omp", mode: "inline" }, main: region("main"), dock: region("dock"), layer: region("layer") };
	} finally {
		reconciler.dispose();
		surface.dispose();
	}
}

export function wireNodes(node: WireNode): WireNode[] {
	return [node, ...node.c.flatMap(wireNodes)];
}
