import { maxLinksPerPage } from "../core/limits.ts";
import { markdownImages } from "../core/markdown.ts";
import {
	type CaptureFailure,
	type CaptureKind,
	type Captures,
	captureKinds,
	type Page,
	type PageRecord,
	type PageResources,
	type ReadResult,
} from "../core/types.ts";
import { sectionsOf } from "../extract/headings.ts";
import { publicHrefs } from "../extract/page-record.ts";

// What reading one URL found: the page or its failure, the links that lead
// on from it, and what a read asked for besides.
export type Inspection = {
	record: PageRecord;
	resources: PageResources;
	raw?: string | Uint8Array;
	// Each capture a read asked for: its bytes, or why it is missing.
	captures?: Captures;
	// The page, whole from the cache: its server said it had not changed,
	// or sent the same bytes.
	reused?: Page;
	// The content type of the response a page was read from.
	contentType?: string;
};

// A page as a reader gets it: the record, with the sections, images, and
// public links its Markdown yields, and the captures a read asked for.
export function toPage(
	record: Extract<PageRecord, { ok: true }>,
	inspection: Pick<Inspection, "raw" | "captures">,
): Page {
	const found = markdownImages(record.markdown, maxLinksPerPage + 1);
	const images = found.slice(0, maxLinksPerPage).flatMap((image) => {
		const resolved = publicHrefs([image.url], record.finalUrl, 1)[0];
		return resolved ? [{ url: resolved, alt: image.alt }] : [];
	});
	const page: Page = {
		...record,
		// Discovery keeps every link it can follow; a page lists only the
		// public ones, as it does its images, for readers that follow them.
		links: publicHrefs(record.links, record.finalUrl, maxLinksPerPage),
		contentTrust: "unverified_web",
		sections: sectionsOf(record.markdown),
		images,
	};
	if (found.length > maxLinksPerPage) page.imagesTruncated = true;
	if (inspection.raw !== undefined) page.raw = inspection.raw;
	return { ...page, ...inspection.captures };
}

// What a reader should know about how a page was read, beyond its quality:
// what the extractor noted, plugins that failed, and captures that are
// missing or cut short.
export function pageWarnings(result: ReadResult): string[] {
	const warnings = [
		...(result.ok ? (result.warnings ?? []) : []),
		...(result.pluginFailures ?? []).map(
			({ plugin, hook, error }) =>
				`Plugin ${plugin} failed in ${hook}, so the page was read without it: ${error}`,
		),
	];
	if (!result.ok) return warnings;
	for (const kind of captureKinds) {
		const capture = result[kind];
		if (capture?.ok === false) warnings.push(captureUnavailable(kind, capture));
	}
	const cut = result.screenshot?.ok ? result.screenshot.truncated : undefined;
	if (cut)
		warnings.push(
			`Screenshot shows the top ${cut.height} of ${cut.pageHeight} CSS pixels`,
		);
	return warnings;
}

const captureLabels: Record<CaptureKind, string> = {
	screenshot: "Screenshot",
	pdf: "PDF",
};

// A missing capture as a reader reads it: "PDF unavailable: why".
export function captureUnavailable(
	kind: CaptureKind,
	{ error }: CaptureFailure,
): string {
	return `${captureLabels[kind]} unavailable: ${error}`;
}
