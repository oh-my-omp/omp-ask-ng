import type { AskBackends } from "../index.ts";
import type { FakeTernVerb } from "./tern-cli-fake.ts";

export type RealRun = "omp-session" | "tern-window" | "tern-window-on-windows";

export interface Substitution {
	readonly real: string;
	readonly standIn: string;
	readonly blindSpots: readonly string[];
	readonly seenIn: readonly RealRun[];
}

export interface TernApiStandIn extends Substitution {
	readonly members: readonly string[];
}

export const ASK_TRACE_BACKENDS: { readonly [K in keyof AskBackends]: Substitution } = {
	judge: {
		real: "sessionJudge in index.ts: openSharedJudge(ctx, { purpose: 'ask-readability', fallbackToSmol: true, includeSessionFallback: true })",
		standIn: "a pi-ai TextJudge in test/ask-trace.test.ts whose completion returns a scripted verdict",
		blindSpots: [
			"which model the host's judge chain picks, its fallbacks, its cost gate and the judgment cache",
			"whether a real judge model answers in the line format TextJudge parses",
			"how the host registers the live session in AgentRegistry: when the lookup misses, the readability check passes without a judge",
		],
		seenIn: ["omp-session"],
	},
	openAdvisor: {
		real: "openAdvisor in src/afk-advisor.ts: an isolated read-only agent opened via shared-agent.ts with omp-ask-ng's steady/divergent stances and yield guard",
		standIn: "a scripted report per side and round in test/ask-trace.test.ts",
		blindSpots: [
			"model-policy advisor slot resolution (@omp-ask-ng override -> @advisor -> @slow -> session model)",
			"openIsolatedAgent session lifecycle, custom yield tool, tool_call guard hooks, abort and dispose",
			"the reports a real model writes against reportSchema",
		],
		seenIn: ["omp-session"],
	},
	openArbiter: {
		real: "sessionArbiter in src/afk-arbiter.ts: shared-llm.ts runSharedCompletion over model-policy's advisor slot (@omp-ask-ng override -> @advisor -> @slow -> session model)",
		standIn: "a scripted ruling per attempt in test/ask-trace.test.ts",
		blindSpots: [
			"model role resolution and credentials of the live session",
			"runSharedCompletion's request, abort and reply handling for the chosen provider",
			"the rulings a real model writes against the ruling schema",
		],
		seenIn: ["omp-session"],
	},
	subagent: {
		real: "subagentAnswer in src/afk-subagent.ts: an isolated read-only agent opened via shared-agent.ts",
		standIn: "a scripted answer in test/ask-trace.test.ts",
		blindSpots: [
			"openIsolatedAgent running the read-only agent: custom yield tool, tool_call guard hooks, abort and dispose",
			"the answers a real model writes",
		],
		seenIn: ["omp-session"],
	},
};

export const ASK_TRACE_HOST: readonly Substitution[] = [
	{
		real: "the host's native ask tool, which draws the form and waits for the person",
		standIn:
			"humanForm in test/harness.ts: reads the form with the host's parseHtmlForm and answers each choice with its first option or the scripted choice",
		blindSpots: [
			"the native ask tool's own checks of the form, its timeout and its interruption by a message",
			"how a person reads and answers the form",
		],
		seenIn: ["omp-session", "tern-window"],
	},
	{
		real: "the agent loop running the ask call of a model message",
		standIn: "ask in test/harness.ts: calls the wrapped tool directly with a one-call ToolCallContext and the scripted steering signal",
		blindSpots: [
			"the tool_call and tool_result hooks of other extensions",
			"two ask calls in one model message",
			"when the host fires the steering signal for a message the person sends",
		],
		seenIn: ["omp-session"],
	},
	{
		real: "the goal mode of AgentSession: GoalRuntime wired to the session, its events and its persistence",
		standIn: "a GoalRuntime in test/harness.ts with in-memory state, no hidden messages and mode_changed emitted by the harness",
		blindSpots: [
			"the order in which the host emits goal_updated and mode_changed",
			"goal continuation messages",
			"the goal restored from a reloaded session file",
		],
		seenIn: ["omp-session"],
	},
	{
		real: "the session file and the branch and switch events of AgentSession",
		standIn: "SessionManager.inMemory, with session_branch and session_switch emitted by the harness",
		blindSpots: ["JSONL persistence and reload", "the events and their order when the person forks or switches the session"],
		seenIn: ["omp-session"],
	},
	{
		real: "the host's delivery of the messages the plugin sends",
		standIn: "sendMessage and sendUserMessage in test/harness.ts: append a custom message entry or record the text",
		blindSpots: ["deliverAs queueing and the turns those messages start"],
		seenIn: ["omp-session"],
	},
];

export const TERN_RUNTIME: readonly TernApiStandIn[] = [
	{
		members: ["cx.session.surface"],
		real: "Tern's read of a pane's surface tree",
		standIn: "the surface a test set, cut only by root and depth, in test/fixtures/tern-runtime.luau",
		blindSpots: [
			"the nodes budget (500 by default, 5000 at most), max_chars and the more markers on cut subtrees",
			"node ids and props as Tern serves them",
		],
		seenIn: ["tern-window"],
	},
	{
		members: ["cx.session.pane", "cx.session.panes", "cx.agents.list"],
		real: "Tern's panes and agent states of the window",
		standIn: "the pane records and agent list a test set",
		blindSpots: ["the fields Tern fills in a pane record", "the agent state names, waiting_input among them"],
		seenIn: ["tern-window"],
	},
	{
		members: ["cx.new_block", "cx.layout.close"],
		real: "Tern's layout: a block opened beside a pane, and a pane closed",
		standIn: "a call log that hands out increasing pane ids",
		blindSpots: [
			"where a block opened beside a pane lands, and which pane keeps the keyboard",
			"closing a pane that is already closed",
			"whether closing a block delivers pane_closed to the window half",
		],
		seenIn: ["tern-window"],
	},
	{
		members: ["tern.on", "tern.timer"],
		real: "Tern's event delivery and timers",
		standIn: "events and timer ticks a test fires by hand",
		blindSpots: [
			"the payloads and order of window_start, agent_state, agent_finished and pane_closed",
			"the timer interval and its cancellation",
		],
		seenIn: ["tern-window"],
	},
	{
		members: ["tern.json.decode", "tern.json.encode"],
		real: "Tern's JSON codec",
		standIn: "a Luau codec written to the description in tern.d.luau",
		blindSpots: ["arrays told apart from objects, null members and number formatting"],
		seenIn: ["tern-window"],
	},
	{
		members: ["tern.block.define", "tern.ui.card", "tern.ui.col", "tern.ui.node", "tern.ui.span", "tern.ui.text"],
		real: "Tern's blocks and how it draws them",
		standIn: "the block's view and title read once, from the node tables tern.ui builds",
		blindSpots: [
			"the props Tern adds to the nodes",
			"when Tern draws a block again",
			"playing the media path the block draws, D:/… and //host/share/… paths on Windows among them",
		],
		seenIn: ["tern-window", "tern-window-on-windows"],
	},
];

export const TERN_VM: Substitution = {
	real: "the Luau that Tern embeds, with its sandboxed libraries",
	standIn: "luau-web in test/tern-fake.ts",
	blindSpots: ["the Luau version and the library functions Tern's sandbox leaves out"],
	seenIn: ["tern-window"],
};

export const TERN_SURFACE: Substitution = {
	real: "omp streaming the frames of its surface to Tern, and Tern applying every op to the tree it serves",
	standIn: "nativeAskSurface in test/ask-form-wire.ts: the add ops of the host renderer's first frame, put together in process",
	blindSpots: [
		"the frames after the first: set, text, splice, move and del as the person answers",
		"Tern's own application of the ops",
		"surfaces larger than Tern's read budget",
	],
	seenIn: ["tern-window"],
};

export const TERN_STYLES: Substitution = {
	real: "Tern drawing the surface as a web page and applying tern/ask-ng.css to it",
	standIn: "the roles and label spans on the wire that test/tern-styles.test.ts checks",
	blindSpots: [
		"data-role as Tern writes it on the page's elements",
		"the option's label as the item's second child, with each span a child of it",
		"the omp.dock.dialog column the host's frame puts around the form over the composer, and the form scrolling inside it",
	],
	seenIn: ["tern-window"],
};

export const TERN_CLI: Substitution & { readonly verbs: { readonly [V in FakeTernVerb]: string } } = {
	real: "the tern CLI on PATH",
	standIn: "fakeTern in test/tern-cli-fake.ts: a POSIX script that keeps each link as an <id>.path file",
	blindSpots: ["exit codes and stderr of real failures"],
	verbs: {
		dir: "the field that names the plugin directory",
		list: "the fields and states of each plugin, and when a reload shows in them",
		link: "linking over a copied plugin, and Tern's check of plugin.toml",
		remove: "removing a plugin that Tern still runs",
		reload: "how long a reload takes to show in list",
	},
	seenIn: ["tern-window"],
};
