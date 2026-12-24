import { describe, expect, it } from "bun:test";
import { type JudgmentRequest, type JudgmentResult, type Questions, tokenUsage } from "@oh-my-pi/pi-ai";
import type { ResolvedEvidence } from "../src/brief.ts";
import {
	type BranchEntry,
	candidateTerms,
	consecutiveAskRejections,
	gateUnlessRetry,
	type NoulJudge,
	readabilityGate,
	sentencesOf,
} from "../src/readability.ts";
import { rejectedResult } from "../src/result.ts";
import { type AskParamsWire, type AskQuestion, parseParams } from "../src/schema.ts";

function parsed(params: AskParamsWire): readonly AskQuestion[] {
	const checked = parseParams(params);
	if (!checked.ok) throw new Error(checked.problems.join("\n"));
	return checked.questions;
}

const questions = parsed({
	questions: [
		{
			id: "retry",
			question: "重试应该怎么做？",
			brief: { where: "src/retry.ts:41-58 每次失败都立即重发", what: "选重试策略", how: "A 要迁移，B 不动签名" },
			options: [
				{ label: "指数退避", tradeoff: "安全，但要迁移" },
				{ label: "固定 3 次", tradeoff: "不迁移，但重复写继续" },
			],
		},
		{
			id: "met",
			question: "met 后要电平还是边沿？",
			brief: { where: "monitor", what: "met 语义", how: "选一个" },
			options: [
				{ label: "边沿", tradeoff: "少唤醒" },
				{ label: "电平", tradeoff: "多唤醒" },
			],
		},
	],
});

const NO_EVIDENCE: readonly (readonly ResolvedEvidence[])[] = [[], []];

interface Verdict {
	readonly svo?: number;
	readonly ungrounded?: number;
	readonly distorted?: number;
	readonly unshown?: number;
	readonly jargon?: number;
	readonly known?: number;
	readonly said?: number;
	readonly explained?: number;
	readonly faithful?: number;
}

function judged<Q extends Questions>(request: JudgmentRequest<Q>, nouls: Record<string, number>): JudgmentResult<Q> {
	const answers: Record<string, { type: "noul"; noul: number }> = {};
	for (const id of Object.keys(request.questions)) answers[id] = { type: "noul", noul: nouls[id] ?? 0 };
	return {
		api: "test",
		provider: "test",
		model: "test",
		answers: answers as JudgmentResult<Q>["answers"],
		usage: tokenUsage(0, 0),
	};
}

function scripted(verdict: (subject: string) => Verdict, seen: { state: string; asked: string[] }[] = []): NoulJudge {
	return {
		async judge<Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
			const text = JSON.stringify(request.state);
			const asked = Object.keys(request.questions);
			seen.push({ state: text, asked });
			const state: unknown = JSON.parse(text);
			if (typeof state === "object" && state !== null && "sentence" in state && typeof state.sentence === "string") {
				const said = verdict(state.sentence);
				return judged(request, {
					svo: said.svo ?? 1,
					ungrounded: said.ungrounded ?? 0,
					distorted: said.distorted ?? 0,
					unshown: said.unshown ?? 0,
					jargon: said.jargon ?? 0,
				});
			}
			if (
				typeof state === "object" &&
				state !== null &&
				"evidence_item" in state &&
				typeof state.evidence_item === "object" &&
				state.evidence_item !== null &&
				"source" in state.evidence_item &&
				typeof state.evidence_item.source === "string"
			) {
				const said = verdict(state.evidence_item.source);
				return judged(request, {
					explained: said.explained ?? 1,
					svo: said.svo ?? 1,
					faithful: said.faithful ?? 1,
				});
			}
			const term = /`([^`]+)`/.exec(request.questions.known?.instructions ?? "")?.[1] ?? "";
			const said = verdict(term);
			return judged(request, { known: said.known ?? 1, said: said.said ?? 1 });
		},
	};
}

const hanging: NoulJudge = {
	judge: (_request, options) => {
		const { promise, reject } = Promise.withResolvers<never>();
		options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
		return promise;
	},
};

const noWarn = (message: string) => {
	throw new Error(`unexpected warning: ${message}`);
};

describe("readability gate", () => {
	it("passes a call whose every sentence, term and evidence entry passes", async () => {
		expect(
			await readabilityGate(
				scripted(() => ({})),
				questions,
				NO_EVIDENCE,
				undefined,
				noWarn,
			),
		).toEqual({ kind: "pass" });
	});

	it("rejects a sentence lacking complete SVO, ungrounded, or distorting original wording, and instructs keeping exact original text", async () => {
		const gate = await readabilityGate(
			scripted((subject) => (subject.includes("每次失败都立即重发") ? { svo: 0.1, ungrounded: 0.9, distorted: 0.85 } : {})),
			questions,
			NO_EVIDENCE,
			undefined,
			noWarn,
		);
		expect(gate.kind).toBe("reject");
		if (gate.kind !== "reject") return;
		expect(gate.problems).toHaveLength(1);
		expect(gate.problems[0]).toStartWith('question "retry" is hard to understand');
		expect(gate.problems[0]).toContain("KEEPING exact original wording, identifiers, codes and quotes intact");
		expect(gate.problems[0]).toContain("每次失败都立即重发");
		expect(gate.problems[0]).toContain("lacks a complete subject-verb-object structure");
		expect(gate.problems[0]).toContain("factual claim without a verifiable source");
		expect(gate.problems[0]).toContain("contradicts its cited source, drops original wording/identifiers or swaps concepts");
		expect(gate.problems[0]).not.toContain("met 语义");
	});

	it("names every readability reason and tells the model to keep original terms alongside explanations", async () => {
		const gate = await readabilityGate(
			scripted((subject) => (subject.includes("met 语义") ? { unshown: 0.9, jargon: 0.8 } : {})),
			questions,
			NO_EVIDENCE,
			undefined,
			noWarn,
		);
		expect(gate.kind === "reject" && gate.problems[0]).toContain("mentions something the dialog never explains");
		expect(gate.kind === "reject" && gate.problems[0]).toContain("keep the original name/number and explain what it is");
		expect(gate.kind === "reject" && gate.problems[0]).toContain("keep the original term and explain it alongside in plain words");
	});

	it("rejects a code that is neither common knowledge nor explained, and passes one that is either", async () => {
		const coded = parsed({
			questions: [
				{
					id: "coded",
					question: "按 K6 退役还是保留 SSH 入口？",
					brief: { where: "K6 在 #592 里定义", what: "选退役或保留", how: "选一个" },
					options: [
						{ label: "退役", tradeoff: "释放资源" },
						{ label: "保留", tradeoff: "不改" },
					],
				},
			],
		});
		const gate = await readabilityGate(
			scripted((subject) => (subject === "K6" ? { known: 0.1, said: 0.2 } : subject === "#592" ? { known: 0.1, said: 0.9 } : {})),
			coded,
			[[]],
			undefined,
			noWarn,
		);
		expect(gate.kind).toBe("reject");
		if (gate.kind !== "reject") return;
		expect(gate.problems[0]).toContain(
			"`K6`: neither common knowledge nor explained in the dialog (keep `K6` and add a plain explanation beside it)",
		);
		expect(gate.problems[0]).not.toContain("`#592`");
		expect(gate.problems[0]).not.toContain("`SSH`");
	});

	it("passes resolved evidence content and explanations into the dialog and checks evidence explanation, SVO and fidelity", async () => {
		const calls: { state: string; asked: string[] }[] = [];
		const resolved: readonly (readonly ResolvedEvidence[])[] = [
			[
				{
					kind: "file",
					path: "src/retry.ts",
					start: 41,
					end: 42,
					lines: ["for (;;) {", "  await send();"],
					note: "the loop",
				},
				{
					kind: "image",
					path: "shots/retry.png",
					src: "/work/shots/retry.png",
					note: "UI screenshot",
				},
			],
			[],
		];
		const gate = await readabilityGate(
			scripted((subject) => (subject === "src/retry.ts:41-42" ? { explained: 0.2, svo: 0.1, faithful: 0.3 } : {}), calls),
			questions,
			resolved,
			undefined,
			noWarn,
		);
		expect(gate.kind).toBe("reject");
		if (gate.kind !== "reject") return;
		expect(gate.problems[0]).toContain("evidence `src/retry.ts:41-42`:");
		expect(gate.problems[0]).toContain("does not clearly explain what this evidence shows and how it supports the decision");
		expect(gate.problems[0]).toContain("lacks complete subject-verb-object sentences");
		expect(gate.problems[0]).toContain("does not accurately match the evidence content, drops key original terms or swaps concepts");
		expect(calls.some((call) => call.state.includes("await send()") && call.asked.includes("distorted"))).toBe(true);
		const fileCall = calls.find((call) => {
			const state: { evidence_item?: { source?: string } } = JSON.parse(call.state);
			return state.evidence_item?.source === "src/retry.ts:41-42";
		});
		expect(fileCall?.asked).toEqual(["explained", "svo", "faithful"]);
		const imageCall = calls.find((call) => {
			const state: { evidence_item?: { source?: string } } = JSON.parse(call.state);
			return state.evidence_item?.source === "shots/retry.png";
		});
		expect(imageCall?.asked).toEqual(["explained", "svo"]);
	});

	it("rejects unreadable file evidence deterministically without calling the judge for that entry", async () => {
		const calls: { state: string; asked: string[] }[] = [];
		const resolved: readonly (readonly ResolvedEvidence[])[] = [
			[{ kind: "unreadable", path: "src/missing.ts", error: "file not found", note: "missing file explanation" }],
			[],
		];
		const gate = await readabilityGate(
			scripted(() => ({}), calls),
			questions,
			resolved,
			undefined,
			noWarn,
		);
		expect(gate.kind).toBe("reject");
		if (gate.kind !== "reject") return;
		expect(gate.problems[0]).toContain("evidence `src/missing.ts`: cannot be read to verify provenance (file not found)");
		expect(calls.some((call) => call.state.includes('"evidence_item"') && call.state.includes("src/missing.ts"))).toBe(false);
	});

	it("judges each question alone, with its brief, risks, tradeoffs, holds_when, cost and evidence", async () => {
		const rich = parsed({
			questions: [
				{
					id: "retry",
					question: "客户端应该采用哪种重试策略？",
					brief: {
						where: "计费客户端在 `src/retry.ts:41-58` 每次失败都立即重发请求",
						what: "团队决定计费客户端的重试策略",
						how: "选择指数退避会增加迁移步骤，选择固定 3 次会保留原接口签名",
						risks: ["无限重试会掩盖下游故障"],
					},
					options: [
						{ label: "指数退避", tradeoff: "客户端避免重复写入，但团队需要迁移表结构", cost: "团队需要新增 1 张幂等表" },
						{ label: "固定 3 次", tradeoff: "团队不做迁移，但客户端继续产生重复写入", holds_when: "下游接口能够幂等吸收重复写入" },
					],
				},
				{
					id: "met",
					question: "监控模块在触发条件满足后应该使用电平还是边沿通知？",
					brief: { where: "监控模块当前轮询条件状态", what: "团队确定触发语义", how: "团队按唤醒频率做取舍" },
					options: [
						{ label: "边沿", tradeoff: "监控模块减少唤醒次数" },
						{ label: "电平", tradeoff: "监控模块持续唤醒消费者" },
					],
				},
			],
		});
		const calls: { state: string; asked: string[] }[] = [];
		await readabilityGate(
			scripted(() => ({}), calls),
			rich,
			[[], []],
			undefined,
			noWarn,
		);
		expect(calls.some((call) => call.state.includes("每次失败都立即重发请求") && call.asked.includes("svo"))).toBe(true);
		expect(calls.some((call) => call.state.includes("无限重试会掩盖下游故障") && call.asked.includes("svo"))).toBe(true);
		expect(calls.some((call) => call.state.includes("团队需要新增 1 张幂等表") && call.asked.includes("svo"))).toBe(true);
		expect(calls.some((call) => call.state.includes("下游接口能够幂等吸收重复写入") && call.asked.includes("svo"))).toBe(true);
		expect(calls.some((call) => call.state.includes("监控模块在触发条件满足后") && call.state.includes("每次失败都立即重发请求"))).toBe(
			false,
		);
	});

	it("asks without the check, with a warning, when the judge fails", async () => {
		const warnings: string[] = [];
		const failing: NoulJudge = { judge: async () => Promise.reject(new Error("every judge candidate failed")) };
		expect(await readabilityGate(failing, questions, NO_EVIDENCE, undefined, (message) => warnings.push(message))).toEqual({
			kind: "pass",
		});
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("every judge candidate failed");
	});

	it("asks without the check when the judge misses its deadline", async () => {
		const warnings: string[] = [];
		expect(
			await readabilityGate(hanging, questions, NO_EVIDENCE, new AbortController().signal, (message) => warnings.push(message), 20),
		).toEqual({
			kind: "pass",
		});
		expect(warnings).toHaveLength(1);
	});

	it("cancels the ask when the caller aborts while the judge runs", async () => {
		const caller = new AbortController();
		const gate = readabilityGate(hanging, questions, NO_EVIDENCE, caller.signal, noWarn, 60_000);
		caller.abort();
		expect(await gate).toEqual({ kind: "cancelled" });
	});
});

describe("what the gate hands the judge", () => {
	it("finds codes, hashes and abbreviations but not links or plain words", () => {
		expect(candidateTerms(["按 #243 和 §3 做，见 https://example.com/pull/265，提交 d685d0d，F106 另开，SSH 入口，VM110 上跑"])).toEqual([
			"#243",
			"§3",
			"d685d0d",
			"F106",
			"SSH",
			"VM110",
		]);
	});

	it("splits prose at sentence ends, preserves question marks, and drops fragments too short to be one", () => {
		expect(
			sentencesOf(["选 B: 删掉序列化器。然后再复审一遍；合并", "好", "客户端应该怎么重试？继续吗？", "见 https://example.com/x 里的说明"]),
		).toEqual(["选 B: 删掉序列化器", "然后再复审一遍", "客户端应该怎么重试？", "见 <link> 里的说明"]);
	});
});

describe("the ask after a rejection", () => {
	const unreadable = scripted(() => ({ svo: 0 }));

	function askResult(content: string, isError: boolean): BranchEntry {
		return {
			type: "message",
			id: "r",
			parentId: null,
			timestamp: "2026-11-08T00:00:00Z",
			message: { role: "toolResult", toolCallId: "c", toolName: "ask", content: [{ type: "text", text: content }], isError, timestamp: 0 },
		};
	}

	async function rejection(): Promise<BranchEntry> {
		const gate = await readabilityGate(unreadable, questions, NO_EVIDENCE, undefined, noWarn);
		if (gate.kind !== "reject") throw new Error("expected a rejection");
		const result = rejectedResult(gate.problems);
		return askResult(result.content.map((part) => (part.type === "text" ? part.text : "")).join(""), true);
	}

	const failing: NoulJudge = { judge: async () => Promise.reject(new Error("must not be asked")) };
	const run = (branch: readonly BranchEntry[], judge: NoulJudge) =>
		gateUnlessRetry(branch, () => readabilityGate(judge, questions, NO_EVIDENCE, undefined, noWarn));

	it("still judges the first retry and only lets the third attempt through after two consecutive gate rejections", async () => {
		const first = await rejection();
		const second = await rejection();
		expect(consecutiveAskRejections([])).toBe(0);
		expect(consecutiveAskRejections([first])).toBe(1);
		expect(consecutiveAskRejections([first, second])).toBe(2);
		expect((await run([first], unreadable)).kind).toBe("reject");
		expect(await run([first, second], failing)).toEqual({ kind: "pass" });
	});

	it("resets the consecutive rejection count after an answered ask or a non-gate rejection", async () => {
		const first = await rejection();
		const second = await rejection();
		expect((await run([], unreadable)).kind).toBe("reject");
		expect((await run([first, second, askResult("User answers:\nretry: 指数退避", false)], unreadable)).kind).toBe("reject");
		expect((await run([first, second, askResult("ask rejected:\n- another ask is open in this session", true)], unreadable)).kind).toBe(
			"reject",
		);
		expect(consecutiveAskRejections([first, askResult("ask rejected:\n- another ask is open in this session", true), second])).toBe(1);
	});
});
