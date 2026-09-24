import { InputError } from "../core/errors.ts";
import { hashContent } from "../core/hash.ts";
import type { DiscoveredUrl, ReadResult } from "../core/types.ts";
import { sectionMarkdown } from "../extract/headings.ts";
import { markdownPublicLinks } from "../extract/page-record.ts";
import { fetchText } from "../fetch/fetcher.ts";
import {
	closeChromeSession,
	createChromeSession,
	readChromeBudgetMs,
} from "../render/session.ts";
import { type FetchOptions, publicUrl, resolveSettings } from "../settings.ts";
import { inspect } from "./inspect.ts";
import { toPage } from "./page.ts";

export type ReadOptions = FetchOptions & {
	// Return one heading and its subsections; IDs appear in sections.
	section?: string;
	// Return one exact source element (definition, list item, heading).
	fragment?: string;
	// Keep the fetched source on the page as raw: text, or a document's or
	// image's bytes.
	raw?: boolean;
	// Capture the rendered page with local Chrome.
	screenshot?: boolean;
	pdf?: boolean;
};

// Reads one URL into a page: Markdown plus the sections, links, and images
// derived from it. Nothing is written to disk.
export async function read(
	url: string,
	options: ReadOptions = {},
): Promise<ReadResult> {
	const { section, fragment } = options;
	validateSelection(section, fragment);
	const settings = resolveSettings(options);
	const seedUrl = publicUrl(url);
	const chrome = createChromeSession(
		readChromeBudgetMs(settings, Boolean(options.screenshot || options.pdf)),
	);
	const item: DiscoveredUrl = { url: seedUrl, source: "seed", wasSeed: true };
	try {
		// Fragments, screenshots, and PDFs need the HTML page, not the
		// Markdown a site may serve when asked for it.
		if (fragment !== undefined || options.screenshot || options.pdf) {
			item.fetched = await fetchText(seedUrl, settings, {
				accept: "text/html,application/xhtml+xml;q=0.9",
			});
		}
		const capture = {
			...(options.screenshot ? { screenshot: true } : {}),
			...(options.pdf ? { pdf: true } : {}),
		};
		const inspection = await inspect(item, settings, {
			chrome,
			extraction: {
				purpose: "read",
				...(fragment === undefined ? {} : { fragment }),
			},
			...(options.raw ? { keepRaw: true } : {}),
			...(Object.keys(capture).length ? { capture } : {}),
		});
		settings.signal?.throwIfAborted();
		const record = inspection.record;
		if (!record.ok)
			return {
				...record,
				contentTrust: "unverified_web",
				...(chrome.unavailable && record.failureKind === "app_shell"
					? {
							error: `${record.error}; Chrome unavailable: ${chrome.unavailable}`,
						}
					: {}),
			};
		if (section === undefined) return toPage(record, inspection);
		const selected = sectionMarkdown(record.markdown, section);
		if (selected === undefined)
			return {
				ok: false,
				url: record.url,
				finalUrl: record.finalUrl,
				status: record.status,
				source: record.source,
				wasSeed: true,
				redirects: record.redirects,
				fetchedAt: record.fetchedAt,
				error: `Section not found: ${section}`,
				failureKind: "extract",
				contentTrust: "unverified_web",
			};
		const { links, truncated } = markdownPublicLinks(selected, record.finalUrl);
		const narrowed = {
			...record,
			markdown: selected,
			contentHash: hashContent(selected),
			links,
		};
		delete narrowed.linksTruncated;
		if (truncated) narrowed.linksTruncated = true;
		return { ...toPage(narrowed, inspection), section };
	} finally {
		await closeChromeSession(chrome);
	}
}

function validateSelection(section?: string, fragment?: string) {
	if (section !== undefined && fragment !== undefined)
		throw new InputError("--section and --fragment are mutually exclusive");
	if (
		fragment !== undefined &&
		(!fragment || fragment.length > 1024 || /[\s{}#<>"']/.test(fragment))
	)
		throw new InputError(
			"fragment must be an exact source ID without #, whitespace, quotes, or markup",
		);
	if (
		section !== undefined &&
		(!section || section.length > 1024 || /[\s{}#]/.test(section))
	)
		throw new InputError(
			"section must be a heading ID without # or whitespace",
		);
}
