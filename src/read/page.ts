import { maxLinksPerPage } from "../core/limits.ts";
import { markdownImages } from "../core/markdown.ts";
import type {
	CaptureKind,
	Page,
	PageRecord,
	PageResources,
	ReadResult,
} from "../core/types.ts";
import { sectionsOf } from "../extract/headings.ts";
import { publicHrefs } from "../extract/page-record.ts";
import type { RenderCapture } from "../render/snapshot.ts";

// What reading one URL found: the page or its failure, the links that lead
// on from it, and what a read asked for besides.
export type Inspection = {
	record: PageRecord;
	resources: PageResources;
	raw?: string | Uint8Array;
	capture?: RenderCapture;
	// Why each requested capture is missing.
	captureErrors?: Partial<Record<CaptureKind, string>>;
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
	inspection: Pick<Inspection, "raw" | "capture" | "captureErrors">,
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
	const { capture } = inspection;
	if (capture?.screenshot) page.screenshot = capture.screenshot;
	if (capture?.screenshotTruncated)
		page.screenshotTruncated = capture.screenshotTruncated;
	if (capture?.pdf) page.pdf = capture.pdf;
	if (inspection.captureErrors) page.captureErrors = inspection.captureErrors;
	return page;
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
	warnings.push(...captureWarnings(result.captureErrors));
	const cut = result.screenshotTruncated;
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

// Each missing capture as a reader reads it: "PDF unavailable: why".
export function captureWarnings(
	errors: Partial<Record<CaptureKind, string>> | undefined,
): string[] {
	return (["screenshot", "pdf"] as const).flatMap((kind) => {
		const reason = errors?.[kind];
		return reason ? [`${captureLabels[kind]} unavailable: ${reason}`] : [];
	});
}
