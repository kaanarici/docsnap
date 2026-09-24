import { artifactUrl } from "../core/identity.ts";
import { hasMarkdownBody } from "../core/text.ts";
import type { FetchResult, HttpResponse, RedirectHop } from "../core/types.ts";

// Where a fetch goes next, and the hops it records on the way.

// The target of an HTTP redirect, or an error for one DocSnap refuses.
export function redirectUrl(
	response: HttpResponse,
	base: string,
): string | Error | undefined {
	if (response.status < 300 || response.status > 399) return undefined;
	const location = response.headers.get("location");
	if (!location) return undefined;
	// A location that is no URL leads nowhere: the redirect itself is the
	// result, an HTTP failure.
	const next = URL.parse(location, base);
	if (!next) return undefined;
	if (next.protocol !== "http:" && next.protocol !== "https:") {
		return new Error("unsafe URL: redirect to unsupported scheme");
	}
	next.hash = "";
	return next.href;
}

// A hop as outputs record it: without credentials or fragments.
export function redirectHop(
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

export function artifactFinalUrl(raw: string, fallback: string): string {
	return artifactUrl(raw) ?? artifactUrl(fallback) ?? fallback;
}

// Static hosts serve a route without its extension: page.html that is
// missing may be page, and a page.md that is missing or empty may be page.
export function routeFallback(
	result: FetchResult,
	currentUrl: string,
): string | undefined {
	const url = URL.parse(currentUrl);
	if (!url) return undefined;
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
