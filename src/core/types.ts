import { z } from "zod";
import type { Parsed } from "./json.ts";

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
] as const;

export type PageExtractor = (typeof pageExtractors)[number];

export const pageKinds = [
	"markdown",
	"docs-html",
	"article-html",
	"app-shell",
	"binary",
	"feed",
	"empty",
	"blocked",
] as const;

export type PageKind = (typeof pageKinds)[number];

export const byteSources = ["http", "chrome"] as const;

type ByteSource = (typeof byteSources)[number];

export const siteAdapterNames = ["writerside"] as const;

export type SiteAdapterName = (typeof siteAdapterNames)[number];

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

export type PipelineConfig = {
	seedUrl: string;
	outDir: string;
	max: number;
	maxExplicit: boolean;
	concurrency: number;
	perOrigin: number;
	clean: boolean;
	pageOnly: boolean;
	preferMarkdown?: boolean;
	include: string[];
	exclude: string[];
	userAgent: string;
	timeoutMs: number;
	maxBytes: number;
	// Allow local Chrome for app shells that no other path could read.
	render: boolean;
	signal?: AbortSignal;
};

type FetchBase = {
	url: string;
	finalUrl: string;
	status: number;
	contentType: string;
	body: string;
	document?: Uint8Array;
	// SHA-256 of the document bytes, or of the decoded text for text pages.
	sourceHash?: string;
	// The resource sourceHash covers when it is not finalUrl: a Markdown
	// alternate or an adapter's data route.
	sourceUrl?: string;
	adapter?: SiteAdapterName;
	redirects?: RedirectHop[];
	etag?: string;
	lastModified?: string;
	fetchedAt?: string;
};

export const redirectHopSchema = z.object({
	from: z.string(),
	to: z.string(),
	type: z.enum(["http", "refresh", "client"]),
	status: z.number().optional(),
});

export type RedirectHop = Parsed<z.output<typeof redirectHopSchema>>;

export type FetchResult = FetchBase &
	(
		| { ok: true; notModified?: false; error?: never; failureKind?: never }
		| {
				ok: true;
				notModified: true;
				status: 304;
				body: "";
				error?: never;
				failureKind?: never;
		  }
		| {
				ok: false;
				error: string;
				failureKind: FailureKind;
				retryAt?: string;
		  }
	);

export type ConditionalRequest = {
	etag?: string;
	lastModified?: string;
	urls: string[];
};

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
	etag?: string;
	lastModified?: string;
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
	// Hash of the extracted Markdown before local links are rewritten.
	contentHash: string;
	extractor: PageExtractor;
	extractorVersion: string;
	sourceUrl?: string;
	adapter?: SiteAdapterName;
	kind?: PageKind;
	byteSource?: ByteSource;
	qualityReasons: string[];
	selection?: FragmentSelection;
};

export type PathedPage = PageSuccess & { outputPath: string };

// One heading and the text beneath it, with an estimated token count.
export type PageSection = {
	heading: string;
	id: string;
	level: number;
	tokens: number;
};

export type PageOutput = PathedPage & {
	rendered: string;
	outputHash: string;
	sections: PageSection[];
};

export type PageFailure = PageBase & {
	ok: false;
	markdown: "";
	links: [];
	sourceHash?: string;
	contentHash: "";
	extractor: "none";
	qualityReasons: [];
	error: string;
	failureKind: FailureKind;
};

export type PageRecord = PageSuccess | PageFailure;

export type RunRecord = PageOutput | PageFailure;

export type RunSummary = {
	ok: boolean;
	generator: string;
	// SHA-256 over every written page's output path and output hash.
	corpusHash: string;
	seedUrl: string;
	seed: SeedSummary;
	outDir: string;
	captureMode: "page" | "site";
	renderRequested?: true;
	preferMarkdown?: boolean;
	userAgent: string;
	include?: string[];
	exclude?: string[];
	generatedAt: string;
	contentTrust: "unverified_web";
	max: number;
	maxExplicit?: true;
	maxReached: boolean;
	discoveryTruncated?: boolean;
	stopReason?: "rate_limited";
	retryAt?: string;
	written: number;
	failed: number;
	lowQuality: number;
	qualityWarnings: number;
	byFailureKind: Partial<Record<FailureKind, number>>;
	errors: Array<{ url: string; error: string; failureKind: FailureKind }>;
	errorsOmitted?: number;
	render?: {
		recovered: number;
		failed: number;
		skipped: number;
		truncated: boolean;
		stopReason?: "budget" | "no_recovery";
		unavailable?: string;
	};
	robots?: { origin: string; unavailable: string };
	refresh?: RefreshSummary;
};

export function runSucceeded(
	summary: Pick<
		RunSummary,
		"ok" | "captureMode" | "written" | "seed" | "stopReason"
	>,
) {
	return (
		summary.ok &&
		!summary.stopReason &&
		summary.written > 0 &&
		(summary.captureMode === "site" || summary.seed.included)
	);
}

export type SeedSummary = {
	attempted: boolean;
	included: boolean;
	url?: string;
	finalUrl?: string;
	redirected?: true;
	source?: DiscoverySource;
	kind?: "page" | "discovery_resource";
	outputPath?: string;
	pagesWritten?: number;
	omissionReason?:
		| "not_discovered"
		| "failed"
		| "not_written"
		| "empty_resource";
	failureKind?: FailureKind;
	error?: string;
};

export type RefreshChangedPage = {
	change: "new" | "changed" | "removed";
	url: string;
	finalUrl?: string;
	outputPath?: string;
	previousOutputPath?: string;
};

export type RefreshSummary = {
	enabled: boolean;
	reason?: "clean" | "missing_manifest" | "invalid_manifest" | "seed_mismatch";
	new: number;
	changed: number;
	unchanged: number;
	removed: number;
	changedPages: RefreshChangedPage[];
};

export type PipelineResult = {
	records: RunRecord[];
	summary: RunSummary;
};
