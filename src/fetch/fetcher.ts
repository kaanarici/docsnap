import { errorMessage } from "../core/errors.ts";
import { hashContent } from "../core/hash.ts";
import { awaitWithSignal } from "../core/parallel.ts";
import {
	type FailureKind,
	type FetchResult,
	type FetchSuccess,
	type HeaderMap,
	type HttpResponse,
	isNotModified,
	type NotModified,
	type PluginContext,
	type PluginFailure,
	type RedirectHop,
	type ResponseContent,
	type Settings,
	type Validators,
} from "../core/types.ts";
import { validatePublicHttpUrl } from "../security/url.ts";
import { decodeResponseBody, documentPayload } from "./body.ts";
import { type Cookie, cookieHeader, storeCookies } from "./cookies.ts";
import {
	artifactFinalUrl,
	redirectHop,
	redirectUrl,
	routeFallback,
} from "./hops.ts";
import { refreshUrl } from "./refresh.ts";
import { failed, failureKind } from "./result.ts";
import {
	laterRetry,
	retryAtFromHeader,
	retryDelayMs,
	shouldRetry,
	shouldRetryThrown,
	thrownFetchKind,
} from "./retry.ts";
import { type RequestBudget, requestPublicHttp } from "./transport.ts";
import {
	type Conditional,
	conditionalHeaders,
	responseValidators,
} from "./validators.ts";

export type FetchUrlGate = (url: string) => boolean | Promise<boolean>;
export const preferredMarkdownAccept = "text/markdown, text/plain, */*;q=0.8";
const responseHeaders = new WeakMap<FetchResult, HeaderMap>();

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
	// What the URL answered before a route fallback was tried for it.
	let own: FetchResult | undefined;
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
			if (!(await urlAllowed(fallback, request))) {
				const [error, kind] = deniedUrl(fallback, signal);
				return fail(url, fallback, result.status, error, kind, redirects);
			}
			triedRouteFallbacks.add(fallback);
			own ??= result;
			currentUrl = fallback;
			continue;
		}
		const next = refreshUrl(result);
		if (!next || seenRefreshes.has(next))
			return !result.ok && own ? own : result;
		redirects = [...(result.redirects ?? [])];
		const hop = redirectHop(result.finalUrl, next, "refresh", result.status);
		if (hop) redirects.push(hop);
		if (!(await urlAllowed(next, request))) {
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
	const { url, settings, signal, maxBytes } = request;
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
			const validators = request.conditional?.(requestUrl);
			const response = await send(request, requestUrl, cookies, validators);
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
			if (redirect !== undefined) {
				const next = await follow(request, requestUrl, redirect, response, {
					seen: seenRedirects,
					redirects,
				});
				if (typeof next !== "string") return next;
				requestUrl = next;
				// A new URL gets its own retries.
				attempt = -1;
				continue;
			}
			if (Number(response.headers.get("content-length") ?? 0) > maxBytes)
				return failure(
					response.url,
					response.status,
					`response exceeds ${maxBytes} bytes`,
					"too_large",
				);
			const retryAfter = response.headers.get("retry-after");
			if (response.status === 429)
				retryAt = laterRetry(retryAt, retryAtFromHeader(retryAfter));
			if (shouldRetry(response.status, attempt, retryAfter)) {
				await awaitWithSignal(
					Bun.sleep(retryDelayMs(attempt, retryAfter)),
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
			const result = await classify(request, requestUrl, response, redirects);
			if (!result.ok && response.status === 429 && retryAt)
				result.retryAt = retryAt;
			responseHeaders.set(result, response.headers);
			return result;
		} catch (error) {
			if (settings.signal?.aborted) throw settings.signal.reason;
			if (signal?.aborted)
				return failure(requestUrl, 0, "request timed out", "timeout");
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

// The URL a redirect leads to, or the failure that ends the fetch there: a
// refused scheme, a loop, or a target the gate does not allow.
async function follow(
	request: FetchRequest,
	from: string,
	redirect: string | Error,
	response: HttpResponse,
	trail: { seen: Set<string>; redirects: RedirectHop[] },
): Promise<string | FetchResult> {
	const { url, signal } = request;
	const failure = (finalUrl: string, error: string, kind: FailureKind) =>
		fail(url, finalUrl, response.status, error, kind, trail.redirects);
	if (redirect instanceof Error)
		return failure(from, redirect.message, "unsafe_url");
	if (trail.seen.has(redirect) || trail.seen.size >= 8)
		return failure(from, "too many redirects", "http");
	const hop = redirectHop(from, redirect, "http", response.status);
	if (hop) trail.redirects.push(hop);
	if (!(await urlAllowed(redirect, request))) {
		const [error, kind] = deniedUrl(redirect, signal);
		return failure(redirect, error, kind);
	}
	trail.seen.add(redirect);
	return redirect;
}

// One HTTP request, with the cookies this fetch collected and, when the
// URL has them, the validators that make it conditional.
async function send(
	request: FetchRequest,
	requestUrl: string,
	cookies: Cookie[],
	validators: Validators | undefined,
): Promise<HttpResponse> {
	const cookie = cookieHeader(cookies, requestUrl);
	const response = await requestPublicHttp(
		requestUrl,
		{
			accept: request.accept,
			"user-agent": request.settings.userAgent,
			...(cookie ? { cookie } : {}),
			...conditionalHeaders(validators),
		},
		request.settings,
		{
			...(request.signal ? { signal: request.signal } : {}),
			maxBytes: request.maxBytes,
			budget: request.budget,
		},
	);
	storeCookies(cookies, requestUrl, response);
	return response;
}

// The response as a result: a document's bytes or decoded text, hashed,
// and for a success, what the plugins make of it.
async function classify(
	request: FetchRequest,
	requestUrl: string,
	response: HttpResponse,
	redirects: RedirectHop[],
): Promise<FetchResult> {
	const validators = responseValidators(response.headers);
	const success = response.status >= 200 && response.status <= 299;
	const document = success
		? documentPayload(response, response.body)
		: undefined;
	const content: ResponseContent = document
		? { body: "", document }
		: { body: decodeResponseBody(response, response.body) };
	const fields = {
		...content,
		url: request.url,
		finalUrl: artifactFinalUrl(requestUrl, request.url),
		status: response.status,
		contentType: response.headers.get("content-type") ?? "",
		redirects,
		fetchedAt: new Date().toISOString(),
		sourceHash: hashContent(document ?? content.body),
		...(validators ? { validators } : {}),
	};
	if (!success)
		return {
			...fields,
			ok: false,
			error: `HTTP ${response.status}`,
			failureKind: failureKind(response.status),
		};
	const ok: FetchSuccess = { ...fields, ok: true };
	return request.plugins
		? applyPlugins(ok, request.settings, request.allowUrl)
		: ok;
}

// The first plugin that replaces a response wins. Plugins adapt sites and
// never make a fetch fail: one that throws is recorded and passed over.
async function applyPlugins(
	result: FetchSuccess,
	settings: Settings,
	gate: FetchUrlGate | undefined,
): Promise<FetchResult> {
	const hooks = settings.plugins.filter((plugin) => plugin.afterFetch);
	if (hooks.length === 0) return result;
	const context = pluginContext(settings, gate);
	const pluginFailures: PluginFailure[] = [];
	const noting = <Result extends FetchResult>(value: Result): Result =>
		pluginFailures.length ? { ...value, pluginFailures } : value;
	for (const plugin of hooks) {
		settings.signal?.throwIfAborted();
		try {
			const replaced = await plugin.afterFetch?.(result, context);
			if (replaced) return noting({ ...replaced, plugin: plugin.name });
		} catch (error) {
			settings.signal?.throwIfAborted();
			pluginFailures.push({
				plugin: plugin.name,
				hook: "afterFetch",
				error: errorMessage(error),
			});
		}
	}
	return noting(result);
}

// Whether the gate lets the fetch go on to url. It speaks for HTTP URLs
// only; the transport refuses any other with its own reason. A gate that
// cannot decide allows nothing, and the fetch fails as refused or timed out,
// but a cancelled run stops, as it does everywhere else in the fetch.
async function urlAllowed(url: string, request: FetchRequest) {
	const { allowUrl, signal, settings } = request;
	if (!allowUrl) return true;
	const protocol = URL.parse(url)?.protocol;
	if (protocol !== "http:" && protocol !== "https:") return true;
	try {
		return await awaitWithSignal(Promise.resolve(allowUrl(url)), signal);
	} catch {
		if (settings.signal?.aborted) throw settings.signal.reason;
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
