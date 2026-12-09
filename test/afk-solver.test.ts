import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
	parseSolverUrl,
	probeSolver,
	type SolverAsk,
	type SolverEndpoint,
	shownSolverUrl,
	solveAsk,
	solverLabel,
} from "../src/afk-solver.ts";

type Handled = (request: Request) => Response | Promise<Response>;

interface Received {
	readonly method: string;
	readonly pathname: string;
	readonly search: string;
	readonly authorization: string | null;
	readonly accept: string | null;
	readonly contentType: string | null;
	readonly body: string;
}

const encoder = new TextEncoder();
let handler: Handled = () => new Response("unexpected", { status: 500 });
let received: Received[] = [];
let server: Bun.Server<undefined>;

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const copy = request.clone();
			const body = await copy.text();
			const url = new URL(request.url);
			received.push({
				method: request.method,
				pathname: url.pathname,
				search: url.search,
				authorization: request.headers.get("authorization"),
				accept: request.headers.get("accept"),
				contentType: request.headers.get("content-type"),
				body,
			});
			return handler(request);
		},
	});
});

afterAll(async () => {
	await server.stop(true);
});

beforeEach(() => {
	received = [];
	handler = () => new Response("unexpected", { status: 500 });
});

function origin(): string {
	return `http://127.0.0.1:${server.port}`;
}

function endpoint(token?: string, path = "/"): SolverEndpoint {
	return { base: new URL(path, origin()), token };
}

function baseAsk(overrides: Partial<SolverAsk> = {}): SolverAsk {
	return { sessionId: "session-1", askId: "ask-1", cwd: "/work", prompt: "Which queue should ship?", ...overrides };
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function sseResponse(chunks: readonly string[]): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
	return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

class Heard {
	readonly messages: string[] = [];
	private wake: (() => void) | undefined;

	readonly add = (message: string): void => {
		this.messages.push(message);
		this.wake?.();
	};

	async reach(count: number): Promise<void> {
		while (this.messages.length < count) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.wake = resolve;
			await promise;
		}
	}
}

function stepwiseSse(chunks: readonly string[], heard: Heard): Response {
	let next = 0;
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const chunk = chunks[next];
			if (chunk === undefined) {
				controller.close();
				return;
			}
			await heard.reach(next);
			next += 1;
			controller.enqueue(encoder.encode(chunk));
		},
	});
	return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

function rawReply(status: string, type: string, body: string, length = encoder.encode(body).length): string {
	return `HTTP/1.1 ${status}\r\ncontent-type: ${type}\r\ncontent-length: ${length}\r\nconnection: close\r\n\r\n${body}`;
}

function socketSolver(replies: readonly string[]): {
	readonly listener: Bun.TCPSocketListener<{ replied: boolean }>;
	readonly requests: string[];
} {
	const requests: string[] = [];
	const listener = Bun.listen<{ replied: boolean }>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				socket.data = { replied: false };
			},
			data(socket, chunk) {
				if (socket.data.replied) return;
				socket.data.replied = true;
				requests.push(chunk.toString().split("\r\n", 1)[0] ?? "");
				socket.end(replies[requests.length - 1] ?? rawReply("500 Internal Server Error", "text/plain", "no reply scripted"));
			},
		},
	});
	return { listener, requests };
}

function stallingSolver(replies: readonly (string | { readonly stall: string })[]): {
	readonly listener: Bun.TCPSocketListener<{ replied: boolean }>;
	readonly requests: string[];
	readonly stalled: Promise<void>;
} {
	const requests: string[] = [];
	const { promise: stalled, resolve } = Promise.withResolvers<void>();
	const listener = Bun.listen<{ replied: boolean }>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				socket.data = { replied: false };
			},
			data(socket, chunk) {
				if (socket.data.replied) return;
				socket.data.replied = true;
				requests.push(chunk.toString().split("\r\n", 1)[0] ?? "");
				const reply = replies[requests.length - 1] ?? rawReply("500 Internal Server Error", "text/plain", "no reply scripted");
				if (typeof reply === "string") {
					socket.end(reply);
					return;
				}
				socket.write(reply.stall);
				resolve();
			},
		},
	});
	return { listener, requests, stalled };
}

async function deadPort(): Promise<number> {
	const dead = Bun.serve({ port: 0, fetch: () => new Response("") });
	const port = dead.port;
	await dead.stop(true);
	if (port === undefined) throw new Error("no port");
	return port;
}

function hangingSse(chunks: readonly string[]): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
		},
	});
	return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

describe("parseSolverUrl and solverLabel", () => {
	it("accepts http and https bases and rejects other schemes and unparsable text", () => {
		const https = parseSolverUrl(" https://solver.example/broker/ ");
		expect(https.ok).toBe(true);
		if (https.ok) expect(https.base.href).toBe("https://solver.example/broker/");
		const ftp = parseSolverUrl("ftp://solver.example");
		expect(ftp.ok).toBe(false);
		if (!ftp.ok) expect(ftp.error).toContain("ftp:");
		const malformed = parseSolverUrl("not a url");
		expect(malformed.ok).toBe(false);
		if (!malformed.ok) expect(malformed.error).toContain("not a valid URL");
	});

	it("never repeats a password from a URL that does not parse, is not http or carries only a password", () => {
		for (const raw of [
			"http://user:hunter2@solver.example:abc/",
			"http://user:hunter2@[::1/",
			"http://user:hunt/er2@solver.example/",
			"user:hunter2@solver.example",
			"http://:hunter2@solver.example/",
		]) {
			const parsed = parseSolverUrl(raw);
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) expect(parsed.error).not.toMatch(/hunter2|hunt\/er2|er2@/);
			expect(shownSolverUrl(raw)).not.toMatch(/hunter2|hunt\/er2|er2@/);
		}
	});

	it("names only the scheme of a URL that is not http or https, also when it carries credentials", () => {
		for (const raw of ["ftp://user:hunter2@solver.example/path?token=abc#frag", "redis://solver.example:6379/0?db=secret"]) {
			const parsed = parseSolverUrl(raw);
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) {
				expect(parsed.error).toMatch(/^the AFK solver URL uses the (ftp|redis): scheme; it must be http: or https:$/);
			}
			expect(shownSolverUrl(raw)).toMatch(/^<a (ftp|redis): URL>$/);
		}
	});

	it("labels an endpoint by origin and prefix without query or hash", () => {
		const parsed = parseSolverUrl("https://solver.example:8443/broker/?probe=1#frag");
		if (!parsed.ok) throw new Error(parsed.error);
		expect(solverLabel(parsed.base)).toBe("https://solver.example:8443/broker");
	});

	it("refuses a URL that carries a user name or password, without repeating the password", () => {
		for (const raw of ["https://user:hunter2@solver.example/broker/", "http://only-user@solver.example"]) {
			const parsed = parseSolverUrl(raw);
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) {
				expect(parsed.error).toContain("takes no credentials");
				expect(parsed.error).toContain("OMP_AFK_SOLVER_TOKEN");
				expect(parsed.error).not.toContain("hunter2");
			}
		}
	});
});

describe("probeSolver", () => {
	it("reports a healthy v1 solver", async () => {
		handler = () => json({ ok: true, protocolVersion: 1 });
		expect(await probeSolver(endpoint())).toEqual({ ok: true });
		expect(received.map((entry) => entry.pathname)).toEqual(["/v1/health"]);
	});

	it("sends the bearer token, keeps the base prefix and drops the base query and hash", async () => {
		handler = () => json({ ok: true, protocolVersion: 1 });
		const parsed = parseSolverUrl(`${origin()}/broker/?probe=1#frag`);
		if (!parsed.ok) throw new Error(parsed.error);
		expect(await probeSolver({ base: parsed.base, token: "secret" })).toEqual({ ok: true });
		expect(received[0]?.pathname).toBe("/broker/v1/health");
		expect(received[0]?.search).toBe("");
		expect(received[0]?.authorization).toBe("Bearer secret");
		expect(received[0]?.accept).toBe("application/json");
	});

	it("reports a connection failure when nothing listens on the port", async () => {
		const dead = Bun.serve({ port: 0, fetch: () => new Response("") });
		const port = dead.port;
		await dead.stop(true);
		const health = await probeSolver({ base: new URL(`http://127.0.0.1:${port}/`), token: undefined });
		expect(health.ok).toBe(false);
		if (!health.ok) {
			expect(health.error).toContain("/v1/health");
			expect(health.error).toContain("failed to reach the solver");
		}
	});

	it("reports a non-2xx status with its body, naming authentication for 401", async () => {
		handler = () => new Response("service unavailable", { status: 503 });
		const down = await probeSolver(endpoint());
		expect(down.ok).toBe(false);
		if (!down.ok) {
			expect(down.error).toContain("503");
			expect(down.error).toContain("service unavailable");
		}
		handler = () => new Response("denied", { status: 401 });
		const denied = await probeSolver(endpoint());
		expect(denied.ok).toBe(false);
		if (!denied.ok) {
			expect(denied.error).toContain("401");
			expect(denied.error).toContain("rejected the credentials");
			expect(denied.error).toContain("OMP_AFK_SOLVER_TOKEN");
		}
	});

	it("rejects a health body that is not valid JSON", async () => {
		handler = () => new Response("pong", { headers: { "content-type": "text/plain" } });
		const health = await probeSolver(endpoint());
		expect(health.ok).toBe(false);
		if (!health.ok) expect(health.error).toContain("did not return valid JSON");
	});

	it("rejects another protocol version and an unhealthy ok flag", async () => {
		handler = () => json({ ok: true, protocolVersion: 2 });
		const version = await probeSolver(endpoint());
		expect(version.ok).toBe(false);
		if (!version.ok) expect(version.error).toContain("protocolVersion");
		handler = () => json({ ok: false, protocolVersion: 1 });
		const unhealthy = await probeSolver(endpoint());
		expect(unhealthy.ok).toBe(false);
		if (!unhealthy.ok) expect(unhealthy.error).toContain("not true");
	});

	it("throws the external abort reason instead of reporting a timeout", async () => {
		const reason = new Error("probe cancelled");
		const controller = new AbortController();
		handler = () => new Promise<Response>(() => undefined);
		const probing = probeSolver(endpoint(), controller.signal);
		controller.abort(reason);
		await expect(probing).rejects.toBe(reason);
	});

	it("reports a timeout when the health endpoint never answers", async () => {
		handler = () => new Promise<Response>(() => undefined);
		const started = Date.now();
		const health = await probeSolver(endpoint());
		expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
		expect(health.ok).toBe(false);
		if (!health.ok) expect(health.error).toContain("timed out after 10 seconds");
	}, 15_000);
});

describe("solveAsk direct JSON", () => {
	it("posts the ask and returns the trimmed direct answer", async () => {
		handler = () => json({ answer: "  direct answer  " });
		const solved = await solveAsk(endpoint("secret"), baseAsk(), {});
		expect(solved).toEqual({ kind: "answered", answer: "direct answer" });
		const post = received.find((entry) => entry.method === "POST");
		expect(post?.pathname).toBe("/v1/asks");
		expect(post?.accept).toBe("text/event-stream, application/json");
		expect(post?.contentType).toBe("application/json");
		expect(post?.authorization).toBe("Bearer secret");
		expect(JSON.parse(post?.body ?? "null")).toEqual({
			protocolVersion: 1,
			sessionId: "session-1",
			askId: "ask-1",
			cwd: "/work",
			prompt: "Which queue should ship?",
		});
	});

	it("posts objective only when it is set", async () => {
		handler = () => json({ answer: "ok" });
		await solveAsk(endpoint(), baseAsk({ objective: "ship today" }), {});
		const post = received.find((entry) => entry.method === "POST");
		expect(JSON.parse(post?.body ?? "null")).toMatchObject({ objective: "ship today" });
	});

	it("fails when the direct answer is missing or blank", async () => {
		handler = () => json({ answer: "   " });
		const solved = await solveAsk(endpoint(), baseAsk(), {});
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") expect(solved.error).toContain("without a non-empty answer");
		handler = () => json({ reply: "wrong field" });
		const missing = await solveAsk(endpoint(), baseAsk(), {});
		expect(missing.kind === "failed" ? missing.error : missing).toContain("without a non-empty answer");
	});

	it("fails instead of throwing when the connection drops while the JSON body is read", async () => {
		const solver = socketSolver([rawReply("200 OK", "application/json", '{"answer":"half', 100)]);
		const base = `http://127.0.0.1:${solver.listener.port}`;
		try {
			const solved = await solveAsk({ base: new URL(`${base}/`), token: undefined }, baseAsk(), {});
			expect(solved.kind).toBe("failed");
			if (solved.kind === "failed") expect(solved.error).toContain(base);
		} finally {
			solver.listener.stop(true);
		}
	});
});

describe("solveAsk event streams", () => {
	it("reports statuses in order, skips keepalive comments and returns the answer", async () => {
		const statuses: string[] = [];
		handler = () =>
			sseResponse([
				': keepalive\n\nevent: status\ndata: {"message":"reading files"}\n\nevent: status\ndata: {"message":"thinking"}\n\nevent: answer\ndata: {"answer":"use the queue"}\n\n',
			]);
		const solved = await solveAsk(endpoint(), baseAsk(), { onStatus: (message) => statuses.push(message) });
		expect(solved).toEqual({ kind: "answered", answer: "use the queue" });
		expect(statuses).toEqual(["reading files", "thinking"]);
	});

	it("keeps events whose text is split across chunks", async () => {
		const heard = new Heard();
		handler = () =>
			stepwiseSse(
				[
					'event: status\ndata: {"message":"one"}\n\nevent: sta',
					'tus\ndata: {"message":"two"}\n\nevent: status\nda',
					'ta: {"message":"three"}\n\nevent: status\ndata: {"mess',
					'age":"four"}\n\nevent: answer\ndata: {"ans',
					'wer":"split answer"}\n\n',
				],
				heard,
			);
		const solved = await solveAsk(endpoint(), baseAsk(), { onStatus: heard.add });
		expect(solved).toEqual({ kind: "answered", answer: "split answer" });
		expect(heard.messages).toEqual(["one", "two", "three", "four"]);
	});

	it("dispatches no extra empty line when a CRLF pair is split between chunks", async () => {
		const heard = new Heard();
		handler = () =>
			stepwiseSse(
				[
					'event: status\r\ndata: {"message":"one"}\r\n\r\nevent: status\r',
					'\ndata: {"message":"two"}\r\n\r\nevent: answer\r\ndata: {"answer":"crlf ok"}\r\n\r',
					"\n",
				],
				heard,
			);
		const solved = await solveAsk(endpoint(), baseAsk(), { onStatus: heard.add });
		expect(solved).toEqual({ kind: "answered", answer: "crlf ok" });
		expect(heard.messages).toEqual(["one", "two"]);
	});

	it("treats a bare carriage return as a line ending", async () => {
		handler = () =>
			sseResponse([": keepalive\r\r", 'event: status\rdata: {"message":"cr only"}\r\r', 'event: answer\rdata: {"answer":"cr answer"}\r\r']);
		const statuses: string[] = [];
		const solved = await solveAsk(endpoint(), baseAsk(), { onStatus: (message) => statuses.push(message) });
		expect(solved).toEqual({ kind: "answered", answer: "cr answer" });
		expect(statuses).toEqual(["cr only"]);
	});

	it("ignores a status event without a message and still returns the answer", async () => {
		const statuses: string[] = [];
		handler = () => sseResponse(["event: status\ndata: {}\n\n", 'event: answer\ndata: {"answer":"after a bare status"}\n\n']);
		const solved = await solveAsk(endpoint(), baseAsk(), { onStatus: (message) => statuses.push(message) });
		expect(solved).toEqual({ kind: "answered", answer: "after a bare status" });
		expect(statuses).toEqual([]);
	});

	it("fails on an answer event whose answer is blank, without polling for another", async () => {
		handler = () => sseResponse(['event: answer\ndata: {"answer":"  "}\n\n']);
		const solved = await solveAsk(endpoint(), baseAsk(), { pollIntervalMs: 10 });
		expect(solved.kind === "failed" ? solved.error : solved).toContain("without a non-empty answer");
		expect(received.map((entry) => entry.method)).toEqual(["POST"]);
	});

	it("fails with the remote reason on an error event", async () => {
		handler = () => sseResponse(['event: error\ndata: {"error":"solver ran out of context"}\n\n']);
		const solved = await solveAsk(endpoint(), baseAsk(), {});
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") expect(solved.error).toContain("solver ran out of context");
	});

	it("returns cancelled with the remote reason, and without one when the data is empty", async () => {
		handler = () => sseResponse(['event: cancelled\ndata: {"reason":"user steered"}\n\n']);
		expect(await solveAsk(endpoint(), baseAsk(), {})).toEqual({ kind: "cancelled", reason: "user steered" });
		handler = () => sseResponse(["event: cancelled\n\n"]);
		expect(await solveAsk(endpoint(), baseAsk(), {})).toEqual({ kind: "cancelled" });
	});
});

describe("solveAsk recovery polling", () => {
	it("polls the ask id after the stream ends without a terminal event", async () => {
		let polls = 0;
		handler = (request) => {
			if (request.method === "POST") return sseResponse([': keepalive\n\nevent: status\ndata: {"message":"started"}\n\n']);
			polls += 1;
			if (polls === 1) return json({ status: "working", message: "halfway" });
			return json({ status: "answered", answer: "recovered answer" });
		};
		const statuses: string[] = [];
		const solved = await solveAsk(endpoint(), baseAsk(), { pollIntervalMs: 10, onStatus: (message) => statuses.push(message) });
		expect(solved).toEqual({ kind: "answered", answer: "recovered answer" });
		expect(statuses).toEqual(["started", "halfway"]);
		expect(received.filter((entry) => entry.pathname === "/v1/asks/ask-1").length).toBe(2);
	});

	it("fails when the polled ask reports an error", async () => {
		handler = (request) => {
			if (request.method === "POST") return sseResponse(['event: status\ndata: {"message":"started"}\n\n']);
			return json({ status: "error", error: "solver crashed" });
		};
		const solved = await solveAsk(endpoint(), baseAsk(), { pollIntervalMs: 10 });
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") expect(solved.error).toContain("solver crashed");
	});

	it("returns cancelled with the reason when the polled ask was cancelled", async () => {
		handler = (request) => {
			if (request.method === "POST") return sseResponse(['event: status\ndata: {"message":"started"}\n\n']);
			return json({ status: "cancelled", reason: "lead withdrew it" });
		};
		expect(await solveAsk(endpoint(), baseAsk(), { pollIntervalMs: 10 })).toEqual({ kind: "cancelled", reason: "lead withdrew it" });
	});

	it("fails after five server errors in a row while polling", async () => {
		handler = (request) => {
			if (request.method === "POST") return sseResponse(['event: status\ndata: {"message":"started"}\n\n']);
			return new Response("lead offline", { status: 503 });
		};
		const solved = await solveAsk(endpoint(), baseAsk(), { pollIntervalMs: 10 });
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") {
			expect(solved.error).toContain("503");
			expect(solved.error).toContain("lead offline");
		}
		expect(received.filter((entry) => entry.method === "GET" && entry.pathname === "/v1/asks/ask-1")).toHaveLength(5);
	});

	it("counts a poll whose body breaks off as one failed poll and keeps polling", async () => {
		const solver = socketSolver([
			rawReply("200 OK", "text/event-stream", 'event: status\ndata: {"message":"started"}\n\n'),
			rawReply("200 OK", "application/json", '{"status":"ans', 100),
			rawReply("200 OK", "application/json", '{"status":"answered","answer":"after a broken poll"}'),
		]);
		try {
			const solved = await solveAsk({ base: new URL(`http://127.0.0.1:${solver.listener.port}/`), token: undefined }, baseAsk(), {
				pollIntervalMs: 10,
			});
			expect(solved).toEqual({ kind: "answered", answer: "after a broken poll" });
			expect(solver.requests).toEqual(["POST /v1/asks HTTP/1.1", "GET /v1/asks/ask-1 HTTP/1.1", "GET /v1/asks/ask-1 HTTP/1.1"]);
		} finally {
			solver.listener.stop(true);
		}
	});

	it("fails after five polls in a row whose body breaks off", async () => {
		const broken = rawReply("200 OK", "application/json", '{"status":"ans', 100);
		const solver = socketSolver([
			rawReply("200 OK", "text/event-stream", 'event: status\ndata: {"message":"started"}\n\n'),
			broken,
			broken,
			broken,
			broken,
			broken,
		]);
		try {
			const solved = await solveAsk({ base: new URL(`http://127.0.0.1:${solver.listener.port}/`), token: undefined }, baseAsk(), {
				pollIntervalMs: 10,
			});
			expect(solved.kind).toBe("failed");
			if (solved.kind === "failed") expect(solved.error).toContain("failed 5 times in a row");
			expect(solver.requests).toHaveLength(6);
		} finally {
			solver.listener.stop(true);
		}
	});

	it("ends at once on a 4xx poll even when its body breaks off", async () => {
		const solver = socketSolver([
			rawReply("200 OK", "text/event-stream", 'event: status\ndata: {"message":"started"}\n\n'),
			rawReply("404 Not Found", "text/plain", "no such", 100),
		]);
		try {
			const solved = await solveAsk({ base: new URL(`http://127.0.0.1:${solver.listener.port}/`), token: undefined }, baseAsk(), {
				pollIntervalMs: 10,
			});
			expect(solved.kind).toBe("failed");
			if (solved.kind === "failed") {
				expect(solved.error).toContain("returned HTTP 404");
				expect(solved.error).toContain("broke off");
			}
			expect(solver.requests).toEqual(["POST /v1/asks HTTP/1.1", "GET /v1/asks/ask-1 HTTP/1.1"]);
		} finally {
			solver.listener.stop(true);
		}
	});

	it("fails when the polled ask is gone", async () => {
		handler = (request) => {
			if (request.method === "POST") return sseResponse(['event: status\ndata: {"message":"started"}\n\n']);
			return new Response("no such ask", { status: 404 });
		};
		const solved = await solveAsk(endpoint(), baseAsk(), { pollIntervalMs: 10 });
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") {
			expect(solved.error).toContain("404");
			expect(solved.error).toContain("no such ask");
		}
	});
});

describe("solveAsk accepted asks", () => {
	it("follows the eventsUrl of a 202 response", async () => {
		handler = (request) => {
			const path = new URL(request.url).pathname;
			if (request.method === "POST") return json({ id: "remote-1", eventsUrl: "/events/remote-1" }, 202);
			if (path === "/events/remote-1") return sseResponse(['event: answer\ndata: {"answer":"accepted answer"}\n\n']);
			return new Response("not found", { status: 404 });
		};
		const solved = await solveAsk(endpoint(), baseAsk(), {});
		expect(solved).toEqual({ kind: "answered", answer: "accepted answer" });
		expect(received.map((entry) => entry.pathname)).toEqual(["/v1/asks", "/events/remote-1"]);
		expect(received[1]?.accept).toBe("text/event-stream");
	});

	it("sends the bearer token only to the solver's own origin, not to an absolute eventsUrl elsewhere", async () => {
		const elsewhere: (string | null)[] = [];
		const other = Bun.serve({
			port: 0,
			fetch: (request) => {
				elsewhere.push(request.headers.get("authorization"));
				return sseResponse(['event: answer\ndata: {"answer":"answered elsewhere"}\n\n']);
			},
		});
		try {
			handler = () => json({ id: "remote-2", eventsUrl: `http://127.0.0.1:${other.port}/events/remote-2` }, 202);
			const solved = await solveAsk(endpoint("secret"), baseAsk(), {});
			expect(solved).toEqual({ kind: "answered", answer: "answered elsewhere" });
			expect(received.map((entry) => entry.authorization)).toEqual(["Bearer secret"]);
			expect(elsewhere).toEqual([null]);
		} finally {
			await other.stop(true);
		}
	});

	it("polls the solver's own origin when an eventsUrl elsewhere refuses the request it sent without a token", async () => {
		const elsewhere: (string | null)[] = [];
		const other = Bun.serve({
			port: 0,
			fetch: (request) => {
				elsewhere.push(request.headers.get("authorization"));
				return new Response("who are you", { status: 401 });
			},
		});
		try {
			handler = (request) => {
				if (request.method === "POST") return json({ id: "remote-4", eventsUrl: `http://127.0.0.1:${other.port}/events/remote-4` }, 202);
				return json({ status: "answered", answer: "polled after the foreign stream refused" });
			};
			const solved = await solveAsk(endpoint("secret"), baseAsk(), { pollIntervalMs: 10 });
			expect(solved).toEqual({ kind: "answered", answer: "polled after the foreign stream refused" });
			expect(received.map((entry) => [entry.method, entry.pathname, entry.authorization])).toEqual([
				["POST", "/v1/asks", "Bearer secret"],
				["GET", "/v1/asks/remote-4", "Bearer secret"],
			]);
			expect(elsewhere).toEqual([null]);
		} finally {
			await other.stop(true);
		}
	});

	it("fails as rejected credentials without polling when the solver's own events stream answers 401 or 403", async () => {
		for (const status of [401, 403]) {
			received = [];
			handler = (request) => {
				if (request.method === "POST") return json({ id: "remote-5" }, 202);
				if (new URL(request.url).pathname === "/v1/asks/remote-5/events") return new Response("no", { status });
				return json({ status: "answered", answer: "a poll that must not happen" });
			};
			const solved = await solveAsk(endpoint("secret"), baseAsk(), { pollIntervalMs: 10 });
			expect(solved.kind === "failed" ? solved.error : solved).toContain(`returned HTTP ${status}: the solver rejected the credentials`);
			expect(received.map((entry) => [entry.method, entry.pathname])).toEqual([
				["POST", "/v1/asks"],
				["GET", "/v1/asks/remote-5/events"],
			]);
		}
	});

	it("resolves a relative eventsUrl under the base path even when the base has no trailing slash", async () => {
		handler = (request) => {
			const path = new URL(request.url).pathname;
			if (request.method === "POST") return json({ id: "remote-3", eventsUrl: "events/remote-3" }, 202);
			if (path === "/broker/events/remote-3") return sseResponse(['event: answer\ndata: {"answer":"prefixed answer"}\n\n']);
			return new Response("not found", { status: 404 });
		};
		const solved = await solveAsk(endpoint(undefined, "/broker"), baseAsk(), {});
		expect(solved).toEqual({ kind: "answered", answer: "prefixed answer" });
		expect(received.map((entry) => entry.pathname)).toEqual(["/broker/v1/asks", "/broker/events/remote-3"]);
	});

	it("fails instead of throwing when the connection drops while the 202 body is read", async () => {
		const solver = socketSolver([rawReply("202 Accepted", "application/json", '{"id":"remote-1","eventsUrl":"/ev', 100)]);
		const base = `http://127.0.0.1:${solver.listener.port}`;
		try {
			const solved = await solveAsk({ base: new URL(`${base}/`), token: undefined }, baseAsk(), {});
			expect(solved.kind === "failed" ? solved.error : solved).toContain(base);
			expect(solver.requests).toEqual(["POST /v1/asks HTTP/1.1"]);
		} finally {
			solver.listener.stop(true);
		}
	});

	it("fails on a 202 body without an id", async () => {
		handler = () => json({ eventsUrl: "/events/none" }, 202);
		const solved = await solveAsk(endpoint(), baseAsk(), {});
		expect(solved.kind).toBe("failed");
		expect(received.map((entry) => entry.pathname)).toEqual(["/v1/asks"]);
	});

	it("polls the 202 id when the default events endpoint is missing", async () => {
		let polls = 0;
		handler = (request) => {
			const path = new URL(request.url).pathname;
			if (request.method === "POST") return json({ id: "remote-2" }, 202);
			if (path === "/v1/asks/remote-2/events") return new Response("no events", { status: 404 });
			if (path === "/v1/asks/remote-2") {
				polls += 1;
				return json(polls === 1 ? { status: "working" } : { status: "answered", answer: "polled answer" });
			}
			return new Response("not found", { status: 404 });
		};
		const solved = await solveAsk(endpoint(), baseAsk(), { pollIntervalMs: 10 });
		expect(solved).toEqual({ kind: "answered", answer: "polled answer" });
		expect(received.map((entry) => entry.pathname)).toEqual([
			"/v1/asks",
			"/v1/asks/remote-2/events",
			"/v1/asks/remote-2",
			"/v1/asks/remote-2",
		]);
	});
});

describe("solveAsk request failures", () => {
	it("fails on POST 401 with the token sources", async () => {
		handler = () => new Response("denied", { status: 401 });
		const solved = await solveAsk(endpoint(), baseAsk(), {});
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") {
			expect(solved.error).toContain("401");
			expect(solved.error).toContain("OMP_AFK_SOLVER_TOKEN");
			expect(solved.error).toContain("OMP_AFK_SOLVER_TOKEN_FILE");
			expect(solved.error).toContain("afk.solverToken");
		}
	});

	it("fails on POST 403 as rejected credentials", async () => {
		handler = () => new Response("forbidden", { status: 403 });
		const solved = await solveAsk(endpoint("wrong"), baseAsk(), {});
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") {
			expect(solved.error).toContain("403");
			expect(solved.error).toContain("OMP_AFK_SOLVER_TOKEN_FILE");
		}
	});

	it("fails on another POST 4xx with the status and body", async () => {
		handler = () => new Response("prompt too large", { status: 413 });
		const solved = await solveAsk(endpoint(), baseAsk(), {});
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") {
			expect(solved.error).toContain("413");
			expect(solved.error).toContain("prompt too large");
		}
	});

	it("fails when nothing listens at the solver URL", async () => {
		const port = await deadPort();
		const solved = await solveAsk({ base: new URL(`http://127.0.0.1:${port}/`), token: undefined }, baseAsk(), {});
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") expect(solved.error).toContain(`http://127.0.0.1:${port}/v1/asks`);
	});

	it("fails on POST 500 with the status and body", async () => {
		handler = () => new Response("solver exploded", { status: 500 });
		const solved = await solveAsk(endpoint(), baseAsk(), {});
		expect(solved.kind).toBe("failed");
		if (solved.kind === "failed") {
			expect(solved.error).toContain("500");
			expect(solved.error).toContain("solver exploded");
		}
	});
});

describe("solveAsk abort", () => {
	it("deletes the ask id and rejects with the reason when aborted during a stream", async () => {
		const reason = new Error("user steered");
		const controller = new AbortController();
		handler = (request) => {
			if (request.method === "DELETE") return new Response(null, { status: 202 });
			return hangingSse([': keepalive\n\nevent: status\ndata: {"message":"working"}\n\n']);
		};
		const solving = solveAsk(endpoint(), baseAsk(), { signal: controller.signal, onStatus: () => controller.abort(reason) });
		await expect(solving).rejects.toBe(reason);
		const deletes = received.filter((entry) => entry.method === "DELETE");
		expect(deletes.map((entry) => entry.pathname)).toEqual(["/v1/asks/ask-1"]);
	});

	it("deletes the ask id and rejects with the reason when aborted while a 4xx poll body is still arriving", async () => {
		const solver = stallingSolver([
			rawReply("200 OK", "text/event-stream", 'event: status\ndata: {"message":"started"}\n\n'),
			{ stall: "HTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\ncontent-length: 100\r\n\r\nno su" },
			rawReply("204 No Content", "text/plain", ""),
		]);
		const reason = new Error("stop reading the 404");
		const controller = new AbortController();
		try {
			const solving = solveAsk({ base: new URL(`http://127.0.0.1:${solver.listener.port}/`), token: undefined }, baseAsk(), {
				signal: controller.signal,
				pollIntervalMs: 10,
			});
			await solver.stalled;
			await Bun.sleep(100);
			controller.abort(reason);
			await expect(solving).rejects.toBe(reason);
			expect(solver.requests).toEqual(["POST /v1/asks HTTP/1.1", "GET /v1/asks/ask-1 HTTP/1.1", "DELETE /v1/asks/ask-1 HTTP/1.1"]);
		} finally {
			solver.listener.stop(true);
		}
	});

	it("deletes the ask id and rejects with the reason when aborted while a 4xx reply to the ask is still arriving", async () => {
		const solver = stallingSolver([
			{ stall: "HTTP/1.1 413 Payload Too Large\r\ncontent-type: text/plain\r\ncontent-length: 100\r\n\r\nprompt t" },
			rawReply("204 No Content", "text/plain", ""),
		]);
		const reason = new Error("stop reading the 413");
		const controller = new AbortController();
		try {
			const solving = solveAsk({ base: new URL(`http://127.0.0.1:${solver.listener.port}/`), token: undefined }, baseAsk(), {
				signal: controller.signal,
			});
			await solver.stalled;
			await Bun.sleep(100);
			controller.abort(reason);
			await expect(solving).rejects.toBe(reason);
			expect(solver.requests).toEqual(["POST /v1/asks HTTP/1.1", "DELETE /v1/asks/ask-1 HTTP/1.1"]);
		} finally {
			solver.listener.stop(true);
		}
	});

	it("deletes the id returned by 202 when aborted while polling", async () => {
		const reason = new Error("stop polling");
		const controller = new AbortController();
		handler = (request) => {
			const path = new URL(request.url).pathname;
			if (request.method === "POST") return json({ id: "remote-9", eventsUrl: "/events/remote-9" }, 202);
			if (request.method === "DELETE") return new Response(null, { status: 202 });
			if (path === "/events/remote-9") return new Response("no events", { status: 404 });
			if (path === "/v1/asks/remote-9") return json({ status: "working", message: "still working" });
			return new Response("not found", { status: 404 });
		};
		const solving = solveAsk(endpoint(), baseAsk(), {
			signal: controller.signal,
			pollIntervalMs: 10,
			onStatus: (message) => {
				if (message === "still working") controller.abort(reason);
			},
		});
		await expect(solving).rejects.toBe(reason);
		const deletes = received.filter((entry) => entry.method === "DELETE");
		expect(deletes.map((entry) => entry.pathname)).toEqual(["/v1/asks/remote-9"]);
	});
});
