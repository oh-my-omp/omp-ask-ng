import { setTimeout as sleep } from "node:timers/promises";
import { errorText } from "./errors.ts";

const PROBE_TIMEOUT_MS = 10_000;
const CANCEL_TIMEOUT_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const MAX_RECOVERY_FAILURES = 5;
const BODY_SNIPPET_LIMIT = 200;
const PROTOCOL_VERSION = 1;
const TOKEN_HINT = "the token is read from OMP_AFK_SOLVER_TOKEN, OMP_AFK_SOLVER_TOKEN_FILE or the afk.solverToken plugin setting";

export interface SolverEndpoint {
	readonly base: URL;
	readonly token: string | undefined;
}

export type ParsedSolverUrl = { readonly ok: true; readonly base: URL } | { readonly ok: false; readonly error: string };

export function parseSolverUrl(raw: string): ParsedSolverUrl {
	let base: URL;
	try {
		base = new URL(raw.trim());
	} catch {
		return { ok: false, error: "the AFK solver URL is not a valid URL; expected an http or https base URL such as http://127.0.0.1:8080" };
	}
	if (base.username !== "" || base.password !== "") {
		return {
			ok: false,
			error: `${JSON.stringify(withoutCredentials(base))} carries a user name or password; the AFK solver URL takes no credentials, ${TOKEN_HINT}`,
		};
	}
	if (base.protocol !== "http:" && base.protocol !== "https:") {
		return { ok: false, error: `the AFK solver URL uses the ${base.protocol} scheme; it must be http: or https:` };
	}
	return { ok: true, base };
}

function withoutCredentials(url: URL): string {
	const copy = new URL(url.href);
	copy.username = "";
	copy.password = "";
	return copy.href;
}

export function shownSolverUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return "<not a valid URL>";
	}
	return url.protocol === "http:" || url.protocol === "https:" ? withoutCredentials(url) : `<a ${url.protocol} URL>`;
}

function pathPrefix(base: URL): string {
	return base.pathname.replace(/\/+$/, "");
}

export function solverLabel(base: URL): string {
	return `${base.origin}${pathPrefix(base)}`;
}

function endpointUrl(base: URL, path: string): URL {
	const url = new URL(base.origin);
	url.pathname = `${pathPrefix(base)}${path}`;
	return url;
}

function requestHeaders(endpoint: SolverEndpoint, url: URL, accept: string, json: boolean): Record<string, string> {
	const headers: Record<string, string> = { Accept: accept };
	if (json) headers["Content-Type"] = "application/json";
	if (endpoint.token !== undefined && url.origin === endpoint.base.origin) headers.Authorization = `Bearer ${endpoint.token}`;
	return headers;
}

function mediaType(response: Response): string {
	const raw = response.headers.get("content-type");
	if (raw === null) return "";
	return raw.split(";")[0]?.trim().toLowerCase() ?? "";
}

function snippetOf(text: string): string {
	const body = text.trim();
	if (body === "") return "an empty response body";
	return body.length > BODY_SNIPPET_LIMIT ? `${body.slice(0, BODY_SNIPPET_LIMIT)}...` : body;
}

function authError(method: string, url: URL, status: number): string {
	return `${method} ${url.href} returned HTTP ${status}: the solver rejected the credentials (${TOKEN_HINT}).`;
}

async function statusFailure(method: string, url: URL, response: Response, signal: AbortSignal | undefined): Promise<string> {
	let body: string;
	try {
		body = snippetOf(await response.text());
	} catch (error) {
		if (signal?.aborted) throw error;
		body = `a response body that broke off (${networkText(error)})`;
	}
	return `${method} ${url.href} returned HTTP ${response.status}: ${body}.`;
}

async function discard(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => undefined);
}

function networkText(error: unknown): string {
	const parts: string[] = [];
	if (error instanceof Error) {
		parts.push(error.message);
		let cause: unknown = error.cause;
		while (cause instanceof Error && parts.length < 4) {
			parts.push(cause.message);
			cause = cause.cause;
		}
		if (error instanceof AggregateError) {
			for (const item of error.errors) parts.push(errorText(item));
		}
	} else {
		parts.push(errorText(error));
	}
	const text = parts.filter((part) => part !== "").join(": ");
	return text.replace(/[.?!]+$/, "");
}

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
	try {
		const value: unknown = JSON.parse(text);
		return { ok: true, value };
	} catch (error) {
		return { ok: false, error: errorText(error) };
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function textOf(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function resolveAgainst(base: URL, raw: string): URL | undefined {
	try {
		return new URL(raw, base);
	} catch {
		return undefined;
	}
}

export type SolverHealth = { readonly ok: true } | { readonly ok: false; readonly error: string };

export async function probeSolver(endpoint: SolverEndpoint, signal?: AbortSignal): Promise<SolverHealth> {
	const url = endpointUrl(endpoint.base, "/v1/health");
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, PROBE_TIMEOUT_MS);
	const forward = (): void => controller.abort(signal?.reason);
	signal?.addEventListener("abort", forward, { once: true });
	if (signal?.aborted) controller.abort(signal.reason);
	try {
		const response = await fetch(url, { headers: requestHeaders(endpoint, url, "application/json", false), signal: controller.signal });
		const body = await response.text();
		if (response.status === 401 || response.status === 403) return { ok: false, error: authError("GET", url, response.status) };
		if (!response.ok) return { ok: false, error: `GET ${url.href} returned HTTP ${response.status}: ${snippetOf(body)}.` };
		const parsed = parseJson(body);
		if (!parsed.ok) return { ok: false, error: `GET ${url.href} did not return valid JSON: ${parsed.error}.` };
		const health = record(parsed.value);
		if (health === undefined) {
			return {
				ok: false,
				error: `GET ${url.href} did not return a JSON object; the solver must answer { "ok": true, "protocolVersion": 1 }.`,
			};
		}
		if (health.ok !== true) {
			return { ok: false, error: `GET ${url.href} reports ok ${JSON.stringify(health.ok)}, not true; the solver is not healthy.` };
		}
		if (health.protocolVersion !== PROTOCOL_VERSION) {
			return {
				ok: false,
				error: `GET ${url.href} reports protocolVersion ${JSON.stringify(health.protocolVersion)}, not 1; the solver protocol is incompatible.`,
			};
		}
		return { ok: true };
	} catch (error) {
		if (signal?.aborted) throw signal.reason;
		if (timedOut) return { ok: false, error: `GET ${url.href} timed out after ${PROBE_TIMEOUT_MS / 1000} seconds.` };
		return { ok: false, error: `GET ${url.href} failed to reach the solver: ${networkText(error)}.` };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", forward);
	}
}

export interface SolverAsk {
	readonly sessionId: string;
	readonly askId: string;
	readonly cwd: string;
	readonly objective?: string;
	readonly prompt: string;
}

export type Solved =
	| { readonly kind: "answered"; readonly answer: string }
	| { readonly kind: "cancelled"; readonly reason?: string }
	| { readonly kind: "failed"; readonly error: string };

export interface SolveOptions {
	readonly signal?: AbortSignal;
	readonly onStatus?: (message: string) => void;
	readonly pollIntervalMs?: number;
}

interface SseEvent {
	readonly event: string;
	readonly data: string;
}

class SseParser {
	private buffer = "";
	private name = "";
	private readonly lines: string[] = [];
	private readonly emit: (event: SseEvent) => void;

	constructor(emit: (event: SseEvent) => void) {
		this.emit = emit;
	}

	push(chunk: string): void {
		this.buffer += chunk;
		for (;;) {
			if (!this.consume()) return;
		}
	}

	end(): void {
		if (!this.buffer.endsWith("\r")) return;
		const line = this.buffer.slice(0, -1);
		this.buffer = "";
		this.line(line);
	}

	private consume(): boolean {
		const index = this.buffer.search(/[\r\n]/);
		if (index < 0) return false;
		const at = this.buffer[index];
		if (at === "\r" && index === this.buffer.length - 1) return false;
		const width = at === "\r" && this.buffer[index + 1] === "\n" ? 2 : 1;
		const line = this.buffer.slice(0, index);
		this.buffer = this.buffer.slice(index + width);
		this.line(line);
		return true;
	}

	private line(line: string): void {
		if (line === "") {
			if (this.name !== "" || this.lines.length > 0) {
				this.emit({ event: this.name === "" ? "message" : this.name, data: this.lines.join("\n") });
			}
			this.name = "";
			this.lines.length = 0;
			return;
		}
		if (line.startsWith(":")) return;
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		let value = colon < 0 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "event") this.name = value;
		else if (field === "data") this.lines.push(value);
	}
}

function parsePayload(data: string): unknown | undefined {
	if (data.trim() === "") return undefined;
	try {
		const value: unknown = JSON.parse(data);
		return value;
	} catch {
		return undefined;
	}
}

type StreamOutcome = { readonly kind: "terminal"; readonly solved: Solved } | { readonly kind: "ended" };

function applyEvent(event: SseEvent, onStatus: ((message: string) => void) | undefined): StreamOutcome | undefined {
	switch (event.event) {
		case "status": {
			const message = textOf(record(parsePayload(event.data))?.message);
			if (message !== undefined) onStatus?.(message);
			return undefined;
		}
		case "answer": {
			const answer = textOf(record(parsePayload(event.data))?.answer)?.trim();
			if (answer === undefined || answer === "") {
				return { kind: "terminal", solved: { kind: "failed", error: "The AFK solver sent an answer event without a non-empty answer." } };
			}
			return { kind: "terminal", solved: { kind: "answered", answer } };
		}
		case "error": {
			const reason = textOf(record(parsePayload(event.data))?.error);
			return {
				kind: "terminal",
				solved: {
					kind: "failed",
					error:
						reason === undefined ? "The AFK solver reported an error without a message." : `The AFK solver reported an error: ${reason}`,
				},
			};
		}
		case "cancelled": {
			if (event.data.trim() === "") return { kind: "terminal", solved: { kind: "cancelled" } };
			const object = record(parsePayload(event.data));
			if (object === undefined || (object.reason !== undefined && typeof object.reason !== "string")) {
				return { kind: "terminal", solved: { kind: "failed", error: "The AFK solver sent a cancelled event with malformed data." } };
			}
			const reason = textOf(object.reason);
			return { kind: "terminal", solved: reason === undefined ? { kind: "cancelled" } : { kind: "cancelled", reason } };
		}
		default:
			return undefined;
	}
}

async function followStream(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
	onStatus: ((message: string) => void) | undefined,
): Promise<StreamOutcome> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let outcome: StreamOutcome | undefined;
	const parser = new SseParser((event) => {
		if (outcome !== undefined) return;
		outcome = applyEvent(event, onStatus);
	});
	try {
		while (outcome === undefined) {
			const { done, value } = await reader.read();
			if (done) break;
			parser.push(decoder.decode(value, { stream: true }));
		}
		if (outcome !== undefined) return outcome;
		parser.push(decoder.decode());
		parser.end();
		if (outcome !== undefined) return outcome;
		return { kind: "ended" };
	} catch (error) {
		if (outcome !== undefined) return outcome;
		if (signal?.aborted) throw error;
		return { kind: "ended" };
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

type PollReply =
	| { readonly kind: "failed-poll"; readonly error: string }
	| { readonly kind: "final"; readonly solved: Solved }
	| { readonly kind: "body"; readonly value: unknown };

async function pollOnce(endpoint: SolverEndpoint, url: URL, signal: AbortSignal | undefined): Promise<PollReply> {
	try {
		const response = await fetch(url, { headers: requestHeaders(endpoint, url, "application/json", false), signal });
		if (response.status === 401 || response.status === 403) {
			await discard(response);
			return { kind: "final", solved: { kind: "failed", error: authError("GET", url, response.status) } };
		}
		if (response.status >= 500) return { kind: "failed-poll", error: `HTTP ${response.status}: ${snippetOf(await response.text())}` };
		if (!response.ok) return { kind: "final", solved: { kind: "failed", error: await statusFailure("GET", url, response, signal) } };
		const parsed = parseJson(await response.text());
		return parsed.ok ? { kind: "body", value: parsed.value } : { kind: "failed-poll", error: `invalid JSON: ${parsed.error}` };
	} catch (error) {
		if (signal?.aborted) throw error;
		return { kind: "failed-poll", error: networkText(error) };
	}
}

async function pollAsk(endpoint: SolverEndpoint, id: string, options: SolveOptions, signal: AbortSignal | undefined): Promise<Solved> {
	const url = endpointUrl(endpoint.base, `/v1/asks/${encodeURIComponent(id)}`);
	const interval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	let failures = 0;
	for (;;) {
		const reply = await pollOnce(endpoint, url, signal);
		if (reply.kind === "final") return reply.solved;
		if (reply.kind === "failed-poll") {
			failures += 1;
			if (failures >= MAX_RECOVERY_FAILURES) {
				return {
					kind: "failed",
					error: `Recovery polling GET ${url.href} failed ${failures} times in a row; the last error was: ${reply.error}.`,
				};
			}
			await sleep(interval, undefined, { signal });
			continue;
		}
		const object = record(reply.value);
		if (object === undefined) {
			return { kind: "failed", error: `Recovery polling GET ${url.href} returned a JSON value that is not an object.` };
		}
		const status = textOf(object.status);
		if (status === undefined) {
			return { kind: "failed", error: `Recovery polling GET ${url.href} returned JSON without a status string.` };
		}
		switch (status) {
			case "answered": {
				const answer = textOf(object.answer)?.trim();
				if (answer === undefined || answer === "") {
					return {
						kind: "failed",
						error: `The AFK solver reported status answered at ${url.href} without a non-empty answer.`,
					};
				}
				return { kind: "answered", answer };
			}
			case "cancelled": {
				const reason = textOf(object.reason);
				return reason === undefined ? { kind: "cancelled" } : { kind: "cancelled", reason };
			}
			case "error": {
				const reason = textOf(object.error);
				return {
					kind: "failed",
					error:
						reason === undefined
							? `The AFK solver reported status error at ${url.href} without a message.`
							: `The AFK solver reported an error: ${reason}`,
				};
			}
			default: {
				failures = 0;
				const message = textOf(object.message);
				if (message !== undefined) options.onStatus?.(message);
				await sleep(interval, undefined, { signal });
			}
		}
	}
}

async function followEvents(
	endpoint: SolverEndpoint,
	id: string,
	eventsUrl: URL,
	options: SolveOptions,
	signal: AbortSignal | undefined,
): Promise<Solved> {
	let response: Response;
	try {
		response = await fetch(eventsUrl, { headers: requestHeaders(endpoint, eventsUrl, "text/event-stream", false), signal });
	} catch (error) {
		if (signal?.aborted) throw error;
		return await pollAsk(endpoint, id, options, signal);
	}
	if (response.status === 401 || response.status === 403) {
		await discard(response);
		if (eventsUrl.origin !== endpoint.base.origin) return await pollAsk(endpoint, id, options, signal);
		return { kind: "failed", error: authError("GET", eventsUrl, response.status) };
	}
	if (response.ok && mediaType(response) === "text/event-stream" && response.body !== null) {
		const outcome = await followStream(response.body, signal, options.onStatus);
		if (outcome.kind === "terminal") return outcome.solved;
		return await pollAsk(endpoint, id, options, signal);
	}
	await discard(response);
	return await pollAsk(endpoint, id, options, signal);
}

async function respondAccepted(
	endpoint: SolverEndpoint,
	url: URL,
	response: Response,
	options: SolveOptions,
	markRemote: (id: string) => void,
): Promise<Solved> {
	const parsed = parseJson(await response.text());
	if (!parsed.ok) return { kind: "failed", error: `POST ${url.href} returned HTTP 202 with invalid JSON: ${parsed.error}.` };
	const object = record(parsed.value);
	const id = object === undefined ? undefined : textOf(object.id)?.trim();
	if (object === undefined || id === undefined || id === "") {
		return { kind: "failed", error: `POST ${url.href} returned HTTP 202 without a non-empty id.` };
	}
	const rawEvents = object.eventsUrl;
	if (rawEvents !== undefined && typeof rawEvents !== "string") {
		return { kind: "failed", error: `POST ${url.href} returned HTTP 202 with a non-string eventsUrl.` };
	}
	markRemote(id);
	const resolved =
		rawEvents === undefined || rawEvents.trim() === "" ? undefined : resolveAgainst(new URL(`${solverLabel(endpoint.base)}/`), rawEvents);
	const eventsUrl = resolved ?? endpointUrl(endpoint.base, `/v1/asks/${encodeURIComponent(id)}/events`);
	return await followEvents(endpoint, id, eventsUrl, options, options.signal);
}

async function respondOk(endpoint: SolverEndpoint, url: URL, ask: SolverAsk, response: Response, options: SolveOptions): Promise<Solved> {
	const type = mediaType(response);
	if (type === "application/json") {
		const parsed = parseJson(await response.text());
		if (!parsed.ok) return { kind: "failed", error: `POST ${url.href} returned HTTP 200 with invalid JSON: ${parsed.error}.` };
		const answer = textOf(record(parsed.value)?.answer)?.trim();
		if (answer === undefined || answer === "") {
			return { kind: "failed", error: `POST ${url.href} returned HTTP 200 without a non-empty answer.` };
		}
		return { kind: "answered", answer };
	}
	if (type === "text/event-stream") {
		if (response.body === null) return { kind: "failed", error: `POST ${url.href} returned an empty event stream.` };
		const outcome = await followStream(response.body, options.signal, options.onStatus);
		if (outcome.kind === "terminal") return outcome.solved;
		return await pollAsk(endpoint, ask.askId, options, options.signal);
	}
	await discard(response);
	return {
		kind: "failed",
		error: `POST ${url.href} returned HTTP 200 with content type ${type === "" ? "none" : JSON.stringify(type)}; expected application/json or text/event-stream.`,
	};
}

async function converse(
	endpoint: SolverEndpoint,
	ask: SolverAsk,
	options: SolveOptions,
	markRemote: (id: string) => void,
): Promise<Solved> {
	const url = endpointUrl(endpoint.base, "/v1/asks");
	const body: Record<string, unknown> = {
		protocolVersion: PROTOCOL_VERSION,
		sessionId: ask.sessionId,
		askId: ask.askId,
		cwd: ask.cwd,
		prompt: ask.prompt,
	};
	if (ask.objective !== undefined) body.objective = ask.objective;
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: requestHeaders(endpoint, url, "text/event-stream, application/json", true),
			body: JSON.stringify(body),
			signal: options.signal,
		});
	} catch (error) {
		if (options.signal?.aborted) throw error;
		return { kind: "failed", error: `POST ${url.href} failed to reach the solver: ${networkText(error)}.` };
	}
	if (response.status === 401 || response.status === 403) {
		await discard(response);
		return { kind: "failed", error: authError("POST", url, response.status) };
	}
	if (response.status === 200) return await respondOk(endpoint, url, ask, response, options);
	if (response.status === 202) return await respondAccepted(endpoint, url, response, options, markRemote);
	return { kind: "failed", error: await statusFailure("POST", url, response, options.signal) };
}

async function cancelRemote(endpoint: SolverEndpoint, id: string): Promise<void> {
	const url = endpointUrl(endpoint.base, `/v1/asks/${encodeURIComponent(id)}`);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CANCEL_TIMEOUT_MS);
	try {
		const response = await fetch(url, {
			method: "DELETE",
			headers: requestHeaders(endpoint, url, "application/json", false),
			signal: controller.signal,
		});
		await discard(response);
	} catch {
		return;
	} finally {
		clearTimeout(timer);
	}
}

export async function solveAsk(endpoint: SolverEndpoint, ask: SolverAsk, options: SolveOptions): Promise<Solved> {
	let remoteId = ask.askId;
	try {
		return await converse(endpoint, ask, options, (id) => {
			remoteId = id;
		});
	} catch (error) {
		if (!options.signal?.aborted) {
			return { kind: "failed", error: `The exchange with the AFK solver ${solverLabel(endpoint.base)} broke off: ${networkText(error)}.` };
		}
		await cancelRemote(endpoint, remoteId);
		throw options.signal.reason;
	}
}
