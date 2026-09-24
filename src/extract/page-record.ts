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

export type ExtractedBody = {
	markdown: string;
	extractor: PageExtractor;
	engine?: ExtractionEngine;
	title?: string;
	canonicalUrl?: string;
	truncated?: boolean;
	// Source heading ids for extractors that return Markdown without ids.
	headingIds?: ReadonlyMap<string, string>;
	selection?: FragmentSelection;
	plugin?: string;
	jsonLd?: JsonValue[];
	data?: unknown;
	// DocSnap wrote the Markdown itself from a structured source such as a
	// data file. Page-chrome cleanup could only damage it, and prose-quality
	// heuristics do not describe it.
	generated?: true;
	warnings?: string[];
};

export function recordFromExtracted(
	input: FetchedUrl,
	extracted: ExtractedBody,
	kind: PageKind,
): PageRecord {
	const { result, source, wasSeed } = input;
	const text = stripControls(extracted.markdown);
	const cleaned =
		extracted.selection || extracted.generated
			? text.trim()
			: cleanMarkdown(text);
	const title = titleFromContent(
		cleaned,
		extracted.title && stripControls(extracted.title),
	);
	const markdown = absoluteLinks(
		annotateHeadings(cleaned, extracted.headingIds),
		result.finalUrl,
	);
	const shell = kind === "app-shell";
	const emptyError = shell ? shellError : "empty content";
	const fail = (error: string, failureKind: FailureKind) =>
		failedRecord(result, source, error, failureKind, wasSeed);
	if (!markdown) return fail(emptyError, shell ? "app_shell" : "empty");
	// Error and gate pages are HTML; a data file or feed that mentions a
	// paywall is still data.
	if (!extracted.generated) {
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
	const reasons = extracted.generated ? [] : qualityReasons(markdown, title);
	const quality = [
		...reasons,
		...(extracted.truncated ? ["truncated extraction"] : []),
		...(extracted.warnings ?? []),
	];
	const { links, truncated: linksTruncated } = markdownPublicLinks(
		markdown,
		result.finalUrl,
	);
	if (
		isChromeOnlyContent(
			markdown,
			title,
			extracted.extractor,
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
		extractor: extracted.extractor,
		extractorVersion: extractorVersion(extracted.engine),
		qualityReasons: quality,
		source,
	};
	if (extracted.selection) page.selection = extracted.selection;
	if (result.sourceUrl) page.sourceUrl = result.sourceUrl;
	if (result.validators) page.validators = result.validators;
	const plugin = extracted.plugin ?? result.plugin;
	if (plugin) page.plugin = plugin;
	if (extracted.jsonLd?.length) page.jsonLd = extracted.jsonLd;
	if (extracted.data !== undefined) page.data = extracted.data;
	if (extracted.canonicalUrl) page.canonicalUrl = extracted.canonicalUrl;
	if (title) page.title = title;
	if (wasSeed) page.wasSeed = true;
	if (linksTruncated) page.linksTruncated = true;
	page.kind = kind;
	return page;
}

const shellError = "app shell without static text";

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
