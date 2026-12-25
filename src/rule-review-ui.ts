import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { tr } from "../omomp-shared/i18n.ts";
import type { RuleChatMessage, RuleReviewItem, RuleReviewManager, RuleReviewPhase } from "./rule-review.ts";
import type { CompiledRuleProposal, RuleKind, RuleLocation, TtsrValidationState } from "./rule-spec.ts";

function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1]): JSXNode {
	return jsx(kind, props);
}

function locationLabel(location: RuleLocation): string {
	return location === "global" ? tr("Global", "全局") : tr("Project", "项目");
}

function kindLabel(kind: RuleKind): string {
	switch (kind) {
		case "always":
			return tr("Always apply", "永久注入");
		case "rulebook":
			return tr("Rulebook", "按需规则书");
		case "ttsr":
			return tr("TTSR", "TTSR 触发规则");
	}
}

function validationSpan(validation: TtsrValidationState): TspSpan | undefined {
	switch (validation.kind) {
		case "not_applicable":
			return undefined;
		case "matched":
			return { s: "success", t: tr("✓ matched conversation history", "✓ 已命中对话历史") };
		case "forward_looking":
			return { s: "muted", t: tr("ℹ forward-looking (no earlier match)", "ℹ 前瞻性规则（历史未出现违规）") };
		case "judge_unavailable":
			return { s: "warning", t: tr("⚠ judge unavailable", "⚠ 裁判模型不可用") };
	}
}

function phaseMark(phase: RuleReviewPhase): TspSpan {
	switch (phase) {
		case "generating":
		case "saving":
			return { s: "accent", t: "●" };
		case "ready":
			return { s: "accent", t: "●" };
		case "saved":
			return { s: "success", t: "✓" };
		case "error":
			return { s: "error", t: "!" };
	}
}

function foldedSummary(item: RuleReviewItem): JSXNode {
	const proposal = item.proposal();
	const phase = item.phase();
	if (proposal === undefined) {
		return node("text", {
			key: `${item.id}.summary`,
			motionKey: `${item.id}.summary`,
			role: "omp.ask.fold.answer",
			lines: 1,
			truncate: "end",
			spans: [{ s: phase === "error" ? "error" : "muted", t: item.status() }],
		});
	}
	const tags: TspSpan[] = [
		{ s: phase === "saved" ? "success" : "accent", t: `${locationLabel(proposal.input.location)} · ${kindLabel(proposal.input.kind)}` },
		{ s: "muted", t: " · " },
		{ s: "code", t: `${proposal.sanitizedName}.md` },
	];
	if (phase === "saved") tags.push({ s: "success", t: ` · ${tr("Saved", "已保存")}` });
	else if (proposal.existsOnDisk) tags.push({ s: "warning", t: ` · ${tr("Overwrite", "覆盖已有")}` });
	return node("text", {
		key: `${item.id}.summary`,
		motionKey: `${item.id}.summary`,
		role: "omp.ask.fold.answer",
		lines: 1,
		truncate: "end",
		spans: tags,
	});
}

function foldedRuleItem(item: RuleReviewItem): JSXNode {
	return node("col", {
		key: `rule:${item.id}`,
		motionKey: `rule:${item.id}`,
		role: "omp.ask.fold",
		gap: "xs",
		actions: { click: `open:${item.id}` },
		title: tr("Open this rule review", "展开核对此规则"),
		children: [
			() => {
				const phase = item.phase();
				const working = phase === "generating" || phase === "saving";
				return node("row", {
					role: "omp.ask.fold.head",
					align: "baseline",
					gap: "sm",
					children: [
						working ? node("spinner", {}) : node("text", { role: "omp.ask.fold.mark", spans: [phaseMark(phase)] }),
						node("text", { role: "omp.ask.fold.question", wrap: "word", spans: [{ t: item.questionTitle }] }),
					],
				});
			},
			() => foldedSummary(item),
		],
	});
}

function proposalSection(proposal: CompiledRuleProposal): JSXNode {
	const metaSpans: TspSpan[] = [
		{ s: "accent", t: locationLabel(proposal.input.location) },
		{ s: "muted", t: " · " },
		{ s: "strong", t: kindLabel(proposal.input.kind) },
		{ s: "muted", t: " · " },
		{ s: "code", t: proposal.targetPath },
	];
	if (proposal.existsOnDisk) {
		metaSpans.push({ s: "warning", t: ` · ${tr("existing file will be overwritten", "将覆盖已有文件")}` });
	}
	const validation = validationSpan(proposal.validation);
	if (validation !== undefined) {
		metaSpans.push({ s: "muted", t: " · " }, validation);
	}
	return node("col", {
		key: "proposal",
		role: "omp.ask.rules.proposal",
		gap: "xs",
		children: [
			node("text", { role: "omp.ask.rules.meta", wrap: "word", spans: metaSpans }),
			node("text", {
				role: "omp.ask.rules.rationale",
				wrap: "word",
				spans: [{ s: "muted", t: `${tr("Why", "设计理由")}: ${proposal.input.rationale}` }],
			}),
			node("col", {
				role: "omp.ask.rules.candidate",
				children: [node("code", { text: proposal.fileContent.trimEnd(), lang: "markdown", wrap: true })],
			}),
		],
	});
}

function chatMessageNode(message: RuleChatMessage, revealCount: number | undefined): JSXNode {
	const who = message.role === "user" ? tr("You", "你") : tr("Rule agent", "旁路代理");
	const whoStyle = message.role === "user" ? "accent" : "strong";
	return node("col", {
		key: message.id,
		role: "omp.ask.rules.msg",
		gap: "xs",
		...(revealCount === undefined ? {} : { reveal: { at: "end", n: revealCount } }),
		children: [
			node("text", { spans: [{ s: whoStyle, t: who }] }),
			message.role === "assistant" ? node("md", { text: message.text }) : node("text", { wrap: "word", spans: [{ t: message.text }] }),
		],
	});
}

function chatSection(messages: readonly RuleChatMessage[], streaming: string): JSXNode | null {
	const hasStream = streaming.trim().length > 0;
	if (messages.length === 0 && !hasStream) return null;
	const revealCount = messages.length + (hasStream ? 1 : 0);
	return node("col", {
		key: "chat",
		role: "omp.ask.rules.chat",
		gap: "sm",
		children: [
			...messages.map((message, index) => chatMessageNode(message, !hasStream && index === messages.length - 1 ? revealCount : undefined)),
			hasStream
				? node("col", {
						key: "streaming",
						role: "omp.ask.rules.msg",
						gap: "xs",
						reveal: { at: "end", n: revealCount },
						children: [
							node("text", { spans: [{ s: "strong", t: tr("Rule agent", "旁路代理") }] }),
							node("md", { text: streaming, stream: true }),
						],
					})
				: null,
		],
	});
}

function actionRow(item: RuleReviewItem): JSXNode {
	const phase = item.phase();
	const proposal = item.proposal();
	const working = phase === "generating" || phase === "saving";
	const hasDraft = item.draft().text.trim().length > 0;
	const saveLabel = proposal?.existsOnDisk === true ? tr("Overwrite & save", "覆盖并保存") : tr("Save rule", "保存规则");
	return node("row", {
		key: "actions",
		role: "omp.actions",
		align: "center",
		gap: "sm",
		children: [
			node("spacer", { grow: 1 }),
			phase === "error"
				? node("button", {
						key: "retry",
						text: tr("Retry", "重试"),
						size: "sm",
						actions: { click: `retry:${item.id}` },
					})
				: null,
			phase !== "saved" && hasDraft && !working
				? node("button", {
						key: "send",
						text: tr("Send", "发送"),
						size: "sm",
						actions: { click: `send:${item.id}` },
					})
				: null,
			node("button", {
				key: "dismiss",
				text: phase === "saved" ? tr("Close", "关闭") : tr("Dismiss", "放弃"),
				size: "sm",
				actions: { click: `dismiss:${item.id}` },
			}),
			phase !== "saved"
				? node("button", {
						key: "save",
						text: saveLabel,
						size: "sm",
						tone: proposal !== undefined && !working ? "accent" : undefined,
						disabled: proposal === undefined || working ? true : undefined,
						actions: { click: `save:${item.id}` },
					})
				: null,
		],
	});
}

function openRuleItem(manager: RuleReviewManager, item: RuleReviewItem): JSXNode {
	const editorField = node("col", {
		key: `field:${item.id}`,
		role: "omp.field",
		children: [
			node("editor", {
				key: `input:${item.id}`,
				role: "omp.ask.rules.input",
				sendable: false,
				maxLines: 4,
				text: () => item.draft().text,
				cursor: () => item.draft().cursor,
				placeholder: tr(
					"Discuss or ask to revise this rule… (Enter sends, Shift+Enter newline)",
					"与旁路代理对话或要求修改规则…（Enter 发送，Shift+Enter 换行）",
				),
				onEdit: (edit) => manager.editDraft(item.id, edit),
				onKey: (key) => manager.keyDraft(item.id, key),
				onPaste: (paste) => {
					manager.pasteDraft(item.id, paste.text);
					return true;
				},
			}),
		],
	});
	return node("col", {
		key: `rule:${item.id}`,
		motionKey: `rule:${item.id}`,
		role: "omp.ask.open",
		gap: "sm",
		children: [
			() => {
				const phase = item.phase();
				const working = phase === "generating" || phase === "saving";
				return node("row", {
					role: "omp.ask.rules.head",
					align: "center",
					gap: "sm",
					children: [
						working ? node("spinner", {}) : node("text", { spans: [phaseMark(phase)] }),
						node("text", {
							lines: 1,
							truncate: "end",
							spans: [
								{ s: "strong", t: item.questionTitle },
								{ s: "muted", t: ` · ${item.userAnswer}` },
							],
						}),
					],
				});
			},
			() => {
				const phase = item.phase();
				const statusStyle = phase === "saved" ? "success" : phase === "error" ? "error" : "muted";
				return node("text", {
					role: "omp.ask.rules.status",
					wrap: "word",
					spans: [{ s: statusStyle, t: item.status() }],
				});
			},
			() => {
				const proposal = item.proposal();
				if (proposal !== undefined) return proposalSection(proposal);
				const phase = item.phase();
				return phase === "generating" || phase === "saving"
					? node("text", {
							role: "omp.ask.rules.waiting",
							spans: [{ s: "dim", t: tr("Waiting for rule proposal…", "等待旁路代理生成规则草案…") }],
						})
					: null;
			},
			() => {
				const error = item.error();
				return error !== undefined
					? node("text", {
							role: "omp.ask.error",
							wrap: "word",
							spans: [{ s: "error", t: error }],
						})
					: null;
			},
			() => chatSection(item.messages(), item.streaming()),
			() => (item.phase() === "saved" ? null : editorField),
			() => actionRow(item),
		],
	});
}

function dispatchAction(manager: RuleReviewManager, act: string): void {
	if (act === "toggle-collapse") {
		manager.toggleCollapsed();
		return;
	}
	if (act === "close-all") {
		void manager.disposeAll();
		return;
	}
	const colon = act.indexOf(":");
	if (colon < 0) return;
	const verb = act.slice(0, colon);
	const id = act.slice(colon + 1);
	switch (verb) {
		case "open":
			manager.open(id);
			return;
		case "send":
			void manager.send(id);
			return;
		case "save":
			void manager.save(id);
			return;
		case "dismiss":
			void manager.dismiss(id);
			return;
		case "retry":
			void manager.retry(id);
			return;
	}
}

export function renderRuleReviewCard(manager: RuleReviewManager): JSXNode {
	return () => {
		const list = manager.items();
		if (list.length === 0) return undefined;
		const collapsed = manager.collapsed();
		const openId = manager.openId();
		return node("col", {
			role: "omp.ask.card",
			gap: "md",
			transition: "layout",
			onAction: (act) => dispatchAction(manager, act),
			children: [
				node("row", {
					key: "head",
					motionKey: "head",
					role: "omp.ask.card.head",
					align: "baseline",
					gap: "sm",
					justify: "between",
					children: [
						node("text", { role: "omp.ask.card.tag", spans: [{ s: "accent", t: tr("rule review", "规则核对") }] }),
						node("row", {
							gap: "sm",
							align: "center",
							children: [
								() => node("text", { role: "omp.ask.card.progress", spans: [{ s: "muted", t: manager.progressText() }] }),
								node("button", {
									key: "toggle-collapse",
									role: "omp.ask.rules.toggle",
									text: collapsed ? tr("Expand", "展开") : tr("Collapse", "收起"),
									size: "sm",
									actions: { click: "toggle-collapse" },
								}),
								() =>
									manager.allResolved()
										? node("button", {
												key: "close-all",
												role: "omp.ask.rules.close",
												text: tr("Close", "关闭"),
												size: "sm",
												actions: { click: "close-all" },
											})
										: null,
							],
						}),
					],
				}),
				collapsed
					? null
					: node("col", {
							key: "body",
							role: "omp.ask.card.body",
							gap: "lg",
							children: list.map((item) => (item.id === openId ? openRuleItem(manager, item) : foldedRuleItem(item))),
						}),
			],
		});
	};
}
