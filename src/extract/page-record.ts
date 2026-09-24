import { hashContent } from "../core/hash.ts";
import type { JsonValue } from "../core/json.ts";
import { maxLinksPerPage } from "../core/limits.ts";
import { absoluteLinks, markdownLinkHrefs } from "../core/markdown.ts";
import { wordCount } from "../core/text.ts";
import type {
	DiscoverySource,
	FailureKind,
	FetchedUrl,
	FetchResult,
	FragmentSelection,
	PageExtractor,
	PageFailure,
	PageKind,
	PageRecord,
	PageSuccess,
	QualityReason,
} from "../core/types.ts";
import { validatePublicHttpUrl } from "../security/url.ts";
import {
	blockedAccessError,
	isLanguageSelector,
	reportedNotFoundError,
} from "./app-shell.ts";
import { annotateHeadings } from "./headings.ts";
import { cleanMarkdown } from "./markdown.ts";
import { qualityReasons } from "./quality.ts";
import { stripControls } from "./structured-fallback-shared.ts";
import { titleFromContent } from "./title.ts";
import { type ExtractionEngine, extractorVersion } from "./versions.ts";

// What an extractor made of a source. Where the Markdown came from decides
// how a page is built from it, so each origin carries only its own fields.
export type ExtractedBody = {
	markdown: string;
	title?: string;
	truncated?: boolean;
	warnings?: string[];
} & (
	| {
			// Defuddle's Markdown for an article. Defuddle drops the ids of the
			// source's headings, so they come beside it.
			origin: "article";
			headingIds: ReadonlyMap<string, string>;
			canonicalUrl?: string;
			jsonLd?: JsonValue[];
	  }
	| {
			// Page HTML DocSnap serialized itself, or the page's plain text.
			origin: "html";
			extractor: "structured" | "fallback";
			canonicalUrl?: string;
			jsonLd?: JsonValue[];
	  }
	| {
			// The source element a reader asked for, exactly as serialized.
			origin: "selection";
			selection: FragmentSelection;
			canonicalUrl?: string;
	  }
	| { origin: "plugin"; plugin: string; data?: unknown; jsonLd?: JsonValue[] }
	| {
			// A Markdown file, or a document an engine converted to Markdown.
			origin: "markdown";
			engine?: Exclude<ExtractionEngine, "defuddle">;
	  }
	| { origin: "code" }
	| {
			// DocSnap wrote the Markdown itself from a structured source such
			// as a data file. Page-chrome cleanup could only damage it, and
			// prose-quality heuristics do not describe it.
			origin: "generated";
			data?: unknown;
	  }
);

export function recordFromExtracted(
	input: FetchedUrl,
	extracted: ExtractedBody,
	kind: PageKind,
): PageRecord {
	const { result, source, wasSeed } = input;
	const text = stripControls(extracted.markdown);
	const generated = extracted.origin === "generated";
	const cleaned =
		generated || extracted.origin === "selection"
			? text.trim()
			: cleanMarkdown(text);
	const title = titleFromContent(
		cleaned,
		extracted.title && stripControls(extracted.title),
	);
	const markdown = absoluteLinks(
		annotateHeadings(
			cleaned,
			extracted.origin === "article" ? extracted.headingIds : undefined,
		),
		result.finalUrl,
	);
	const shell = kind === "app-shell";
	const emptyError = shell ? shellError : "empty content";
	const fail = (error: string, failureKind: FailureKind) =>
		failedRecord(result, source, error, failureKind, wasSeed);
	if (!markdown) return fail(emptyError, shell ? "app_shell" : "empty");
	// Error and gate pages are HTML; a data file or feed that mentions a
	// paywall is still data.
	if (!generated) {
		const reportedNotFound = reportedNotFoundError(markdown, title);
		if (reportedNotFound) {
			return fail(reportedNotFound, "not_found");
		}
		const blocked = blockedAccessError(markdown, title, result.body);
		if (blocked) {
			return fail(blocked, "blocked");
		}
		if (isLanguageSelector(result.finalUrl, result.body)) {
			return fail("language selector without article content", "empty");
		}
	}
	const reasons = generated ? [] : qualityReasons(markdown, title);
	const quality: QualityReason[] = extracted.truncated
		? [...reasons, "truncated extraction"]
		: reasons;
	const { links, truncated: linksTruncated } = markdownPublicLinks(
		markdown,
		result.finalUrl,
	);
	const extractor = extractorOf(extracted);
	if (
		isChromeOnlyContent(
			markdown,
			title,
			extractor,
			reasons.includes("thin content"),
			links.length,
		)
	) {
		return fail("page chrome without article content", "empty");
	}
	const page: PageSuccess = {
		ok: true,
		url: result.url,
		finalUrl: result.finalUrl,
		redirects: result.redirects ?? [],
		fetchedAt: result.fetchedAt ?? new Date().toISOString(),
		markdown,
		links,
		status: result.status,
		sourceHash:
			result.sourceHash ?? hashContent(result.document ?? result.body),
		contentHash: hashContent(markdown),
		extractor,
		extractorVersion: extractorVersion(engineOf(extracted)),
		qualityReasons: quality,
		source,
	};
	if (extracted.warnings?.length) page.warnings = extracted.warnings;
	if (result.pluginFailures) page.pluginFailures = result.pluginFailures;
	if (extracted.origin === "selection") page.selection = extracted.selection;
	if (result.sourceUrl) page.sourceUrl = result.sourceUrl;
	if (result.validators) page.validators = result.validators;
	const plugin =
		extracted.origin === "plugin" ? extracted.plugin : result.plugin;
	if (plugin) page.plugin = plugin;
	if ("jsonLd" in extracted && extracted.jsonLd?.length)
		page.jsonLd = extracted.jsonLd;
	if ("data" in extracted && extracted.data !== undefined)
		page.data = extracted.data;
	if ("canonicalUrl" in extracted && extracted.canonicalUrl)
		page.canonicalUrl = extracted.canonicalUrl;
	if (title) page.title = title;
	if (wasSeed) page.wasSeed = true;
	if (linksTruncated) page.linksTruncated = true;
	page.kind = kind;
	return page;
}

const shellError = "app shell without static text";

function extractorOf(extracted: ExtractedBody): PageExtractor {
	switch (extracted.origin) {
		case "article":
			return "html";
		case "html":
			return extracted.extractor;
		case "selection":
			return "structured";
		case "plugin":
			return "plugin";
		case "markdown":
			return "markdown";
		case "code":
		case "generated":
			return "text";
	}
}

// The third-party engine that made the Markdown, if one did.
function engineOf(extracted: ExtractedBody): ExtractionEngine | undefined {
	if (extracted.origin === "article") return "defuddle";
	if (extracted.origin === "markdown") return extracted.engine;
	return undefined;
}

const titleStopTerms = new Set(["and", "the", "with", "from", "your"]);

function isChromeOnlyContent(
	markdown: string,
	title: string | undefined,
	extractor: PageExtractor,
	thin: boolean,
	links: number,
) {
	if (
		extractor === "html" &&
		title &&
		markdown.replace(/^#{1,6}\s*/, "").trim() === title.trim()
	) {
		return true;
	}
	if (extractor !== "html") return false;
	if (
		thin &&
		wordCount(markdown) <= 6 &&
		/!\[[^\]]*\]\(|\[[^\]]+\]\(/.test(markdown) &&
		!/[.!?](?:\s|$)/.test(markdown)
	) {
		return true;
	}
	if (links <= Math.max(20, wordCount(markdown) / 8)) return false;
	if (/^#{1,6}\s+/m.test(markdown)) return false;
	const terms = (title ?? "")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((term) => term.length >= 4 && !titleStopTerms.has(term));
	if (terms.length < 2) return false;
	const text = markdown.toLowerCase();
	return terms.filter((term) => text.includes(term)).length < 2;
}

export function failedRecord(
	result: FetchResult,
	source: DiscoverySource,
	error: string,
	failureKind: FailureKind = "extract",
	wasSeed?: true,
): PageFailure {
	const page: PageFailure = {
		ok: false,
		url: result.url,
		finalUrl: result.finalUrl,
		redirects: result.redirects ?? [],
		fetchedAt: result.fetchedAt ?? new Date().toISOString(),
		status: result.status,
		source,
		error,
		failureKind,
	};
	if (result.sourceHash) page.sourceHash = result.sourceHash;
	if (!result.ok && result.retryAt) page.retryAt = result.retryAt;
	if (result.pluginFailures) page.pluginFailures = result.pluginFailures;
	if (wasSeed) page.wasSeed = true;
	return page;
}

// The public links a page's Markdown carries, up to the manifest bound.
export function markdownPublicLinks(markdown: string, base: string) {
	const hrefs = markdownLinkHrefs(markdown, maxLinksPerPage + 1);
	return {
		links: publicHrefs(hrefs.slice(0, maxLinksPerPage), base, maxLinksPerPage),
		truncated: hrefs.length > maxLinksPerPage,
	};
}

export function publicHrefs(hrefs: string[], base: string, limit: number) {
	const links = new Set<string>();
	for (const href of hrefs) {
		try {
			const url = new URL(href, base);
			if (!validatePublicHttpUrl(url.href)) links.add(url.href);
		} catch {}
		if (links.size >= limit) break;
	}
	return [...links];
}
