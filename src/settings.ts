import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { tr } from "../omomp-shared/i18n.ts";
import manifest from "../package.json";
import { fileErrorText } from "./errors.ts";

const PLUGIN = "omp-ask-ng";

export const SOLVER_TOKEN_ENV = "OMP_AFK_SOLVER_TOKEN";
export const SOLVER_TOKEN_FILE_ENV = "OMP_AFK_SOLVER_TOKEN_FILE";

export type AfkPolicy = "subagent" | "defer" | "proxy";

type Scope = Pick<ExtensionContext, "cwd">;

async function setting(ctx: Scope, key: keyof typeof manifest.omp.settings): Promise<unknown> {
	const raw: unknown = (await getPluginSettings(PLUGIN, ctx.cwd))[key];
	return raw === undefined ? manifest.omp.settings[key].default : raw;
}

export class SettingsError extends Error {
	constructor(message: string = tr("readability.judge must be true or false", "readability.judge 必须为 true 或 false")) {
		super(message);
	}
}

export async function readAfkPolicy(ctx: Scope): Promise<AfkPolicy> {
	const value = await setting(ctx, "afk.askPolicy");
	if (value === "subagent" || value === "defer" || value === "proxy") return value;
	throw new SettingsError(tr("afk.askPolicy must be subagent, defer or proxy", "afk.askPolicy 必须为 subagent、defer 或 proxy"));
}

export async function readSolverUrl(ctx: Scope): Promise<string | undefined> {
	const value = await setting(ctx, "afk.solverUrl");
	if (typeof value !== "string") throw new SettingsError(tr("afk.solverUrl must be a string", "afk.solverUrl 必须为字符串"));
	const url = value.trim();
	return url === "" ? undefined : url;
}

export async function readSolverToken(ctx: Scope): Promise<string | undefined> {
	const direct = process.env[SOLVER_TOKEN_ENV]?.trim();
	if (direct !== undefined && direct !== "") return direct;
	const file = process.env[SOLVER_TOKEN_FILE_ENV];
	if (file !== undefined && file !== "") {
		let text: string;
		try {
			text = await Bun.file(file).text();
		} catch (error) {
			throw new SettingsError(`${SOLVER_TOKEN_FILE_ENV} ${JSON.stringify(file)} cannot be read: ${fileErrorText(error)}`);
		}
		const token = text.trim();
		if (token === "") throw new SettingsError(`${SOLVER_TOKEN_FILE_ENV} ${JSON.stringify(file)} is empty`);
		return token;
	}
	const value = await setting(ctx, "afk.solverToken");
	if (typeof value !== "string") throw new SettingsError(tr("afk.solverToken must be a string", "afk.solverToken 必须为字符串"));
	const token = value.trim();
	return token === "" ? undefined : token;
}

export async function readReadabilityJudge(ctx: Scope): Promise<boolean> {
	const value = await setting(ctx, "readability.judge");
	if (typeof value !== "boolean") throw new SettingsError();
	return value;
}
