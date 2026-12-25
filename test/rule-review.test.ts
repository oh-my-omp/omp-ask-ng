import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { Reconciler } from "@oh-my-pi/pi-tui/native/reconcile";
import { createSurface } from "@oh-my-pi/pi-tui/surface";
import { type AskBackends, installAsk } from "../index.ts";
import { RULE_OPTION_NO, RULE_OPTION_YES, ruleFieldMap } from "../src/form.ts";
import type { RuleAgentCallbacks, RuleAgentHandle, RulePromotionSeed, RuleSessionEnvironment } from "../src/rule-agent.ts";
import { RuleReviewManager } from "../src/rule-review.ts";
import { renderRuleReviewCard } from "../src/rule-review-ui.ts";
import { compileRuleProposal, type RuleProposalInput } from "../src/rule-spec.ts";
import { isTernRuleEligible } from "../src/tern-setup.ts";
import { openSession, question } from "./harness.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeKey(id: string, text?: string): KeyEvent {
	return { id, kind: "press", raw: text ?? id, text };
}

function makeSeed(id: string, qid: string, title: string, answer: string): RulePromotionSeed {
	return {
		id,
		question: {
			id: qid,
			header: title,
			question: `Decision for ${title}?`,
			brief: { where: "Current state.", what: "Decision.", how: "Effect.", evidence: [] },
			options: [
				{ label: answer, tradeoff: "Chosen tradeoff." },
				{ label: "Alternative", tradeoff: "Other tradeoff." },
			],
		},
		evidence: [],
		userAnswer: answer,
		notes: [],
	};
}

describe("isTernRuleEligible", () => {
	const ternEnv = { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "42" };

	it("returns true only when running inside a native Tern pane with the omp-ask-ng Tern plugin ready", () => {
		expect(isTernRuleEligible({ kind: "current", version: "0.6.2" }, { env: ternEnv, native: true })).toBe(true);
		expect(isTernRuleEligible({ kind: "reloaded", from: "0.6.1", to: "0.6.2" }, { env: ternEnv, native: true })).toBe(true);
		expect(isTernRuleEligible({ kind: "absent" }, { env: ternEnv, native: true })).toBe(false);
		expect(isTernRuleEligible({ kind: "failed", detail: "disabled" }, { env: ternEnv, native: true })).toBe(false);
		expect(isTernRuleEligible({ kind: "current", version: "0.6.2" }, { env: {}, native: true })).toBe(false);
		expect(isTernRuleEligible({ kind: "current", version: "0.6.2" }, { env: ternEnv, native: false })).toBe(false);
	});
});

describe("RuleReviewManager vertical accordion and multi-session lifecycle", () => {
	it("runs independent side-channel sessions, supports multi-turn revision, saves to disk, and auto-advances", async () => {
		const cwd = await makeTempDir("ask-ng-review-cwd-");
		const agentDir = await makeTempDir("ask-ng-review-agent-");
		let mounts = 0;
		let unmounts = 0;
		const disposed: string[] = [];
		const repliesReceived = new Map<string, string[]>();

		const proposalsByQuestion: Record<string, RuleProposalInput> = {
			retry: {
				location: "project",
				kind: "always",
				name: "retry-backoff",
				description: "Use exponential backoff for billing retries",
				body: "Always use exponential backoff with idempotency keys when retrying billing calls.",
				rationale: "Specific to this repo's billing client.",
			},
			cache: {
				location: "global",
				kind: "rulebook",
				name: "cache-invalidation",
				description: "Prefer explicit write invalidation over short TTLs",
				body: "Invalidate caches on write when hooks are available.",
				rationale: "General caching preference across projects.",
			},
		};

		const readyResolvers = new Map<string, () => void>();
		const env: RuleSessionEnvironment = {
			cwd,
			agentDir,
			createAgent: async (seed, callbacks: RuleAgentCallbacks): Promise<RuleAgentHandle> => {
				const initial = proposalsByQuestion[seed.question.id]!;
				return {
					start: async () => {
						await new Promise<void>((resolve) => {
							readyResolvers.set(seed.id, resolve);
						});
						const compiled = await compileRuleProposal(initial, { cwd, agentDir });
						if (!compiled.ok) throw new Error(compiled.error);
						callbacks.onTextDelta(`Drafted ${initial.name}.`);
						callbacks.onProposal(compiled.proposal);
						return `Drafted ${initial.name}.`;
					},
					reply: async (userMessage) => {
						const bucket = repliesReceived.get(seed.id) ?? [];
						bucket.push(userMessage);
						repliesReceived.set(seed.id, bucket);
						const revised = await compileRuleProposal(
							{ ...initial, location: "global", description: `${initial.description} (revised)` },
							{ cwd, agentDir },
						);
						if (!revised.ok) throw new Error(revised.error);
						callbacks.onProposal(revised.proposal);
						return "Moved to global rules per your request.";
					},
					abort: () => {},
					dispose: async () => {
						disposed.push(seed.id);
					},
				};
			},
		};

		const manager = new RuleReviewManager({
			mount: () => {
				mounts++;
			},
			unmount: () => {
				unmounts++;
			},
		});

		const added = manager.enqueue(
			[
				makeSeed("rule-1", "retry", "Retry policy", "Exponential backoff"),
				makeSeed("rule-2", "cache", "Cache policy", "Invalidate on write"),
			],
			env,
		);
		expect(added).toHaveLength(2);
		expect(mounts).toBe(1);
		expect(manager.openId()).toBe("rule-1");

		await Bun.sleep(10);
		expect(readyResolvers.size).toBe(2);
		readyResolvers.get("rule-1")?.();
		readyResolvers.get("rule-2")?.();
		await Bun.sleep(10);

		const [first, second] = manager.items();
		expect(first?.phase()).toBe("ready");
		expect(second?.phase()).toBe("ready");
		expect(first?.proposal()?.input.location).toBe("project");
		expect(second?.proposal()?.input.location).toBe("global");

		manager.pasteDraft("rule-1", "Move this to global rules");
		manager.open("rule-2");
		expect(manager.openId()).toBe("rule-2");
		expect(first?.draft().text).toBe("Move this to global rules");

		manager.open("rule-1");
		expect(manager.keyDraft("rule-1", makeKey("enter"))).toBe(true);
		await Bun.sleep(10);

		expect(repliesReceived.get("rule-1")).toEqual(["Move this to global rules"]);
		expect(first?.proposal()?.input.location).toBe("global");
		expect(first?.messages().map((msg) => msg.role)).toEqual(["assistant", "user", "assistant"]);

		expect(await manager.save("rule-1")).toBe(true);
		expect(first?.phase()).toBe("saved");
		expect(manager.openId()).toBe("rule-2");
		const written = await readFile(path.join(agentDir, "rules", "retry-backoff.md"), "utf8");
		expect(written).toContain("alwaysApply: true");

		await manager.dismiss("rule-2");
		expect(disposed).toContain("rule-1");
		expect(disposed).toContain("rule-2");
		expect(manager.items().map((item) => item.id)).toEqual(["rule-1"]);

		await manager.dismiss("rule-1");
		expect(manager.items()).toHaveLength(0);
		expect(unmounts).toBe(1);
	});
});

describe("ask integration with Tern rule promotion", () => {
	it("omits the rule selector when rule promotion is disabled", async () => {
		const backends: AskBackends = {
			judge: () => undefined,
			openAdvisor: () => Promise.reject(new Error("no advisor")),
			openArbiter: () => Promise.reject(new Error("no arbiter")),
			subagent: () => Promise.reject(new Error("no subagent")),
			rulePromotionEnabled: () => false,
		};
		const session = await openSession([(pi) => installAsk(pi, backends)], { "readability.judge": false });
		const outcome = await session.ask({ questions: [question("retry")] });
		expect(outcome.kind).toBe("result");
		expect(session.forms[0]?.ids).toEqual(["retry"]);
		expect(session.widgets.size).toBe(0);
	});

	it("returns clean answers immediately without blocking main ask and spawns independent sessions per flagged question", async () => {
		const startedSeeds: RulePromotionSeed[] = [];
		const disposed: string[] = [];
		let holdAgents = true;
		const release = Promise.withResolvers<void>();

		const backends: AskBackends = {
			judge: () => undefined,
			openAdvisor: () => Promise.reject(new Error("no advisor")),
			openArbiter: () => Promise.reject(new Error("no arbiter")),
			subagent: () => Promise.reject(new Error("no subagent")),
			rulePromotionEnabled: () => true,
			ruleEnvironment: (ctx) => ({
				cwd: ctx.cwd,
				agentDir: ctx.cwd,
				createAgent: async (seed) => {
					startedSeeds.push(seed);
					return {
						start: async () => {
							if (holdAgents) await release.promise;
							return "ok";
						},
						reply: async () => "ok",
						abort: () => {},
						dispose: async () => {
							disposed.push(seed.id);
						},
					};
				},
			}),
		};

		const session = await openSession([(pi) => installAsk(pi, backends)], { "readability.judge": false });
		const q1 = question("retry");
		const q2 = question("cache");
		const q3 = question("logging");
		const fields = ruleFieldMap([
			{ ...q1, brief: { ...q1.brief, evidence: [] } },
			{ ...q2, brief: { ...q2.brief, evidence: [] } },
			{ ...q3, brief: { ...q3.brief, evidence: [] } },
		]);

		const outcome = await session.ask(
			{ questions: [q1, q2, q3] },
			{
				choose: {
					retry: q1.options[0]!.label,
					[fields.get("retry")!]: RULE_OPTION_YES,
					cache: q2.options[1]!.label,
					[fields.get("cache")!]: RULE_OPTION_NO,
					logging: q3.options[0]!.label,
					[fields.get("logging")!]: RULE_OPTION_YES,
				},
			},
		);

		expect(outcome.kind).toBe("result");
		if (outcome.kind !== "result") return;
		const text = outcome.result.content[0]?.type === "text" ? outcome.result.content[0].text : "";
		expect(text).toBe(`User answers:\nretry: ${q1.options[0]!.label}\ncache: ${q2.options[1]!.label}\nlogging: ${q3.options[0]!.label}`);
		expect(session.widgets.has("omp-ask-ng.rules")).toBe(true);

		await Bun.sleep(10);
		expect(startedSeeds.map((seed) => seed.question.id)).toEqual(["retry", "logging"]);
		expect(startedSeeds.map((seed) => seed.userAnswer)).toEqual([q1.options[0]!.label, q3.options[0]!.label]);

		holdAgents = false;
		release.resolve();
		await session.switchSession();
		expect(session.widgets.has("omp-ask-ng.rules")).toBe(false);
		expect(disposed).toHaveLength(2);
	});

	it("keeps the focused editor UiNode stable across draft edits, streaming updates, and sibling phase changes", async () => {
		const cwd = await makeTempDir("ask-ng-focus-cwd-");
		const agentDir = await makeTempDir("ask-ng-focus-agent-");
		const callbacksById = new Map<string, RuleAgentCallbacks>();
		const resolvers = new Map<string, () => void>();
		const manager = new RuleReviewManager({ mount: () => {}, unmount: () => {} });
		manager.enqueue(
			[makeSeed("rule-1", "retry", "Retry policy", "Exponential backoff"), makeSeed("rule-2", "cache", "Cache policy", "TTL 60s")],
			{
				cwd,
				agentDir,
				createAgent: async (seed, callbacks) => {
					callbacksById.set(seed.id, callbacks);
					return {
						start: async () => {
							await new Promise<void>((resolve) => {
								resolvers.set(seed.id, resolve);
							});
							return `Done ${seed.id}`;
						},
						reply: async () => "ok",
						abort: () => {},
						dispose: async () => {},
					};
				},
			},
		);

		const surface = createSurface(() => ({ dock: renderRuleReviewCard(manager) }));
		const reconciler = new Reconciler(surface, "root", { cols: () => 120, rows: () => 40, hasFeature: () => true }, () => {});
		try {
			await Bun.sleep(10);
			const initial = reconciler.reconcile();
			const findEditorId = (ops: typeof initial.ops): string | undefined => {
				for (const op of ops) {
					if (op[0] !== "add") continue;
					const stack = [op[4]];
					while (stack.length > 0) {
						const cur = stack.pop();
						if (cur === undefined) continue;
						if (cur.k === "editor") return cur.id;
						if (cur.c !== undefined) stack.push(...cur.c);
					}
				}
				return undefined;
			};
			const editorId = findEditorId(initial.ops);
			expect(editorId).toBeDefined();
			if (editorId === undefined) throw new Error("expected editor id");
			const editorNode = reconciler.resolve({ id: editorId })?.at(-1);
			expect(editorNode).toBeDefined();
			if (editorNode === undefined) throw new Error("expected editor node");
			expect(reconciler.idOf(editorNode)).toBe(editorId);
			surface.focus(editorNode);
			const focusedFrame = reconciler.reconcile();
			expect(focusedFrame.ops).toContainEqual(["focus", editorId]);

			manager.editDraft("rule-1", { from: 0, to: 0, text: "请把规则改成全局", cursor: 8, len: 0 });
			expect(manager.items()[0]?.draft()).toEqual({ text: "请把规则改成全局", cursor: 8 });
			const afterEdit = reconciler.reconcile();
			expect(afterEdit.ops).toContainEqual(["set", editorId, { cursor: 8 }]);
			expect(afterEdit.ops).toContainEqual(["text", editorId, "append", "请把规则改成全局"]);
			expect(afterEdit.ops.some((op) => op[0] === "focus" && op[1] === null)).toBe(false);
			expect(reconciler.idOf(editorNode)).toBe(editorId);

			callbacksById.get("rule-1")?.onTextDelta("正在起草规则…");
			callbacksById.get("rule-1")?.onStatus("正在校验规则草案…");
			resolvers.get("rule-2")?.();
			await Bun.sleep(10);
			const afterStreamAndSibling = reconciler.reconcile();
			expect(afterStreamAndSibling.ops.some((op) => op[0] === "focus" && op[1] === null)).toBe(false);
			expect(reconciler.idOf(editorNode)).toBe(editorId);

			resolvers.get("rule-1")?.();
			await Bun.sleep(10);
			const afterInitialReply = reconciler.reconcile();
			expect(afterInitialReply.ops.some((op) => op[0] === "reveal" && op[1].endsWith("/rule-1:m1") && op[2] === "end")).toBe(true);
			expect(afterInitialReply.ops.some((op) => op[0] === "focus" && op[1] === null)).toBe(false);
			expect(reconciler.idOf(editorNode)).toBe(editorId);

			const sendDone = manager.send("rule-1");
			await sendDone;
			const afterFollowUp = reconciler.reconcile();
			expect(afterFollowUp.ops.some((op) => op[0] === "reveal" && op[1].endsWith("/rule-1:m3") && op[2] === "end")).toBe(true);
			expect(afterFollowUp.ops.some((op) => op[0] === "focus" && op[1] === null)).toBe(false);
			expect(reconciler.idOf(editorNode)).toBe(editorId);
		} finally {
			reconciler.dispose();
			surface.dispose();
			await manager.disposeAll();
		}
	});
});
