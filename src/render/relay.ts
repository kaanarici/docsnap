import { z } from "zod";
import { parseWith } from "../core/json.ts";
import { limiter } from "../core/parallel.ts";
import { setOf } from "../core/text.ts";
import type {
	FetchSuccess,
	HeaderMap,
	HttpResponse,
	Settings,
} from "../core/types.ts";
import { declaredCharset } from "../fetch/body.ts";
import { ResponseTooLargeError } from "../fetch/errors.ts";
import { responseHeadersFor } from "../fetch/fetcher.ts";
import { loadRobots, maxRobotsBytes, type Robots } from "../fetch/robots.ts";
import { requestPublicHttp } from "../fetch/transport.ts";
import { validatePublicHttpUrl } from "../security/url.ts";
import type { Tab } from "./browser.ts";
import type { Run, ShellResponse } from "./run.ts";

const blockedRequestHeaders = setOf(
	"accept-encoding authorization connection content-length host proxy-authorization proxy-connection transfer-encoding upgrade x-http-method x-http-method-override x-method-override",
);
const blockedResponseHeaders = setOf(
	"connection content-encoding content-length keep-alive proxy-authenticate proxy-authorization trailer transfer-encoding upgrade",
);
const maxAggregateRobotsRules = 20_000;
const sensitivePath =
	/\/(?:captcha|checkout|log-in|login|paywall|register|sign-in|sign-up|signin|signup)(?:\/|$)/i;

// Fetch.requestPaused and Network.requestWillBeSent, as far as the relay
// reads them.
const pausedSchema = z.object({
	requestId: z.string(),
	request: z.object({
		url: z.string(),
		method: z.string(),
		headers: z.record(z.string(), z.string()),
	}),
	resourceType: z.string().exactOptional(),
	frameId: z.string().exactOptional(),
	networkId: z.string().exactOptional(),
});
// Enough of a paused request to refuse it.
const refusableSchema = pausedSchema.pick({ requestId: true });
const announcedSchema = z.object({
	requestId: z.string(),
	type: z.string().exactOptional(),
});
type Paused = z.infer<typeof pausedSchema>;
type HeaderEntry = { name: string; value: string };

// What relaying one tab's requests takes, across its renders: the tab
// Chrome pauses them on, the settings relayed fetches take, the render in
// progress, and the relays in flight.
type RelayContext = {
	readonly tab: Tab;
	readonly config: Settings;
	readonly current: () => Run | undefined;
	readonly limited: ReturnType<typeof limiter>;
};

// Chrome has no network of its own: every http(s) request it makes pauses
// here. During a render, DocSnap fetches what the render may load over its
// public-network transport and answers with the response; it refuses the
// rest, and everything outside a render.
export function relayRequests(
	tab: Tab,
	config: Settings,
	current: () => Run | undefined,
) {
	const context: RelayContext = { tab, config, current, limited: limiter() };
	tab.on("Network.requestWillBeSent", (params) => {
		const announced = parseWith(announcedSchema, params);
		if (announced?.type === "Script")
			current()?.relay.scripts.add(announced.requestId);
	});
	tab.on("Fetch.requestPaused", (params) => {
		void paused(context, params);
	});
}

// Answers a request Chrome paused, counted against the render in progress;
// outside a render, or unreadable, it is refused.
async function paused(context: RelayContext, params: unknown) {
	const run = context.current();
	const event = parseWith(pausedSchema, params);
	if (!run || !event) {
		const refusable = parseWith(refusableSchema, params);
		if (refusable)
			await block(context.tab, refusable.requestId, run?.signal).catch(
				() => undefined,
			);
		return;
	}
	const { relay } = run;
	const type = event.resourceType ?? "Other";
	if (type === "Document" && !relay.frameId)
		relay.frameId = event.frameId ?? "";
	const workerScript = relay.scripts.delete(event.networkId ?? "");
	relay.intercepted++;
	relay.inflight++;
	try {
		await answer(context, run, event, type, workerScript);
	} catch {
		await block(context.tab, event.requestId, run.signal).catch(
			() => undefined,
		);
	} finally {
		relay.inflight--;
	}
}

// Answers with the fetched shell, a relayed response, or a refusal.
async function answer(
	context: RelayContext,
	run: Run,
	{ requestId, request, frameId }: Paused,
	type: string,
	workerScript: boolean,
) {
	const { tab } = context;
	const { relay, shell, signal } = run;
	const mainDocument = type === "Document" && frameId === relay.frameId;
	const served = relay.shell;
	if (
		served &&
		mainDocument &&
		request.method === "GET" &&
		request.url === shell.finalUrl
	) {
		delete relay.shell;
		relay.document = {
			url: request.url,
			status: shell.status,
			contentType: shell.contentType,
		};
		const headers = responseHeaderList(served.headers, served.contentType);
		const body = Buffer.from(shell.body);
		await fulfill(tab, requestId, shell.status, headers, body, signal);
		return;
	}
	const response = await relayed(context, run, request, type, workerScript);
	if (
		!response ||
		response.headers
			.get("content-disposition")
			?.toLowerCase()
			.includes("attachment")
	) {
		await block(tab, requestId, signal);
		return;
	}
	if (mainDocument && (response.status < 300 || response.status > 399)) {
		relay.document = {
			url: request.url,
			status: response.status,
			contentType: response.headers.get("content-type") ?? shell.contentType,
		};
	}
	const headers = responseHeaderList(response.headers);
	const body = Buffer.from(response.body);
	await fulfill(tab, requestId, response.status, headers, body, signal);
}

// The response to a request the render may make: a GET for a resource
// type its budget relays, from a public URL that is not a sign-in or
// checkout page, allowed by robots.txt, within the render's budgets.
// Undefined refuses it.
async function relayed(
	{ config, limited }: RelayContext,
	run: Run,
	request: Paused["request"],
	type: string,
	workerScript: boolean,
): Promise<HttpResponse | undefined> {
	const { budget, relay, report, signal } = run;
	if (relay.intercepted > budget.intercepted) {
		report.truncated = true;
		return;
	}
	const url = URL.parse(request.url);
	if (
		request.method !== "GET" ||
		(!budget.types.has(type) && !(type === "Other" && workerScript)) ||
		!url ||
		validatePublicHttpUrl(request.url) ||
		sensitivePath.test(url.pathname)
	)
		return;
	const headers = requestHeaders(request.headers, config.userAgent);
	const concurrency = Math.min(config.concurrency, budget.concurrency);
	return await limited(concurrency, signal, async () => {
		if (!reserve(run, url.origin)) return;
		const robots = await robotsFor(run, url.origin, config);
		if (!robots?.allowed(request.url)) return;
		if (relay.bytes.remaining <= 0) {
			report.truncated = true;
			return;
		}
		try {
			return await requestPublicHttp(request.url, headers, config, {
				signal,
				pool: relay.bytes,
			});
		} catch (error) {
			if (error instanceof ResponseTooLargeError) report.truncated = true;
			throw error;
		}
	});
}

function fulfill(
	tab: Tab,
	requestId: string,
	responseCode: number,
	responseHeaders: HeaderEntry[],
	body: Buffer,
	signal: AbortSignal,
) {
	return tab.send(
		"Fetch.fulfillRequest",
		{
			requestId,
			responseCode,
			responseHeaders,
			body: body.toString("base64"),
		},
		signal,
	);
}

function block(tab: Tab, requestId: string, signal?: AbortSignal) {
	return tab.send(
		"Fetch.failRequest",
		{ requestId, errorReason: "BlockedByClient" },
		signal,
	);
}

// Counts a relayed request against the render's request and origin budgets.
function reserve(run: Run, origin: string) {
	const { budget, relay } = run;
	if (
		relay.relayed >= budget.relayed ||
		(!relay.origins.has(origin) && relay.origins.size >= budget.origins)
	) {
		run.report.truncated = true;
		return false;
	}
	relay.origins.add(origin);
	relay.relayed++;
	return true;
}

// An origin's robots.txt, loaded once per render and charged to its budget;
// undefined once the budget is spent.
export function robotsFor(run: Run, origin: string, config: Settings) {
	const { robots } = run.relay;
	let pending = robots.get(origin);
	if (!pending) {
		pending = loadBudgetedRobots(run, origin, config);
		robots.set(origin, pending);
	}
	return pending;
}

async function loadBudgetedRobots(
	run: Run,
	origin: string,
	config: Settings,
): Promise<Robots | undefined> {
	const { relay, report } = run;
	// A robots file costs the render its size limit, fetched or cached.
	const cost = Math.min(config.maxBytes, maxRobotsBytes);
	if (
		relay.robotRules >= maxAggregateRobotsRules ||
		relay.bytes.remaining < cost
	) {
		report.truncated = true;
		return;
	}
	relay.bytes.remaining -= cost;
	const robots = await loadRobots(origin, config, run.signal);
	const rules = robots.allows.length + robots.disallows.length;
	if (relay.robotRules + rules > maxAggregateRobotsRules) {
		report.truncated = true;
		return;
	}
	relay.robotRules += rules;
	return robots;
}

// The fetched shell as Chrome's response for it, when its text survives
// the trip: the bytes go to Chrome as UTF-8, so a declared charset must
// agree, and undeclared text must have decoded cleanly.
export function shellResponse(shell: FetchSuccess): ShellResponse | undefined {
	const headers = responseHeadersFor(shell);
	if (!headers) return;
	const charset = declaredCharset(shell.contentType, shell.body.slice(0, 4096));
	if (charset)
		return ["utf-8", "utf8", "us-ascii"].includes(charset)
			? { headers }
			: undefined;
	if (shell.body.includes("�")) return;
	const contentType = shell.contentType.split(";")[0]?.trim() || "text/html";
	return { headers, contentType: `${contentType}; charset=utf-8` };
}

function requestHeaders(headers: Record<string, string>, userAgent: string) {
	const output: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		const normalized = name.toLowerCase();
		if (!blockedRequestHeaders.has(normalized)) output[normalized] = value;
	}
	output["user-agent"] = userAgent;
	output["accept"] ??= "*/*";
	return output;
}

function responseHeaderList(
	headers: HeaderMap,
	contentType?: string,
): HeaderEntry[] {
	const output = [...headers.entries()].flatMap(([name, original]) => {
		const normalized = name.toLowerCase();
		if (blockedResponseHeaders.has(normalized) || normalized === "set-cookie")
			return [];
		const value =
			normalized === "content-type" && contentType ? contentType : original;
		return value ? [{ name: normalized, value }] : [];
	});
	if (contentType && !output.some(({ name }) => name === "content-type")) {
		output.push({ name: "content-type", value: contentType });
	}
	for (const value of headers.getSetCookie?.() ?? []) {
		output.push({ name: "set-cookie", value });
	}
	return output;
}
