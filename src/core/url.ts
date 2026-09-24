import { maxPublicUrlChars } from "./limits.ts";

export function urlWithoutFragment(raw: string, base?: string | URL): string {
	const url = new URL(raw, base);
	url.hash = "";
	const search = canonicalUrlSearch(url);
	url.search = "";
	return `${url.href}${search}`;
}

export function canonicalUrlSearch(url: URL) {
	if (!url.search) return "";
	const params = [...url.searchParams.entries()].sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	return `?${new URLSearchParams(params).toString()}`;
}

export function classifyDiscoveryResource(
	raw: string | URL,
	base?: string | URL,
): { url: string; source: "llms" } | undefined {
	try {
		const url = new URL(raw, base);
		if (!["http:", "https:"].includes(url.protocol)) return undefined;
		if (url.username || url.password) return undefined;
		url.hash = "";
		url.pathname = url.pathname.replace(/\/{2,}/g, "/");
		if (!url.pathname) url.pathname = "/";
		if (isLlmsResourcePath(url.pathname))
			return { url: url.href, source: "llms" };
		return undefined;
	} catch {
		return undefined;
	}
}

export function isDocumentPath(path: string) {
	return /\.(?:doc|docx|docm|ppt|pps|pot|pptx|pptm|ppsx|ppsm|xls|xlsx|xlsm|xlsb|odt|ods|odp|rtf|epub|csv|tsv|pdf)$/i.test(
		path,
	);
}

export function isLlmsResourcePath(pathname: string): boolean {
	return /\/llms(?:-(?:full|ctx(?:-full)?))?\.(?:md|txt)$/i.test(pathname);
}

// Links a crawl does not follow: media, archives, and page assets. Images
// read on request; a crawl lists them per page instead of reading each one.
const ignoredExtension =
	/\.(png|jpe?g|gif|svg|webp|ico|zip|tar|tgz|gz|bz2|xz|zst|7z|rar|mp4|mp3|wav|woff2?|ttf|eot|css|js|mjs|map|rss|atom)$/i;
const trackingParam =
	/^(?:_ga|dclid|fbclid|gclid|mc_(?:cid|eid)|msclkid|utm(?:_.+)?)$/i;
const unsafePagePath = /%3c|%3e|[<>]|%7b|%7d|[{}]/i;
const nonPagePath =
	/(?:^|\/)(?:%3a|:)[^/]+|(?:^|\/)search\/?$|(?:^|\/)(?:genindex|search|py-modindex)\.html$|\/(?:_sources|\+\+theme\+\+[^/]+)\/|(?:^|\/)(?:create-account|try)\/?$|(?:^|\/)cgi-bin\/|\/\.well-known\/captcha\/|\/cdn-cgi\/|(?:^|\/)(?:login|sign-?in|sign-?up|signup|register)(?:\/|$)|(?:^|\/)(?:managewatches|mydocs)(?:\/|$)|(?:^|\/)contributors\.txt$|(?:^|\/)(?:copyright|copying(?:_[a-z]+)?)\.html$|(?:^|\/)page\/index\.md$|\.x?html?\.md$|(?:^|\/)api\/(?:article|search)(?:\/|$)|(?:^|\/)(?:rss|feed|atom)\.xml$|(?:^|\/)(?:rss|feed|atom)\/?$|(?:^|\/)(?:playground|repl)\/?$|\/chunked\/.*\.json$|(?:^|\/)(?:robots\.txt|sitemap[^/]*\.xml)$/i;
const loginReturnParam = /^(?:post_)?login_(?:redirect|return)(?:_url)?$/i;
// Query names that usually carry a credential or a signature.
const sensitiveQueryName =
	/^(?:api[-_]?(?:key|token)|access[-_]?(?:key|token)|auth(?:entication|orization)?(?:[-_]?token)?|client[-_]?secret|credential|jwt|key|password|secret(?:[-_]?key)?|session(?:[-_]?id)?|sig(?:nature)?|token|x-(?:amz|goog)-(?:credential|security-token|signature))$/i;

export function hasSensitiveQuery(url: URL): boolean {
	return [...url.searchParams.keys()].some((name) =>
		sensitiveQueryName.test(name),
	);
}

// Media, archives, and page assets: never a page to crawl.
export const isIgnoredAssetPath = (pathname: string) =>
	ignoredExtension.test(pathname);

// A page URL as DocSnap keys and follows it: http(s), no credentials or
// fragment, tracking parameters dropped, query sorted. Undefined for URLs
// that are not pages (search, login, and similar) or carry a credential.
export function normalizeUrl(
	raw: string,
	base?: string | URL,
): string | undefined {
	const url = normalizedHttpUrl(raw, base);
	if (!url) return;
	if (hasSensitiveQuery(url)) return;
	if (url.search) {
		const searchParamNames = Array.from(url.searchParams.keys());
		for (const name of searchParamNames) {
			if (trackingParam.test(name)) url.searchParams.delete(name);
		}
		url.search = canonicalUrlSearch(url);
	}
	collapseRepeatedBasePath(url, base);
	if (isNonPageUrl(url)) return;
	return url.href.length <= maxPublicUrlChars ? url.href : undefined;
}

export function normalizeResourceUrl(
	raw: string,
	base?: string | URL,
): string | undefined {
	const url = normalizedHttpUrl(raw, base);
	if (!url) return;
	if (hasSensitiveQuery(url)) return;
	if (isIgnoredAssetPath(url.pathname)) return;
	return url.href.length <= maxPublicUrlChars ? url.href : undefined;
}

function normalizedHttpUrl(raw: string, base?: string | URL) {
	try {
		const url = new URL(raw, base);
		if (url.protocol !== "http:" && url.protocol !== "https:") return;
		if (url.username || url.password) return;
		url.hash = "";
		url.pathname = url.pathname.replace(/\/{2,}/g, "/") || "/";
		return url;
	} catch {
		return;
	}
}

function collapseRepeatedBasePath(url: URL, base?: string | URL) {
	if (!base || !url.pathname.endsWith(".md")) return;
	const baseUrl = new URL(base);
	if (url.origin !== baseUrl.origin) return;
	const dir = baseUrl.pathname
		.replace(/\/[^/]*$/, "/")
		.split("/")
		.filter(Boolean);
	if (dir.length === 0) return;
	const parts = url.pathname.split("/").filter(Boolean);
	if (!dir.every((part, index) => parts[index] === part)) return;
	if (!dir.every((part, index) => parts[index + dir.length] === part)) return;
	url.pathname = `/${parts.slice(dir.length).join("/")}`;
}

function isNonPageUrl(url: URL) {
	return (
		/(?:%e2%80%a6|…)/i.test(url.href) ||
		(Boolean(url.search) &&
			[...url.searchParams.keys()].some((name) =>
				loginReturnParam.test(name),
			)) ||
		unsafePagePath.test(url.pathname) ||
		nonPagePath.test(url.pathname)
	);
}
