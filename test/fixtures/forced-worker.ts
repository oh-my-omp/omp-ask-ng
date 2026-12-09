import { processForcedSolver } from "../../src/afk-forced.ts";
import { routeOf } from "../../src/afk-route.ts";

const solver = await processForcedSolver();
const route = await routeOf(solver ?? { kind: "off" }, undefined, { cwd: process.cwd() });
switch (route.kind) {
	case "solver":
		postMessage({ route: "solver", base: route.endpoint.base.href, token: route.endpoint.token });
		break;
	case "refused":
		postMessage({ route: "refused", message: route.message });
		break;
	case "human":
	case "away":
	case "subagent":
		postMessage({ route: route.kind });
		break;
}
