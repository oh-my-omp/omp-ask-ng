import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export type FakeTernVerb = "dir" | "list" | "link" | "remove" | "reload";

export interface FakeTernSetup {
	readonly linked?: string;
	readonly loaded?: { readonly id: string; readonly version: string };
	readonly fail?: Partial<Record<FakeTernVerb, { readonly message: string; readonly once?: boolean }>>;
	readonly stuck?: boolean;
}

export interface FakeTern {
	readonly bin: string;
	readonly plugins: string;
	calls(): Promise<string[]>;
	linkOf(id: string): Promise<string | undefined>;
	remove(): Promise<void>;
}

const SCRIPT = `#!/bin/sh
state=$(cd "$(dirname "$0")/.." && pwd)
plugins="$state/plugins"
shift
verb="$1"
printf '%s\\n' "$*" >> "$state/calls"
if [ -f "$state/fail-$verb-once" ]; then cat "$state/fail-$verb-once" >&2; rm -f "$state/fail-$verb-once"; exit 3; fi
if [ -f "$state/fail-$verb" ]; then cat "$state/fail-$verb" >&2; exit 3; fi
field() { sed -n -e "/^\\[/q" -e "s/^$1 = \\"\\(.*\\)\\"$/\\1/p" "$2/plugin.toml"; }
reload_all() {
	[ -f "$state/stuck" ] && return
	: > "$state/loaded"
	for link in "$plugins"/*.path; do
		[ -f "$link" ] || continue
		dir=$(cat "$link")
		printf '%s\\n%s\\n' "$(field id "$dir")" "$(field version "$dir")" > "$state/loaded"
	done
}
case "$verb" in
	dir) printf '{"dir":"%s"}\\n' "$plugins" ;;
	link) id=$(field id "$2"); mkdir -p "$plugins"; printf '%s\\n' "$2" > "$plugins/$id.path"; reload_all; printf '{}\\n' ;;
	remove) rm -f "$plugins/$2.path"; reload_all; printf '{}\\n' ;;
	reload) reload_all; printf '{}\\n' ;;
	list)
		if [ -s "$state/loaded" ]; then
			printf '{"plugins":[{"id":"%s","version":"%s","css":"","status":"ready"}]}\\n' "$(sed -n 1p "$state/loaded")" "$(sed -n 2p "$state/loaded")"
		else
			printf '{"plugins":[]}\\n'
		fi ;;
	*) printf 'unknown verb %s\\n' "$verb" >&2; exit 2 ;;
esac
`;

export async function fakeTern(setup: FakeTernSetup = {}): Promise<FakeTern> {
	const state = await realpath(await mkdtemp(path.join(tmpdir(), "omp-ask-ng-fake-tern-")));
	const bin = path.join(state, "bin");
	const plugins = path.join(state, "plugins");
	await mkdir(bin);
	await mkdir(plugins);
	await writeFile(path.join(bin, "tern"), SCRIPT);
	await chmod(path.join(bin, "tern"), 0o755);
	await writeFile(path.join(state, "calls"), "");
	await writeFile(path.join(state, "loaded"), setup.loaded === undefined ? "" : `${setup.loaded.id}\n${setup.loaded.version}\n`);
	if (setup.stuck === true) await writeFile(path.join(state, "stuck"), "");
	if (setup.linked !== undefined) {
		const manifest = Bun.TOML.parse(await readFile(path.join(setup.linked, "plugin.toml"), "utf8"));
		const id = "id" in manifest && typeof manifest.id === "string" ? manifest.id : "";
		await writeFile(path.join(plugins, `${id}.path`), `${setup.linked}\n`);
	}
	for (const [verb, failure] of Object.entries(setup.fail ?? {})) {
		if (failure === undefined) continue;
		await writeFile(path.join(state, failure.once === true ? `fail-${verb}-once` : `fail-${verb}`), failure.message);
	}
	return {
		bin,
		plugins,
		calls: async () =>
			(await readFile(path.join(state, "calls"), "utf8"))
				.split("\n")
				.filter(Boolean)
				.map((line) => line.replace(/ --json$/, "")),
		linkOf: async (id) => {
			const file = Bun.file(path.join(plugins, `${id}.path`));
			return (await file.exists()) ? (await file.text()).trim() : undefined;
		},
		remove: () => rm(state, { recursive: true, force: true }),
	};
}
