import { batch, type KeyEvent, type Signal, signal, type TextEdit, untrack } from "@oh-my-pi/pi-tui";
import { tr } from "../omomp-shared/i18n.ts";
import { errorText } from "./errors.ts";
import type { RuleAgentHandle, RulePromotionSeed, RuleSessionEnvironment } from "./rule-agent.ts";
import { type CompiledRuleProposal, type LiveRuleHost, saveCompiledRule } from "./rule-spec.ts";

export type RuleReviewPhase = "generating" | "ready" | "saving" | "saved" | "error";

export interface RuleChatMessage {
	readonly id: string;
	readonly role: "user" | "assistant";
	readonly text: string;
}

export interface DraftState {
	readonly text: string;
	readonly cursor: number;
}

export interface RuleReviewItem {
	readonly id: string;
	readonly questionId: string;
	readonly questionTitle: string;
	readonly questionText: string;
	readonly userAnswer: string;
	readonly phase: Signal<RuleReviewPhase>;
	readonly status: Signal<string>;
	readonly proposal: Signal<CompiledRuleProposal | undefined>;
	readonly messages: Signal<readonly RuleChatMessage[]>;
	readonly streaming: Signal<string>;
	readonly draft: Signal<DraftState>;
	readonly error: Signal<string | undefined>;
	readonly savedPath: Signal<string | undefined>;
}

interface ItemRuntime {
	readonly item: RuleReviewItem;
	readonly seed: RulePromotionSeed;
	readonly env: RuleSessionEnvironment;
	readonly host: LiveRuleHost | undefined;
	handle: RuleAgentHandle | undefined;
	disposed: boolean;
	messageSeq: number;
}

export interface RuleReviewCallbacks {
	mount(): void;
	unmount(): void;
	notify?(message: string, level: "info" | "warning" | "error"): void;
	saveRule?(proposal: CompiledRuleProposal, host: LiveRuleHost | undefined): Promise<unknown>;
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function applyDraftEdit(current: DraftState, edit: TextEdit): DraftState | undefined {
	if (edit.len !== current.text.length) return undefined;
	const from = clamp(edit.from, 0, current.text.length);
	const to = clamp(edit.to, from, current.text.length);
	const text = current.text.slice(0, from) + edit.text + current.text.slice(to);
	const cursor = clamp(edit.cursor, 0, text.length);
	return { text, cursor };
}

function insertAtCursor(current: DraftState, inserted: string): DraftState {
	const at = clamp(current.cursor, 0, current.text.length);
	const text = current.text.slice(0, at) + inserted + current.text.slice(at);
	return { text, cursor: at + inserted.length };
}

function editDraftByKey(current: DraftState, key: KeyEvent): DraftState | undefined {
	if (key.kind === "release") return undefined;
	const at = clamp(current.cursor, 0, current.text.length);
	switch (key.id) {
		case "backspace":
			if (at === 0) return current;
			return { text: current.text.slice(0, at - 1) + current.text.slice(at), cursor: at - 1 };
		case "delete":
			if (at >= current.text.length) return current;
			return { text: current.text.slice(0, at) + current.text.slice(at + 1), cursor: at };
		case "left":
			return { text: current.text, cursor: Math.max(0, at - 1) };
		case "right":
			return { text: current.text, cursor: Math.min(current.text.length, at + 1) };
		case "home":
			return { text: current.text, cursor: 0 };
		case "end":
			return { text: current.text, cursor: current.text.length };
		default:
			if (key.text !== undefined && key.text.length > 0 && !/(?:^|\+)(?:ctrl|alt|super|meta)\+/.test(key.id)) {
				return insertAtCursor(current, key.text);
			}
			return undefined;
	}
}

export class RuleReviewManager {
	readonly items: Signal<readonly RuleReviewItem[]> = signal<readonly RuleReviewItem[]>([]);
	readonly openId: Signal<string | undefined> = signal<string | undefined>(undefined);
	readonly collapsed: Signal<boolean> = signal<boolean>(false);
	readonly #runtimes = new Map<string, ItemRuntime>();
	readonly #callbacks: RuleReviewCallbacks;
	#mounted = false;

	constructor(callbacks: RuleReviewCallbacks) {
		this.#callbacks = callbacks;
	}

	enqueue(seeds: readonly RulePromotionSeed[], env: RuleSessionEnvironment): readonly RuleReviewItem[] {
		if (seeds.length === 0) return [];
		const added: RuleReviewItem[] = [];
		for (const seed of seeds) {
			const item: RuleReviewItem = {
				id: seed.id,
				questionId: seed.question.id,
				questionTitle: (seed.question.header ?? seed.question.question).replace(/\s+/g, " ").trim(),
				questionText: seed.question.question,
				userAnswer: seed.userAnswer,
				phase: signal<RuleReviewPhase>("generating"),
				status: signal(tr("Designing rule…", "正在分析上下文并设计规则…")),
				proposal: signal<CompiledRuleProposal | undefined>(undefined),
				messages: signal<readonly RuleChatMessage[]>([]),
				streaming: signal(""),
				draft: signal<DraftState>({ text: "", cursor: 0 }),
				error: signal<string | undefined>(undefined),
				savedPath: signal<string | undefined>(undefined),
			};
			const runtime: ItemRuntime = { item, seed, env, host: env.host, handle: undefined, disposed: false, messageSeq: 0 };
			this.#runtimes.set(item.id, runtime);
			added.push(item);
		}
		batch(() => {
			const next = [...untrack(this.items), ...added];
			this.items.set(next);
			const currentOpen = untrack(this.openId);
			const openItem = next.find((candidate) => candidate.id === currentOpen);
			if (openItem === undefined || untrack(openItem.phase) === "saved") {
				this.openId.set(added[0]?.id);
			}
			this.collapsed.set(false);
		});
		if (!this.#mounted) {
			this.#mounted = true;
			this.#callbacks.mount();
		}
		for (const item of added) {
			const runtime = this.#runtimes.get(item.id);
			if (runtime !== undefined) void this.#startRuntime(runtime);
		}
		return added;
	}

	open(id: string): void {
		if (!this.#runtimes.has(id)) return;
		batch(() => {
			this.openId.set(id);
			this.collapsed.set(false);
		});
	}

	stepOpen(delta: 1 | -1): void {
		const list = untrack(this.items);
		if (list.length < 2) return;
		const current = untrack(this.openId);
		const index = list.findIndex((item) => item.id === current);
		const nextIndex = index < 0 ? 0 : (index + delta + list.length) % list.length;
		const target = list[nextIndex];
		if (target !== undefined) this.open(target.id);
	}

	toggleCollapsed(): void {
		this.collapsed.set(!untrack(this.collapsed));
	}

	editDraft(id: string, edit: TextEdit): void {
		const runtime = this.#runtimes.get(id);
		if (runtime === undefined) return;
		const next = applyDraftEdit(untrack(runtime.item.draft), edit);
		if (next !== undefined) runtime.item.draft.set(next);
	}

	pasteDraft(id: string, text: string): void {
		const runtime = this.#runtimes.get(id);
		if (runtime === undefined || text.length === 0) return;
		runtime.item.draft.set(insertAtCursor(untrack(runtime.item.draft), text.replace(/\r\n?/g, "\n")));
	}

	keyDraft(id: string, key: KeyEvent): boolean {
		const runtime = this.#runtimes.get(id);
		if (runtime === undefined) return false;
		if (key.kind === "release") return false;
		if (key.id === "enter") {
			void this.send(id);
			return true;
		}
		if (key.id === "shift+enter" || key.id === "ctrl+j") {
			runtime.item.draft.set(insertAtCursor(untrack(runtime.item.draft), "\n"));
			return true;
		}
		if (key.id === "tab") {
			this.stepOpen(1);
			return true;
		}
		if (key.id === "shift+tab") {
			this.stepOpen(-1);
			return true;
		}
		if (key.id === "escape") {
			if (untrack(runtime.item.phase) === "generating") {
				runtime.handle?.abort();
				return true;
			}
			return false;
		}
		const edited = editDraftByKey(untrack(runtime.item.draft), key);
		if (edited === undefined) return false;
		runtime.item.draft.set(edited);
		return true;
	}

	async send(id: string): Promise<void> {
		const runtime = this.#runtimes.get(id);
		if (runtime === undefined || runtime.disposed) return;
		const phase = untrack(runtime.item.phase);
		if (phase === "generating" || phase === "saving" || phase === "saved") return;
		const text = untrack(runtime.item.draft).text.trim();
		if (text.length === 0) return;
		const handle = runtime.handle;
		if (handle === undefined) return;

		batch(() => {
			runtime.item.draft.set({ text: "", cursor: 0 });
			this.#appendMessage(runtime, "user", text);
			runtime.item.streaming.set("");
			runtime.item.error.set(undefined);
			runtime.item.phase.set("generating");
			runtime.item.status.set(tr("Revising rule…", "正在结合你的反馈修订规则…"));
		});

		try {
			const reply = await handle.reply(text);
			if (runtime.disposed) return;
			this.#finishAssistantTurn(runtime, reply);
		} catch (error) {
			if (runtime.disposed) return;
			this.#failRuntime(runtime, error);
		}
	}

	async retry(id: string): Promise<void> {
		const runtime = this.#runtimes.get(id);
		if (runtime === undefined || runtime.disposed) return;
		const phase = untrack(runtime.item.phase);
		if (phase === "generating" || phase === "saving" || phase === "saved") return;
		await this.#disposeHandle(runtime);
		batch(() => {
			runtime.item.error.set(undefined);
			runtime.item.streaming.set("");
			runtime.item.phase.set("generating");
			runtime.item.status.set(tr("Retrying rule design…", "正在重新设计规则…"));
		});
		await this.#startRuntime(runtime);
	}

	async save(id: string): Promise<boolean> {
		const runtime = this.#runtimes.get(id);
		if (runtime === undefined || runtime.disposed) return false;
		const phase = untrack(runtime.item.phase);
		const proposal = untrack(runtime.item.proposal);
		if (proposal === undefined || phase === "generating" || phase === "saving" || phase === "saved") return false;

		batch(() => {
			runtime.item.error.set(undefined);
			runtime.item.phase.set("saving");
			runtime.item.status.set(tr(`Saving ${proposal.sanitizedName}.md…`, `正在保存 ${proposal.sanitizedName}.md…`));
		});

		try {
			const persist = this.#callbacks.saveRule ?? saveCompiledRule;
			await persist(proposal, runtime.host);
			if (runtime.disposed) return false;
			batch(() => {
				runtime.item.savedPath.set(proposal.targetPath);
				runtime.item.phase.set("saved");
				runtime.item.status.set(tr(`Saved to ${proposal.targetPath}`, `已保存至 ${proposal.targetPath}`));
			});
			this.#callbacks.notify?.(tr(`Rule saved: ${proposal.targetPath}`, `规则已保存：${proposal.targetPath}`), "info");
			await this.#disposeHandle(runtime);
			this.#advanceAfterResolve(id);
			return true;
		} catch (error) {
			if (runtime.disposed) return false;
			batch(() => {
				runtime.item.error.set(errorText(error));
				runtime.item.phase.set("error");
				runtime.item.status.set(tr("Failed to save rule.", "保存规则失败。"));
			});
			return false;
		}
	}

	async dismiss(id: string): Promise<void> {
		const runtime = this.#runtimes.get(id);
		if (runtime === undefined) return;
		runtime.disposed = true;
		this.#runtimes.delete(id);
		await this.#disposeHandle(runtime);
		const remaining = untrack(this.items).filter((item) => item.id !== id);
		batch(() => {
			this.items.set(remaining);
			if (untrack(this.openId) === id) {
				const nextPending = remaining.find((item) => untrack(item.phase) !== "saved") ?? remaining[0];
				this.openId.set(nextPending?.id);
			}
		});
		if (remaining.length === 0) this.#unmountIfMounted();
	}

	async disposeAll(): Promise<void> {
		const runtimes = [...this.#runtimes.values()];
		this.#runtimes.clear();
		for (const runtime of runtimes) runtime.disposed = true;
		batch(() => {
			this.items.set([]);
			this.openId.set(undefined);
			this.collapsed.set(false);
		});
		this.#unmountIfMounted();
		await Promise.all(runtimes.map((runtime) => this.#disposeHandle(runtime)));
	}

	progressText(): string {
		const list = this.items();
		const total = list.length;
		if (total === 0) return "";
		const saved = list.filter((item) => item.phase() === "saved").length;
		const working = list.filter((item) => item.phase() === "generating" || item.phase() === "saving").length;
		if (saved === total) return tr(`${total} saved`, `已保存 ${total} 条规则`);
		if (working > 0) {
			return tr(`${saved}/${total} saved · ${working} working`, `已保存 ${saved}/${total} · ${working} 个进行中`);
		}
		return tr(`${saved}/${total} saved`, `已保存 ${saved}/${total}`);
	}

	allResolved(): boolean {
		const list = this.items();
		return list.length > 0 && list.every((item) => item.phase() === "saved");
	}

	async #startRuntime(runtime: ItemRuntime): Promise<void> {
		try {
			const handle = await runtime.env.createAgent(runtime.seed, {
				onStatus: (message) => {
					if (!runtime.disposed) runtime.item.status.set(message);
				},
				onTextDelta: (delta) => {
					if (!runtime.disposed && delta.length > 0) {
						runtime.item.streaming.set(untrack(runtime.item.streaming) + delta);
					}
				},
				onProposal: (proposal) => {
					if (!runtime.disposed) runtime.item.proposal.set(proposal);
				},
			});
			if (runtime.disposed) {
				await handle.dispose().catch(() => undefined);
				return;
			}
			runtime.handle = handle;
			const reply = await handle.start();
			if (runtime.disposed) return;
			this.#finishAssistantTurn(runtime, reply);
		} catch (error) {
			if (runtime.disposed) return;
			this.#failRuntime(runtime, error);
		}
	}

	#finishAssistantTurn(runtime: ItemRuntime, reply: string): void {
		const text = (reply.trim() || untrack(runtime.item.streaming).trim()).trim();
		const hasProposal = untrack(runtime.item.proposal) !== undefined;
		batch(() => {
			runtime.item.streaming.set("");
			if (text.length > 0) this.#appendMessage(runtime, "assistant", text);
			runtime.item.phase.set("ready");
			runtime.item.status.set(
				hasProposal
					? tr("Ready to review — chat to revise or save", "草案已就绪，可继续对话修订或保存")
					: tr("Waiting for your guidance to draft the rule", "尚未生成规则草案，请对话补充要求"),
			);
		});
	}

	#failRuntime(runtime: ItemRuntime, error: unknown): void {
		const streamed = untrack(runtime.item.streaming).trim();
		batch(() => {
			runtime.item.streaming.set("");
			if (streamed.length > 0) this.#appendMessage(runtime, "assistant", streamed);
			runtime.item.error.set(errorText(error));
			runtime.item.phase.set("error");
			runtime.item.status.set(tr("Rule agent stopped with an error.", "旁路规则代理执行失败。"));
		});
	}

	#appendMessage(runtime: ItemRuntime, role: "user" | "assistant", text: string): void {
		const id = `${runtime.item.id}:m${++runtime.messageSeq}`;
		runtime.item.messages.set([...untrack(runtime.item.messages), { id, role, text }]);
	}

	#advanceAfterResolve(resolvedId: string): void {
		const list = untrack(this.items);
		const currentIndex = list.findIndex((item) => item.id === resolvedId);
		const ordered = currentIndex < 0 ? list : [...list.slice(currentIndex + 1), ...list.slice(0, currentIndex)];
		const nextPending = ordered.find((item) => untrack(item.phase) !== "saved");
		if (nextPending !== undefined) this.openId.set(nextPending.id);
	}

	async #disposeHandle(runtime: ItemRuntime): Promise<void> {
		const handle = runtime.handle;
		runtime.handle = undefined;
		if (handle !== undefined) {
			await handle.dispose().catch(() => undefined);
		}
	}

	#unmountIfMounted(): void {
		if (!this.#mounted) return;
		this.#mounted = false;
		this.#callbacks.unmount();
	}
}
