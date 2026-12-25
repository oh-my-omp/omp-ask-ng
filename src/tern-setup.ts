import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { nativeRendering } from "@oh-my-pi/pi-tui";
import { tr } from "../omomp-shared/i18n.ts";
import { findTern, readPluginManifest, type TernPluginCli, type TernPluginStatus } from "../omomp-shared/tern-plugin.ts";
import { errorText } from "./errors.ts";

const TERN_PLUGIN_DIR = resolve(import.meta.dir, "../tern");
const TERN_PLUGIN_ID = "omp-ask-ng";

export type TernPluginState =
	| { readonly kind: "absent" }
	| { readonly kind: "current"; readonly version: string }
	| { readonly kind: "reloaded"; readonly from: string | null; readonly to: string }
	| { readonly kind: "failed"; readonly detail: string };

type LoadedPlugin = { readonly version: string | null; readonly status?: TernPluginStatus } | { readonly detail: string };

async function linkedDir(pluginsDir: string): Promise<string | null> {
	const file = Bun.file(join(pluginsDir, `${TERN_PLUGIN_ID}.path`));
	if (!(await file.exists())) return null;
	return (await file.text()).trim();
}

async function loadedVersion(cli: TernPluginCli): Promise<LoadedPlugin> {
	const listed = await cli.list();
	if (!listed.ok) return { detail: `tern plugin list: ${listed.error.message}` };
	const plugin = listed.value.find((candidate) => candidate.id === TERN_PLUGIN_ID);
	if (plugin === undefined) return { version: null };
	return { version: plugin.version, status: plugin.status };
}

function isReadyVersion(loaded: Exclude<LoadedPlugin, { readonly detail: string }>, version: string): boolean {
	return loaded.version === version && loaded.status?.kind === "ready";
}

function unloadedReason(loaded: Exclude<LoadedPlugin, { readonly detail: string }>, version: string): string {
	if (loaded.version === null) return `Tern runs no ${TERN_PLUGIN_ID} plugin, the package has ${version}`;
	if (loaded.status?.kind === "disabled") return `Tern plugin ${TERN_PLUGIN_ID} (${loaded.version}) is disabled`;
	if (loaded.status?.kind === "failed") return `Tern plugin ${TERN_PLUGIN_ID} (${loaded.version}) failed: ${loaded.status.detail}`;
	return `Tern runs ${loaded.version}, the package has ${version}`;
}

async function relink(cli: TernPluginCli, wanted: string): Promise<string | null> {
	const first = await cli.link(wanted);
	if (first.ok) return null;
	const removed = await cli.remove(TERN_PLUGIN_ID);
	if (!removed.ok) return `tern plugin link: ${first.error.message}\ntern plugin remove: ${removed.error.message}`;
	const second = await cli.link(wanted);
	return second.ok ? null : `tern plugin link: ${second.error.message}`;
}

async function setup(): Promise<TernPluginState> {
	const found = findTern();
	if (found.kind === "not_installed") return { kind: "absent" };
	const cli = found.cli;
	const wanted = await realpath(TERN_PLUGIN_DIR);
	const manifest = await readPluginManifest(wanted, TERN_PLUGIN_ID);
	if (!manifest.ok) return { kind: "failed", detail: manifest.error.message };
	const version = manifest.value.version;
	if (version === undefined) return { kind: "failed", detail: `${join(wanted, "plugin.toml")} has no string version` };

	const pluginsDir = await cli.dir();
	if (!pluginsDir.ok) return { kind: "failed", detail: `tern plugin dir: ${pluginsDir.error.message}` };
	if ((await linkedDir(pluginsDir.value)) !== wanted) {
		const linked = await relink(cli, wanted);
		if (linked !== null) return { kind: "failed", detail: linked };
	}

	const before = await loadedVersion(cli);
	if ("detail" in before) return { kind: "failed", detail: before.detail };
	if (isReadyVersion(before, version)) return { kind: "current", version };
	const reload = await cli.reload(TERN_PLUGIN_ID);
	const after = await loadedVersion(cli);
	if (!("detail" in after) && isReadyVersion(after, version)) return { kind: "reloaded", from: before.version, to: version };
	const detail = [
		"detail" in after ? after.detail : unloadedReason(after, version),
		reload.ok ? "" : `tern plugin reload: ${reload.error.message}`,
	]
		.filter(Boolean)
		.join("\n");
	return { kind: "failed", detail };
}

let done: Promise<TernPluginState> | undefined;

export function ensureTernPlugin(): Promise<TernPluginState> {
	done ??= setup().catch((error: unknown) => ({ kind: "failed" as const, detail: errorText(error) }));
	return done;
}

export function isTernPaneEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const socketPath = env.TERN_PANE_SOCKET?.trim();
	const pane = env.TERN_PANE?.trim();
	if (!socketPath || !pane || !/^\d+$/.test(pane)) return false;
	return Number.isSafeInteger(Number(pane));
}

export function isTernRuleEligible(
	state: TernPluginState,
	options: { readonly env?: NodeJS.ProcessEnv; readonly native?: boolean } = {},
): boolean {
	if (state.kind !== "current" && state.kind !== "reloaded") return false;
	if (!isTernPaneEnv(options.env)) return false;
	return options.native ?? nativeRendering();
}

export function ternNotice(state: TernPluginState): { readonly text: string; readonly level: "info" | "warning" } | null {
	switch (state.kind) {
		case "absent":
		case "current":
			return null;
		case "reloaded":
			return {
				text: tr(
					`omp-ask-ng: Tern plugin loaded ${state.to}${state.from === null ? "" : ` (was ${state.from})`}`,
					`omp-ask-ng: Tern 插件已加载 ${state.to}${state.from === null ? "" : `（原为 ${state.from}）`}`,
				),
				level: "info",
			};
		case "failed":
			return {
				text: tr(
					`omp-ask-ng: Tern's omp view shows an option's tradeoff lines run together, because its Tern plugin did not load:\n${state.detail}`,
					`omp-ask-ng: Tern 插件没有加载，Tern 的 omp 视图会把选项的取舍各行连成一段：\n${state.detail}`,
				),
				level: "warning",
			};
	}
}
