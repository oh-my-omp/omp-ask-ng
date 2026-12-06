import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { tr } from "../omomp-shared/i18n.ts";
import manifest from "../package.json";

const PLUGIN = "omp-ask-ng";

export async function readAfkPolicy(ctx: Pick<ExtensionContext, "cwd">): Promise<"defer" | "proxy"> {
	const raw: unknown = (await getPluginSettings(PLUGIN, ctx.cwd))["afk.askPolicy"];
	const value = raw === undefined ? manifest.omp.settings["afk.askPolicy"].default : raw;
	if (value === "defer" || value === "proxy") return value;
	throw new Error(tr("afk.askPolicy must be defer or proxy", "afk.askPolicy 必须为 defer 或 proxy"));
}

export class SettingsError extends Error {
	constructor() {
		super(tr("readability.judge must be true or false", "readability.judge 必须为 true 或 false"));
	}
}

export async function readReadabilityJudge(ctx: Pick<ExtensionContext, "cwd">): Promise<boolean> {
	const raw: unknown = (await getPluginSettings(PLUGIN, ctx.cwd))["readability.judge"];
	const value = raw === undefined ? manifest.omp.settings["readability.judge"].default : raw;
	if (typeof value !== "boolean") throw new SettingsError();
	return value;
}
