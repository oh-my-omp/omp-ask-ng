import askNg from "../../index.ts";
import { openSession } from "../harness.ts";

const subagent = process.argv[2] === "subagent";
const session = await openSession(
	[askNg],
	{},
	subagent ? { kind: "sub", id: "0-Task", name: "task", depth: 1, parentId: "Main" } : undefined,
);
await session.runner.emit({ type: "session_start" });
console.log(JSON.stringify({ notices: session.notices, errors: session.errors }));
