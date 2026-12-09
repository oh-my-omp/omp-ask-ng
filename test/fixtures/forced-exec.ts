import { runStartCheck } from "../../src/afk-forced.ts";

const [stage = "", url = "", cwd = "", pidBefore = "", first = ""] = process.argv.slice(2);

if (stage === "before") {
	const outcome = await runStartCheck(url, [], { cwd });
	process.execve?.(
		process.execPath,
		[process.execPath, import.meta.path, "after", url, cwd, String(process.pid), JSON.stringify(outcome)],
		process.env,
	);
} else {
	const outcome = await runStartCheck(url, [], { cwd });
	console.log(JSON.stringify({ pidBefore: Number(pidBefore), pidAfter: process.pid, first: JSON.parse(first), after: outcome }));
}
