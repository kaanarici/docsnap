import { errorMessage } from "../core/errors.ts";
import { hashContent } from "../core/hash.ts";
import { artifactUrl } from "../core/identity.ts";
import { awaitWithSignal } from "../core/parallel.ts";
import { hasMarkdownBody } from "../core/text.ts";
import {
	type FailureKind,
	type FetchResult,
	type FetchSuccess,
	type HeaderMap,
	type HttpResponse,
	isNotModified,
	type NotModified,
	type PluginContext,
	type RedirectHop,
	type Settings,
	type Validators,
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

// The validators to send with a request for a URL, which make it
// conditional.
export type Conditional = (url: string) => Validators | undefined;

export function responseHeadersFor(result: FetchResult) {
	return responseHeaders.get(result);
}

export type FetchOptions = {
	accept?: string;
	// Checked before following any redirect or refresh to another URL.
	gate?: FetchUrlGate | undefined;
	followRouteFallbacks?: boolean;
	// Plugins run on successful responses unless a plugin is the caller.
	plugins?: boolean;
	signal?: AbortSignal;
	maxBytes?: number;
};

export function fetchText(
	url: string,
	settings: Settings,
	options?: FetchOptions,
): Promise<FetchResult>;
// A conditional fetch may learn that the source has not changed.
export function fetchText(
	url: string,
	settings: Settings,
	options: FetchOptions,
	conditional: Conditional | undefined,
): Promise<FetchResult | NotModified>;
export async function fetchText(
	url: string,
	settings: Settings,
	options: FetchOptions = {},
	conditional?: Conditional,
): Promise<FetchResult | NotModified> {
	const allowUrl = options.gate;
	const signal = combinedSignal([options.signal, settings.signal]);
	const request: FetchRequest = {
		url,
		settings,
		accept:
			options.accept ??
			"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		allowUrl,
		signal,
		plugins: options.plugins !== false,
		maxBytes: Math.min(
			settings.maxBytes,
			options.maxBytes ?? settings.maxBytes,
		),
		budget: { remaining: 16 },
		conditional,
	};
	let currentUrl = url;
	let redirects: RedirectHop[] = [];
	const triedRouteFallbacks = new Set<string>();
	const seenRefreshes = new Set<string>();
	for (let refresh = 0; refresh < 8; refresh++) {
		const result = await fetchOnce(request, currentUrl, redirects);
		if (isNotModified(result)) return result;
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

// The context plugins receive: the settings and a fetch that keeps every
// safety check but does not run plugins again.
export function pluginContext(
	settings: Settings,
	gate?: FetchUrlGate,
): PluginContext {
	return {
		settings,
		fetch: (url, options = {}) =>
			fetchText(url, settings, {
				...options,
				gate,
				plugins: false,
				followRouteFallbacks: false,
			}),
	};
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
	settings: Settings;
	accept: string;
	allowUrl: FetchUrlGate | undefined;
	signal: AbortSignal | undefined;
	plugins: boolean;
	maxBytes: number;
	budget: RequestBudget;
	conditional: Conditional | undefined;
};

async function fetchOnce(
	request: FetchRequest,
	currentUrl: string,
	redirectsSoFar: RedirectHop[],
): Promise<FetchResult | NotModified> {
	const { url, settings, accept, allowUrl, signal, maxBytes, budget } = request;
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
				"user-agent": settings.userAgent,
			};
			const cookie = cookieHeader(cookies, requestUrl);
			if (cookie) headers.cookie = cookie;
			const validators = request.conditional?.(requestUrl);
			if (validators?.etag) headers["if-none-match"] = validators.etag;
			if (validators?.lastModified)
				headers["if-modified-since"] = validators.lastModified;
			const response = await requestPublicHttp(requestUrl, headers, settings, {
				...(signal ? { signal } : {}),
				maxBytes,
				budget,
			});
			storeCookies(cookies, requestUrl, response);
			if (response.status === 304 && validators)
				return {
					notModified: true,
					url,
					finalUrl: artifactFinalUrl(requestUrl, url),
					redirects,
					fetchedAt: new Date().toISOString(),
					validators: {
						...validators,
						...responseValidators(response.headers),
					},
				};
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
			if (
				shouldRetry(
					response.status,
					attempt,
					response.headers.get("retry-after"),
				)
			) {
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
			const fresh = responseValidators(response.headers);
			const base = {
				url,
				finalUrl: artifactFinalUrl(requestUrl, url),
				status: response.status,
				contentType: response.headers.get("content-type") ?? "",
				body: "",
				redirects,
				fetchedAt: new Date().toISOString(),
				...(fresh ? { validators: fresh } : {}),
			};
			const success = response.status >= 200 && response.status <= 299;
			const document = success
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
			if (success) {
				const ok: FetchSuccess = { ...full, ok: true };
				result = request.plugins
					? await applyPlugins(ok, settings, allowUrl)
					: ok;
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
			if (settings.signal?.aborted) throw settings.signal.reason;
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

// The first plugin that replaces a response wins. A plugin that throws is
// ignored: plugins adapt sites, they never make a fetch fail.
async function applyPlugins(
	result: FetchSuccess,
	settings: Settings,
	gate: FetchUrlGate | undefined,
): Promise<FetchResult> {
	const hooks = settings.plugins.filter((plugin) => plugin.afterFetch);
	if (hooks.length === 0) return result;
	const context = pluginContext(settings, gate);
	for (const plugin of hooks) {
		settings.signal?.throwIfAborted();
		try {
			const replaced = await plugin.afterFetch?.(result, context);
			if (replaced) return { ...replaced, plugin: plugin.name };
		} catch {}
	}
	return result;
}

// Validators go back to the server verbatim, so only short printable ones
// are kept.
export function isValidatorValue(value: string) {
	return (
		value.length <= 256 &&
		/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value)
	);
}

function responseValidators(headers: HeaderMap): Validators | undefined {
	const etag = headers.get("etag")?.trim();
	const lastModified = headers.get("last-modified")?.trim();
	const validators: Validators = {};
	if (etag && isValidatorValue(etag)) validators.etag = etag;
	if (lastModified && isValidatorValue(lastModified))
		validators.lastModified = lastModified;
	return validators.etag || validators.lastModified ? validators : undefined;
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
