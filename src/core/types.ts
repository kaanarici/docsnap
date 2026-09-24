export const discoverySources = [
	"seed",
	"llms",
	"sitemap",
	"nav",
	"crawl",
] as const;

export type DiscoverySource = (typeof discoverySources)[number];
export function discoverySourceScore(source: DiscoverySource): number {
	switch (source) {
		case "llms":
			return 7;
		case "sitemap":
			return 5;
		case "nav":
			return 3;
		case "crawl":
			return 2;
		case "seed":
			return 1;
	}
}

export const pageExtractors = [
	"markdown",
	"html",
	"text",
	"fallback",
	"structured",
	"plugin",
] as const;

export type PageExtractor = (typeof pageExtractors)[number];

export const pageKinds = [
	"markdown",
	"docs-html",
	"article-html",
	"app-shell",
	"binary",
	"data",
	"feed",
	"image",
	"empty",
	"blocked",
] as const;

export type PageKind = (typeof pageKinds)[number];

export const byteSources = ["http", "chrome"] as const;

type ByteSource = (typeof byteSources)[number];

const failureKinds = [
	"app_shell",
	"blocked",
	"empty",
	"extract",
	"fetch",
	"http",
	"not_found",
	"timeout",
	"too_large",
	"unsafe_url",
	// A type DocSnap does not read, such as audio, video, or an archive.
	"unsupported",
] as const;

export type FailureKind = (typeof failureKinds)[number];

export function failureCanRetry(
	cause: FailureKind | "rate_limited" | undefined,
): boolean {
	return cause === "timeout" || cause === "fetch" || cause === "rate_limited";
}

export type HeaderMap = {
	get(name: string): string | null;
	getSetCookie?(): string[];
	entries(): IterableIterator<[string, string]>;
};

export type HttpResponse = {
	url: string;
	status: number;
	headers: HeaderMap;
	body: Uint8Array;
};

// When local Chrome may load a page: only for app shells no other path
// could read, for every page, or never.
export type RenderMode = "auto" | "always" | "never";

// What every fetch, extraction, and render needs. Crawls add their scope.
export type Settings = {
	userAgent: string;
	timeoutMs: number;
	maxBytes: number;
	preferMarkdown: boolean;
	render: RenderMode;
	// Read the text in images and scanned PDF pages on this machine.
	ocr: boolean;
	concurrency: number;
	perOrigin: number;
	plugins: readonly Plugin[];
	signal?: AbortSignal;
};

export type CrawlSettings = Settings & {
	seedUrl: string;
	// Page limit for the crawl.
	max: number;
	include: string[];
	exclude: string[];
};

type FetchBase = {
	url: string;
	finalUrl: string;
	status: number;
	contentType: string;
	body: string;
	// The bytes of a binary response (a document, an image, or media DocSnap
	// refuses), which is never decoded into body.
	document?: Uint8Array;
	// SHA-256 of the document bytes, or of the decoded text for text pages.
	sourceHash?: string;
	// The resource sourceHash covers when it is not finalUrl: a Markdown
	// alternate or a plugin's data route.
	sourceUrl?: string;
	// The plugin that changed the response.
	plugin?: string;
	redirects?: RedirectHop[];
	fetchedAt?: string;
	// What the server sent to ask next time whether the source changed.
	validators?: Validators;
};

// A response's ETag and Last-Modified, sent back as If-None-Match and
// If-Modified-Since.
export type Validators = { etag?: string; lastModified?: string };

// A conditional request the server answered with 304 Not Modified: the
// source at finalUrl is what it was when the validators were issued.
export type NotModified = {
	notModified: true;
	url: string;
	finalUrl: string;
	redirects: RedirectHop[];
	fetchedAt: string;
	validators: Validators;
};

export function isNotModified(
	result: FetchResult | NotModified,
): result is NotModified {
	return "notModified" in result;
}

export type RedirectHop = {
	from: string;
	to: string;
	type: "http" | "refresh" | "client";
	status?: number;
};

export type FetchResult = FetchBase &
	(
		| { ok: true; error?: never; failureKind?: never }
		| {
				ok: false;
				error: string;
				failureKind: FailureKind;
				retryAt?: string;
		  }
	);

export type FetchSuccess = Extract<FetchResult, { ok: true }>;

export type DiscoveryResourceSeed = {
	url: string;
	finalUrl: string;
	source: Extract<DiscoverySource, "llms">;
};

export type DiscoveredUrl = {
	url: string;
	source: DiscoverySource;
	wasSeed?: true;
	fetched?: FetchResult;
};

export type FetchedUrl = {
	source: DiscoverySource;
	wasSeed?: true;
	result: FetchResult;
};

type PageBase = {
	url: string;
	finalUrl: string;
	status: number;
	source: DiscoverySource;
	wasSeed?: true;
	redirects: RedirectHop[];
	fetchedAt: string;
};

export type FragmentSelection = {
	fragment: string;
	kind: "definition" | "list-item" | "heading" | "section";
	context: string[];
	scope: "source-fragment";
};

export type PageSuccess = PageBase & {
	ok: true;
	canonicalUrl?: string;
	aliases?: string[];
	title?: string;
	markdown: string;
	links: string[];
	linksTruncated?: true;
	sourceHash: string;
	// Hash of the extracted Markdown.
	contentHash: string;
	extractor: PageExtractor;
	extractorVersion: string;
	sourceUrl?: string;
	plugin?: string;
	kind?: PageKind;
	byteSource?: ByteSource;
	qualityReasons: string[];
	selection?: FragmentSelection;
	// Structured data the page publishes as JSON-LD.
	jsonLd?: unknown[];
	// Structured data the source carries: parsed JSON, YAML, TOML, or XML,
	// or what a plugin extracted.
	data?: unknown;
	validators?: Validators;
};

// One heading and the text beneath it, with an estimated token count.
export type PageSection = {
	heading: string;
	id: string;
	level: number;
	tokens: number;
};

export type PageFailure = PageBase & {
	ok: false;
	sourceHash?: string;
	error: string;
	failureKind: FailureKind;
	retryAt?: string;
};

export type PageRecord = PageSuccess | PageFailure;

export type Image = { url: string; alt: string };

// What read returns: the page plus views derived from its Markdown, and the
// captures the caller asked for.
export type Page = PageSuccess & {
	contentTrust: "unverified_web";
	sections: PageSection[];
	images: Image[];
	imagesTruncated?: true;
	section?: string;
	// The fetched source, when requested: its text (HTML, Markdown,
	// JSON...), or the bytes of a document or image.
	raw?: string | Uint8Array;
	// PNG and PDF captures from local Chrome, when requested.
	screenshot?: Uint8Array;
	pdf?: Uint8Array;
};

export type ReadFailure = PageFailure & { contentTrust: "unverified_web" };

export type ReadResult = Page | ReadFailure;

// The URLs a page leads to, beyond the links in its Markdown: navigation,
// its rel=next page, and on the seed, the site's menus.
export type PageResources = {
	links: string[];
	next?: string;
	nav?: string[];
	truncated?: boolean;
};

// A page an earlier crawl read, without what belongs to that run: how it
// was found and when. Its links include every link discovery found on it;
// resources keep the rest.
export type CachedPage = {
	page: Omit<
		Page,
		| "source"
		| "wasSeed"
		| "fetchedAt"
		| "raw"
		| "screenshot"
		| "pdf"
		| "section"
	>;
	resources: Pick<PageResources, "next" | "truncated">;
	// The content type of the response the page was read from.
	contentType: string;
};

// The bytes a page was read from, as its sourceHash and content type name
// them.
export type SourceIdentity = { sourceHash: string; contentType: string };

// Pages an earlier crawl read, for one extraction setup. A crawl asks each
// page's server whether it changed since, reuses the pages that did not,
// and stores every page it reads.
export type PageCache = {
	// The validators of the response a cached page was read from.
	validators(url: string): Validators | undefined;
	// The cached page read from url, whose server says it has not changed
	// since the validators.
	revalidated(url: string): Promise<CachedPage | undefined>;
	// The cached page read from url, if it was read from these same bytes.
	identical(
		url: string,
		source: SourceIdentity,
	): Promise<CachedPage | undefined>;
	store(page: CachedPage): Promise<void>;
};

// Opens the cache for pages extracted the way extraction describes: DocSnap
// and extractor versions and the settings that change what a page yields.
export type OpenPageCache = (extraction: string) => Promise<PageCache>;

// A plugin adapts one kind of site. afterFetch may replace a successful
// response before extraction (for example, fill an app shell from the data
// route it loads). extract may take over extraction for responses it
// recognizes; returning undefined falls through to the built-in extractors.
export type Plugin = {
	name: string;
	afterFetch?(
		result: FetchSuccess,
		context: PluginContext,
	): Promise<FetchResult | undefined>;
	extract?(
		input: { result: FetchSuccess; document?: Document },
		context: PluginContext,
	): Promise<PluginPage | undefined>;
};

export type PluginPage = { markdown: string; title?: string; data?: unknown };

export type PluginContext = {
	settings: Settings;
	// Fetches through the same public-network safety checks, without plugins.
	fetch(
		url: string,
		options?: { accept?: string; maxBytes?: number },
	): Promise<FetchResult>;
};
