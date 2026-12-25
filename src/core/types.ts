export const discoverySources = [
	"seed",
	"llms",
	"sitemap",
	"nav",
	"crawl",
	// A page the folder holds that this crawl did not come across.
	"revisit",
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
		case "revisit":
			return 0;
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

// Why a page that was read may be incomplete or broken.
export const qualityReasonKinds = [
	"missing title",
	"thin content",
	"unbalanced code fences",
	// The extractor stopped at a size or node budget.
	"truncated extraction",
] as const;

export type QualityReason = (typeof qualityReasonKinds)[number];

// A plugin hook that threw. The response or page it was given is used as
// if the plugin were absent.
export type PluginFailure = {
	plugin: string;
	hook: "afterFetch" | "extract";
	error: string;
};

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

// What a response holds: its text, decoded, or the bytes of a document, an
// image, or media DocSnap refuses, which are never decoded and leave the
// text empty.
export type ResponseContent =
	| { body: string; document?: never }
	| { body: ""; document: Uint8Array };

type FetchBase = ResponseContent & {
	url: string;
	finalUrl: string;
	status: number;
	contentType: string;
	// SHA-256 of the document bytes, or of the decoded text for text pages.
	sourceHash?: string;
	// The resource sourceHash covers when it is not finalUrl: a Markdown
	// alternate or a plugin's data route.
	sourceUrl?: string;
	// The plugin that changed the response.
	plugin?: string;
	pluginFailures?: PluginFailure[];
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

// A successful response that was decoded as text, such as an HTML page.
export type TextSuccess = Extract<FetchSuccess, { document?: never }>;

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
	pluginFailures?: PluginFailure[];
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
	qualityReasons: QualityReason[];
	// What the reader noted about the content, such as text read by OCR or
	// lines of a data file that did not parse.
	warnings?: string[];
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
	// What local Chrome captured of the rendered page, each when requested:
	// its bytes, or why it is missing.
	screenshot?: ScreenshotCapture;
	pdf?: PdfCapture;
};

// What local Chrome can capture of a rendered page.
export const captureKinds = ["screenshot", "pdf"] as const;

export type CaptureKind = (typeof captureKinds)[number];

// Each kind of capture below also names, as never, the fields it cannot
// have, so no value mixes them: a capture with an error, or a PDF cut short.

// A capture a read asked for that could not be taken, and why.
export type CaptureFailure = {
	ok: false;
	error: string;
	bytes?: never;
	truncated?: never;
};

// The whole rendered page as a PNG. A page taller than DocSnap captures is
// shown from the top, and truncated gives the height shown and the page's,
// in CSS pixels.
export type ScreenshotCapture =
	| {
			ok: true;
			bytes: Uint8Array;
			truncated?: { height: number; pageHeight: number };
			error?: never;
	  }
	| CaptureFailure;

// The rendered page, printed.
export type PdfCapture =
	| { ok: true; bytes: Uint8Array; truncated?: never; error?: never }
	| CaptureFailure;

// The captures a read asked for, by kind.
export type Captures = Pick<Page, CaptureKind>;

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
