import { sectionMarkdown, sectionsOf } from "../extract/headings.ts";
import { failedRecord, publicHrefs } from "../extract/page-record.ts";
import {
	fetchCandidate,
	fetchNegotiated,
	markdownAlternateUrl,
} from "../fetch/candidate.ts";
import { fetchText } from "../fetch/fetcher.ts";
import { closeChromeSession, createChromeSession } from "../render/session.ts";
import { buildPipelineConfig, maxGeneratedCapturePages } from "./config.ts";
import { hashContent } from "./hash.ts";
import { InputError } from "./input-error.ts";
import { markdownImages, markdownLinkHrefs } from "./markdown.ts";
import { inspectPage, recoverShell } from "./page.ts";
import type { PageFailure, PageSection, PageSuccess } from "./types.ts";

export type ReadOptions = {
	url: string;
	section?: string;
	fragment?: string;
	userAgent?: string;
	timeoutMs?: number;
	maxBytes?: number;
	render?: boolean;
	signal?: AbortSignal;
};

export type ReadResult = { contentTrust: "unverified_web" } & (
	| PageFailure
	| (PageSuccess & {
			sections: PageSection[];
			images: Array<{ url: string; alt: string }>;
			imagesTruncated?: true;
			section?: string;
	  })
);

export async function readPage(options: ReadOptions): Promise<ReadResult> {
	options.signal?.throwIfAborted();
	const { url, section, fragment, signal, ...rest } = options;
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
	const config = buildPipelineConfig({
		seedUrl: url,
		...rest,
		pageOnly: true,
		max: 1,
		concurrency: 1,
	});
	if (signal) config.signal = signal;
	const render = createChromeSession();
	try {
		const input = {
			source: "seed" as const,
			wasSeed: true as const,
			result:
				fragment === undefined
					? await fetchNegotiated(config.seedUrl, config)
					: await fetchText(
							config.seedUrl,
							config,
							"text/html,application/xhtml+xml;q=0.9",
						),
		};
		const extraction = {
			allowPartialDocuments: true,
			...(fragment === undefined ? {} : { fragment }),
		};
		let inspection = await inspectPage(input, config, extraction);
		if (
			fragment === undefined &&
			!inspection.record.ok &&
			["app_shell", "empty"].includes(inspection.record.failureKind) &&
			markdownAlternateUrl(config.seedUrl)
		) {
			input.result = await fetchCandidate(
				{ url: config.seedUrl, source: "seed", wasSeed: true },
				config,
				undefined,
				undefined,
				undefined,
				input.result,
			);
			inspection = await inspectPage(input, config, extraction);
		}
		if (inspection.shell)
			await recoverShell(inspection, config, render, extraction);
		signal?.throwIfAborted();
		const page = inspection.record;
		if (!page.ok)
			return {
				...page,
				contentTrust: "unverified_web",
				...(render.unavailable
					? { error: `Chrome unavailable: ${render.unavailable}` }
					: {}),
			};
		if (section !== undefined) {
			const selected = sectionMarkdown(page.markdown, section);
			if (selected === undefined)
				return {
					...failedRecord(
						input.result,
						"seed",
						`Section not found: ${section}`,
						"extract",
						true,
					),
					contentTrust: "unverified_web",
				};
			page.markdown = selected;
			page.contentHash = hashContent(selected);
			const links = markdownLinkHrefs(selected, maxGeneratedCapturePages + 1);
			page.links = publicHrefs(
				links.slice(0, maxGeneratedCapturePages),
				page.finalUrl,
				maxGeneratedCapturePages,
			);
			delete page.linksTruncated;
			if (links.length > maxGeneratedCapturePages) page.linksTruncated = true;
		}
		const extractedImages = markdownImages(
			page.markdown,
			maxGeneratedCapturePages + 1,
		);
		const images = extractedImages
			.slice(0, maxGeneratedCapturePages)
			.flatMap((image) => {
				const resolved = publicHrefs([image.url], page.finalUrl, 1)[0];
				return resolved ? [{ url: resolved, alt: image.alt }] : [];
			});
		return {
			...page,
			contentTrust: "unverified_web",
			sections: sectionsOf(page.markdown),
			images,
			...(extractedImages.length > maxGeneratedCapturePages
				? { imagesTruncated: true as const }
				: {}),
			...(section === undefined ? {} : { section }),
		};
	} finally {
		await closeChromeSession(render);
	}
}
