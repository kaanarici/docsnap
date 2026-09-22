import { errorMessage } from "../core/errors.ts";
import { hashContent } from "../core/hash.ts";
import { artifactUrl } from "../core/identity.ts";
import { awaitWithSignal } from "../core/parallel.ts";
import { hasMarkdownBody } from "../core/text.ts";
import type {
	ConditionalRequest,
	FailureKind,
	FetchResult,
	HeaderMap,
	HttpResponse,
	PipelineConfig,
	RedirectHop,
} from "../core/types.ts";
import { validatePublicHttpUrl } from "../security/url.ts";
import { decodeResponseBody, documentPayload } from "./body.ts";
import { type Cookie, cookieHeader, storeCookies } from "./cookies.ts";
import { refreshUrl } from "./refresh.ts";
import { failed, failureKind } from "./result.ts";
import {
	retryAtFromHeader,
	retryDelayMs,
	shouldRetry,
	shouldRetryThrown,
	thrownFetchKind,
} from "./retry.ts";
import { type RequestBudget, requestPublicHttp } from "./transport.ts";
import { applyWriterside } from "./writerside.ts";
export type FetchUrlGate = (url: string) => boolean | Promise<boolean>;
export const preferredMarkdownAccept = "text/markdown, text/plain, */*;q=0.8";
const responseHeaders = new WeakMap<FetchResult, HeaderMap>();

type RequestHeaders = {
	accept: string;
	"user-agent": string;
	cookie?: string;
	"if-none-match"?: string;
	"if-modified-since"?: string;
};

type ConditionalHeaders = {
	"if-none-match"?: string;
	"if-modified-since"?: string;
};

type ResponseMetadata = Pick<FetchResult, "fetchedAt"> &
	Partial<Pick<FetchResult, "etag" | "lastModified">>;

export function responseHeadersFor(result: FetchResult) {
	return responseHeaders.get(result);
}

export type FetchOptions = {
	accept?: string;
	// Validators from a prior capture, sent only to the URLs they belong to.
	conditional?: ConditionalRequest | undefined;
	// Checked before following any redirect or refresh to another URL.
	gate?: FetchUrlGate | undefined;
	followRouteFallbacks?: boolean;
	signal?: AbortSignal;
	maxBytes?: number;
};

export async function fetchText(
	url: string,
	config: PipelineConfig,
	options: FetchOptions = {},
): Promise<FetchResult> {
	const allowUrl = options.gate;
	const signal = combinedSignal([options.signal, config.signal]);
	const request: FetchRequest = {
		url,
		config,
		accept:
			options.accept ??
			"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		conditional: options.conditional,
		allowUrl,
		signal,
		maxBytes: Math.min(config.maxBytes, options.maxBytes ?? config.maxBytes),
		budget: { remaining: 16 },
	};
	let currentUrl = url;
	let redirects: RedirectHop[] = [];
	const triedRouteFallbacks = new Set<string>();
	const seenRefreshes = new Set<string>();
	for (let refresh = 0; refresh < 8; refresh++) {
		const result = await fetchOnce(request, currentUrl, redirects);
		const fallback =
			options.followRouteFallbacks !== false
				? routeFallback(result, currentUrl)
				: undefined;
		if (fallback && !triedRouteFallbacks.has(fallback)) {
			redirects = result.redirects ?? redirects;
			if (!(await urlAllowed(fallback, allowUrl, signal))) {
				const [error, kind] = deniedUrl(fallback, signal);
				return fail(url, fallback, result.status, error, kind, redirects);
			}
			triedRouteFallbacks.add(fallback);
			currentUrl = fallback;
			continue;
		}
		const next = refreshUrl(result);
		if (!next || seenRefreshes.has(next)) return result;
		redirects = [...(result.redirects ?? [])];
		const hop = redirectHop(result.finalUrl, next, "refresh", result.status);
		if (hop) redirects.push(hop);
		if (!(await urlAllowed(next, allowUrl, signal))) {
			const [error, kind] = deniedUrl(next, signal);
			return fail(url, next, result.status, error, kind, redirects);
		}
		seenRefreshes.add(next);
		currentUrl = next;
	}
	return fail(
		url,
		currentUrl,
		0,
		"too many meta refresh redirects",
		"fetch",
		redirects,
	);
}

// Cancellation only. Timeouts live in the transport, per request, so slow
// bodies and retries are not cut off by one deadline.
function combinedSignal(signals: (AbortSignal | undefined)[]) {
	const active = signals.filter((signal): signal is AbortSignal => !!signal);
	if (active.length === 0) return undefined;
	return active.length === 1 ? active[0] : AbortSignal.any(active);
}

// One fetch of one URL: follows HTTP redirects (revalidating each target),
// retries transient failures, and classifies the response.
type FetchRequest = {
	url: string;
	config: PipelineConfig;
	accept: string;
	conditional: ConditionalRequest | undefined;
	allowUrl: FetchUrlGate | undefined;
	signal: AbortSignal | undefined;
	maxBytes: number;
	budget: RequestBudget;
};

async function fetchOnce(
	request: FetchRequest,
	currentUrl: string,
	redirectsSoFar: RedirectHop[],
): Promise<FetchResult> {
	const {
		url,
		config,
		accept,
		conditional,
		allowUrl,
		signal,
		maxBytes,
		budget,
	} = request;
	let requestUrl = currentUrl;
	const redirects = [...redirectsSoFar];
	const failure = (
		finalUrl: string,
		status: number,
		error: string,
		kind: FailureKind,
	) => fail(url, finalUrl, status, error, kind, redirects);
	const seenRedirects = new Set<string>();
	const cookies: Cookie[] = [];
	let retryAt: string | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			signal?.throwIfAborted();
			const headers: RequestHeaders = {
				accept,
				"user-agent": config.userAgent,
			};
			const sentConditional = conditionalHeaders(conditional, requestUrl);
			Object.assign(headers, sentConditional);
			const cookie = cookieHeader(cookies, requestUrl);
			if (cookie) headers.cookie = cookie;
			const requestOptions = signal
				? { signal, maxBytes, budget }
				: { maxBytes, budget };
			const response = await requestPublicHttp(
				requestUrl,
				headers,
				config,
				requestOptions,
			);
			storeCookies(cookies, requestUrl, response);
			const redirect = redirectUrl(response, requestUrl);
			if (redirect) {
				if (redirect instanceof Error) {
					return failure(
						requestUrl,
						response.status,
						redirect.message,
						"unsafe_url",
					);
				}
				if (seenRedirects.has(redirect) || seenRedirects.size >= 8) {
					return failure(
						requestUrl,
						response.status,
						"too many redirects",
						"http",
					);
				}
				const hop = redirectHop(requestUrl, redirect, "http", response.status);
				if (hop) redirects.push(hop);
				if (!(await urlAllowed(redirect, allowUrl, signal))) {
					const [error, kind] = deniedUrl(redirect, signal);
					return failure(redirect, response.status, error, kind);
				}
				seenRedirects.add(redirect);
				requestUrl = redirect;
				attempt = -1;
				continue;
			}
			const contentLength = Number(response.headers.get("content-length") ?? 0);
			if (contentLength > maxBytes) {
				return failure(
					response.url,
					response.status,
					`response exceeds ${maxBytes} bytes`,
					"too_large",
				);
			}
			if (response.status === 429) {
				const candidate = retryAtFromHeader(
					response.headers.get("retry-after"),
				);
				if (
					candidate &&
					(!retryAt || Date.parse(candidate) > Date.parse(retryAt))
				) {
					retryAt = candidate;
				}
			}
			if (shouldRetry(response.status, attempt)) {
				await awaitWithSignal(
					Bun.sleep(retryDelayMs(attempt, response.headers.get("retry-after"))),
					signal,
				);
				continue;
			}
			if (response.headers.get("x-amzn-waf-action"))
				return failure(
					requestUrl,
					response.status,
					"blocked by client challenge",
					"blocked",
				);
			const fetchedAt = new Date().toISOString();
			const base = {
				url,
				finalUrl: artifactFinalUrl(requestUrl, url),
				status: response.status,
				contentType: response.headers.get("content-type") ?? "",
				body: "",
				redirects,
				...responseMetadata(response, fetchedAt),
			};
			if (response.status === 304 && Object.keys(sentConditional).length > 0) {
				return {
					...base,
					status: 304,
					body: "",
					ok: true,
					notModified: true,
				} satisfies FetchResult;
			}
			const document =
				response.status >= 200 && response.status <= 299
					? documentPayload(response, response.body)
					: undefined;
			const decoded = document
				? ""
				: decodeResponseBody(response, response.body);
			const sourceHash = hashContent(document ?? decoded);
			const full = document
				? { ...base, body: "", sourceHash, document }
				: { ...base, body: decoded, sourceHash };
			let result: FetchResult;
			if (response.status >= 200 && response.status <= 299) {
				result = await applyWriterside(
					{ ...full, ok: true },
					{
						config,
						...(headers.cookie ? { cookie: headers.cookie } : {}),
						...(allowUrl ? { allowUrl } : {}),
						...(signal ? { signal } : {}),
					},
				);
			} else {
				result = {
					...full,
					ok: false,
					error: `HTTP ${response.status}`,
					failureKind: failureKind(response.status),
					...(response.status === 429 && retryAt ? { retryAt } : {}),
				};
			}
			responseHeaders.set(result, response.headers);
			return result;
		} catch (error) {
			if (config.signal?.aborted) throw config.signal.reason;
			if (signal?.aborted) {
				return failure(requestUrl, 0, "request timed out", "timeout");
			}
			if (shouldRetryThrown(error, attempt)) {
				await awaitWithSignal(Bun.sleep(retryDelayMs(attempt)), signal);
				continue;
			}
			return failure(
				requestUrl,
				0,
				errorMessage(error),
				thrownFetchKind(error),
			);
		}
	}
	return fail(url, currentUrl, 0, "fetch failed", "fetch", redirects);
}

async function urlAllowed(
	url: string,
	allowUrl: FetchUrlGate | undefined,
	signal?: AbortSignal,
) {
	if (!allowUrl) return true;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
			return true;
	} catch {
		return true;
	}
	try {
		return await awaitWithSignal(Promise.resolve(allowUrl(url)), signal);
	} catch {
		return false;
	}
}

function deniedUrl(url: string, signal?: AbortSignal): [string, FailureKind] {
	if (signal?.aborted) return ["request timed out", "timeout"];
	const unsafe = validatePublicHttpUrl(url);
	return unsafe
		? [`unsafe URL: ${unsafe}`, "unsafe_url"]
		: ["blocked by robots.txt", "blocked"];
}
function redirectUrl(
	response: HttpResponse,
	base: string,
): string | Error | undefined {
	if (response.status < 300 || response.status > 399) return undefined;
	const location = response.headers.get("location");
	if (!location) return undefined;
	try {
		const next = new URL(location, base);
		if (next.protocol !== "http:" && next.protocol !== "https:") {
			return new Error("unsafe URL: redirect to unsupported scheme");
		}
		next.hash = "";
		return next.href;
	} catch {
		return undefined;
	}
}

function conditionalHeaders(
	conditional: ConditionalRequest | undefined,
	requestUrl: string,
): ConditionalHeaders {
	const request = artifactUrl(requestUrl);
	if (
		!conditional ||
		!request ||
		!conditional.urls.some((url) => artifactUrl(url) === request)
	)
		return {};
	const headers: ConditionalHeaders = {};
	if (conditional.etag) headers["if-none-match"] = conditional.etag;
	if (conditional.lastModified) {
		headers["if-modified-since"] = conditional.lastModified;
	}
	return headers;
}

function responseMetadata(response: HttpResponse, fetchedAt: string) {
	const etag = cleanHeader(response.headers.get("etag"));
	const lastModified = cleanHeader(response.headers.get("last-modified"));
	const metadata: ResponseMetadata = { fetchedAt };
	if (etag) metadata.etag = etag;
	if (lastModified) metadata.lastModified = lastModified;
	return metadata;
}

const cleanHeader = (value: string | null) => value?.trim() || undefined;

function redirectHop(
	from: string,
	to: string,
	type: RedirectHop["type"],
	status?: number,
): RedirectHop | undefined {
	const cleanFrom = artifactUrl(from);
	const cleanTo = artifactUrl(to);
	if (!cleanFrom || !cleanTo) return undefined;
	const redirect: RedirectHop = { from: cleanFrom, to: cleanTo, type };
	if (status) redirect.status = status;
	return redirect;
}

function artifactFinalUrl(raw: string, fallback: string) {
	return artifactUrl(raw) ?? artifactUrl(fallback) ?? fallback;
}

function fail(
	url: string,
	finalUrl: string,
	status: number,
	error: string,
	kind: FailureKind,
	redirects: RedirectHop[],
): FetchResult {
	return failed(
		url,
		artifactFinalUrl(finalUrl, url),
		status,
		error,
		kind,
		redirects,
	);
}

function routeFallback(
	result: FetchResult,
	currentUrl: string,
): string | undefined {
	let url: URL;
	try {
		url = new URL(currentUrl);
	} catch {
		return undefined;
	}
	if (result.ok && result.notModified) return undefined;
	if (url.pathname.endsWith(".html") && [404, 410].includes(result.status))
		return withoutExtension(url, ".html");
	if (!url.pathname.endsWith(".md")) return undefined;
	if (
		result.status !== 404 &&
		result.status !== 410 &&
		(!result.ok || hasMarkdownBody(result.body))
	) {
		return undefined;
	}
	return withoutExtension(url, ".md");
}
function withoutExtension(url: URL, extension: string) {
	url.pathname = url.pathname.slice(0, -extension.length);
	url.hash = "";
	return url.href;
}
